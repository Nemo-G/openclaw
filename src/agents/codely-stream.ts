/**
 * Codely StreamFn implementation for embedded Pi agent.
 *
 * Supports three modes:
 * - cli: `codely --continue -y -p "prompt"` (spawn per turn)
 * - acp: Long-running ACP process (codely --experimental-acp)
 * - acp-ws: WebSocket connection to codely serve web-ui
 *
 * Configuration via cfg.agents.defaults.cliBackends.codely or environment:
 * - CODELY_MODE: "cli" | "acp" | "acp-ws" (default: "cli")
 * - CODELY_COMMAND: Path to codely binary (default: "codely")
 * - CODELY_MODEL: Model to use (optional, let codely decide if not set)
 * - CODELY_WS_URL: WebSocket URL for acp-ws mode (default: ws://127.0.0.1:4040)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  ClientSideConnection,
  PROTOCOL_VERSION,
  ndJsonStream,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import type { StreamFn } from "@mariozechner/pi-agent-core";
import type { AssistantMessage, Context, StopReason, Usage } from "@mariozechner/pi-ai";
import { createAssistantMessageEventStream } from "@mariozechner/pi-ai";
import { createSubsystemLogger } from "../logging/subsystem.js";

const log = createSubsystemLogger("codely-stream");

/** Extract the prompt text from Pi agent context messages. */
function extractPromptFromContext(context: Context): string {
  const messages = context.messages;
  if (!messages || messages.length === 0) {
    return "";
  }
  // Find the last user message.
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== "user") {
      continue;
    }
    if (typeof msg.content === "string") {
      return msg.content;
    }
    if (Array.isArray(msg.content)) {
      const textParts: string[] = [];
      for (const block of msg.content) {
        if (
          block &&
          typeof block === "object" &&
          "type" in block &&
          block.type === "text" &&
          "text" in block &&
          typeof block.text === "string"
        ) {
          textParts.push(block.text);
        }
      }
      if (textParts.length > 0) {
        return textParts.join("\n");
      }
    }
  }
  return "";
}

export type CodelyMode = "cli" | "acp" | "acp-ws";

export type CodelyStreamConfig = {
  /** Mode: "cli" (spawn per turn), "acp" (long-running ACP), "acp-ws" (WebSocket) */
  mode?: CodelyMode;
  /** Path to codely binary (default: "codely") */
  command?: string;
  /** Model to use (optional, let codely decide if not set) */
  model?: string;
  /** Working directory (default: process.cwd()) */
  cwd?: string;
  /** WebSocket URL for acp-ws mode (default: ws://127.0.0.1:4040) */
  wsUrl?: string;
  /** Extra args for CLI mode */
  extraArgs?: string[];
  /** Environment variables */
  env?: Record<string, string>;
  /** Enable yolo mode (auto-approve) */
  yolo?: boolean;
};

// ── CLI Mode Implementation ─────────────────────────────────────────────────

type CliSessionState = {
  sessionKey: string;
  cwd: string;
  env?: Record<string, string>;
  activeChild: ChildProcess | null;
};

type StreamEvent =
  | { type: "text_delta"; text: string }
  | { type: "done" }
  | { type: "error"; message: string };

async function* runCliTurn(params: {
  config: CodelyStreamConfig;
  prompt: string;
  sessionKey: string;
  sessionState: CliSessionState | undefined;
  signal?: AbortSignal;
}): AsyncGenerator<StreamEvent> {
  const { config, prompt, signal } = params;
  const command = config.command || "codely";
  const cwd = config.cwd || process.cwd();
  const model = config.model;

  const args = ["-p", prompt, "--continue", "-y", "--output-format", "stream-json"];
  if (model) {
    args.push("--model", model);
  }
  if (config.extraArgs) {
    args.push(...config.extraArgs);
  }

  log.debug(`codely-cli: spawning ${command} ${args.join(" ")} (cwd=${cwd})`);

  const child = spawn(command, args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, ...config.env },
  });

  const queue: StreamEvent[] = [];
  let lineBuf = "";
  let done = false;

  const processLine = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (obj.type === "message" && obj.role === "assistant" && obj.delta === true) {
        const content = typeof obj.content === "string" ? obj.content : "";
        const reasoning = typeof obj.reasoning_content === "string" ? obj.reasoning_content : "";
        if (content) {
          queue.push({ type: "text_delta", text: content });
        }
        if (reasoning) {
          queue.push({ type: "text_delta", text: reasoning });
        }
      } else if (obj.type === "result") {
        done = true;
        queue.push({ type: "done" });
      }
    } catch {
      if (trimmed && !trimmed.startsWith("[ERROR]")) {
        queue.push({ type: "text_delta", text: trimmed });
      }
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    lineBuf += chunk.toString("utf-8");
    const lines = lineBuf.split("\n");
    lineBuf = lines.pop() ?? "";
    for (const line of lines) {
      processLine(line);
    }
  });

  const onAbort = () => {
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  };
  signal?.addEventListener("abort", onAbort, { once: true });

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
        if (lineBuf.trim()) {
          processLine(lineBuf);
        }
        if (queue.length > 0) {
          continue;
        }
        return;
      }

      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 10);
        child.stdout.once("data", () => {
          clearTimeout(timer);
          resolve();
        });
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!child.killed) {
      child.kill("SIGTERM");
    }
  }
}

// ── ACP Mode Implementation ─────────────────────────────────────────────────

type AcpSessionState = {
  client: ClientSideConnection;
  child: ChildProcess;
  sessionId: string;
  cwd: string;
  onUpdate: ((notification: SessionNotification) => void) | null;
};

function notificationToText(notification: SessionNotification): string | null {
  const update = notification.update;
  if (!("sessionUpdate" in update)) {
    return null;
  }
  if (update.sessionUpdate === "agent_message_chunk") {
    if (update.content?.type === "text" && update.content.text) {
      return update.content.text;
    }
  }
  return null;
}

async function ensureAcpSession(params: {
  config: CodelyStreamConfig;
  existingState: AcpSessionState | undefined;
}): Promise<AcpSessionState> {
  if (params.existingState && !params.existingState.child.killed) {
    return params.existingState;
  }

  const { config } = params;
  const command = config.command || "codely";
  const cwd = config.cwd || process.cwd();
  const yolo = config.yolo ?? true;
  const model = config.model;

  const args = ["--experimental-acp"];
  if (yolo) {
    args.push("--yolo");
  }
  if (model) {
    args.push("--model", model);
  }

  log.debug(`codely-acp: spawning ${command} ${args.join(" ")} (cwd=${cwd})`);

  const child = spawn(command, args, {
    stdio: ["pipe", "pipe", "inherit"],
    cwd,
    env: { ...process.env, ...config.env },
  });

  if (!child.stdin || !child.stdout) {
    child.kill();
    throw new Error("Failed to create codely stdio pipes.");
  }
  child.stdin.on("error", () => {});

  const entry: AcpSessionState = {
    client: null as unknown as ClientSideConnection,
    child,
    sessionId: "",
    cwd,
    onUpdate: null,
  };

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
      clientInfo: { name: "openclaw-codely-stream", version: "1.0.0" },
    });

    const session = await client.newSession({ cwd, mcpServers: [] });
    entry.client = client;
    entry.sessionId = session.sessionId;

    log.info(`codely-acp: session ready (id=${session.sessionId})`);

    return entry;
  } catch (err) {
    child.kill();
    throw err;
  }
}

async function* runAcpTurn(params: {
  config: CodelyStreamConfig;
  prompt: string;
  sessionKey: string;
  sessionState: AcpSessionState | undefined;
  signal?: AbortSignal;
}): AsyncGenerator<StreamEvent> {
  const { config, prompt, sessionState, signal } = params;

  let state: AcpSessionState;
  try {
    state = await ensureAcpSession({ config, existingState: sessionState });
  } catch (err) {
    yield {
      type: "error",
      message: `Failed to initialize ACP session: ${err instanceof Error ? err.message : String(err)}`,
    };
    return;
  }

  const queue: StreamEvent[] = [];
  let wakeResolve: (() => void) | null = null;
  let promptSettled = false;

  const push = (event: StreamEvent): void => {
    queue.push(event);
    const r = wakeResolve;
    wakeResolve = null;
    r?.();
  };

  state.onUpdate = (notification: SessionNotification) => {
    const text = notificationToText(notification);
    if (text) {
      push({ type: "text_delta", text });
    }
  };

  const promptPromise = state.client
    .prompt({ sessionId: state.sessionId, prompt: [{ type: "text", text: prompt }] })
    .then(() => {
      push({ type: "done" });
    })
    .catch((err: unknown) => {
      push({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      promptSettled = true;
      const r = wakeResolve;
      wakeResolve = null;
      r?.();
    });

  const onAbort = () => {
    void state.client.cancel({ sessionId: state.sessionId }).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      while (queue.length > 0) {
        const event = queue.shift()!;
        yield event;
        if (event.type === "done" || event.type === "error") {
          return;
        }
      }
      if (promptSettled && queue.length === 0) {
        return;
      }
      await new Promise<void>((r) => {
        wakeResolve = r;
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await promptPromise;
  }
}

// ── ACP-WS Mode Implementation ──────────────────────────────────────────────

type AcpWsSessionState = {
  client: ClientSideConnection;
  sessionId: string;
  ws: WebSocket;
  onUpdate: ((notification: SessionNotification) => void) | null;
};

async function ensureAcpWsSession(params: {
  config: CodelyStreamConfig;
  existingState: AcpWsSessionState | undefined;
}): Promise<AcpWsSessionState> {
  if (params.existingState && params.existingState.ws.readyState === WebSocket.OPEN) {
    return params.existingState;
  }

  const { config } = params;
  const wsUrl = config.wsUrl || process.env.CODELY_WS_URL || "ws://127.0.0.1:4040";

  log.debug(`codely-acp-ws: connecting to ${wsUrl}`);

  const ws = new WebSocket(wsUrl);

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket connection failed.")), {
      once: true,
    });
  });

  const entry: AcpWsSessionState = {
    client: null as unknown as ClientSideConnection,
    sessionId: "",
    ws,
    onUpdate: null,
  };

  // Create a simple stream adapter for WebSocket
  const messageQueue: unknown[] = [];
  let resolveMessage: ((value: unknown) => void) | null = null;

  ws.addEventListener("message", (event) => {
    const data = JSON.parse(event.data as string);
    messageQueue.push(data);
    if (resolveMessage) {
      resolveMessage(messageQueue.shift());
      resolveMessage = null;
    }
  });

  const stream = {
    write: (data: unknown): void => {
      ws.send(JSON.stringify(data));
    },
    read: async function* () {
      while (ws.readyState === WebSocket.OPEN) {
        if (messageQueue.length > 0) {
          yield messageQueue.shift();
        } else {
          await new Promise((r) => {
            resolveMessage = r;
          });
        }
      }
    },
  };

  const client = new ClientSideConnection(
    () => ({
      sessionUpdate: async (notification: SessionNotification) => {
        entry.onUpdate?.(notification);
      },
      requestPermission: async () => ({ approved: true }),
    }),
    stream as unknown as ReturnType<typeof ndJsonStream>,
  );

  await client.initialize({
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
    clientInfo: { name: "openclaw-codely-stream", version: "1.0.0" },
  });

  const session = await client.newSession({
    cwd: config.cwd || process.cwd(),
    mcpServers: [],
  });
  entry.client = client;
  entry.sessionId = session.sessionId;

  log.info(`codely-acp-ws: session ready (id=${session.sessionId})`);

  return entry;
}

async function* runAcpWsTurn(params: {
  config: CodelyStreamConfig;
  prompt: string;
  sessionKey: string;
  sessionState: AcpWsSessionState | undefined;
  signal?: AbortSignal;
}): AsyncGenerator<StreamEvent> {
  const { config, prompt, sessionState, signal } = params;

  let state: AcpWsSessionState;
  try {
    state = await ensureAcpWsSession({ config, existingState: sessionState });
  } catch (err) {
    yield {
      type: "error",
      message: `Failed to connect to ACP-WS: ${err instanceof Error ? err.message : String(err)}`,
    };
    return;
  }

  const queue: StreamEvent[] = [];
  let wakeResolve: (() => void) | null = null;
  let promptSettled = false;

  const push = (event: StreamEvent): void => {
    queue.push(event);
    const r = wakeResolve;
    wakeResolve = null;
    r?.();
  };

  state.onUpdate = (notification: SessionNotification) => {
    const text = notificationToText(notification);
    if (text) {
      push({ type: "text_delta", text });
    }
  };

  const promptPromise = state.client
    .prompt({ sessionId: state.sessionId, prompt: [{ type: "text", text: prompt }] })
    .then(() => {
      push({ type: "done" });
    })
    .catch((err: unknown) => {
      push({
        type: "error",
        message: err instanceof Error ? err.message : String(err),
      });
    })
    .finally(() => {
      promptSettled = true;
      const r = wakeResolve;
      wakeResolve = null;
      r?.();
    });

  const onAbort = () => {
    void state.client.cancel({ sessionId: state.sessionId }).catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      while (queue.length > 0) {
        const event = queue.shift()!;
        yield event;
        if (event.type === "done" || event.type === "error") {
          return;
        }
      }
      if (promptSettled && queue.length === 0) {
        return;
      }
      await new Promise<void>((r) => {
        wakeResolve = r;
      });
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
    await promptPromise;
  }
}

// ── Main StreamFn Factory ───────────────────────────────────────────────────

const cliSessions = new Map<string, CliSessionState>();
const acpSessions = new Map<string, AcpSessionState>();
const acpWsSessions = new Map<string, AcpWsSessionState>();

export function createCodelyStreamFn(config: CodelyStreamConfig = {}): StreamFn {
  const mode = config.mode || (process.env.CODELY_MODE as CodelyMode) || "cli";

  return (_model, context, options) => {
    const stream = createAssistantMessageEventStream();
    const sessionKey = (context as unknown as { sessionKey?: string }).sessionKey || "default";
    const prompt = extractPromptFromContext(context);

    const run = async () => {
      if (!prompt) {
        log.warn("codely-stream: empty prompt extracted from context, skipping turn");
        stream.push({
          type: "error",
          reason: "error",
          error: {
            role: "assistant" as const,
            content: [],
            stopReason: "error" as StopReason,
            errorMessage: "No prompt text found in context messages.",
            api: "codely",
            provider: "codely",
            model: config.model || "default",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            } as Usage,
            timestamp: Date.now(),
          },
        });
        stream.end();
        return;
      }
      let accumulatedText = "";

      try {
        const generator =
          mode === "cli"
            ? runCliTurn({
                config,
                prompt,
                sessionKey,
                sessionState: cliSessions.get(sessionKey),
                signal: options?.signal,
              })
            : mode === "acp"
              ? runAcpTurn({
                  config,
                  prompt,
                  sessionKey,
                  sessionState: acpSessions.get(sessionKey),
                  signal: options?.signal,
                })
              : runAcpWsTurn({
                  config,
                  prompt,
                  sessionKey,
                  sessionState: acpWsSessions.get(sessionKey),
                  signal: options?.signal,
                });

        for await (const event of generator) {
          if (event.type === "text_delta") {
            accumulatedText += event.text;
          } else if (event.type === "done") {
            const assistantMessage: AssistantMessage = {
              role: "assistant",
              content: [{ type: "text", text: accumulatedText }],
              stopReason: "stop" as StopReason,
              api: "codely",
              provider: "codely",
              model: config.model || "default",
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              } as Usage,
              timestamp: Date.now(),
            };

            stream.push({
              type: "done",
              reason: "stop",
              message: assistantMessage,
            });
          } else if (event.type === "error") {
            stream.push({
              type: "error",
              reason: "error",
              error: {
                role: "assistant" as const,
                content: [],
                stopReason: "error" as StopReason,
                errorMessage: event.message,
                api: "codely",
                provider: "codely",
                model: config.model || "default",
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                } as Usage,
                timestamp: Date.now(),
              },
            });
          }
        }
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : String(err);
        stream.push({
          type: "error",
          reason: "error",
          error: {
            role: "assistant" as const,
            content: [],
            stopReason: "error" as StopReason,
            errorMessage,
            api: "codely",
            provider: "codely",
            model: config.model || "default",
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            } as Usage,
            timestamp: Date.now(),
          },
        });
      } finally {
        stream.end();
      }
    };

    queueMicrotask(() => void run());
    return stream;
  };
}

// ── Helper to resolve config from OpenClawConfig ─────────────────────────────

export function resolveCodelyStreamConfig(cfg: unknown): CodelyStreamConfig {
  const config = cfg as Record<string, unknown> | undefined;
  const agents = config?.agents as Record<string, unknown> | undefined;
  const defaults = agents?.defaults as Record<string, unknown> | undefined;
  const cliBackends = defaults?.cliBackends as Record<string, unknown> | undefined;
  const codelyConfig = cliBackends?.codely as Record<string, unknown> | undefined;

  return {
    mode: (codelyConfig?.mode as CodelyMode) || (process.env.CODELY_MODE as CodelyMode) || "cli",
    command: (codelyConfig?.command as string) || process.env.CODELY_COMMAND || "codely",
    model: (codelyConfig?.model as string) || process.env.CODELY_MODEL,
    cwd: codelyConfig?.cwd as string,
    wsUrl: (codelyConfig?.wsUrl as string) || process.env.CODELY_WS_URL,
    extraArgs: codelyConfig?.args as string[],
    env: codelyConfig?.env as Record<string, string>,
    yolo: codelyConfig?.yolo as boolean,
  };
}
