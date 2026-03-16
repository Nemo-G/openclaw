import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OrchestrationService } from "../../infra/orchestration-service.js";
import { RolesStore } from "../task-orchestration/roles-store.js";
import type { TaskScheduler } from "../task-orchestration/scheduler.js";
import { TargetsStore } from "../task-orchestration/targets-store.js";
import { TasksStore } from "../task-orchestration/tasks-store.js";
import type { TaskSchedulerEvent } from "../task-orchestration/types.js";
import { createTasksHandlers } from "./tasks.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function makeRespond() {
  return vi.fn() as unknown as GatewayRequestHandlerOptions["respond"];
}

async function callHandler(
  handlers: ReturnType<typeof createTasksHandlers>,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = makeRespond();
  const result = handlers[method]({
    params,
    respond,
    req: {} as GatewayRequestHandlerOptions["req"],
    client: null,
    isWebchatConnect: () => false,
    context: {
      logGateway: {
        error() {},
      },
    } as GatewayRequestHandlerOptions["context"],
  });
  await result;
  return respond;
}

describe("createTasksHandlers", () => {
  let tmpDir: string;
  let targetsStore: TargetsStore;
  let rolesStore: RolesStore;
  let tasksStore: TasksStore;
  let scheduler: TaskScheduler;
  let isTaskRunning: ReturnType<typeof vi.fn>;
  let runTask: ReturnType<typeof vi.fn>;
  let cancelTask: ReturnType<typeof vi.fn>;
  let emit: (event: TaskSchedulerEvent) => void;
  let handlers: ReturnType<typeof createTasksHandlers>;
  let orchestrationService: OrchestrationService;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-handlers-test-"));
    targetsStore = new TargetsStore(path.join(tmpDir, "targets.json"));
    rolesStore = new RolesStore(path.join(tmpDir, "roles.json"));
    tasksStore = new TasksStore(path.join(tmpDir, "tasks.json"));
    await Promise.all([targetsStore.init(), rolesStore.init(), tasksStore.init()]);
    targetsStore.set({
      targetId: "codely-local",
      backendId: "codely-acp",
      agentId: "codely",
      cwd: "/tmp/workspace",
    });
    rolesStore.set({
      roleId: "coder",
      title: "Coder",
      preamble: "Implement the work.",
    });
    isTaskRunning = vi.fn(() => false);
    runTask = vi.fn(async () => {});
    cancelTask = vi.fn(async () => {});
    scheduler = {
      isTaskRunning,
      runTask,
      cancelTask,
    } as unknown as TaskScheduler;
    emit = vi.fn();
    orchestrationService = {
      getCatalog: () => ({
        roles: [],
        targets: [],
        supportedBackends: [],
        plannerOutputSchemaVersion: "openclaw.task-plan.v1",
        schedulerPolicy: {
          graphType: "dag",
          nodeFields: ["nodeId", "roleId", "targetId", "task"],
          targetConcurrency: "target.concurrency.maxActiveRuns",
          workerSessionReuse: "per-node-ephemeral",
          executionContext: "role.preamble + target.backendId + target.cwd",
        },
      }),
      listRoles: () => [],
      getRole: () => undefined,
      createRole: vi.fn((role) => role),
      deleteRole: vi.fn(() => false),
      listTargets: () => [],
      getTarget: () => undefined,
      createTarget: vi.fn((target) => target),
      deleteTarget: vi.fn(() => false),
      probeTarget: vi.fn(async () => ({ backend: "codely-acp" })),
      listExecutors: () => [],
      planTask: vi.fn(async () => ({
        rawText: '{"title":"Plan","nodes":[],"edges":[]}',
        parsedPlan: { title: "Plan", nodes: [], edges: [] },
        binding: {
          roleId: "coder",
          plannerTargetId: "codely-local",
          plannerMode: "plan-only",
        },
        role: {
          roleId: "coder",
          title: "Coder",
          preamble: "Implement the work.",
        },
        plannerTarget: {
          targetId: "codely-local",
          backendId: "codely-acp",
          agentId: "codely",
          cwd: "/tmp/workspace",
        },
      })),
      listTasks: () => [],
      getTask: () => undefined,
      createTaskFromPlan: vi.fn(() => {
        throw new Error("not used");
      }),
      runTask: vi.fn(() => {
        throw new Error("not used");
      }),
      cancelTask: vi.fn(async () => undefined),
      deleteTask: vi.fn(() => false),
    };
    handlers = createTasksHandlers({
      targetsStore,
      rolesStore,
      tasksStore,
      scheduler,
      emit,
      orchestrationService,
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates a DAG task and emits an update", async () => {
    const respond = await callHandler(handlers, "tasks.create", {
      title: "Ship feature",
      nodes: [
        {
          nodeId: "plan",
          roleId: "coder",
          targetId: "codely-local",
          task: "Plan the work",
        },
        {
          nodeId: "code",
          roleId: "coder",
          targetId: "codely-local",
          task: "Write the code",
        },
      ],
      edges: [{ from: "plan", to: "code" }],
    });

    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        task: expect.objectContaining({
          title: "Ship feature",
          status: "queued",
        }),
      }),
    );
    expect(tasksStore.list()).toHaveLength(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "task.updated",
      }),
    );
  });

  it("rejects cyclic task graphs", async () => {
    const respond = await callHandler(handlers, "tasks.create", {
      title: "Cycle",
      nodes: [
        {
          nodeId: "a",
          roleId: "coder",
          targetId: "codely-local",
          task: "A",
        },
        {
          nodeId: "b",
          roleId: "coder",
          targetId: "codely-local",
          task: "B",
        },
      ],
      edges: [
        { from: "a", to: "b" },
        { from: "b", to: "a" },
      ],
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("starts queued tasks via the scheduler", async () => {
    const created = tasksStore.create({
      id: "task-run",
      title: "Run task",
      status: "queued",
      nodes: {
        only: {
          nodeId: "only",
          roleId: "coder",
          targetId: "codely-local",
          task: "Run it",
          status: "queued",
        },
      },
      edges: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const respond = await callHandler(handlers, "tasks.run", {
      taskId: created.id,
    });

    expect(runTask).toHaveBeenCalledWith(created.id);
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        started: true,
      }),
    );
  });

  it("rejects deleting running tasks", async () => {
    tasksStore.create({
      id: "task-delete",
      title: "Delete task",
      status: "running",
      nodes: {
        only: {
          nodeId: "only",
          roleId: "coder",
          targetId: "codely-local",
          task: "Run it",
          status: "running",
        },
      },
      edges: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });
    isTaskRunning.mockReturnValue(true);

    const respond = await callHandler(handlers, "tasks.delete", {
      taskId: "task-delete",
    });

    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("plans tasks through the orchestration service", async () => {
    const respond = await callHandler(handlers, "tasks.plan", {
      sessionKey: "main",
      goal: "Build the rollout plan",
      roleId: "coder",
      plannerTargetId: "codely-local",
      plannerMode: "plan-only",
    });

    expect(orchestrationService.planTask).toHaveBeenCalledWith({
      sessionKey: "main",
      goal: "Build the rollout plan",
      roleId: "coder",
      plannerTargetId: "codely-local",
      plannerMode: "plan-only",
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        rawText: '{"title":"Plan","nodes":[],"edges":[]}',
        parsedPlan: expect.objectContaining({ title: "Plan" }),
      }),
    );
  });
});
