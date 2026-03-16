import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { AcpEndpointStore } from "./acp-endpoints/store.js";

// Dynamic import to avoid hoisting issues
const { startBuiltinCodelyAcpWsBackend, stopBuiltinCodelyAcpWsBackend } =
  await import("./server-startup-codely-acp-ws.js");
const { getAcpRuntimeBackend } = await import("../acp/runtime/registry.js");

function findFreePort(): Promise<number> {
  return new Promise((resolve) => {
    const net = require("node:net");
    const srv = net.createServer();
    srv.listen(0, () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

describe("CodelyAcpWsRuntime", () => {
  let wss: WebSocketServer;
  let port: number;
  let tmpDir: string;
  let store: AcpEndpointStore;

  beforeAll(async () => {
    port = await findFreePort();
    wss = new WebSocketServer({ port });
  });

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codely-acp-ws-test-"));
    store = new AcpEndpointStore(path.join(tmpDir, "endpoints.json"));
    await store.init();
  });

  afterEach(() => {
    stopBuiltinCodelyAcpWsBackend();
    wss.clients.forEach((ws) => ws.close());
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  afterAll(() => {
    wss.close();
  });

  function setupMockAcpServer() {
    wss.on("connection", (ws) => {
      ws.on("message", (data) => {
        if (!Buffer.isBuffer(data)) {
          return;
        }
        const msg = JSON.parse(data.toString("utf8"));
        if (typeof msg.id !== "number") {
          return;
        } // notification, ignore

        switch (msg.method) {
          case "initialize":
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  protocolVersion: 1,
                  serverInfo: { name: "mock-codely" },
                  authMethods: [{ id: "codely-oauth", name: "Codely OAuth" }],
                },
              }),
            );
            break;
          case "authenticate":
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {},
              }),
            );
            break;
          case "session/new":
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { sessionId: "mock-session-123" },
              }),
            );
            break;
          case "session/prompt": {
            // Simulate streaming: emit text chunks then done
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "Hello " },
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  update: {
                    sessionUpdate: "tool_call",
                    title: "read_file",
                  },
                },
              }),
            );
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                method: "session/update",
                params: {
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: "World!" },
                  },
                },
              }),
            );
            // Respond to the prompt request
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: { stopReason: "end_turn" },
              }),
            );
            break;
          }
          default:
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                error: { code: -32601, message: `Unknown method: ${msg.method}` },
              }),
            );
        }
      });
    });
  }

  it("registers backend and runs a turn end-to-end", async () => {
    setupMockAcpServer();

    store.patch({ endpointId: "test-ep", baseUrl: `http://127.0.0.1:${port}` });

    startBuiltinCodelyAcpWsBackend({
      cfg: { acp: { enabled: true, backend: "codely-acp-ws" } } as ReturnType<
        typeof import("../config/config.js").loadConfig
      >,
      log: { info: () => {}, warn: () => {} },
      endpointStore: store,
    });

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    expect(backend).toBeTruthy();
    const runtime = backend!.runtime;

    // Ensure session
    const handle = await runtime.ensureSession({
      sessionKey: "agent:main:codely:test-ep",
      agent: "main",
      mode: "persistent",
      runtimeOptions: { remoteEndpointId: "test-ep" },
    });

    expect(handle.sessionKey).toBe("agent:main:codely:test-ep");
    expect(handle.backend).toBe("codely-acp-ws");
    expect(handle.runtimeSessionName).toBe("mock-session-123");

    // Run turn
    const events: Array<{ type: string; text?: string; stream?: string }> = [];
    for await (const event of runtime.runTurn({
      handle,
      text: "test prompt",
      mode: "prompt",
      requestId: "r1",
    })) {
      events.push(event as { type: string; text?: string; stream?: string });
    }

    expect(events).toEqual([
      { type: "text_delta", text: "Hello ", stream: "output" },
      { type: "tool_call", text: "read_file" },
      { type: "text_delta", text: "World!", stream: "output" },
      { type: "done", stopReason: "end_turn" },
    ]);
  });

  it("registers the ws backend even when another default ACP backend is selected", async () => {
    store.patch({ endpointId: "test-ep", baseUrl: `http://127.0.0.1:${port}` });

    startBuiltinCodelyAcpWsBackend({
      cfg: { acp: { enabled: true, backend: "codely-cli" } } as ReturnType<
        typeof import("../config/config.js").loadConfig
      >,
      log: { info: () => {}, warn: () => {} },
      endpointStore: store,
    });

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    expect(backend).toBeTruthy();
    expect(backend?.id).toBe("codely-acp-ws");
  });

  it("rejects ensureSession when remoteEndpointId is missing", async () => {
    store.patch({ endpointId: "test-ep", baseUrl: `http://127.0.0.1:${port}` });

    startBuiltinCodelyAcpWsBackend({
      cfg: { acp: { enabled: true, backend: "codely-acp-ws" } } as ReturnType<
        typeof import("../config/config.js").loadConfig
      >,
      log: { info: () => {}, warn: () => {} },
      endpointStore: store,
    });

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    const runtime = backend!.runtime;

    await expect(
      runtime.ensureSession({
        sessionKey: "test-key",
        agent: "main",
        mode: "persistent",
      }),
    ).rejects.toThrow("remoteEndpointId");
  });

  it("rejects ensureSession when endpoint not found", async () => {
    startBuiltinCodelyAcpWsBackend({
      cfg: { acp: { enabled: true, backend: "codely-acp-ws" } } as ReturnType<
        typeof import("../config/config.js").loadConfig
      >,
      log: { info: () => {}, warn: () => {} },
      endpointStore: store,
    });

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    const runtime = backend!.runtime;

    await expect(
      runtime.ensureSession({
        sessionKey: "test-key",
        agent: "main",
        mode: "persistent",
        runtimeOptions: { remoteEndpointId: "nonexistent" },
      }),
    ).rejects.toThrow("Endpoint not found");
  });

  it("doctor reports available endpoints", async () => {
    store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939", label: "Worker 1" });

    startBuiltinCodelyAcpWsBackend({
      cfg: { acp: { enabled: true, backend: "codely-acp-ws" } } as ReturnType<
        typeof import("../config/config.js").loadConfig
      >,
      log: { info: () => {}, warn: () => {} },
      endpointStore: store,
    });

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    const report = await backend!.runtime.doctor!();
    expect(report.ok).toBe(true);
    expect(report.message).toContain("1 endpoint");
    expect(report.details?.[0]).toContain("Worker 1");
  });
});
