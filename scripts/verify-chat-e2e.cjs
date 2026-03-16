#!/usr/bin/env node
/**
 * End-to-end verification: codely-cli backend is wired into the OpenClaw
 * gateway chat pipeline and produces a response via WebSocket.
 *
 * Connects to the gateway, sends a chat.send, waits for block/final events.
 * Exits 0 on success, 1 on failure/timeout.
 *
 * Supports both auth modes:
 *   - auth=none: browser-like connect without token (default)
 *   - auth=token: pass token via --token flag or TOKEN env var
 *     (requires gateway.controlUi.dangerouslyDisableDeviceAuth=true)
 *
 * Usage:
 *   node scripts/verify-chat-e2e.cjs [options]
 *
 * Options (positional):
 *   $1  message       (default: "say hello in one word")
 *   $2  gateway-url   (default: ws://127.0.0.1:18789)
 *   $3  token         (default: none; set to enable token auth)
 *
 * Environment:
 *   GATEWAY_URL   override gateway url
 *   TOKEN         override auth token
 *
 * Key learnings from debugging the handshake protocol:
 *   - Frame format: { type: "req", id, method, params } (NOT jsonrpc)
 *   - client must be an object: { id, version, platform, mode }
 *   - client.id must be a known constant (e.g. "openclaw-control-ui")
 *   - role must be "operator" or "node"
 *   - connect response: { type: "res", ok: true, payload: { type: "hello-ok" } }
 *   - chat.send params: { message, sessionKey, idempotencyKey } (NOT "text")
 *   - chat events: { type: "event", event: "chat", payload: { state: "block"|"final"|"error" } }
 *   - origin header required for localhost connections
 *   - auth=none: browser gets device identity via SubtleCrypto (secure context);
 *     Node.js scripts need token mode + dangerouslyDisableDeviceAuth to skip it
 */
const WebSocket = require("ws");

const TEST_MESSAGE = process.argv[2] || "say hello in one word";
const GW_URL = process.env.GATEWAY_URL || process.argv[3] || "ws://127.0.0.1:18789";
const TOKEN = process.env.TOKEN || process.argv[4] || "";
const TIMEOUT_MS = 90000;

let msgIdCounter = 1;
function nextId() {
  return `verify-${msgIdCounter++}`;
}

function sendReq(ws, method, params) {
  const id = nextId();
  ws.send(JSON.stringify({ type: "req", id, method, params }));
  return id;
}

async function run() {
  console.log(`[verify] gateway:  ${GW_URL}`);
  console.log(`[verify] message:  "${TEST_MESSAGE}"`);
  console.log(`[verify] auth:     ${TOKEN ? "token" : "none (no token)"}`);
  console.log(`[verify] connecting ...`);

  const ws = new WebSocket(GW_URL, { headers: { origin: "http://127.0.0.1:18789" } });

  const timer = setTimeout(() => {
    console.error("[verify] TIMEOUT — no response within 90s");
    ws.close();
    process.exit(1);
  }, TIMEOUT_MS);

  let chatSendId = null;
  const blockTexts = [];

  ws.on("open", () => {
    console.log("[verify] ws connected");
  });

  ws.on("message", (raw) => {
    let parsed;
    const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return;
    }

    if (parsed.type === "event" && (parsed.event === "tick" || parsed.event === "health")) {
      return;
    }

    // Step 1: respond to connect challenge
    if (parsed.type === "event" && parsed.event === "connect.challenge") {
      console.log("[verify] got challenge, sending connect ...");
      const connectParams = {
        minProtocol: 3,
        maxProtocol: 3,
        client: {
          id: "openclaw-control-ui",
          version: "dev",
          platform: "test",
          mode: "webchat",
        },
        caps: [],
        commands: [],
        role: "operator",
        scopes: ["operator.admin"],
      };
      if (TOKEN) {
        connectParams.auth = { token: TOKEN };
      }
      sendReq(ws, "connect", connectParams);
      return;
    }

    // Step 2: on hello-ok, send chat message
    if (parsed.type === "res" && parsed.ok === true && parsed.payload?.type === "hello-ok") {
      console.log("[verify] connected to gateway. Sending chat.send ...");
      chatSendId = sendReq(ws, "chat.send", {
        message: TEST_MESSAGE,
        sessionKey: "agent:main:main",
        idempotencyKey: `verify-${Date.now()}`,
      });
      return;
    }

    // Step 3: handle chat events
    if (parsed.type === "event" && parsed.event === "chat") {
      const state = parsed.payload?.state;
      const text = parsed.payload?.text || parsed.payload?.message?.content?.[0]?.text || "";
      if (state === "block" && text.trim()) {
        blockTexts.push(text.trim());
        console.log(`[verify] block: "${text.substring(0, 100)}"`);
      } else if (state === "final") {
        if (text.trim()) {
          blockTexts.push(text.trim());
        }
        console.log("[verify] final received");
        clearTimeout(timer);
        setTimeout(() => {
          console.log("[verify] SUCCESS — codely-cli chat pipeline works!");
          console.log("[verify] response:", blockTexts.join(" "));
          ws.close();
          process.exit(0);
        }, 1000);
      } else if (state === "error") {
        console.error(`[verify] FAIL — chat error: ${parsed.payload?.errorMessage || "unknown"}`);
        clearTimeout(timer);
        ws.close();
        process.exit(1);
      }
      return;
    }

    // Step 4: handle chat.send RPC response
    if (parsed.type === "res" && parsed.id === chatSendId) {
      if (parsed.error || !parsed.ok) {
        console.error("[verify] FAIL — chat.send error:", JSON.stringify(parsed.error || parsed));
        clearTimeout(timer);
        ws.close();
        process.exit(1);
      }
      console.log("[verify] chat.send accepted:", parsed.payload?.status);
    }

    // Catch connect rejections
    if (parsed.type === "res" && !parsed.ok && parsed.error) {
      const msg = parsed.error.message || JSON.stringify(parsed.error);
      if (
        msg.includes("device identity") ||
        msg.includes("unauthorized") ||
        msg.includes("rate_limit")
      ) {
        console.error(`[verify] FAIL — connect rejected: ${msg}`);
        console.error("[verify] Hint: for auth=none, the script cannot create device identity.");
        console.error(
          "[verify]       Use token mode: node scripts/verify-chat-e2e.cjs <msg> <url> <token>",
        );
        console.error("[verify]       Or restart gateway to clear rate limits.");
        clearTimeout(timer);
        ws.close();
        process.exit(1);
      }
    }
  });

  ws.on("error", (err) => {
    console.error("[verify] ws error:", err.message);
    clearTimeout(timer);
    process.exit(1);
  });

  ws.on("close", (code, reason) => {
    const reasonStr = reason?.toString() || "";
    if (
      code === 1008 ||
      reasonStr.includes("unauthorized") ||
      reasonStr.includes("device identity")
    ) {
      console.error(`[verify] FAIL — connection closed: code=${code} reason=${reasonStr}`);
      if (reasonStr.includes("rate_limit") || reasonStr.includes("too many")) {
        console.error("[verify] Hint: restart the gateway to clear rate limits.");
      } else if (reasonStr.includes("device identity")) {
        console.error("[verify] Hint: use token auth mode for script verification.");
        console.error("[verify]       node scripts/verify-chat-e2e.cjs <msg> <url> <token>");
      }
      clearTimeout(timer);
      process.exit(1);
    }
  });
}

run().catch((err) => {
  console.error("[verify] fatal:", err);
  process.exit(1);
});
