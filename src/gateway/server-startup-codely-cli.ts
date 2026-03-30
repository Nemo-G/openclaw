/**
 * Built-in codely-cli ACP runtime: drives `codely -p "<prompt>" --continue -y`
 * as a subprocess per turn instead of the ACP protocol.
 *
 * Registered whenever ACP is configured. Selected via backendId or cfg.acp.backend.
 */
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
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

const BACKEND_ID = "codely-cli";
const CAPABILITIES: AcpRuntimeCapabilities = { controls: [] };

/** Resolve the best `codely` binary by preferring the nvm-managed version. */
function resolveCodelyCommand(): string {
  try {
    const resolved = execFileSync("which", ["codely"], {
      encoding: "utf-8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (resolved) {
      return resolved;
    }
  } catch {
    /* fall through */
  }
  return "codely";
}

type SessionState = {
  sessionKey: string;
  cwd: string;
  env?: Record<string, string>;
  activeChild: ChildProcess | null;
};

export class CodelyCliRuntime implements AcpRuntime {
  private readonly sessions = new Map<string, SessionState>();
  private healthy = false;
  private readonly logger?: PluginLogger;
  private readonly command: string;
  private readonly defaultCwd: string;
  private readonly defaultModel?: string;

  constructor(opts: { command?: string; cwd?: string; model?: string; logger?: PluginLogger }) {
    this.command = opts.command?.trim() || resolveCodelyCommand();
    this.defaultCwd = opts.cwd?.trim() || process.cwd();
    this.defaultModel = opts.model?.trim() || undefined;
    this.logger = opts.logger;
  }

  isHealthy(): boolean {
    return this.healthy;
  }

  async probeAvailability(): Promise<void> {
    this.healthy = await new Promise<boolean>((resolve) => {
      const child = spawn(this.command, ["--version"], { stdio: "ignore" });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
  }

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    const sessionKey = input.sessionKey?.trim();
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Session key is required.");
    }

    const existing = this.sessions.get(sessionKey);
    if (existing) {
      return this.makeHandle(sessionKey, existing);
    }

    const cwd = input.cwd?.trim() || this.defaultCwd;
    const env = input.env && Object.keys(input.env).length > 0 ? { ...input.env } : undefined;
    const entry: SessionState = { sessionKey, cwd, env, activeChild: null };
    this.sessions.set(sessionKey, entry);

    this.logger?.info?.(`codely-cli: session created (key=${sessionKey}, cwd=${cwd})`);
    return this.makeHandle(sessionKey, entry);
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `No codely-cli session for key: ${input.handle.sessionKey}`,
      );
    }
    if (input.signal?.aborted) {
      yield { type: "error", message: "Turn aborted before start." };
      return;
    }

    const args = ["-p", input.text, "--continue", "-y", "--output-format", "stream-json"];
    if (this.defaultModel) {
      args.push("--model", this.defaultModel);
    }
    this.logger?.info?.(
      `codely-cli: spawning ${this.command} ${args.join(" ")} (cwd=${entry.cwd})`,
    );

    const child = spawn(this.command, args, {
      cwd: entry.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      env: entry.env ? { ...process.env, ...entry.env } : { ...process.env },
    });
    entry.activeChild = child;

    const queue: AcpRuntimeEvent[] = [];
    let wakeResolve: (() => void) | null = null;
    let done = false;

    const push = (event: AcpRuntimeEvent) => {
      queue.push(event);
      const r = wakeResolve;
      wakeResolve = null;
      r?.();
    };

    let lineBuf = "";
    child.stdout.on("data", (chunk: Buffer) => {
      lineBuf += chunk.toString("utf-8");
      const lines = lineBuf.split("\n");
      lineBuf = lines.pop() ?? "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }
        try {
          const obj = JSON.parse(trimmed) as Record<string, unknown>;
          if (obj.type === "message" && obj.role === "assistant" && obj.delta === true) {
            const content = typeof obj.content === "string" ? obj.content : "";
            const reasoning =
              typeof obj.reasoning_content === "string" ? obj.reasoning_content : "";
            if (content) {
              push({ type: "text_delta", text: content, stream: "output" });
            }
            if (reasoning) {
              push({ type: "text_delta", text: reasoning, stream: "thought" });
            }
          } else if (obj.type === "result") {
            push({ type: "done" });
          }
        } catch {
          if (trimmed && !trimmed.startsWith("[ERROR]")) {
            push({ type: "text_delta", text: trimmed, stream: "output" });
          }
        }
      }
    });

    let stderrBuf = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderrBuf += chunk.toString("utf-8");
    });

    child.on("error", (err) => {
      push({ type: "error", message: `codely-cli spawn error: ${err.message}` });
      done = true;
    });

    child.on("close", (code) => {
      entry.activeChild = null;
      if (lineBuf.trim()) {
        try {
          const obj = JSON.parse(lineBuf.trim()) as Record<string, unknown>;
          if (obj.type === "message" && obj.role === "assistant" && obj.delta === true) {
            const content = typeof obj.content === "string" ? obj.content : "";
            if (content) {
              push({ type: "text_delta", text: content, stream: "output" });
            }
          }
        } catch {
          /* ignore */
        }
      }
      if (code === 0) {
        push({ type: "done" });
      } else {
        const detail = stderrBuf.trim();
        push({
          type: "error",
          message: `codely exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`,
        });
      }
      done = true;
    });

    const onAbort = () => {
      if (!child.killed) {
        child.kill("SIGTERM");
      }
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
        if (done) {
          continue;
        }
        await new Promise<void>((r) => {
          wakeResolve = r;
        });
      }
    } finally {
      entry.activeChild = null;
      input.signal?.removeEventListener("abort", onAbort);
      if (!child.killed) {
        child.kill("SIGTERM");
      }
    }
  }

  getCapabilities(): AcpRuntimeCapabilities {
    return CAPABILITIES;
  }

  async getStatus(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry) {
      return { summary: "no active codely-cli session" };
    }
    const pid = entry.activeChild?.pid;
    return {
      summary: pid ? `active (pid=${pid})` : "idle",
    };
  }

  async cancel(input: { handle: AcpRuntimeHandle }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (entry?.activeChild && !entry.activeChild.killed) {
      entry.activeChild.kill("SIGTERM");
    }
  }

  async close(input: { handle: AcpRuntimeHandle }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry) {
      return;
    }
    if (entry.activeChild && !entry.activeChild.killed) {
      entry.activeChild.kill("SIGTERM");
    }
    this.sessions.delete(input.handle.sessionKey);
  }

  async closeAll(): Promise<void> {
    for (const [key, entry] of this.sessions) {
      if (entry.activeChild && !entry.activeChild.killed) {
        entry.activeChild.kill("SIGTERM");
      }
      this.sessions.delete(key);
    }
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    await this.probeAvailability();
    if (this.healthy) {
      return { ok: true, message: `codely CLI available (${this.command})` };
    }
    return {
      ok: false,
      code: "ACP_BACKEND_UNAVAILABLE",
      message: `codely command not found or failed: ${this.command}`,
      installCommand: "npm install -g codely",
    };
  }

  private makeHandle(sessionKey: string, entry: SessionState): AcpRuntimeHandle {
    return {
      sessionKey,
      backend: BACKEND_ID,
      runtimeSessionName: `codely-cli:${sessionKey}`,
      cwd: entry.cwd,
    };
  }
}

let activeRuntime: CodelyCliRuntime | null = null;

export function startBuiltinCodelyCliBackend(params: {
  cfg: ReturnType<typeof loadConfig>;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
}): void {
  const acpConfigured =
    params.cfg.acp?.enabled === true ||
    (typeof params.cfg.acp?.backend === "string" && params.cfg.acp.backend.trim().length > 0);
  if (!acpConfigured) {
    return;
  }

  if (activeRuntime) {
    void activeRuntime.closeAll();
    unregisterAcpRuntimeBackend(BACKEND_ID);
    activeRuntime = null;
  }

  const rawPluginConfig = (params.cfg as Record<string, unknown>)?.plugins as
    | Record<string, unknown>
    | undefined;
  const entriesConfig = rawPluginConfig?.entries as Record<string, unknown> | undefined;
  const codelyConfig = entriesConfig?.["codely-cli"] as Record<string, unknown> | undefined;
  const pluginConfig = codelyConfig?.config as Record<string, unknown> | undefined;

  const command = typeof pluginConfig?.command === "string" ? pluginConfig.command : undefined;
  const cwd = typeof pluginConfig?.cwd === "string" ? pluginConfig.cwd : undefined;
  const model = typeof pluginConfig?.model === "string" ? pluginConfig.model : undefined;

  const runtime = new CodelyCliRuntime({ command, cwd, model });
  activeRuntime = runtime;

  registerAcpRuntimeBackend({
    id: BACKEND_ID,
    runtime,
    healthy: () => runtime.isHealthy(),
  });

  params.log.info(
    `codely-cli builtin backend registered (command=${command ?? "codely"}, model=${model ?? "default"})`,
  );

  void runtime.probeAvailability().then(() => {
    if (runtime.isHealthy()) {
      params.log.info("codely-cli backend ready");
    } else {
      params.log.warn("codely-cli probe failed — is 'codely' on PATH?");
    }
  });
}

export function stopBuiltinCodelyCliBackend(): void {
  if (activeRuntime) {
    void activeRuntime.closeAll();
    unregisterAcpRuntimeBackend(BACKEND_ID);
    activeRuntime = null;
  }
}
