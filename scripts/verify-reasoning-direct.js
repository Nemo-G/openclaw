#!/usr/bin/env node
/**
 * Verify whether codely CLI produces reasoning_content in stream-json output.
 *
 * Usage: node scripts/verify-reasoning-direct.js [message]
 */
const { spawn } = require("child_process");

const TEST_MESSAGE = process.argv[2] || "what is 2+2? think step by step";

console.log(`=== Direct codely stream-json output ===`);
console.log(`message: "${TEST_MESSAGE}"\n`);

const child = spawn(
  "codely",
  ["-p", TEST_MESSAGE, "--continue", "-y", "--output-format", "stream-json"],
  {
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env },
  },
);

let hasReasoning = false;
let hasContent = false;
let reasoningChars = 0;
let contentChars = 0;
let lineBuf = "";

child.stdout.on("data", (chunk) => {
  lineBuf += chunk.toString("utf-8");
  const lines = lineBuf.split("\n");
  lineBuf = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    try {
      const obj = JSON.parse(trimmed);
      if (obj.type === "message" && obj.role === "assistant" && obj.delta === true) {
        if (obj.reasoning_content) {
          hasReasoning = true;
          reasoningChars += obj.reasoning_content.length;
          process.stdout.write(
            `  [reasoning_content] "${obj.reasoning_content.substring(0, 80)}"\n`,
          );
        }
        if (obj.content) {
          hasContent = true;
          contentChars += obj.content.length;
          process.stdout.write(`  [content] "${obj.content.substring(0, 80)}"\n`);
        }
      } else if (obj.type === "result") {
        console.log(`  [result] cost=${JSON.stringify(obj.cost_usd)}, model=${obj.model}`);
      } else if (obj.type === "tool_use" || obj.type === "tool_result") {
        console.log(`  [${obj.type}] tool=${obj.tool_name || obj.tool_id}`);
      } else if (obj.type === "init") {
        console.log(`  [init] session=${obj.session_id}, model=${obj.model}`);
      } else {
        console.log(`  [${obj.type}] ${JSON.stringify(obj).substring(0, 120)}`);
      }
    } catch {
      if (!trimmed.startsWith("[ERROR]")) {
        console.log(`  [raw] ${trimmed.substring(0, 100)}`);
      }
    }
  }
});

child.stderr.on("data", (chunk) => {
  const text = chunk.toString("utf-8").trim();
  if (text && !text.includes("[ERROR]") && !text.includes("IDE companion")) {
    console.log(`  [stderr] ${text.substring(0, 120)}`);
  }
});

child.on("close", (code) => {
  console.log(`\n=== Result ===`);
  console.log(`codely exit code: ${code}`);
  console.log(`has reasoning_content: ${hasReasoning} (${reasoningChars} chars)`);
  console.log(`has content: ${hasContent} (${contentChars} chars)`);
  process.exit(code ?? 0);
});
