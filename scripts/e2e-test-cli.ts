import { randomUUID } from "node:crypto";
/**
 * E2E test script for openclaw targets/roles/tasks CLI commands.
 *
 * Starts a temporary gateway, then exercises the new CLI sub-commands
 * end-to-end via the actual callGateway RPC path.
 */
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";

const OPENCLAW_ROOT = path.resolve(import.meta.dirname, "..");
const PASS = "\x1b[32m✓\x1b[0m";
const FAIL = "\x1b[31m✗\x1b[0m";

let passed = 0;
let failed = 0;

type TargetView = {
  targetId?: string;
  backendId?: string;
  cwd?: string;
};

type RoleView = {
  roleId?: string;
  title?: string;
  preamble?: string;
};

type TaskNodeView = {
  status?: string;
  result?: string;
  startedAt?: number;
  completedAt?: number;
  lastError?: string;
};

type TaskView = {
  id?: string;
  title?: string;
  status?: string;
  nodes?: Record<string, TaskNodeView>;
  edges?: unknown[];
};

type ListResult<T> = {
  items?: T[];
};

function assert(condition: boolean, label: string, detail?: string) {
  if (condition) {
    console.log(`  ${PASS} ${label}`);
    passed++;
  } else {
    console.log(`  ${FAIL} ${label}${detail ? ` — ${detail}` : ""}`);
    failed++;
  }
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        return reject(new Error("no port"));
      }
      srv.close((err) => (err ? reject(err) : resolve(addr.port)));
    });
    srv.on("error", reject);
  });
}

async function main() {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-cli-e2e-"));
  const stateDir = path.join(tempRoot, "state");
  const configPath = path.join(stateDir, "openclaw.json");
  await fs.mkdir(stateDir, { recursive: true });

  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_CONFIG_PATH = configPath;
  process.env.OPENCLAW_SKIP_CHANNELS = "1";
  process.env.OPENCLAW_SKIP_PROVIDERS = "1";

  const config = {
    acp: { enabled: true, backend: "codely-cli" },
    plugins: { enabled: true },
    gateway: { bind: "loopback" },
  };
  await fs.writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");

  const jiti = createJiti(import.meta.url, {
    interopDefault: true,
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"],
  });

  console.log("[e2e] loading gateway modules...");
  const { startGatewayServer } = jiti("../src/gateway/server.impl.ts");
  const { callGateway } = jiti("../src/gateway/call.ts");

  const port = await getFreePort();
  const token = `cli-e2e-${randomUUID()}`;
  const url = `ws://127.0.0.1:${port}`;
  console.log(`[e2e] starting gateway on ${url}`);
  const server = await startGatewayServer(port, {
    bind: "loopback",
    auth: { mode: "token", token, allowTailscale: false },
    controlUiEnabled: false,
  });

  const call = <T = unknown>(method: string, params: unknown = {}): Promise<T> =>
    callGateway({ url, token, method, params, mode: "cli", timeoutMs: 30_000 });

  try {
    // ─── TARGETS ───
    console.log("\n── Targets CLI ──");

    const initialTargets = await call<ListResult<TargetView>>("targets.list");
    assert(Array.isArray(initialTargets.items), "targets.list returns array");
    assert((initialTargets.items?.length ?? 0) === 0, "initially empty");

    await call("targets.create", {
      targetId: "e2e-target",
      backendId: "codely-cli",
      agentId: "codely",
      cwd: OPENCLAW_ROOT,
    });
    const targetsAfterCreate = await call<ListResult<TargetView>>("targets.list");
    assert((targetsAfterCreate.items?.length ?? 0) === 1, "targets.list has 1 after create");
    assert(targetsAfterCreate.items?.[0]?.targetId === "e2e-target", "targetId matches");

    const targetGet = await call<{ target?: TargetView }>("targets.get", {
      targetId: "e2e-target",
    });
    assert(targetGet.target?.targetId === "e2e-target", "targets.get returns correct target");
    assert(targetGet.target?.backendId === "codely-cli", "backend is codely-cli");
    assert(targetGet.target?.cwd === OPENCLAW_ROOT, "cwd matches");

    // ─── ROLES ───
    console.log("\n── Roles CLI ──");

    const initialRoles = await call<ListResult<RoleView>>("roles.list");
    assert(Array.isArray(initialRoles.items), "roles.list returns array");
    assert((initialRoles.items?.length ?? 0) === 0, "initially empty");

    await call("roles.create", {
      roleId: "e2e-worker",
      title: "E2E Test Worker",
      preamble: "You are an e2e test worker. Reply with exactly: E2E_OK",
    });
    const rolesAfterCreate = await call<ListResult<RoleView>>("roles.list");
    assert((rolesAfterCreate.items?.length ?? 0) === 1, "roles.list has 1 after create");
    assert(rolesAfterCreate.items?.[0]?.roleId === "e2e-worker", "roleId matches");

    const roleGet = await call<{ role?: RoleView }>("roles.get", { roleId: "e2e-worker" });
    assert(roleGet.role?.roleId === "e2e-worker", "roles.get returns correct role");
    assert(roleGet.role?.title === "E2E Test Worker", "title matches");
    assert(roleGet.role?.preamble?.includes("E2E_OK"), "preamble matches");

    await call("roles.create", {
      roleId: "e2e-summarizer",
      title: "E2E Summarizer",
      preamble: "You summarize the results. Reply with: SUMMARY_OK",
    });
    const rolesAfterSecondCreate = await call<ListResult<RoleView>>("roles.list");
    assert(
      (rolesAfterSecondCreate.items?.length ?? 0) === 2,
      "roles.list has 2 after second create",
    );

    // ─── TASKS ───
    console.log("\n── Tasks CLI ──");

    const initialTasks = await call<ListResult<TaskView>>("tasks.list");
    assert(Array.isArray(initialTasks.items), "tasks.list returns array");
    assert((initialTasks.items?.length ?? 0) === 0, "initially empty");

    const createdTask = await call<{ task?: TaskView }>("tasks.create", {
      title: "E2E CLI Test Task",
      nodes: [
        {
          nodeId: "step-a",
          roleId: "e2e-worker",
          targetId: "e2e-target",
          task: "Say E2E_OK",
        },
        {
          nodeId: "step-b",
          roleId: "e2e-summarizer",
          targetId: "e2e-target",
          task: "Summarize step-a result. Reply SUMMARY_OK",
        },
      ],
      edges: [{ from: "step-a", to: "step-b" }],
    });
    assert(createdTask.task?.id != null, "tasks.create returns task with id");
    const taskId = createdTask.task?.id;
    if (!taskId) {
      throw new Error("tasks.create did not return a task id");
    }

    const tasksAfterCreate = await call<ListResult<TaskView>>("tasks.list");
    assert((tasksAfterCreate.items?.length ?? 0) === 1, "tasks.list has 1 after create");
    assert(tasksAfterCreate.items?.[0]?.status === "queued", "task status is queued");

    let taskDetail = await call<{ task?: TaskView }>("tasks.get", { taskId });
    assert(taskDetail.task?.id === taskId, "tasks.get returns correct task");
    assert(taskDetail.task?.title === "E2E CLI Test Task", "task title matches");
    assert(Object.keys(taskDetail.task?.nodes ?? {}).length === 2, "task has 2 nodes");
    assert(taskDetail.task?.edges?.length === 1, "task has 1 edge");
    assert(taskDetail.task?.nodes?.["step-a"]?.status === "queued", "step-a is queued");
    assert(taskDetail.task?.nodes?.["step-b"]?.status === "queued", "step-b is queued");

    // ─── TASK EXECUTION ───
    console.log("\n── Task Execution (run + watch) ──");

    await call("tasks.run", { taskId });
    taskDetail = await call<{ task?: TaskView }>("tasks.get", { taskId });
    const statusAfterRun = taskDetail.task?.status;
    assert(
      statusAfterRun === "running" || statusAfterRun === "done",
      `task status is running or done after run (got: ${statusAfterRun})`,
    );

    const deadline = Date.now() + 120_000;
    let finalStatus = statusAfterRun;
    while (Date.now() < deadline) {
      taskDetail = await call<{ task?: TaskView }>("tasks.get", { taskId });
      finalStatus = taskDetail.task?.status;
      const stepA = taskDetail.task?.nodes?.["step-a"];
      const stepB = taskDetail.task?.nodes?.["step-b"];
      console.log(`    poll: task=${finalStatus} step-a=${stepA?.status} step-b=${stepB?.status}`);
      if (stepA?.lastError) {
        console.log(`    step-a error: ${stepA.lastError.slice(0, 200)}`);
      }
      if (finalStatus === "done" || finalStatus === "error" || finalStatus === "blocked") {
        break;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    assert(finalStatus === "done", `task completes successfully (got: ${finalStatus})`);

    taskDetail = await call<{ task?: TaskView }>("tasks.get", { taskId });
    const stepANode = taskDetail.task?.nodes?.["step-a"];
    const stepBNode = taskDetail.task?.nodes?.["step-b"];
    assert(stepANode?.status === "done", "step-a completed");
    assert(stepBNode?.status === "done", "step-b completed");
    assert(
      typeof stepANode?.result === "string" && stepANode.result.length > 0,
      "step-a has result",
    );
    assert(
      typeof stepBNode?.result === "string" && stepBNode.result.length > 0,
      "step-b has result",
    );
    assert(typeof stepANode?.startedAt === "number", "step-a has startedAt");
    assert(typeof stepANode?.completedAt === "number", "step-a has completedAt");

    // ─── CLEANUP ───
    console.log("\n── Cleanup ──");

    await call("tasks.delete", { taskId });
    const tasksAfterDelete = await call<ListResult<TaskView>>("tasks.list");
    assert((tasksAfterDelete.items?.length ?? 0) === 0, "task deleted successfully");

    await call("roles.delete", { roleId: "e2e-worker" });
    await call("roles.delete", { roleId: "e2e-summarizer" });
    const rolesAfterDelete = await call<ListResult<RoleView>>("roles.list");
    assert((rolesAfterDelete.items?.length ?? 0) === 0, "all roles deleted");

    await call("targets.delete", { targetId: "e2e-target" });
    const targetsAfterDelete = await call<ListResult<TargetView>>("targets.list");
    assert((targetsAfterDelete.items?.length ?? 0) === 0, "target deleted");

    // ─── SUMMARY ───
    const divider = "═".repeat(40);
    console.log(`\n${divider}`);
    console.log(`  ${passed} passed, ${failed} failed`);
    console.log(divider);
  } finally {
    server.close();
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error("[e2e] fatal:", err);
  process.exit(1);
});
