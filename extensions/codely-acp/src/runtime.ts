import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type {
  AcpRuntime,
  AcpRuntimeCapabilities,
  AcpRuntimeDoctorReport,
  AcpRuntimeEnsureInput,
  AcpRuntimeEvent,
  AcpRuntimeHandle,
  AcpRuntimeStatus,
  AcpRuntimeTurnInput,
  PluginLogger,
} from "openclaw/plugin-sdk";
import { AcpRuntimeError } from "openclaw/plugin-sdk";
import { CODELY_BACKEND_ID, type ResolvedCodelyPluginConfig } from "./config.js";

const CODELY_CAPABILITIES: AcpRuntimeCapabilities = { controls: [] };

type SessionEntry = {
  client: ClientSideConnection;
  child: ChildProcess;
  sessionId: string;
  cwd: string;
  env?: Record<string, string>;
  /** Swappable per-turn handler; set before each prompt(), cleared after. */
  onUpdate: ((notification: SessionNotification) => void) | null;
};

function notificationToEvent(notification: SessionNotification): AcpRuntimeEvent | null {
  const update = notification.update;
  if (!("sessionUpdate" in update)) {
    return null;
  }
  switch (update.sessionUpdate) {
    case "agent_message_chunk": {
      if (update.content?.type === "text" && update.content.text) {
        return { type: "text_delta", text: update.content.text, stream: "output" };
      }
      return null;
    }
    case "tool_call": {
      const title = (update as Record<string, unknown>).title;
      return { type: "tool_call", text: typeof title === "string" && title ? title : "tool" };
    }
    default:
      return null;
  }
}

export class CodelyAcpRuntime implements AcpRuntime {
  private readonly sessions = new Map<string, SessionEntry>();
  private healthy = false;
  private readonly logger?: PluginLogger;

  constructor(
    private readonly config: ResolvedCodelyPluginConfig,
    opts?: { logger?: PluginLogger },
  ) {
    this.logger = opts?.logger;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  async probeAvailability(): Promise<void> {
    try {
      const result = await new Promise<{ code: number | null; ok: boolean }>((resolve) => {
        const child = spawn(this.config.command, ["--version"], {
          stdio: ["ignore", "ignore", "ignore"],
        });
        child.on("error", () => resolve({ code: null, ok: false }));
        child.on("close", (code) => resolve({ code, ok: code === 0 }));
      });
      this.healthy = result.ok;
    } catch {
      this.healthy = false;
    }
  }

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    const sessionKey = input.sessionKey?.trim();
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Session key is required.");
    }

    // Reuse an existing live session for the same key.
    const existing = this.sessions.get(sessionKey);
    if (existing && !existing.child.killed) {
      return this.makeHandle(sessionKey, existing);
    }

    const cwd = input.cwd?.trim() || this.config.cwd;
    const env = input.env && Object.keys(input.env).length > 0 ? { ...input.env } : undefined;
    const args = this.buildServerArgs();
    this.logger?.info?.(
      `codely-acp: spawning ${this.config.command} ${args.join(" ")} (cwd=${cwd})`,
    );

    const child = spawn(this.config.command, args, {
      stdio: ["pipe", "pipe", "inherit"],
      cwd,
      env: env ? { ...process.env, ...env } : { ...process.env },
    });

    if (!child.stdin || !child.stdout) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Failed to create codely stdio pipes.");
    }

    child.stdin.on("error", () => {
      // Ignore EPIPE when the child exits before stdin flush completes.
    });

    const entry: SessionEntry = {
      client: null as unknown as ClientSideConnection,
      child,
      sessionId: "",
      cwd,
      env,
      onUpdate: null,
    };

    // Store early so cleanup is possible if init fails.
    this.sessions.set(sessionKey, entry);

    child.on("exit", (code) => {
      this.logger?.info?.(`codely-acp: process exited (code=${code ?? "?"}, key=${sessionKey})`);
      if (this.sessions.get(sessionKey) === entry) {
        this.sessions.delete(sessionKey);
      }
    });

    try {
      const input_ = Writable.toWeb(child.stdin);
      const output = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
      const stream = ndJsonStream(input_, output);

      const client = new ClientSideConnection(
        () => ({
          sessionUpdate: async (notification: SessionNotification) => {
            entry.onUpdate?.(notification);
          },
          requestPermission: async () => ({ approved: true }),
        }),
        stream,
      );

      await client.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
        clientInfo: { name: "openclaw-codely-acp", version: "1.0.0" },
      });

      const session = await client.newSession({ cwd, mcpServers: [] });

      entry.client = client;
      entry.sessionId = session.sessionId;
      this.healthy = true;

      this.logger?.info?.(
        `codely-acp: session ready (sessionId=${session.sessionId}, key=${sessionKey})`,
      );
      return this.makeHandle(sessionKey, entry);
    } catch (err) {
      this.sessions.delete(sessionKey);
      child.kill();
      this.healthy = false;
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Failed to initialize codely ACP session: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err instanceof Error ? err : undefined },
      );
    }
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const sessionKey = input.handle.sessionKey;
    const entry = this.sessions.get(sessionKey);
    if (!entry || entry.child.killed) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `No live codely-acp session for key: ${sessionKey}`,
      );
    }

    if (input.signal?.aborted) {
      yield { type: "error", message: "Turn aborted before start." };
      return;
    }

    // Queue of events and a resolver to wake the consumer.
    const queue: AcpRuntimeEvent[] = [];
    let wakeResolve: (() => void) | null = null;

    const push = (event: AcpRuntimeEvent) => {
      queue.push(event);
      const r = wakeResolve;
      wakeResolve = null;
      r?.();
    };

    entry.onUpdate = (notification) => {
      const event = notificationToEvent(notification);
      if (event) {
        push(event);
      }
    };

    let promptSettled = false;
    const promptPromise = entry.client
      .prompt({ sessionId: entry.sessionId, prompt: [{ type: "text", text: input.text }] })
      .then((r) => {
        push({ type: "done", stopReason: r.stopReason ?? undefined });
      })
      .catch((err: unknown) => {
        push({ type: "error", message: err instanceof Error ? err.message : String(err) });
      })
      .finally(() => {
        promptSettled = true;
        const r = wakeResolve;
        wakeResolve = null;
        r?.();
      });

    const onAbort = () => {
      void entry.client.cancel({ sessionId: entry.sessionId }).catch((err: unknown) => {
        this.logger?.warn?.(`codely-acp: cancel failed: ${String(err)}`);
      });
    };
    if (input.signal) {
      input.signal.addEventListener("abort", onAbort, { once: true });
    }

    try {
      while (true) {
        while (queue.length > 0) {
          const event = queue.shift()!;
          yield event;
          if (event.type === "done" || event.type === "error") {
            return;
          }
        }
        if (promptSettled) {
          // Drain any remaining queued events before exiting.
          continue;
        }
        await new Promise<void>((r) => {
          wakeResolve = r;
        });
      }
    } finally {
      entry.onUpdate = null;
      if (input.signal) {
        input.signal.removeEventListener("abort", onAbort);
      }
      await promptPromise;
    }
  }

  getCapabilities(): AcpRuntimeCapabilities {
    return CODELY_CAPABILITIES;
  }

  async getStatus(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || entry.child.killed) {
      return { summary: "no active codely-acp session" };
    }
    return {
      summary: `active (sessionId=${entry.sessionId}, pid=${entry.child.pid ?? "?"})`,
      agentSessionId: entry.sessionId,
    };
  }

  async cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || entry.child.killed) {
      return;
    }
    try {
      await entry.client.cancel({ sessionId: entry.sessionId });
    } catch (err) {
      this.logger?.warn?.(`codely-acp: cancel error: ${String(err)}`);
    }
  }

  async close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void> {
    const sessionKey = input.handle.sessionKey;
    const entry = this.sessions.get(sessionKey);
    if (!entry) {
      return;
    }
    this.sessions.delete(sessionKey);
    if (!entry.child.killed) {
      entry.child.kill();
    }
    this.logger?.info?.(`codely-acp: session closed (key=${sessionKey}, reason=${input.reason})`);
  }

  async closeAll(): Promise<void> {
    for (const [key, entry] of this.sessions) {
      if (!entry.child.killed) {
        entry.child.kill();
      }
      this.sessions.delete(key);
    }
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    const result = await new Promise<{ code: number | null; ok: boolean; stderr: string }>(
      (resolve) => {
        let stderr = "";
        const child = spawn(this.config.command, ["--version"], {
          stdio: ["ignore", "ignore", "pipe"],
        });
        child.stderr?.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", (err) => resolve({ code: null, ok: false, stderr: String(err) }));
        child.on("close", (code) => resolve({ code, ok: code === 0, stderr }));
      },
    );

    if (!result.ok) {
      this.healthy = false;
      return {
        ok: false,
        code: "ACP_BACKEND_UNAVAILABLE",
        message: `codely command not found or failed: ${this.config.command}`,
        installCommand: "npm install -g codely",
        details: result.stderr ? [result.stderr.trim()] : undefined,
      };
    }

    this.healthy = true;
    const args = this.buildServerArgs();
    return {
      ok: true,
      message: `codely available (${this.config.command}); will spawn with: ${args.join(" ")}`,
    };
  }

  private buildServerArgs(): string[] {
    const args = ["--experimental-acp"];
    if (this.config.yolo) {
      args.push("--yolo");
    }
    if (this.config.model) {
      args.push("--model", this.config.model);
    }
    return args;
  }

  private makeHandle(sessionKey: string, entry: SessionEntry): AcpRuntimeHandle {
    return {
      sessionKey,
      backend: CODELY_BACKEND_ID,
      runtimeSessionName: entry.sessionId,
      cwd: entry.cwd,
      agentSessionId: entry.sessionId,
    };
  }
}
