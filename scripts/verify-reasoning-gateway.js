#!/usr/bin/env node
/**
 * Verify whether the OpenClaw gateway broadcasts reasoning content
 * in chat WebSocket events when using the codely-cli ACP backend.
 *
 * Requires a running gateway with token auth.
 *
 * Usage: node scripts/verify-reasoning-gateway.js [message] [token]
 *
 * Defaults:
 *   message: "what is 2+2? think step by step"
 *   token:   "test-verify-token"
 *   gateway: ws://127.0.0.1:18789
 */
const WebSocket = require("ws");

const GW_URL = process.env.GATEWAY_URL || "ws://127.0.0.1:18789";
const TEST_MESSAGE = process.argv[2] || "what is 2+2? think step by step";
const TOKEN = process.argv[3] || "test-verify-token";

console.log(`=== Gateway WebSocket reasoning check ===`);
console.log(`gateway: ${GW_URL}`);
console.log(`message: "${TEST_MESSAGE}"\n`);

const ws = new WebSocket(GW_URL, { headers: { origin: `http://127.0.0.1:18789` } });
let msgId = 1;
const send = (method, params) => {
  const id = `r-${msgId++}`;
  ws.send(JSON.stringify({ type: "req", id, method, params }));
  return id;
};

const timer = setTimeout(() => {
  console.error("TIMEOUT (90s)");
  ws.close();
  process.exit(1);
}, 90000);
let chatId = null;
let blockCount = 0;
let reasoningBlocks = 0;
let contentBlocks = 0;

ws.on("open", () => console.log("ws connected"));

ws.on("message", (raw) => {
  let p;
  const rawText = Buffer.isBuffer(raw) ? raw.toString("utf8") : JSON.stringify(raw);
  try {
    p = JSON.parse(rawText);
  } catch {
    return;
  }
  if (p.type === "event" && (p.event === "tick" || p.event === "health")) {
    return;
  }

  if (p.type === "event" && p.event === "connect.challenge") {
    console.log("got challenge, connecting ...");
    send("connect", {
      minProtocol: 3,
      maxProtocol: 3,
      client: { id: "openclaw-control-ui", version: "dev", platform: "test", mode: "webchat" },
      caps: [],
      commands: [],
      role: "operator",
      scopes: ["operator.admin"],
      auth: { token: TOKEN },
    });
    return;
  }

  if (p.type === "res" && p.ok && p.payload?.type === "hello-ok") {
    console.log("connected to gateway, sending chat.send ...");
    chatId = send("chat.send", {
      message: TEST_MESSAGE,
      sessionKey: "agent:main:main",
      idempotencyKey: `r-${Date.now()}`,
    });
    return;
  }

  if (p.type === "event" && p.event === "chat") {
    const d = p.payload || {};
    const keys = Object.keys(d).join(",");

    if (d.state === "block") {
      blockCount++;
      const hasText = Boolean(d.text?.trim());
      const hasReasoning = Boolean(d.reasoning?.trim());
      const hasThought = Boolean(d.thought?.trim());
      if (hasText) {
        contentBlocks++;
      }
      if (hasReasoning || hasThought) {
        reasoningBlocks++;
      }

      console.log(`  [block #${blockCount}] keys: ${keys}`);
      console.log(`    text: "${(d.text || "").substring(0, 80)}"`);
      if (hasReasoning) {
        console.log(`    reasoning: "${d.reasoning.substring(0, 80)}"`);
      }
      if (hasThought) {
        console.log(`    thought: "${d.thought.substring(0, 80)}"`);
      }
      for (const k of Object.keys(d)) {
        if (!["runId", "sessionKey", "seq", "state", "text", "reasoning", "thought"].includes(k)) {
          console.log(`    ${k}: ${JSON.stringify(d[k]).substring(0, 120)}`);
        }
      }
    } else if (d.state === "final") {
      console.log(`  [final] keys: ${keys}`);
      if (d.message) {
        const content = d.message.content;
        if (Array.isArray(content)) {
          for (const c of content) {
            console.log(`    content: type=${c.type}, text="${(c.text || "").substring(0, 80)}"`);
          }
        }
      }
      clearTimeout(timer);
      setTimeout(() => {
        console.log(`\n=== Result ===`);
        console.log(`total blocks: ${blockCount}`);
        console.log(`blocks with content (text): ${contentBlocks}`);
        console.log(`blocks with reasoning: ${reasoningBlocks}`);
        if (reasoningBlocks === 0 && blockCount > 0) {
          console.log(`ISSUE: gateway does NOT broadcast reasoning content in chat blocks`);
        } else if (reasoningBlocks > 0) {
          console.log(`OK: gateway broadcasts reasoning content`);
        }
        ws.close();
        process.exit(0);
      }, 1000);
    } else if (d.state === "error") {
      console.error(`  [error] ${d.errorMessage}`);
      clearTimeout(timer);
      ws.close();
      process.exit(1);
    }
    return;
  }

  if (p.type === "res" && p.id === chatId) {
    if (!p.ok) {
      console.error("chat.send error:", JSON.stringify(p.error));
      clearTimeout(timer);
      ws.close();
      process.exit(1);
    }
    console.log(`chat.send: ${p.payload?.status}`);
  }
});

ws.on("error", (e) => {
  console.error("ws error:", e.message);
  process.exit(1);
});
