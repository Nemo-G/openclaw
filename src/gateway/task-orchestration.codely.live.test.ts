import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { createJiti } from "jiti";
import { describe, expect, it } from "vitest";
import { loadOrCreateDeviceIdentity } from "../infra/device-identity.js";
import { isTruthyEnvValue } from "../infra/env.js";
import { captureEnv } from "../test-utils/env.js";
import { sleep } from "../utils.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import type { GatewayClient } from "./client.js";
import { connectGatewayClient } from "./test-helpers.e2e.js";

const LIVE = isTruthyEnvValue(process.env.LIVE) || isTruthyEnvValue(process.env.OPENCLAW_LIVE_TEST);
const HAS_CODELY = spawnSync("codely", ["--version"], { stdio: "ignore" }).status === 0;
const describeLive = LIVE && HAS_CODELY ? describe : describe.skip;
const CONTROL_PLANE_URL = process.env.OPENCLAW_LIVE_CODELY_CONTROL_PLANE_URL?.trim() || "";
const CONTROL_PLANE_ENDPOINT_ID = process.env.OPENCLAW_LIVE_CODELY_ACP_WS_ENDPOINT_ID?.trim() || "";

const TEST_TIMEOUT_MS = 5 * 60_000;
const WAIT_TIMEOUT_MS = 90_000;
const EVENT_WINDOW_LIMIT = 40;
const ENV_KEYS = [
  "OPENCLAW_STATE_DIR",
  "OPENCLAW_CONFIG_PATH",
  "OPENCLAW_SKIP_CHANNELS",
  "OPENCLAW_SKIP_PROVIDERS",
  "OPENCLAW_SKIP_GMAIL_WATCHER",
  "OPENCLAW_SKIP_CRON",
  "OPENCLAW_SKIP_BROWSER_CONTROL_SERVER",
  "OPENCLAW_SKIP_CANVAS_HOST",
  "OPENCLAW_TEST_MINIMAL_GATEWAY",
] as const;

type TaskStatus = "queued" | "running" | "blocked" | "done" | "error" | "cancelled";
type TaskNodeStatus = "queued" | "running" | "done" | "error" | "cancelled";

type TaskNodePayload = {
  status?: TaskNodeStatus;
  result?: string;
  lastError?: string;
};

type TaskPayload = {
  id?: string;
  status?: TaskStatus;
  nodes?: Record<string, TaskNodePayload>;
};

type TaskUpdatedPayload = {
  task?: TaskPayload;
  taskId?: string;
  deleted?: boolean;
};

type TaskNodeUpdatedPayload = {
  taskId?: string;
  nodeId?: string;
  node?: TaskNodePayload;
  taskStatus?: TaskStatus;
};

type TaskEventRecord = {
  event: "tasks.updated" | "tasks.node.updated";
  payload: TaskUpdatedPayload | TaskNodeUpdatedPayload;
  at: number;
};

type CodelyWebUiServer = {
  port: number;
  baseUrl: string;
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
  stderr: string[];
};

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toTaskEventRecord(evt: { event?: string; payload?: unknown }): TaskEventRecord | null {
  if (evt.event !== "tasks.updated" && evt.event !== "tasks.node.updated") {
    return null;
  }
  if (!isObject(evt.payload)) {
    return null;
  }
  return {
    event: evt.event,
    payload: evt.payload,
    at: Date.now(),
  };
}

function formatTaskEvents(events: TaskEventRecord[]): string {
  return events
    .slice(-EVENT_WINDOW_LIMIT)
    .map((event) => {
      if (event.event === "tasks.updated") {
        const payload = event.payload as TaskUpdatedPayload;
        return `${event.event} taskId=${payload.task?.id ?? payload.taskId ?? "unknown"} status=${payload.task?.status ?? "unknown"}`;
      }
      const payload = event.payload as TaskNodeUpdatedPayload;
      return `${event.event} taskId=${payload.taskId ?? "unknown"} nodeId=${payload.nodeId ?? "unknown"} nodeStatus=${payload.node?.status ?? "unknown"} taskStatus=${payload.taskStatus ?? "unknown"}`;
    })
    .join("\n");
}

function findTaskUpdatedIndex(
  events: TaskEventRecord[],
  taskId: string,
  status: TaskStatus,
): number {
  return events.findIndex((event) => {
    if (event.event !== "tasks.updated") {
      return false;
    }
    const payload = event.payload as TaskUpdatedPayload;
    return payload.task?.id === taskId && payload.task?.status === status;
  });
}

function findNodeUpdatedIndex(
  events: TaskEventRecord[],
  taskId: string,
  nodeId: string,
  status: TaskNodeStatus,
): number {
  return events.findIndex((event) => {
    if (event.event !== "tasks.node.updated") {
      return false;
    }
    const payload = event.payload as TaskNodeUpdatedPayload;
    return (
      payload.taskId === taskId && payload.nodeId === nodeId && payload.node?.status === status
    );
  });
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to allocate a gateway port"));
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

async function waitForPortOpen(params: {
  child: ChildProcessWithoutNullStreams;
  stdout: string[];
  stderr: string[];
  port: number;
  timeoutMs: number;
}): Promise<void> {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    if (params.child.exitCode !== null) {
      throw new Error(
        `codely web-ui exited before listening (code=${String(params.child.exitCode)} signal=${String(
          params.child.signalCode,
        )})\nstdout:\n${params.stdout.join("")}\nstderr:\n${params.stderr.join("")}`,
      );
    }
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = net.connect({ host: "127.0.0.1", port: params.port });
        socket.once("connect", () => {
          socket.destroy();
          resolve();
        });
        socket.once("error", (error) => {
          socket.destroy();
          reject(error);
        });
      });
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(
    `timed out waiting for codely web-ui on port ${params.port}\nstdout:\n${params.stdout.join("")}\nstderr:\n${params.stderr.join("")}`,
  );
}

async function startCodelyWebUiServer(workspaceDir: string): Promise<CodelyWebUiServer> {
  const port = await getFreePort();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const child = spawn(
    "codely",
    ["serve", "web-ui", "--port", String(port), "--host", "127.0.0.1", "--yolo"],
    {
      cwd: workspaceDir,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env },
    },
  );
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
  child.stderr.on("data", (chunk) => stderr.push(String(chunk)));
  await waitForPortOpen({ child, stdout, stderr, port, timeoutMs: 30_000 });
  return {
    port,
    baseUrl: `http://127.0.0.1:${port}`,
    child,
    stdout,
    stderr,
  };
}

async function stopCodelyWebUiServer(server: CodelyWebUiServer | null): Promise<void> {
  if (!server) {
    return;
  }
  if (server.child.exitCode === null && !server.child.killed) {
    server.child.kill("SIGTERM");
    await Promise.race([
      new Promise<void>((resolve) => server.child.once("exit", () => resolve())),
      sleep(1_500),
    ]);
  }
  if (server.child.exitCode === null && !server.child.killed) {
    server.child.kill("SIGKILL");
    await Promise.race([
      new Promise<void>((resolve) => server.child.once("exit", () => resolve())),
      sleep(500),
    ]);
  }
}

async function waitForCondition(params: {
  description: string;
  timeoutMs: number;
  check: () => boolean;
  buildDiagnostics?: () => Promise<string>;
}): Promise<void> {
  const deadline = Date.now() + params.timeoutMs;
  while (Date.now() < deadline) {
    if (params.check()) {
      return;
    }
    await sleep(250);
  }
  const diagnostics = params.buildDiagnostics ? await params.buildDiagnostics() : "";
  throw new Error(diagnostics ? `${params.description}\n\n${diagnostics}` : params.description);
}

async function waitForTargetReady(params: {
  caller: GatewayClient;
  targetId: string;
}): Promise<void> {
  let lastError = "unknown error";
  const deadline = Date.now() + WAIT_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      await params.caller.request("targets.probe", { targetId: params.targetId });
      return;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      await sleep(2_000);
    }
  }
  throw new Error(`target ${params.targetId} did not become ready: ${lastError}`);
}

describeLive("gateway task orchestration live (codely)", () => {
  it(
    "registers one codely target per engine and delivers progress + acceptance events",
    { timeout: TEST_TIMEOUT_MS },
    async () => {
      const envSnapshot = captureEnv([...ENV_KEYS]);
      const tempRoot = await fs.mkdtemp(
        path.join(os.tmpdir(), "openclaw-task-orchestration-live-"),
      );
      const stateDir = path.join(tempRoot, "state");
      const workspaceDir = path.join(tempRoot, "workspace");
      const configPath = path.join(stateDir, "openclaw.json");
      const clients: GatewayClient[] = [];
      let wsEndpoint: CodelyWebUiServer | null = null;
      let server: {
        close: (opts?: { reason?: string }) => Promise<void>;
      } | null = null;

      try {
        await fs.mkdir(stateDir, { recursive: true });
        await fs.mkdir(workspaceDir, { recursive: true });
        if (!CONTROL_PLANE_URL) {
          wsEndpoint = await startCodelyWebUiServer(workspaceDir);
        }

        process.env.OPENCLAW_STATE_DIR = stateDir;
        process.env.OPENCLAW_CONFIG_PATH = configPath;
        process.env.OPENCLAW_SKIP_CHANNELS = "1";
        process.env.OPENCLAW_SKIP_PROVIDERS = "1";
        process.env.OPENCLAW_SKIP_GMAIL_WATCHER = "1";
        process.env.OPENCLAW_SKIP_CRON = "1";
        process.env.OPENCLAW_SKIP_BROWSER_CONTROL_SERVER = "1";
        process.env.OPENCLAW_SKIP_CANVAS_HOST = "1";
        delete process.env.OPENCLAW_TEST_MINIMAL_GATEWAY;

        await fs.writeFile(
          configPath,
          `${JSON.stringify(
            {
              acp: {
                enabled: true,
                backend: "codely-cli",
              },
              plugins: {
                enabled: true,
                entries: {
                  "codely-acp": {
                    enabled: true,
                  },
                },
              },
              gateway: {
                bind: "loopback",
              },
            },
            null,
            2,
          )}\n`,
          "utf8",
        );

        const jiti = createJiti(import.meta.url, {
          interopDefault: true,
          extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".mjs", ".cjs", ".json"],
        });
        const { startGatewayServer } = jiti("./server.impl.ts") as {
          startGatewayServer: (
            port: number,
            opts: {
              bind: "loopback";
              auth: { mode: "token"; token: string; allowTailscale: boolean };
              controlUiEnabled: boolean;
            },
          ) => Promise<{ close: (opts?: { reason?: string }) => Promise<void> }>;
        };

        const token = `task-orchestration-live-${randomUUID()}`;
        const port = await getFreePort();
        const url = `ws://127.0.0.1:${port}`;
        server = await startGatewayServer(port, {
          bind: "loopback",
          auth: { mode: "token", token, allowTailscale: false },
          controlUiEnabled: false,
        });

        const taskEvents: TaskEventRecord[] = [];
        const observer = await connectGatewayClient({
          url,
          token,
          role: "operator",
          scopes: ["operator.admin"],
          clientName: GATEWAY_CLIENT_NAMES.TEST,
          clientDisplayName: "task-orchestration-observer",
          clientVersion: "dev",
          mode: GATEWAY_CLIENT_MODES.TEST,
          platform: "test",
          deviceIdentity: loadOrCreateDeviceIdentity(path.join(tempRoot, "observer-device.json")),
          onEvent: (evt) => {
            const record = toTaskEventRecord(evt);
            if (record) {
              taskEvents.push(record);
            }
          },
          timeoutMessage: "timeout connecting orchestration observer",
        });
        clients.push(observer);

        const caller = await connectGatewayClient({
          url,
          token,
          role: "operator",
          scopes: ["operator.admin"],
          clientName: GATEWAY_CLIENT_NAMES.TEST,
          clientDisplayName: "task-orchestration-caller",
          clientVersion: "dev",
          mode: GATEWAY_CLIENT_MODES.TEST,
          platform: "test",
          deviceIdentity: loadOrCreateDeviceIdentity(path.join(tempRoot, "caller-device.json")),
          timeoutMessage: "timeout connecting orchestration caller",
        });
        clients.push(caller);

        let endpointId = "local-codely-web-ui";
        if (CONTROL_PLANE_URL) {
          const syncResult = await caller.request<{ ok?: boolean; total?: number }>(
            "acp.endpoints.sync",
            {
              controlPlaneUrl: CONTROL_PLANE_URL,
            },
          );
          expect(syncResult.ok).toBe(true);
          const endpointList = await caller.request<{
            items?: Array<{ endpointId?: string; label?: string }>;
          }>("acp.endpoints.list", {});
          const items = Array.isArray(endpointList.items) ? endpointList.items : [];
          expect(items.length).toBeGreaterThan(0);
          const selected =
            items.find((item) => item.endpointId === CONTROL_PLANE_ENDPOINT_ID) ??
            items.find((item) => typeof item.endpointId === "string");
          endpointId = selected?.endpointId ?? "";
          expect(endpointId).not.toBe("");
        } else {
          if (!wsEndpoint) {
            throw new Error("local codely web-ui endpoint was not started");
          }
          const endpointPatched = await caller.request<{
            ok?: boolean;
            endpoint?: { endpointId?: string; baseUrl?: string };
          }>("acp.endpoints.patch", {
            endpointId,
            baseUrl: wsEndpoint.baseUrl,
            label: "Local Codely Web UI",
          });
          expect(endpointPatched.ok).toBe(true);
          expect(endpointPatched.endpoint?.endpointId).toBe(endpointId);
        }

        const targets = [
          {
            targetId: "codely-cli-agent",
            backendId: "codely-cli",
            env: { OPENCLAW_TARGET_SLOT: "cli" },
          },
          {
            targetId: "codely-acp-agent",
            backendId: "codely-acp",
            env: { OPENCLAW_TARGET_SLOT: "acp" },
          },
          {
            targetId: "codely-acp-ws-agent",
            backendId: "codely-acp-ws",
            remoteEndpointId: endpointId,
            env: { OPENCLAW_TARGET_SLOT: "acp-ws" },
          },
        ];

        for (const target of targets) {
          const created = await caller.request<{ ok?: boolean; target?: { targetId?: string } }>(
            "targets.create",
            {
              targetId: target.targetId,
              backendId: target.backendId,
              agentId: "codely",
              cwd: workspaceDir,
              env: target.env,
              ...(target.remoteEndpointId
                ? {
                    remoteEndpointId: target.remoteEndpointId,
                  }
                : {}),
              concurrency: { maxActiveRuns: 1 },
            },
          );
          expect(created.ok).toBe(true);
          expect(created.target?.targetId).toBe(target.targetId);
        }

        for (const target of targets) {
          await waitForTargetReady({
            caller,
            targetId: target.targetId,
          });
        }

        const listedTargets = await caller.request<{ items?: Array<{ targetId?: string }> }>(
          "targets.list",
          {},
        );
        expect(Array.isArray(listedTargets.items)).toBe(true);
        expect(
          targets.every((target) =>
            listedTargets.items?.some((item) => item.targetId === target.targetId),
          ),
        ).toBe(true);

        const roles = [
          {
            roleId: "cli-role",
            title: "CLI role",
            preamble:
              "This is a text-only task. Do not use tools. Do not explain. Reply with exactly the requested final string only.",
          },
          {
            roleId: "acp-role",
            title: "ACP role",
            preamble:
              "This is a text-only task. Do not use tools. Do not explain. Reply with exactly the requested final string only.",
          },
          {
            roleId: "acp-ws-role",
            title: "ACP WS role",
            preamble:
              "This is a text-only task. Do not use tools. Do not explain. Reply with exactly the requested final string only.",
          },
        ];

        for (const role of roles) {
          const created = await caller.request<{ ok?: boolean; role?: { roleId?: string } }>(
            "roles.create",
            role,
          );
          expect(created.ok).toBe(true);
          expect(created.role?.roleId).toBe(role.roleId);
        }

        const createdTask = await caller.request<{ ok?: boolean; task?: { id?: string } }>(
          "tasks.create",
          {
            title: "Live codely orchestration e2e",
            nodes: [
              {
                nodeId: "cli-node",
                roleId: "cli-role",
                targetId: "codely-cli-agent",
                task: "Reply with exactly: CLI READY",
              },
              {
                nodeId: "acp-node",
                roleId: "acp-role",
                targetId: "codely-acp-agent",
                task: "Reply with exactly: ACP READY",
              },
              {
                nodeId: "acp-ws-node",
                roleId: "acp-ws-role",
                targetId: "codely-acp-ws-agent",
                task: "Reply with exactly: ACCEPTED ALL CODELY ENGINES",
              },
            ],
            edges: [
              { from: "cli-node", to: "acp-node" },
              { from: "acp-node", to: "acp-ws-node" },
            ],
          },
        );
        expect(createdTask.ok).toBe(true);
        const taskId = createdTask.task?.id;
        expect(typeof taskId).toBe("string");
        if (!taskId) {
          throw new Error("tasks.create did not return a task id");
        }

        const taskSnapshot = async () => {
          return await caller.request<{ task?: TaskPayload }>("tasks.get", { taskId });
        };
        const buildDiagnostics = async () => {
          const snapshot = await taskSnapshot();
          return [
            `current task snapshot: ${JSON.stringify(snapshot.task ?? null, null, 2)}`,
            `recent task events:\n${formatTaskEvents(taskEvents) || "<none>"}`,
          ].join("\n\n");
        };

        await waitForCondition({
          description: "did not receive initial tasks.updated event for task creation",
          timeoutMs: 10_000,
          check: () => findTaskUpdatedIndex(taskEvents, String(taskId), "queued") >= 0,
          buildDiagnostics,
        });

        const runResult = await caller.request<{ ok?: boolean; started?: boolean }>("tasks.run", {
          taskId,
        });
        expect(runResult.ok).toBe(true);
        expect(runResult.started).toBe(true);

        await waitForCondition({
          description: "did not receive task running progress event",
          timeoutMs: WAIT_TIMEOUT_MS,
          check: () => findTaskUpdatedIndex(taskEvents, String(taskId), "running") >= 0,
          buildDiagnostics,
        });

        for (const nodeId of ["cli-node", "acp-node", "acp-ws-node"]) {
          await waitForCondition({
            description: `did not receive running event for node ${nodeId}`,
            timeoutMs: WAIT_TIMEOUT_MS,
            check: () => findNodeUpdatedIndex(taskEvents, String(taskId), nodeId, "running") >= 0,
            buildDiagnostics,
          });
          await waitForCondition({
            description: `did not receive done event for node ${nodeId}`,
            timeoutMs: WAIT_TIMEOUT_MS,
            check: () => findNodeUpdatedIndex(taskEvents, String(taskId), nodeId, "done") >= 0,
            buildDiagnostics,
          });
        }

        await waitForCondition({
          description: "did not receive final task acceptance notification",
          timeoutMs: WAIT_TIMEOUT_MS,
          check: () => findTaskUpdatedIndex(taskEvents, String(taskId), "done") >= 0,
          buildDiagnostics,
        });

        const finalTask = await taskSnapshot();
        expect(finalTask.task?.status).toBe("done");
        expect(finalTask.task?.nodes?.["cli-node"]?.status).toBe("done");
        expect(finalTask.task?.nodes?.["acp-node"]?.status).toBe("done");
        expect(finalTask.task?.nodes?.["acp-ws-node"]?.status).toBe("done");
        expect(finalTask.task?.nodes?.["cli-node"]?.result ?? "").toContain("CLI READY");
        expect(finalTask.task?.nodes?.["acp-node"]?.result ?? "").toContain("ACP READY");
        expect(finalTask.task?.nodes?.["acp-ws-node"]?.result ?? "").toContain(
          "ACCEPTED ALL CODELY ENGINES",
        );

        const taskRunningIndex = findTaskUpdatedIndex(taskEvents, String(taskId), "running");
        const taskDoneIndex = findTaskUpdatedIndex(taskEvents, String(taskId), "done");
        expect(taskRunningIndex).toBeGreaterThanOrEqual(0);
        expect(taskDoneIndex).toBeGreaterThan(taskRunningIndex);

        for (const nodeId of ["cli-node", "acp-node", "acp-ws-node"]) {
          const runningIndex = findNodeUpdatedIndex(taskEvents, String(taskId), nodeId, "running");
          const doneIndex = findNodeUpdatedIndex(taskEvents, String(taskId), nodeId, "done");
          expect(runningIndex).toBeGreaterThanOrEqual(0);
          expect(doneIndex).toBeGreaterThan(runningIndex);
        }
      } finally {
        for (const client of clients) {
          client.stop();
        }
        await sleep(250);
        await server?.close({ reason: "task-orchestration-live-test" }).catch(() => undefined);
        await stopCodelyWebUiServer(wsEndpoint);
        envSnapshot.restore();
        await fs.rm(tempRoot, { recursive: true, force: true });
      }
    },
  );
});
