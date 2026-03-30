import { spawn } from "node:child_process";
/**
 * Built-in codely-acp ACP runtime registration.
 *
 * Registers the codely-acp backend directly (no plugin loading) so it works
 * on WSL2/NTFS filesystems where plugin paths are world-writable and blocked.
 * Activated when cfg.acp.backend === "codely-acp".
 */
import path from "node:path";
import { Readable, Writable } from "node:stream";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { AcpRuntimeError } from "../acp/runtime/errors.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../acp/runtime/registry.js";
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
} from "../acp/runtime/types.js";
import type { loadConfig } from "../config/config.js";

const CODELY_ACP_BACKEND_ID = "codely-acp";
const CODELY_CAPABILITIES: AcpRuntimeCapabilities = { controls: [] };

type SessionEntry = {
  client: ClientSideConnection;
  child: ReturnType<typeof spawn>;
  sessionId: string;
  cwd: string;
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
      const upd = update as Record<string, unknown>;
      const title = typeof upd.title === "string" && upd.title ? upd.title : "tool";
      return { type: "tool_call", text: title };
    }
    default:
      return null;
  }
}

class CodelyAcpRuntime implements AcpRuntime {
  private readonly sessions = new Map<string, SessionEntry>();
  private healthy = false;
  private readonly logger?: PluginLogger;
  private readonly command: string;
  private readonly defaultCwd: string;
  private readonly model?: string;
  private readonly yolo: boolean;

  constructor(opts: {
    command?: string;
    cwd?: string;
    model?: string;
    yolo?: boolean;
    logger?: PluginLogger;
  }) {
    this.command = opts.command?.trim() || "codely";
    this.defaultCwd = opts.cwd?.trim() || process.cwd();
    this.model = opts.model?.trim() || undefined;
    this.yolo = opts.yolo ?? true;
    this.logger = opts.logger;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  async probeAvailability(): Promise<void> {
    const ok = await new Promise<boolean>((resolve) => {
      const child = spawn(this.command, ["--version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
    this.healthy = ok;
  }

  private buildServerArgs(): string[] {
    const args = ["--experimental-acp"];
    if (this.yolo) {
      args.push("--yolo");
    }
    if (this.model) {
      args.push("--model", this.model);
    }
    return args;
  }

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    const sessionKey = input.sessionKey?.trim();
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Session key is required.");
    }

    const existing = this.sessions.get(sessionKey);
    if (existing && !existing.child.killed) {
      return this.makeHandle(sessionKey, existing);
    }

    const cwd = input.cwd?.trim() || this.defaultCwd;
    const args = this.buildServerArgs();
    this.logger?.info?.(`codely-acp: spawning ${this.command} ${args.join(" ")} (cwd=${cwd})`);

    const child = spawn(this.command, args, { stdio: ["pipe", "pipe", "inherit"], cwd });
    if (!child.stdin || !child.stdout) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Failed to create codely stdio pipes.");
    }
    child.stdin.on("error", () => {});

    const entry: SessionEntry = {
      client: null as unknown as ClientSideConnection,
      child,
      sessionId: "",
      cwd,
      onUpdate: null,
    };
    this.sessions.set(sessionKey, entry);

    child.on("exit", (code) => {
      this.logger?.info?.(`codely-acp: process exited (code=${code ?? "?"}, key=${sessionKey})`);
      if (this.sessions.get(sessionKey) === entry) {
        this.sessions.delete(sessionKey);
      }
    });

    try {
      const inputStream = Writable.toWeb(child.stdin);
      const output = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
      const stream = ndJsonStream(inputStream, output);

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
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "openclaw-codely-acp", version: "1.0.0" },
      });

      const session = await client.newSession({ cwd, mcpServers: [] });
      entry.client = client;
      entry.sessionId = session.sessionId;
      this.healthy = true;

      this.logger?.info?.(`codely-acp: session ready (id=${session.sessionId}, key=${sessionKey})`);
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
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || entry.child.killed) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `No live codely-acp session for key: ${input.handle.sessionKey}`,
      );
    }
    if (input.signal?.aborted) {
      yield { type: "error", message: "Turn aborted before start." };
      return;
    }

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
        let msg: string;
        if (err instanceof Error) {
          msg = err.message;
        } else if (err && typeof err === "object") {
          const e = err as Record<string, unknown>;
          msg =
            typeof e.message === "string"
              ? e.message
              : typeof e.error === "string"
                ? e.error
                : JSON.stringify(err);
        } else {
          msg = String(err);
        }
        push({ type: "error", message: msg });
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
    input.signal?.addEventListener("abort", onAbort, { once: true });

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
          continue;
        }
        await new Promise<void>((r) => {
          wakeResolve = r;
        });
      }
    } finally {
      entry.onUpdate = null;
      input.signal?.removeEventListener("abort", onAbort);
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
    await entry.client.cancel({ sessionId: entry.sessionId }).catch((err: unknown) => {
      this.logger?.warn?.(`codely-acp: cancel error: ${String(err)}`);
    });
  }

  async close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry) {
      return;
    }
    this.sessions.delete(input.handle.sessionKey);
    if (!entry.child.killed) {
      entry.child.kill();
    }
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
    await this.probeAvailability();
    if (this.healthy) {
      return {
        ok: true,
        message: `codely available (${this.command}); args: ${this.buildServerArgs().join(" ")}`,
      };
    }
    return {
      ok: false,
      code: "ACP_BACKEND_UNAVAILABLE",
      message: `codely command not found or failed: ${this.command}`,
      installCommand: "npm install -g codely",
    };
  }

  private makeHandle(sessionKey: string, entry: SessionEntry): AcpRuntimeHandle {
    return {
      sessionKey,
      backend: CODELY_ACP_BACKEND_ID,
      runtimeSessionName: entry.sessionId,
      cwd: entry.cwd,
      agentSessionId: entry.sessionId,
    };
  }
}

let activeRuntime: CodelyAcpRuntime | null = null;

export function startBuiltinCodelyAcpBackend(params: {
  cfg: ReturnType<typeof loadConfig>;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
}): void {
  const backend = params.cfg.acp?.backend?.trim().toLowerCase();
  if (backend !== "codely-acp") {
    return;
  }

  // Resolve config from plugins.entries.codely-acp.config if present, otherwise defaults.
  const rawPluginConfig = (params.cfg as Record<string, unknown>)?.plugins as
    | Record<string, unknown>
    | undefined;
  const entriesConfig = rawPluginConfig?.entries as Record<string, unknown> | undefined;
  const codelyConfig = entriesConfig?.["codely-acp"] as Record<string, unknown> | undefined;
  const pluginConfig = codelyConfig?.config as Record<string, unknown> | undefined;

  const command = typeof pluginConfig?.command === "string" ? pluginConfig.command : undefined;
  const cwd =
    typeof pluginConfig?.cwd === "string" ? pluginConfig.cwd : path.resolve(process.cwd());
  const model = typeof pluginConfig?.model === "string" ? pluginConfig.model : undefined;
  const yolo = typeof pluginConfig?.yolo === "boolean" ? pluginConfig.yolo : true;

  if (activeRuntime) {
    void activeRuntime.closeAll();
    unregisterAcpRuntimeBackend(CODELY_ACP_BACKEND_ID);
    activeRuntime = null;
  }

  const runtime = new CodelyAcpRuntime({ command, cwd, model, yolo });
  activeRuntime = runtime;

  registerAcpRuntimeBackend({
    id: CODELY_ACP_BACKEND_ID,
    runtime,
    healthy: () => runtime.isHealthy(),
  });

  params.log.info(
    `codely-acp builtin backend registered (command=${command ?? "codely"}, model=${model ?? "default"}, yolo=${yolo})`,
  );

  void runtime.probeAvailability().then(() => {
    if (runtime.isHealthy()) {
      params.log.info("codely-acp backend ready");
    } else {
      params.log.warn("codely-acp probe failed — is 'codely' on PATH?");
    }
  });
}

export function stopBuiltinCodelyAcpBackend(): void {
  if (activeRuntime) {
    void activeRuntime.closeAll();
    unregisterAcpRuntimeBackend(CODELY_ACP_BACKEND_ID);
    activeRuntime = null;
  }
}
