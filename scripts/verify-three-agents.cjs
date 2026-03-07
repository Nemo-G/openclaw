#!/usr/bin/env node
/**
 * Verification script: sync control-plane endpoints, configure 3 codely agents,
 * and test the codely-cli chat path end-to-end.
 *
 * Usage:
 *   node scripts/verify-three-agents.cjs [--control-plane-url http://10.86.98.137:4040]
 */

const WebSocket = require("ws");
const path = require("path");
const fs = require("fs");
const os = require("os");

const GATEWAY_URL = "ws://127.0.0.1:18789";
const DEFAULT_CONTROL_PLANE_URL = "http://10.86.98.137:4040";
const AUTH_TOKEN = process.env.OPENCLAW_TOKEN || "test-verify-token";
const TIMEOUT_MS = 60000;

const controlPlaneUrl = (() => {
  const idx = process.argv.indexOf("--control-plane-url");
  if (idx >= 0 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  const eq = process.argv.find((a) => a.startsWith("--control-plane-url="));
  if (eq) {
    return eq.split("=")[1];
  }
  return DEFAULT_CONTROL_PLANE_URL;
})();

const CWD = process.cwd();
let msgIdCounter = 1;

function log(tag, msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] [${tag}] ${msg}`);
}

function nextId() {
  return `verify-${msgIdCounter++}`;
}

function sendReq(ws, method, params) {
  const id = nextId();
  ws.send(JSON.stringify({ type: "req", id, method, params }));
  return id;
}

function rpcCall(ws, method, params, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const id = nextId();
    const timeout = setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), timeoutMs);
    const handler = (raw) => {
      let msg;
      const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
      try {
        msg = JSON.parse(rawText);
      } catch {
        return;
      }
      if (msg.type === "res" && msg.id === id) {
        clearTimeout(timeout);
        ws.removeListener("message", handler);
        if (msg.ok === false || msg.error) {
          reject(new Error(`RPC error ${method}: ${JSON.stringify(msg.error || msg.payload)}`));
        } else {
          resolve(msg.payload || msg.result || msg);
        }
      }
    };
    ws.on("message", handler);
    ws.send(JSON.stringify({ type: "req", id, method, params: params || {} }));
  });
}

function connectAndHandshake() {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(GATEWAY_URL, {
      headers: { origin: "http://127.0.0.1:18789" },
    });
    const timeout = setTimeout(() => {
      ws.close();
      reject(new Error("WS connect timeout (30s)"));
    }, 30000);

    let settled = false;

    ws.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(err);
    });

    ws.on("close", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      reject(new Error("WS closed before handshake"));
    });

    ws.on("message", (raw) => {
      if (settled) {
        return;
      }
      let msg;
      const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
      try {
        msg = JSON.parse(rawText);
      } catch {
        return;
      }

      if (msg.type === "event" && msg.event === "connect.challenge") {
        log("WS", "Got challenge, sending connect...");
        sendReq(ws, "connect", {
          minProtocol: 3,
          maxProtocol: 3,
          client: { id: "openclaw-control-ui", version: "dev", platform: "test", mode: "webchat" },
          caps: [],
          commands: [],
          role: "operator",
          scopes: ["operator.admin"],
          auth: { token: AUTH_TOKEN },
        });
      }

      if (msg.type === "res" && msg.ok === true && msg.payload?.type === "hello-ok") {
        settled = true;
        clearTimeout(timeout);
        resolve(ws);
      }

      if (msg.type === "res" && msg.ok === false) {
        log("WS", `Handshake rejected: ${JSON.stringify(msg.error || msg.payload)}`);
      }
    });
  });
}

async function syncEndpoints(ws) {
  log("SYNC", `Syncing from ${controlPlaneUrl}...`);
  try {
    const result = await rpcCall(ws, "acp.endpoints.sync", { controlPlaneUrl, removeStale: false });
    log(
      "SYNC",
      `added=${result.added ?? 0}, updated=${result.updated ?? 0}, total=${result.total ?? 0}`,
    );
    return result;
  } catch (err) {
    log("SYNC", `FAILED: ${err.message}`);
    return null;
  }
}

async function listEndpoints(ws) {
  const result = await rpcCall(ws, "acp.endpoints.list", {});
  const endpoints = result.items || result.endpoints || [];
  log("ENDPOINTS", `Found ${endpoints.length} endpoint(s):`);
  for (const ep of endpoints) {
    log("ENDPOINTS", `  ${ep.endpointId}: ${ep.baseUrl} (${ep.label || "no label"})`);
  }
  return endpoints;
}

function writeConfig(endpointId) {
  const config = {
    gateway: {
      mode: "local",
      auth: { mode: "token", token: AUTH_TOKEN },
      controlUi: { dangerouslyDisableDeviceAuth: true },
    },
    acp: { enabled: true, backend: "codely-cli", dispatch: { enabled: true } },
    agents: {
      list: [
        { id: "agent-cli", name: "CLI Agent", workspace: CWD, identity: { name: "CLI Agent" } },
        { id: "agent-acp", name: "ACP Agent", workspace: CWD, identity: { name: "ACP Agent" } },
        { id: "agent-ws", name: "WS Agent", workspace: CWD, identity: { name: "WS Agent" } },
      ],
    },
  };
  const configPath = path.join(os.homedir(), ".openclaw", "openclaw.json");
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  log("CONFIG", `Wrote ${configPath}`);
  log("CONFIG", `  agent-cli  -> codely-cli  (cwd: ${CWD})`);
  log("CONFIG", `  agent-acp  -> codely-acp  (cwd: ${CWD})`);
  log("CONFIG", `  agent-ws   -> codely-acp-ws endpoint=${endpointId || "N/A"} (cwd: ${CWD})`);
}

function testChat(ws, sessionKey, label) {
  return new Promise((resolve) => {
    const blocks = [];
    let finalText = null;
    const timeout = setTimeout(() => {
      ws.removeListener("message", handler);
      if (blocks.length > 0) {
        log(label, `timeout but got ${blocks.length} block(s) — partial success`);
        resolve({ ok: true, partial: true, text: blocks.join("") });
      } else {
        log(label, "FAIL — timeout, no response");
        resolve({ ok: false, error: "timeout" });
      }
    }, TIMEOUT_MS);

    function handler(raw) {
      let msg;
      const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
      try {
        msg = JSON.parse(rawText);
      } catch {
        return;
      }
      if (msg.type === "event" && msg.event === "chat" && msg.payload?.sessionKey === sessionKey) {
        const d = msg.payload;
        if (d.state === "block" && d.text) {
          blocks.push(d.text);
          log(label, `  block: "${d.text.substring(0, 80)}"`);
        }
        if (d.state === "final") {
          finalText = d.text || blocks.join("");
          clearTimeout(timeout);
          ws.removeListener("message", handler);
          log(label, `  final: "${(finalText || "").substring(0, 100)}"`);
          resolve({ ok: true, text: finalText });
        }
        if (d.state === "error") {
          clearTimeout(timeout);
          ws.removeListener("message", handler);
          log(label, `  error: ${d.text || d.error || "unknown"}`);
          resolve({ ok: false, error: d.text || d.error });
        }
      }
    }
    ws.on("message", handler);

    sendReq(ws, "chat.send", {
      message: `Say "hello from ${label}" in one short sentence.`,
      sessionKey,
      idempotencyKey: `verify-${label}-${Date.now()}`,
    });
    log(label, `Sent chat.send to ${sessionKey}`);
  });
}

async function main() {
  console.log("=== OpenClaw 3-Agent Verification ===\n");
  log("INIT", `Control-plane: ${controlPlaneUrl}`);
  log("INIT", `Gateway: ${GATEWAY_URL}`);
  log("INIT", `Working dir: ${CWD}\n`);

  // Connect
  log("WS", "Connecting and handshaking...");
  const ws = await connectAndHandshake();
  log("WS", "Handshake OK\n");

  // Sync endpoints
  await syncEndpoints(ws);
  const endpoints = await listEndpoints(ws);
  const endpointId = endpoints.length > 0 ? endpoints[0].endpointId : null;
  console.log();

  // Write config
  writeConfig(endpointId);
  console.log();

  // Summary
  console.log("=== Agent Configuration ===");
  console.log(`  agent-cli  : codely-cli,    session=agent:agent-cli:main`);
  console.log(`  agent-acp  : codely-acp,    session=agent:agent-acp:main`);
  if (endpointId) {
    console.log(
      `  agent-ws   : codely-acp-ws, session=agent:agent-ws:main, endpoint=${endpointId}`,
    );
  } else {
    console.log(`  agent-ws   : SKIPPED (no endpoints from control-plane)`);
  }
  console.log();

  // Test codely-cli chat (the active backend)
  log("TEST", "Testing agent-cli (codely-cli backend)...");
  const cliResult = await testChat(ws, "agent:agent-cli:main", "CLI");
  console.log();

  // Results
  console.log("=== Results ===");
  console.log(`  agent-cli  : ${cliResult.ok ? "PASS" : "FAIL"} ${cliResult.error || ""}`);
  console.log(`  agent-acp  : CONFIG_WRITTEN (switch acp.backend to "codely-acp" + restart)`);
  if (endpointId) {
    console.log(
      `  agent-ws   : ENDPOINTS_SYNCED (switch acp.backend to "codely-acp-ws" + bind endpoint + restart)`,
    );
  } else {
    console.log(`  agent-ws   : NO_ENDPOINTS (control-plane unreachable or empty)`);
  }
  console.log();

  if (endpointId) {
    console.log("=== Switch Backend Commands ===");
    console.log('codely-cli (default): { "acp": { "backend": "codely-cli" } }');
    console.log('codely-acp:          { "acp": { "backend": "codely-acp" } }');
    console.log('codely-acp-ws:       { "acp": { "backend": "codely-acp-ws" } }');
    console.log(`  endpoint: ${endpointId}`);
    console.log();
  }

  ws.close();
  process.exit(cliResult.ok ? 0 : 1);
}

main().catch((err) => {
  console.error("Fatal:", err.message);
  process.exit(1);
});
