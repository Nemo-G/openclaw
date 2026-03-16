import { AcpRuntimeError } from "../acp/runtime/errors.js";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "../acp/runtime/registry.js";
/**
 * Built-in codely-acp-ws ACP runtime: drives remote `codely serve web-ui`
 * endpoints over WebSocket + ACP JSON-RPC, without spawning local processes.
 *
 * Registered whenever ACP is configured and an endpoint store is available.
 * Selected via backendId or cfg.acp.backend.
 */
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
import { WsJsonRpcClient } from "../acp/runtime/ws-jsonrpc.js";
import type { loadConfig } from "../config/config.js";
import type { AcpEndpointStore } from "./acp-endpoints/store.js";

const BACKEND_ID = "codely-acp-ws";
const CAPABILITIES: AcpRuntimeCapabilities = { controls: [] };
const ACP_PROTOCOL_VERSION = 1;

type SessionState = {
  client: WsJsonRpcClient;
  sessionId: string;
  cwd: string;
  endpointId: string;
  onUpdate: ((params: unknown) => void) | null;
};

function extractUpdateEvent(params: unknown): AcpRuntimeEvent | null {
  if (!params || typeof params !== "object") {
    return null;
  }
  const p = params as Record<string, unknown>;

  const update = p.update ?? p;
  if (!update || typeof update !== "object") {
    return null;
  }
  const u = update as Record<string, unknown>;

  if (!("sessionUpdate" in u)) {
    return null;
  }

  switch (u.sessionUpdate) {
    case "agent_message_chunk": {
      const content = u.content as Record<string, unknown> | undefined;
      if (content?.type === "text" && typeof content.text === "string" && content.text) {
        return { type: "text_delta", text: content.text, stream: "output" };
      }
      return null;
    }
    case "agent_thought_chunk": {
      const content = u.content as Record<string, unknown> | undefined;
      if (content?.type === "text" && typeof content.text === "string" && content.text) {
        return { type: "text_delta", text: content.text, stream: "thought" };
      }
      return null;
    }
    case "tool_call": {
      const title = typeof u.title === "string" && u.title ? u.title : "tool";
      return { type: "tool_call", text: title };
    }
    case "tool_call_update": {
      const title = typeof u.title === "string" && u.title ? u.title : "tool";
      return { type: "tool_call", text: title };
    }
    default:
      return null;
  }
}

class CodelyAcpWsRuntime implements AcpRuntime {
  private readonly sessions = new Map<string, SessionState>();
  private readonly endpointStore: AcpEndpointStore;
  private readonly logger?: PluginLogger;

  constructor(opts: { endpointStore: AcpEndpointStore; logger?: PluginLogger }) {
    this.endpointStore = opts.endpointStore;
    this.logger = opts.logger;
  }

  isHealthy(): boolean {
    return this.endpointStore.list().length > 0;
  }

  async ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle> {
    const sessionKey = input.sessionKey?.trim();
    if (!sessionKey) {
      throw new AcpRuntimeError("ACP_SESSION_INIT_FAILED", "Session key is required.");
    }

    const endpointId = input.runtimeOptions?.remoteEndpointId;
    if (!endpointId) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        "remoteEndpointId is required in runtimeOptions for codely-acp-ws backend.",
      );
    }

    const existing = this.sessions.get(sessionKey);
    if (existing && existing.client.connected && existing.endpointId === endpointId) {
      return this.makeHandle(sessionKey, existing);
    }

    // Clean up stale session if endpoint changed or disconnected
    if (existing) {
      existing.client.close();
      this.sessions.delete(sessionKey);
    }

    const wsUrl = this.endpointStore.resolveWsUrl(endpointId);
    if (!wsUrl) {
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Endpoint not found in registry: ${endpointId}`,
      );
    }

    this.logger?.info?.(`codely-acp-ws: connecting to ${wsUrl} (key=${sessionKey})`);

    const entry: SessionState = {
      client: null as unknown as WsJsonRpcClient,
      sessionId: "",
      cwd: input.cwd ?? "",
      endpointId,
      onUpdate: null,
    };

    const client = new WsJsonRpcClient({
      url: wsUrl,
      timeoutMs: 60_000,
      onNotification: (method, params) => {
        if (method === "session/update") {
          entry.onUpdate?.(params);
        }
      },
      onClose: (code, reason) => {
        this.logger?.info?.(
          `codely-acp-ws: WS closed (code=${code}, reason=${reason}, key=${sessionKey})`,
        );
        if (this.sessions.get(sessionKey) === entry) {
          this.sessions.delete(sessionKey);
        }
      },
      onError: (err) => {
        this.logger?.warn?.(`codely-acp-ws: WS error: ${err.message} (key=${sessionKey})`);
      },
    });

    entry.client = client;
    this.sessions.set(sessionKey, entry);

    try {
      await client.connect();

      // ACP initialize handshake
      const initResult = await client.request("initialize", {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
        clientInfo: { name: "openclaw-codely-acp-ws", version: "1.0.0" },
      });

      // Authenticate with the first available auth method
      const authMethods = initResult.authMethods ?? [];
      const preferredAuth = authMethods.find((m) => m.id === "codely-oauth") ?? authMethods[0];
      if (preferredAuth) {
        await client.request("authenticate", { methodId: preferredAuth.id });
      }

      // Create ACP session
      const sessionResult = await client.request("session/new", {
        cwd: input.cwd || "/tmp",
        mcpServers: [],
      });

      entry.sessionId = sessionResult.sessionId;

      this.logger?.info?.(
        `codely-acp-ws: session ready (id=${sessionResult.sessionId}, key=${sessionKey}, endpoint=${endpointId})`,
      );
      return this.makeHandle(sessionKey, entry);
    } catch (err) {
      this.sessions.delete(sessionKey);
      client.close();
      throw new AcpRuntimeError(
        "ACP_SESSION_INIT_FAILED",
        `Failed to initialize remote ACP session: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err instanceof Error ? err : undefined },
      );
    }
  }

  async *runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || !entry.client.connected) {
      throw new AcpRuntimeError(
        "ACP_TURN_FAILED",
        `No live codely-acp-ws session for key: ${input.handle.sessionKey}`,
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

    entry.onUpdate = (params) => {
      const event = extractUpdateEvent(params);
      if (event) {
        push(event);
      }
    };

    let promptSettled = false;
    const promptPromise = entry.client
      .request("session/prompt", {
        sessionId: entry.sessionId,
        prompt: [{ type: "text", text: input.text }],
      })
      .then((r) => {
        const result = r as Record<string, unknown> | undefined;
        push({ type: "done", stopReason: (result?.stopReason as string) ?? undefined });
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        push({ type: "error", message: msg });
      })
      .finally(() => {
        promptSettled = true;
        const r = wakeResolve;
        wakeResolve = null;
        r?.();
      });

    const onAbort = () => {
      try {
        entry.client.notify("session/cancel", { sessionId: entry.sessionId });
      } catch (err: unknown) {
        this.logger?.warn?.(`codely-acp-ws: cancel notify failed: ${String(err)}`);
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
    return CAPABILITIES;
  }

  async getStatus(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || !entry.client.connected) {
      return { summary: "no active codely-acp-ws session" };
    }
    return {
      summary: `active (sessionId=${entry.sessionId}, endpoint=${entry.endpointId})`,
      backendSessionId: entry.sessionId,
    };
  }

  async cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry || !entry.client.connected) {
      return;
    }
    try {
      entry.client.notify("session/cancel", { sessionId: entry.sessionId });
    } catch (err: unknown) {
      this.logger?.warn?.(`codely-acp-ws: cancel error: ${String(err)}`);
    }
  }

  async close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void> {
    const entry = this.sessions.get(input.handle.sessionKey);
    if (!entry) {
      return;
    }
    this.sessions.delete(input.handle.sessionKey);
    entry.client.close();
  }

  async closeAll(): Promise<void> {
    for (const [key, entry] of this.sessions) {
      entry.client.close();
      this.sessions.delete(key);
    }
  }

  async doctor(): Promise<AcpRuntimeDoctorReport> {
    const endpoints = this.endpointStore.list();
    if (endpoints.length === 0) {
      return {
        ok: false,
        code: "ACP_BACKEND_UNAVAILABLE",
        message: "No remote ACP endpoints registered. Use acp.endpoints.patch to add endpoints.",
      };
    }
    return {
      ok: true,
      message: `codely-acp-ws backend ready with ${endpoints.length} endpoint(s)`,
      details: endpoints.map((ep) => `${ep.endpointId}: ${ep.baseUrl} (${ep.label ?? "no label"})`),
    };
  }

  private makeHandle(sessionKey: string, entry: SessionState): AcpRuntimeHandle {
    return {
      sessionKey,
      backend: BACKEND_ID,
      runtimeSessionName: entry.sessionId,
      cwd: entry.cwd,
      backendSessionId: entry.sessionId,
    };
  }
}

let activeRuntime: CodelyAcpWsRuntime | null = null;

export function startBuiltinCodelyAcpWsBackend(params: {
  cfg: ReturnType<typeof loadConfig>;
  log: { info: (msg: string) => void; warn: (msg: string) => void };
  endpointStore: AcpEndpointStore;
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

  const runtime = new CodelyAcpWsRuntime({
    endpointStore: params.endpointStore,
    logger: {
      info: (msg: string) => params.log.info(msg),
      warn: (msg: string) => params.log.warn(msg),
    },
  });
  activeRuntime = runtime;

  registerAcpRuntimeBackend({
    id: BACKEND_ID,
    runtime,
    healthy: () => runtime.isHealthy(),
  });

  params.log.info(
    `codely-acp-ws builtin backend registered (${params.endpointStore.list().length} endpoint(s))`,
  );
}

export function stopBuiltinCodelyAcpWsBackend(): void {
  if (activeRuntime) {
    void activeRuntime.closeAll();
    unregisterAcpRuntimeBackend(BACKEND_ID);
    activeRuntime = null;
  }
}
