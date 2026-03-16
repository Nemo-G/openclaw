import { afterEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import type { TaskPlanDefinition } from "../../gateway/task-orchestration/task-definition.js";
import {
  setOrchestrationService,
  type OrchestrationService,
} from "../../infra/orchestration-service.js";
import { handleCommands } from "./commands.js";
import { buildCommandTestParams } from "./commands.test-harness.js";

function buildParams(commandBody: string, workspaceDir?: string) {
  return buildCommandTestParams(
    commandBody,
    {
      commands: { text: true },
      channels: { whatsapp: { allowFrom: ["*"] } },
    } as OpenClawConfig,
    undefined,
    workspaceDir ? { workspaceDir } : undefined,
  );
}

function buildService(): OrchestrationService {
  const parsedPlan: TaskPlanDefinition = {
    title: "Ship feature",
    nodes: [
      {
        nodeId: "implement",
        roleId: "reviewer",
        targetId: "local-codex",
        task: "Implement the change",
      },
    ],
    edges: [],
  };
  return {
    getCatalog: () => ({
      roles: [
        {
          roleId: "reviewer",
          title: "Code Reviewer",
          preamble: "Review with precision.",
        },
      ],
      targets: [
        {
          targetId: "local-codex",
          agentId: "codex",
          backendId: "codely-cli",
          cwd: "/repo",
        },
      ],
      supportedBackends: ["codely-cli"],
      plannerOutputSchemaVersion: "openclaw.task-plan.v1",
      schedulerPolicy: {
        graphType: "dag",
        nodeFields: ["nodeId", "roleId", "targetId", "task"],
        targetConcurrency: "target.concurrency.maxActiveRuns",
        workerSessionReuse: "per-node-ephemeral",
        executionContext: "role.preamble + target.backendId + target.cwd",
      },
      defaultPlannerRoleId: "reviewer",
      defaultPlannerTargetId: "local-codex",
    }),
    listRoles: () => [
      {
        roleId: "reviewer",
        title: "Code Reviewer",
        preamble: "Review with precision.",
      },
    ],
    getRole: (roleId) =>
      roleId === "reviewer"
        ? {
            roleId: "reviewer",
            title: "Code Reviewer",
            preamble: "Review with precision.",
          }
        : undefined,
    createRole: vi.fn((role) => role),
    deleteRole: vi.fn(() => true),
    listTargets: () => [
      {
        targetId: "local-codex",
        agentId: "codex",
        backendId: "codely-cli",
        cwd: "/repo",
      },
    ],
    getTarget: (targetId) =>
      targetId === "local-codex"
        ? {
            targetId: "local-codex",
            agentId: "codex",
            backendId: "codely-cli",
            cwd: "/repo",
          }
        : undefined,
    createTarget: vi.fn((target) => target),
    deleteTarget: vi.fn(() => true),
    probeTarget: vi.fn(async () => ({ backend: "codely-cli" })),
    listExecutors: () => [
      {
        executorId: "reviewer@local-codex",
        roleId: "reviewer",
        targetId: "local-codex",
        title: "Code Reviewer",
        agentId: "codex",
        backendId: "codely-cli",
        cwd: "/repo",
      },
    ],
    planTask: vi.fn(async ({ sessionKey }) => ({
      rawText: JSON.stringify(parsedPlan),
      parsedPlan,
      binding: {
        roleId: "reviewer",
        plannerTargetId: "local-codex",
        plannerMode: "plan-only",
      },
      role: {
        roleId: "reviewer",
        title: "Code Reviewer",
        preamble: "Review with precision.",
      },
      plannerTarget: {
        targetId: "local-codex",
        agentId: "codex",
        backendId: "codely-cli",
        cwd: "/repo",
      },
      ...(sessionKey ? {} : {}),
    })),
    listTasks: () => [],
    getTask: vi.fn(() => undefined),
    createTaskFromPlan: vi.fn(() => ({
      id: "task-1",
      title: "Ship feature",
      status: "queued",
      nodes: {
        implement: {
          nodeId: "implement",
          roleId: "reviewer",
          targetId: "local-codex",
          task: "Implement the change",
          status: "queued",
        },
      },
      edges: [],
      createdAt: 1,
      updatedAt: 1,
    })),
    runTask: vi.fn(() => ({
      started: true,
      task: {
        id: "task-1",
        title: "Ship feature",
        status: "queued",
        nodes: {
          implement: {
            nodeId: "implement",
            roleId: "reviewer",
            targetId: "local-codex",
            task: "Implement the change",
            status: "queued",
          },
        },
        edges: [],
        createdAt: 1,
        updatedAt: 1,
      },
    })),
    cancelTask: vi.fn(async () => undefined),
    deleteTask: vi.fn(() => true),
  };
}

afterEach(() => {
  setOrchestrationService(null);
});

describe("handleOrchestrationCommand", () => {
  it("renders catalog summaries", async () => {
    setOrchestrationService(buildService());
    const params = buildParams("/orch catalog");

    const result = await handleCommands(params);

    expect(result.shouldContinue).toBe(false);
    expect(result.reply?.text).toContain("Catalog: 1 roles, 1 targets");
    expect(result.reply?.text).toContain("reviewer");
    expect(result.reply?.text).toContain("local-codex");
  });

  it("persists planner binding on the session", async () => {
    setOrchestrationService(buildService());
    const params = buildParams(
      "/orch bind --role reviewer --target local-codex --mode plan-and-run",
    );
    params.sessionEntry = { sessionId: "sess-1", updatedAt: 1 };
    params.sessionStore = {
      [params.sessionKey]: params.sessionEntry,
    };

    const result = await handleCommands(params);

    expect(result.reply?.text).toContain("Planner binding:");
    expect(params.sessionEntry.orchestration).toEqual({
      roleId: "reviewer",
      plannerTargetId: "local-codex",
      plannerMode: "plan-and-run",
    });
  });

  it("plans and starts tasks from chat commands", async () => {
    const service = buildService();
    setOrchestrationService(service);
    const params = buildParams('/orch run "Ship the reviewer workflow"');

    const result = await handleCommands(params);

    expect(service.planTask).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionKey: params.sessionKey,
        goal: "Ship the reviewer workflow",
      }),
    );
    expect(service.createTaskFromPlan).toHaveBeenCalled();
    expect(service.runTask).toHaveBeenCalledWith("task-1");
    expect(result.reply?.text).toContain("Task started.");
    expect(result.reply?.text).toContain("Ship feature");
  });

  it("sets up a target from the current workspace and binds the session", async () => {
    const service = buildService();
    setOrchestrationService(service);
    const params = buildParams(
      "/orch setup codely-source --backend codely-cli --agent codely --bind --probe",
      "/workspace/qwen-code",
    );
    params.sessionEntry = { sessionId: "sess-1", updatedAt: 1 };
    params.sessionStore = {
      [params.sessionKey]: params.sessionEntry,
    };

    const result = await handleCommands(params);

    expect(service.createTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        targetId: "codely-source",
        backendId: "codely-cli",
        agentId: "codely",
        cwd: "/workspace/qwen-code",
        concurrency: { maxActiveRuns: 1 },
      }),
    );
    expect(service.probeTarget).toHaveBeenCalledWith("codely-source");
    expect(params.sessionEntry.orchestration).toEqual({
      roleId: "reviewer",
      plannerTargetId: "codely-source",
      plannerMode: "plan-only",
    });
    expect(result.reply?.text).toContain("Setup complete.");
    expect(result.reply?.text).toContain("Probe: ready (codely-cli)");
  });
});
