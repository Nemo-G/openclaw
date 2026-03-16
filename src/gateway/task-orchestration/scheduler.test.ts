import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionManager } from "../../acp/control-plane/manager.js";
import { RolesStore } from "./roles-store.js";
import { TaskScheduler } from "./scheduler.js";
import { TargetsStore } from "./targets-store.js";
import { TasksStore } from "./tasks-store.js";
import type { TaskSchedulerEvent } from "./types.js";

describe("TaskScheduler", () => {
  let tmpDir: string;
  let targetsStore: TargetsStore;
  let rolesStore: RolesStore;
  let tasksStore: TasksStore;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "task-scheduler-test-"));
    targetsStore = new TargetsStore(path.join(tmpDir, "targets.json"));
    rolesStore = new RolesStore(path.join(tmpDir, "roles.json"));
    tasksStore = new TasksStore(path.join(tmpDir, "tasks.json"));
    await Promise.all([targetsStore.init(), rolesStore.init(), tasksStore.init()]);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createManagerMock(overrides: Partial<AcpSessionManager> = {}): AcpSessionManager {
    return {
      resolveSession: vi.fn(() => ({ kind: "none", sessionKey: "none" })),
      initializeSession: vi.fn(async () => ({
        runtime: {} as never,
        handle: {
          sessionKey: "session-key",
          backend: "codely-acp",
          runtimeSessionName: "runtime-session",
        },
        meta: {
          backend: "codely-acp",
          agent: "codely",
          runtimeSessionName: "runtime-session",
          mode: "persistent",
          state: "idle",
          lastActivityAt: Date.now(),
        },
      })),
      updateSessionRuntimeOptions: vi.fn(async () => ({})),
      runTurn: vi.fn(async () => {}),
      cancelSession: vi.fn(async () => {}),
      closeSession: vi.fn(async () => ({
        runtimeClosed: true,
        metaCleared: false,
      })),
      ...overrides,
    } as unknown as AcpSessionManager;
  }

  async function seedBaseStores(params: { maxActiveRuns?: number }) {
    targetsStore.set({
      targetId: "codely-local",
      backendId: "codely-acp",
      agentId: "codely",
      cwd: "/tmp/workspace",
      concurrency: { maxActiveRuns: params.maxActiveRuns ?? 1 },
    });
    rolesStore.set({
      roleId: "coder",
      title: "Coder",
      preamble: "Implement the requested task.",
    });
  }

  it("executes a linear DAG and stores node results", async () => {
    await seedBaseStores({ maxActiveRuns: 1 });
    tasksStore.create({
      id: "task-linear",
      title: "Linear task",
      status: "queued",
      nodes: {
        plan: {
          nodeId: "plan",
          roleId: "coder",
          targetId: "codely-local",
          task: "Plan the task",
          status: "queued",
        },
        code: {
          nodeId: "code",
          roleId: "coder",
          targetId: "codely-local",
          task: "Write the code",
          status: "queued",
        },
      },
      edges: [{ from: "plan", to: "code" }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const manager = createManagerMock({
      runTurn: vi.fn(async (input) => {
        await input.onEvent?.({
          type: "text_delta",
          text: `done:${input.requestId}`,
          stream: "output",
        });
        await input.onEvent?.({ type: "done", stopReason: "end_turn" });
      }),
    });
    const emitted: TaskSchedulerEvent[] = [];
    const scheduler = new TaskScheduler({
      targetsStore,
      rolesStore,
      tasksStore,
      acpManager: manager,
      cfg: () => ({ acp: { enabled: true, backend: "codely-acp" } }),
      emit: (event) => {
        emitted.push(event);
      },
    });

    await scheduler.runTask("task-linear");

    const task = tasksStore.get("task-linear");
    expect(task?.status).toBe("done");
    expect(task?.nodes.plan.status).toBe("done");
    expect(task?.nodes.code.status).toBe("done");
    expect(task?.nodes.plan.result).toContain("done:task-linear/plan/");
    expect(task?.nodes.code.result).toContain("done:task-linear/code/");
    expect(emitted.some((event) => event.type === "task.node.updated")).toBe(true);
  });

  it("marks dependent work as blocked when an upstream node fails", async () => {
    await seedBaseStores({ maxActiveRuns: 1 });
    tasksStore.create({
      id: "task-blocked",
      title: "Blocked task",
      status: "queued",
      nodes: {
        plan: {
          nodeId: "plan",
          roleId: "coder",
          targetId: "codely-local",
          task: "Fail the task",
          status: "queued",
        },
        review: {
          nodeId: "review",
          roleId: "coder",
          targetId: "codely-local",
          task: "Review the result",
          status: "queued",
        },
      },
      edges: [{ from: "plan", to: "review" }],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    const manager = createManagerMock({
      runTurn: vi.fn(async (input) => {
        if (input.requestId.includes("/plan/")) {
          throw new Error("planner failed");
        }
        await input.onEvent?.({ type: "done", stopReason: "end_turn" });
      }),
    });
    const scheduler = new TaskScheduler({
      targetsStore,
      rolesStore,
      tasksStore,
      acpManager: manager,
      cfg: () => ({ acp: { enabled: true, backend: "codely-acp" } }),
      emit: () => {},
    });

    await scheduler.runTask("task-blocked");

    const task = tasksStore.get("task-blocked");
    expect(task?.status).toBe("blocked");
    expect(task?.nodes.plan.status).toBe("error");
    expect(task?.nodes.review.status).toBe("queued");
  });

  it("respects per-target concurrency limits", async () => {
    await seedBaseStores({ maxActiveRuns: 1 });
    tasksStore.create({
      id: "task-concurrency",
      title: "Concurrency task",
      status: "queued",
      nodes: {
        first: {
          nodeId: "first",
          roleId: "coder",
          targetId: "codely-local",
          task: "First branch",
          status: "queued",
        },
        second: {
          nodeId: "second",
          roleId: "coder",
          targetId: "codely-local",
          task: "Second branch",
          status: "queued",
        },
      },
      edges: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    let inFlight = 0;
    let maxInFlight = 0;
    const manager = createManagerMock({
      runTurn: vi.fn(async (input) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        try {
          await new Promise((resolve) => setTimeout(resolve, 15));
          await input.onEvent?.({ type: "done", stopReason: "end_turn" });
        } finally {
          inFlight -= 1;
        }
      }),
    });
    const scheduler = new TaskScheduler({
      targetsStore,
      rolesStore,
      tasksStore,
      acpManager: manager,
      cfg: () => ({ acp: { enabled: true, backend: "codely-acp" } }),
      emit: () => {},
    });

    await scheduler.runTask("task-concurrency");

    expect(maxInFlight).toBe(1);
    expect(tasksStore.get("task-concurrency")?.status).toBe("done");
  });
});
