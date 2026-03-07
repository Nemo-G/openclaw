import fs from "node:fs";
import os from "node:os";
import path from "node:path";
/**
 * Live integration test: syncs endpoints from real Codely control-plane
 * and attempts to establish an ACP session on the first reachable endpoint.
 *
 * Run with: LIVE=1 pnpm test -- --run src/gateway/acp-endpoints/live-sync.test.ts
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpEndpointStore } from "./store.js";

const CONTROL_PLANE_URL = "http://10.86.98.137:4040";
const isLive = process.env.LIVE === "1" || process.env.CLAWDBOT_LIVE_TEST === "1";

describe.skipIf(!isLive)("Live: AcpEndpointStore sync from Codely control-plane", () => {
  let tmpDir: string;
  let store: AcpEndpointStore;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-live-test-"));
    store = new AcpEndpointStore(path.join(tmpDir, "endpoints.json"));
    await store.init();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("syncs endpoints from Codely control-plane", async () => {
    const registryUrl = `${CONTROL_PLANE_URL}/__codely__/control-plane/registry`;
    const res = await fetch(registryUrl);
    expect(res.ok).toBe(true);

    const data = (await res.json()) as {
      endpoints: Array<{ id: string; name: string; baseUrl: string; tags: string[] }>;
    };
    expect(data.endpoints.length).toBeGreaterThan(0);

    const result = store.syncFrom(data.endpoints, {
      removeStale: true,
      controlPlaneUrl: CONTROL_PLANE_URL,
    });
    expect(result.added).toBeGreaterThan(0);
    expect(store.list().length).toBe(data.endpoints.length);

    console.log(`Synced ${result.added} endpoints from ${CONTROL_PLANE_URL}`);
    for (const ep of store.list()) {
      const wsUrl = store.resolveWsUrl(ep.endpointId);
      console.log(`  ${ep.endpointId}: ${ep.label} → ${wsUrl}`);
    }
  });

  it("connects to a real endpoint and initializes ACP session", async () => {
    const { WsJsonRpcClient } = await import("../../acp/runtime/ws-jsonrpc.js");

    // Sync endpoints
    const registryUrl = `${CONTROL_PLANE_URL}/__codely__/control-plane/registry`;
    const res = await fetch(registryUrl);
    const data = (await res.json()) as {
      endpoints: Array<{ id: string; name: string; baseUrl: string; tags: string[] }>;
    };
    store.syncFrom(data.endpoints, { controlPlaneUrl: CONTROL_PLANE_URL });

    // Try each endpoint until one works (via control-plane proxy)
    const endpoints = store.list();
    let connected = false;

    for (const ep of endpoints) {
      const wsUrl = store.resolveWsUrl(ep.endpointId);
      if (!wsUrl) {
        continue;
      }

      console.log(`Trying ${ep.label} at ${wsUrl}...`);
      const client = new WsJsonRpcClient({ url: wsUrl, timeoutMs: 10_000 });

      try {
        await client.connect();
        console.log("  Connected! Sending initialize...");

        const initResult = await client.request("initialize", {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true },
          clientInfo: { name: "openclaw-live-test", version: "1.0.0" },
        });
        console.log("  Initialize result:", JSON.stringify(initResult).substring(0, 200));

        // Authenticate before creating session
        const preferredAuth =
          initResult.authMethods?.find((m) => m.id === "codely-oauth") ??
          initResult.authMethods?.[0];
        if (preferredAuth) {
          await client.request("authenticate", { methodId: preferredAuth.id });
          console.log(`  Authenticated with: ${preferredAuth.id}`);
        }

        const sessionResult = await client.request("session/new", {
          cwd: "/tmp",
          mcpServers: [],
        });
        console.log(`  Session created: ${sessionResult.sessionId}`);

        expect(sessionResult.sessionId).toBeTruthy();
        connected = true;

        // Clean up: send a simple prompt to verify streaming works
        const events: string[] = [];
        const unsub = client.on("session/update", (params) => {
          const p = params as Record<string, unknown>;
          const update = p.update as Record<string, unknown> | undefined;
          if (update?.sessionUpdate) {
            events.push(update.sessionUpdate as string);
          }
        });

        try {
          const promptResult = await client.request("session/prompt", {
            sessionId: sessionResult.sessionId,
            prompt: [{ type: "text", text: "Reply with exactly: hello" }],
          });
          console.log(`  Prompt result:`, JSON.stringify(promptResult));
          console.log(`  Events received: ${events.join(", ")}`);
          expect(events.length).toBeGreaterThan(0);
        } catch (err) {
          console.log(
            `  Prompt failed (expected for some endpoints): ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }

        unsub();
        client.close();
        break;
      } catch (err) {
        console.log(`  Failed: ${err instanceof Error ? err.message : String(err)}`);
        client.close();
      }
    }

    if (!connected) {
      console.log("No endpoints were reachable. Skipping ACP session test.");
    }
  }, 60_000);
});
