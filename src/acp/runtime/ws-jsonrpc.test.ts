import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer, WebSocket as WsWebSocket } from "ws";
import { WsJsonRpcClient } from "./ws-jsonrpc.js";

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

describe("WsJsonRpcClient", () => {
  let wss: WebSocketServer;
  let port: number;
  let serverSockets: WsWebSocket[];

  beforeAll(async () => {
    port = await findFreePort();
    serverSockets = [];
    wss = new WebSocketServer({ port });
    wss.on("connection", (ws) => {
      serverSockets.push(ws);
    });
  });

  afterEach(() => {
    for (const ws of serverSockets) {
      ws.close();
    }
    serverSockets = [];
  });

  afterAll(() => {
    wss.close();
  });

  it("connects and sends a request, receives response", async () => {
    wss.once("connection", (ws) => {
      ws.on("message", (data) => {
        if (!Buffer.isBuffer(data)) {
          return;
        }
        const msg = JSON.parse(data.toString("utf8"));
        if (msg.method === "test.echo") {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.params } }));
        }
      });
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    await client.connect();
    const result = await client.request<{ echo: unknown }>("test.echo", { hello: "world" });
    expect(result.echo).toEqual({ hello: "world" });
    client.close();
  });

  it("handles JSON-RPC error responses", async () => {
    wss.once("connection", (ws) => {
      ws.on("message", (data) => {
        if (!Buffer.isBuffer(data)) {
          return;
        }
        const msg = JSON.parse(data.toString("utf8"));
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            error: { code: -32600, message: "Invalid request" },
          }),
        );
      });
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    await client.connect();
    await expect(client.request("bad.method")).rejects.toThrow("Invalid request");
    client.close();
  });

  it("receives server-initiated notifications", async () => {
    const received: unknown[] = [];

    wss.once("connection", (ws) => {
      setTimeout(() => {
        ws.send(
          JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: { data: "test-notification" },
          }),
        );
      }, 50);
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    client.on("session/update", (params) => {
      received.push(params);
    });

    await client.connect();
    await new Promise((r) => setTimeout(r, 150));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ data: "test-notification" });
    client.close();
  });

  it("sends notifications without expecting response", async () => {
    const received: unknown[] = [];

    wss.once("connection", (ws) => {
      ws.on("message", (data) => {
        if (!Buffer.isBuffer(data)) {
          return;
        }
        const msg = JSON.parse(data.toString("utf8"));
        received.push(msg);
      });
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    await client.connect();
    client.notify("session/cancel", { sessionId: "s1" });
    await new Promise((r) => setTimeout(r, 100));

    expect(received).toHaveLength(1);
    const msg = received[0] as Record<string, unknown>;
    expect(msg.jsonrpc).toBe("2.0");
    expect(msg.method).toBe("session/cancel");
    expect(msg.id).toBeUndefined();
    client.close();
  });

  it("times out on unresponsive request", async () => {
    // Server doesn't respond
    const client = new WsJsonRpcClient({
      url: `ws://127.0.0.1:${port}`,
      timeoutMs: 200,
    });
    await client.connect();
    await expect(client.request("slow.method")).rejects.toThrow("timeout");
    client.close();
  });

  it("rejects pending requests on close", async () => {
    wss.once("connection", () => {
      // don't respond
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    await client.connect();
    const promise = client.request("never.respond");
    client.close();
    await expect(promise).rejects.toThrow("closed");
  });

  it("unsubscribes notification handlers", async () => {
    const received: unknown[] = [];

    wss.once("connection", (ws) => {
      setTimeout(() => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "test.event", params: { n: 1 } }));
      }, 30);
      setTimeout(() => {
        ws.send(JSON.stringify({ jsonrpc: "2.0", method: "test.event", params: { n: 2 } }));
      }, 100);
    });

    const client = new WsJsonRpcClient({ url: `ws://127.0.0.1:${port}` });
    const unsub = client.on("test.event", (params) => {
      received.push(params);
    });

    await client.connect();
    await new Promise((r) => setTimeout(r, 60));
    unsub(); // unsubscribe before second event
    await new Promise((r) => setTimeout(r, 100));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ n: 1 });
    client.close();
  });
});
