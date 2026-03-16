import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const OPENCLAW_ROOT = path.resolve(import.meta.dirname, "..");

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("Could not resolve a free TCP port."));
        return;
      }
      server.close((error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(address.port);
      });
    });
    server.on("error", reject);
  });
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

type LogEntry = { ts: string; message: string };
const logEntries: LogEntry[] = [];

function logStep(message: string): void {
  const ts = new Date().toISOString();
  logEntries.push({ ts, message });
  process.stderr.write(`[run-review-task] ${ts} ${message}\n`);
}

async function waitForTargetReady(params: {
  callGateway: <T = Record<string, unknown>>(opts: Record<string, unknown>) => Promise<T>;
  url: string;
  token: string;
  targetId: string;
}): Promise<void> {
  const deadline = Date.now() + 90_000;
  let lastError = "unknown error";
  while (Date.now() < deadline) {
    try {
      await params.callGateway({
        url: params.url,
        token: params.token,
        method: "targets.probe",
        params: { targetId: params.targetId },
        mode: "cli",
        timeoutMs: 20_000,
      });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      logStep(`target probe not ready yet: ${lastError}`);
      await sleep(3_000);
    }
  }
  throw new Error(`Target ${params.targetId} did not become ready: ${lastError}`);
}

type TaskSnapshot = {
  id: string;
  title: string;
  status: string;
  nodes: Record<
    string,
    {
      nodeId: string;
      roleId: string;
      targetId: string;
      task: string;
      status: string;
      result?: string;
      lastError?: string;
      startedAt?: number;
      completedAt?: number;
    }
  >;
};

async function main(): Promise<void> {
  const configBackend = (process.env.OPENCLAW_ORCH_CONFIG_BACKEND ?? "codely-acp").trim();
  const targetBackendId = (process.env.OPENCLAW_ORCH_TARGET_BACKEND ?? configBackend).trim();
  const agentId = (process.env.OPENCLAW_ORCH_AGENT ?? "codely").trim();

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-review-task-"));
  const stateDir = path.join(tempRoot, "state");
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.mkdir(stateDir, { recursive: true });

  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_SKIP_CHANNELS = "1";
  process.env.OPENCLAW_SKIP_PROVIDERS = "1";

  const config = {
    acp: { enabled: true, backend: configBackend },
    plugins: { enabled: true },
    gateway: { bind: "loopback" },
  };
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  logStep(`temp state at ${stateDir}`);

  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"],
  });
  logStep("loading gateway modules");
  const { startGatewayServer } = jiti("../src/gateway/server.impl.ts");
  const { callGateway } = jiti("../src/gateway/call.ts");

  const port = await getFreePort();
  const token = `review-task-${randomUUID()}`;
  const url = `ws://127.0.0.1:${port}`;
  logStep(`starting gateway on ${url}`);
  const server = await startGatewayServer(port, {
    bind: "loopback",
    auth: { mode: "token", token, allowTailscale: false },
    controlUiEnabled: false,
  });

  const call = <T = Record<string, unknown>>(method: string, params: unknown): Promise<T> =>
    callGateway({ url, token, method, params, mode: "cli", timeoutMs: 30_000 });

  const pollLog: Array<{ ts: string; status: string; nodes: Record<string, string> }> = [];
  const startTime = Date.now();

  try {
    const targetId = `${agentId}-reviewer`;

    logStep(`creating target: ${targetId} (backend=${targetBackendId}, cwd=${OPENCLAW_ROOT})`);
    await call("targets.create", {
      targetId,
      backendId: targetBackendId,
      agentId,
      cwd: OPENCLAW_ROOT,
      concurrency: { maxActiveRuns: 2 },
    });

    logStep("waiting for target readiness");
    await waitForTargetReady({ callGateway, url, token, targetId });
    logStep("target ready");

    logStep("creating roles");
    await call("roles.create", {
      roleId: "scanner",
      title: "Change Scanner",
      preamble: [
        "You are a change scanner. Your job is to inspect the current git working tree",
        "and produce a concise summary of all uncommitted changes.",
        "Run `git status --short` and `git diff --stat` to understand the scope.",
        "Output a structured list of changed files grouped by category (new, modified).",
        "Be concise. Do NOT review the code itself, just list and categorize.",
      ].join(" "),
    });

    await call("roles.create", {
      roleId: "impl-reviewer",
      title: "Implementation Reviewer",
      preamble: [
        "You are a senior code reviewer. Review the NEW files in the",
        "`src/gateway/task-orchestration/` directory and `src/gateway/server-methods/targets.ts`,",
        "`src/gateway/server-methods/roles.ts`, `src/gateway/server-methods/tasks.ts`.",
        "Focus on: code correctness, error handling, type safety, edge cases,",
        "and adherence to the existing codebase patterns.",
        "Read the files using shell commands (cat/head) as needed.",
        "Give specific, actionable feedback. Be direct and concise.",
      ].join(" "),
    });

    await call("roles.create", {
      roleId: "integration-reviewer",
      title: "Integration Reviewer",
      preamble: [
        "You are a senior integration reviewer. Review the MODIFIED files that wire",
        "the new task orchestration feature into the existing gateway.",
        "Focus on: `src/gateway/server.impl.ts`, `src/gateway/server-methods-list.ts`,",
        "`src/gateway/server-broadcast.ts`, `src/gateway/method-scopes.ts`,",
        "`src/gateway/server-startup-codely-cli.ts`, `src/gateway/server-startup-codely-acp-ws.ts`,",
        "`extensions/codely-acp/index.ts`, `src/acp/control-plane/manager.core.ts`.",
        "Use `git diff <file>` to see the actual changes.",
        "Focus on: backward compatibility, correct wiring, no regressions, security.",
        "Give specific, actionable feedback. Be direct and concise.",
      ].join(" "),
    });

    await call("roles.create", {
      roleId: "verdict",
      title: "Final Verdict",
      preamble: [
        "You are the lead reviewer giving the final verdict.",
        "Look at the overall task-orchestration feature implementation.",
        "Check `src/gateway/task-orchestration/` for the core logic.",
        "Read `docs/gateway-task-orchestration-impl-plan.md` for the design plan.",
        "Verify the implementation matches the plan.",
        "Provide a brief PASS/FAIL verdict with key findings.",
      ].join(" "),
    });

    logStep("creating diamond DAG task: scan → {review-impl, review-integration} → verdict");
    const created = await call<{ task: { id: string } }>("tasks.create", {
      title: "Review unchecked-in task-orchestration implementation",
      nodes: [
        {
          nodeId: "scan",
          roleId: "scanner",
          targetId,
          task: [
            "Scan the git working tree for all uncommitted changes.",
            "Run `git status --short` and `git diff --stat`.",
            "List all new (untracked) files and all modified files.",
            "Group them by: core implementation, RPC handlers, integration/wiring, tests, docs.",
          ].join(" "),
        },
        {
          nodeId: "review-impl",
          roleId: "impl-reviewer",
          targetId,
          task: [
            "Review the core task orchestration implementation.",
            "Read and review these new files:",
            "- src/gateway/task-orchestration/types.ts",
            "- src/gateway/task-orchestration/targets-store.ts",
            "- src/gateway/task-orchestration/roles-store.ts",
            "- src/gateway/task-orchestration/tasks-store.ts",
            "- src/gateway/task-orchestration/scheduler.ts",
            "- src/gateway/server-methods/targets.ts",
            "- src/gateway/server-methods/roles.ts",
            "- src/gateway/server-methods/tasks.ts",
            "Evaluate: correctness, error handling, type safety, patterns.",
            "Provide your assessment with specific file:line references where applicable.",
          ].join("\n"),
        },
        {
          nodeId: "review-integration",
          roleId: "integration-reviewer",
          targetId,
          task: [
            "Review how the task orchestration feature is wired into the existing gateway.",
            "Use `git diff` to inspect changes in:",
            "- src/gateway/server.impl.ts",
            "- src/gateway/server-methods-list.ts",
            "- src/gateway/server-broadcast.ts",
            "- src/gateway/method-scopes.ts",
            "- src/gateway/server-startup-codely-cli.ts",
            "- src/gateway/server-startup-codely-acp-ws.ts",
            "- extensions/codely-acp/index.ts",
            "- src/acp/control-plane/manager.core.ts",
            "- src/acp/control-plane/manager.types.ts",
            "Evaluate: backward compatibility, correct wiring, no regressions.",
            "Provide your assessment with specific observations.",
          ].join("\n"),
        },
        {
          nodeId: "verdict",
          roleId: "verdict",
          targetId,
          task: [
            "Give the final review verdict for the task-orchestration feature.",
            "Read `docs/gateway-task-orchestration-impl-plan.md` to understand the design.",
            "Then examine the implementation in `src/gateway/task-orchestration/`.",
            "Check that all planned files exist and the implementation matches the design.",
            "Start your response with either PASS or FAIL.",
            "Then list 3-5 key findings (positive or negative).",
          ].join("\n"),
        },
      ],
      edges: [
        { from: "scan", to: "review-impl" },
        { from: "scan", to: "review-integration" },
        { from: "review-impl", to: "verdict" },
        { from: "review-integration", to: "verdict" },
      ],
    });

    const taskId = created.task.id;
    logStep(`task created: ${taskId}`);

    logStep("starting task execution");
    await call("tasks.run", { taskId });

    const deadline = Date.now() + 10 * 60_000;
    let latestTask: TaskSnapshot | null = null;

    while (Date.now() < deadline) {
      const current = await call<{ task: TaskSnapshot | null }>("tasks.get", { taskId });
      latestTask = current.task;
      if (!latestTask) {
        throw new Error(`Task disappeared: ${taskId}`);
      }

      const nodeStatuses = Object.fromEntries(
        Object.entries(latestTask.nodes).map(([nid, n]) => [nid, n.status]),
      );
      pollLog.push({
        ts: new Date().toISOString(),
        status: latestTask.status,
        nodes: nodeStatuses,
      });
      logStep(`poll: status=${latestTask.status} nodes=${JSON.stringify(nodeStatuses)}`);

      if (["done", "error", "blocked", "cancelled"].includes(latestTask.status)) {
        break;
      }
      await sleep(3_000);
    }

    if (!latestTask) {
      throw new Error("Task result not available after polling.");
    }

    const elapsedMs = Date.now() - startTime;
    logStep(`task finished: status=${latestTask.status}, elapsed=${elapsedMs}ms`);

    const mdContent = buildMarkdownReport({
      configBackend,
      targetBackendId,
      agentId,
      targetId,
      taskId: latestTask.id,
      taskTitle: latestTask.title,
      taskStatus: latestTask.status,
      nodes: latestTask.nodes,
      pollLog,
      logEntries,
      elapsedMs,
      cwdUsed: OPENCLAW_ROOT,
    });

    const outputPath = path.join(OPENCLAW_ROOT, "docs", "gateway-task-orchestration-real-run.md");
    await fs.writeFile(outputPath, mdContent, "utf8");
    logStep(`report written to ${outputPath}`);

    process.stdout.write(
      JSON.stringify(
        {
          ok: latestTask.status === "done",
          taskId: latestTask.id,
          taskStatus: latestTask.status,
          elapsedMs,
          reportPath: outputPath,
        },
        null,
        2,
      ) + "\n",
    );
  } finally {
    await server.close({ reason: "review-task-complete" });
  }
}

function buildMarkdownReport(params: {
  configBackend: string;
  targetBackendId: string;
  agentId: string;
  targetId: string;
  taskId: string;
  taskTitle: string;
  taskStatus: string;
  nodes: TaskSnapshot["nodes"];
  pollLog: Array<{ ts: string; status: string; nodes: Record<string, string> }>;
  logEntries: LogEntry[];
  elapsedMs: number;
  cwdUsed: string;
}): string {
  const lines: string[] = [];
  const push = (line: string) => lines.push(line);

  push("# Gateway Task Orchestration — 真实代码审查运行记录");
  push("");
  push(`运行时间：\`${new Date().toISOString()}\``);
  push("");
  push("## 概要");
  push("");
  push("本次运行通过 openclaw task orchestration 流程下发了一个**真实的代码审查任务**，");
  push("审查对象是当前未 checkin 的 task-orchestration 实现代码。");
  push("这不是一个测试（不包含断言），而是一次真实的端到端任务编排执行。");
  push("");
  push("## 运行参数");
  push("");
  push(`| 参数 | 值 |`);
  push(`| --- | --- |`);
  push(`| configBackend | \`${params.configBackend}\` |`);
  push(`| targetBackendId | \`${params.targetBackendId}\` |`);
  push(`| agentId | \`${params.agentId}\` |`);
  push(`| targetId | \`${params.targetId}\` |`);
  push(`| cwd | \`${params.cwdUsed}\` |`);
  push(`| taskId | \`${params.taskId}\` |`);
  push(`| taskStatus | \`${params.taskStatus}\` |`);
  push(`| elapsedMs | \`${params.elapsedMs}\` |`);
  push("");
  push("## DAG 结构");
  push("");
  push("```");
  push("scan ──┬──> review-impl ────┬──> verdict");
  push("       └──> review-integration ─┘");
  push("```");
  push("");
  push("- **scan**: 扫描 git 工作区，列出所有未提交变更");
  push("- **review-impl**: 审查新增的核心实现文件（task-orchestration 目录 + RPC handlers）");
  push("- **review-integration**: 审查修改的集成/接线文件（server.impl.ts, startup 等）");
  push("- **verdict**: 综合前两个审查结果，给出最终 PASS/FAIL 判定");
  push("");
  push("## 节点执行结果");
  push("");

  const nodeOrder = ["scan", "review-impl", "review-integration", "verdict"];
  for (const nodeId of nodeOrder) {
    const node = params.nodes[nodeId];
    if (!node) {
      continue;
    }

    push(`### ${nodeId}`);
    push("");
    push(`- **Role**: \`${node.roleId}\``);
    push(`- **Status**: \`${node.status}\``);
    if (node.startedAt) {
      push(`- **Started**: \`${new Date(node.startedAt).toISOString()}\``);
    }
    if (node.completedAt) {
      push(`- **Completed**: \`${new Date(node.completedAt).toISOString()}\``);
    }
    if (node.startedAt && node.completedAt) {
      push(`- **Duration**: \`${node.completedAt - node.startedAt}ms\``);
    }
    if (node.lastError) {
      push(`- **Error**: \`${node.lastError}\``);
    }
    push("");
    if (node.result) {
      push("**输出：**");
      push("");
      push("```");
      push(node.result);
      push("```");
    } else {
      push("*（无输出）*");
    }
    push("");
  }

  push("## 轮询日志");
  push("");
  push("```");
  for (const entry of params.pollLog) {
    push(`${entry.ts}  status=${entry.status}  nodes=${JSON.stringify(entry.nodes)}`);
  }
  push("```");
  push("");
  push("## 执行日志");
  push("");
  push("```");
  for (const entry of params.logEntries) {
    push(`${entry.ts}  ${entry.message}`);
  }
  push("```");
  push("");

  return lines.join("\n") + "\n";
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((error) => {
    process.stderr.write(
      `${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exit(1);
  });
