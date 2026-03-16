import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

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

function logStep(message: string): void {
  process.stderr.write(`[verify-task-orchestration] ${message}\n`);
}

async function waitForTargetReady(params: {
  callGateway: <T = Record<string, unknown>>(opts: Record<string, unknown>) => Promise<T>;
  url: string;
  token: string;
  targetId: string;
}): Promise<void> {
  const deadline = Date.now() + 60_000;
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

async function main(): Promise<void> {
  const configBackend = (process.env.OPENCLAW_ORCH_CONFIG_BACKEND ?? "codely-acp").trim();
  const targetBackendId = (process.env.OPENCLAW_ORCH_TARGET_BACKEND ?? configBackend).trim();
  const agentId = (process.env.OPENCLAW_ORCH_AGENT ?? "codely").trim();
  if (!configBackend || !targetBackendId || !agentId) {
    throw new Error(
      "OPENCLAW_ORCH_CONFIG_BACKEND, OPENCLAW_ORCH_TARGET_BACKEND, and OPENCLAW_ORCH_AGENT must be non-empty when set.",
    );
  }

  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-task-orchestration-"));
  const stateDir = path.join(tempRoot, "state");
  const workspaceDir = path.join(tempRoot, "workspace");
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.mkdir(stateDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });

  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_SKIP_CHANNELS = "1";
  process.env.OPENCLAW_SKIP_PROVIDERS = "1";

  const config = {
    acp: {
      enabled: true,
      backend: configBackend,
    },
    plugins: {
      enabled: true,
    },
    gateway: {
      bind: "loopback",
    },
  };
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  logStep(`prepared temp state at ${stateDir}`);

  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"],
  });
  logStep("loading gateway modules");
  const { startGatewayServer } = jiti("../src/gateway/server.impl.ts");
  const { callGateway } = jiti("../src/gateway/call.ts");

  const port = await getFreePort();
  const token = `task-orchestration-${randomUUID()}`;
  const url = `ws://127.0.0.1:${port}`;
  logStep(`starting gateway server on ${url}`);
  const server = await startGatewayServer(port, {
    bind: "loopback",
    auth: { mode: "token", token, allowTailscale: false },
    controlUiEnabled: false,
  });

  try {
    const targetId = `${agentId}-acceptance`;
    const plannerRoleId = "planner";
    const executorRoleId = "executor";
    const reviewerRoleId = "reviewer";

    logStep("creating target");
    await callGateway({
      url,
      token,
      method: "targets.create",
      params: {
        targetId,
        backendId: targetBackendId,
        agentId,
        cwd: workspaceDir,
        concurrency: { maxActiveRuns: 1 },
      },
      mode: "cli",
      timeoutMs: 20_000,
    });

    logStep(`waiting for ${targetBackendId}/${agentId} target readiness`);
    await waitForTargetReady({
      callGateway,
      url,
      token,
      targetId,
    });

    logStep("creating roles");
    await callGateway({
      url,
      token,
      method: "roles.create",
      params: {
        roleId: plannerRoleId,
        title: "Planner",
        preamble:
          "You are a planning assistant. Reply with at most two short bullet points and do not execute commands.",
      },
      mode: "cli",
      timeoutMs: 20_000,
    });

    await callGateway({
      url,
      token,
      method: "roles.create",
      params: {
        roleId: executorRoleId,
        title: "Executor",
        preamble:
          "You are an execution assistant. Follow the instruction exactly and keep the reply minimal.",
      },
      mode: "cli",
      timeoutMs: 20_000,
    });

    await callGateway({
      url,
      token,
      method: "roles.create",
      params: {
        roleId: reviewerRoleId,
        title: "Reviewer",
        preamble:
          "You are a reviewer. Verify the requested file state and reply with PASS or FAIL plus one short sentence.",
      },
      mode: "cli",
      timeoutMs: 20_000,
    });

    logStep("creating task");
    const created = await callGateway<{ task: { id: string } }>({
      url,
      token,
      method: "tasks.create",
      params: {
        title: "Codely orchestration acceptance",
        nodes: [
          {
            nodeId: "plan",
            roleId: plannerRoleId,
            targetId,
            task: "Create a short 2-step plan for producing the exact text 'OpenClaw orchestration acceptance' as the next node's final reply.",
          },
          {
            nodeId: "implement",
            roleId: executorRoleId,
            targetId,
            task: "Reply with exactly this text and nothing else: OpenClaw orchestration acceptance",
          },
          {
            nodeId: "review",
            roleId: reviewerRoleId,
            targetId,
            task: "Reply with PASS and one short sentence if the required exact output string is 'OpenClaw orchestration acceptance'. Otherwise reply with FAIL and one short sentence.",
          },
        ],
        edges: [
          { from: "plan", to: "implement" },
          { from: "implement", to: "review" },
        ],
      },
      mode: "cli",
      timeoutMs: 20_000,
    });

    const taskId = created.task.id;

    logStep(`running task ${taskId}`);
    await callGateway({
      url,
      token,
      method: "tasks.run",
      params: { taskId },
      mode: "cli",
      timeoutMs: 20_000,
    });

    const startedAt = Date.now();
    const deadline = startedAt + 5 * 60_000;
    let latestTask: {
      id: string;
      status: string;
      nodes: Record<string, { status: string; result?: string; lastError?: string }>;
    } | null = null;

    while (Date.now() < deadline) {
      const current = await callGateway<{
        task: {
          id: string;
          status: string;
          nodes: Record<string, { status: string; result?: string; lastError?: string }>;
        } | null;
      }>({
        url,
        token,
        method: "tasks.get",
        params: { taskId },
        mode: "cli",
        timeoutMs: 20_000,
      });
      latestTask = current.task;
      if (!latestTask) {
        throw new Error(`Task disappeared during acceptance run: ${taskId}`);
      }
      logStep(
        `polled task ${taskId}: status=${latestTask.status} nodes=${JSON.stringify(
          Object.fromEntries(
            Object.entries(latestTask.nodes).map(([nodeId, node]) => [nodeId, node.status]),
          ),
        )}`,
      );
      if (["done", "error", "blocked", "cancelled"].includes(latestTask.status)) {
        break;
      }
      await sleep(2_000);
    }

    if (!latestTask) {
      throw new Error("Task result was not available after polling.");
    }
    if (latestTask.status !== "done") {
      throw new Error(
        `Acceptance task did not finish successfully: status=${latestTask.status}, nodes=${JSON.stringify(latestTask.nodes)}`,
      );
    }

    const implementResult = (latestTask.nodes.implement?.result ?? "").trim();
    if (implementResult !== "OpenClaw orchestration acceptance") {
      throw new Error(`Unexpected implement node result: ${JSON.stringify(implementResult)}`);
    }

    const reviewResult = latestTask.nodes.review?.result ?? "";
    if (!/PASS/i.test(reviewResult)) {
      throw new Error(`Review node did not report PASS: ${reviewResult}`);
    }

    const summary = {
      ok: true,
      backend: targetBackendId,
      agentId,
      gatewayUrl: url,
      workspaceDir,
      taskId,
      taskStatus: latestTask.status,
      nodeStatuses: Object.fromEntries(
        Object.entries(latestTask.nodes).map(([nodeId, node]) => [nodeId, node.status]),
      ),
      implementResult,
      reviewResult,
      elapsedMs: Date.now() - startedAt,
    };
    process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } finally {
    await server.close({ reason: "task-orchestration-acceptance" });
  }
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
