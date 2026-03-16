import crypto from "node:crypto";
import type { AcpSessionManager } from "../acp/control-plane/manager.js";
import type { OpenClawConfig } from "../config/config.js";
import { RolesStore } from "../gateway/task-orchestration/roles-store.js";
import type { TaskScheduler } from "../gateway/task-orchestration/scheduler.js";
import { TargetsStore } from "../gateway/task-orchestration/targets-store.js";
import {
  materializeTaskFromPlan,
  normalizeTaskPlanDefinition,
  type TaskPlanDefinition,
} from "../gateway/task-orchestration/task-definition.js";
import { TasksStore } from "../gateway/task-orchestration/tasks-store.js";
import type {
  Role,
  Target,
  Task,
  TaskSchedulerEvent,
} from "../gateway/task-orchestration/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  buildOrchestrationCatalog,
  type OrchestrationCatalog,
  type SessionOrchestrationBinding,
} from "./orchestration-catalog-service.js";
import {
  buildOrchestrationExecutorSummaries,
  buildOrchestrationPlannerPrompt,
  resolveOrchestrationPlannerBinding,
  type OrchestrationExecutorSummary,
  type ResolvedOrchestrationPlannerBinding,
} from "./orchestration-planner.js";

export type OrchestrationPlanTaskInput = {
  sessionKey: string;
  goal: string;
  roleId?: string;
  plannerTargetId?: string;
  plannerMode?: SessionOrchestrationBinding["plannerMode"];
  executionHint?: string;
};

export type OrchestrationPlanTaskResult = {
  rawText: string;
  parsedPlan?: TaskPlanDefinition;
  parseError?: string;
  binding: ResolvedOrchestrationPlannerBinding;
  role: Role;
  plannerTarget: Target;
};

export type OrchestrationService = {
  getCatalog: () => OrchestrationCatalog;
  listRoles: () => Role[];
  getRole: (roleId: string) => Role | undefined;
  createRole: (role: Role) => Role;
  deleteRole: (roleId: string) => boolean;
  listTargets: () => Target[];
  getTarget: (targetId: string) => Target | undefined;
  createTarget: (target: Target) => Target;
  deleteTarget: (targetId: string) => boolean;
  probeTarget: (targetId: string) => Promise<{ backend: string }>;
  listExecutors: () => OrchestrationExecutorSummary[];
  planTask: (input: OrchestrationPlanTaskInput) => Promise<OrchestrationPlanTaskResult>;
  listTasks: () => Task[];
  getTask: (taskId: string) => Task | undefined;
  createTaskFromPlan: (plan: TaskPlanDefinition, opts?: { title?: string }) => Task;
  runTask: (taskId: string) => { task: Task; started: boolean };
  cancelTask: (taskId: string) => Promise<Task | undefined>;
  deleteTask: (taskId: string) => boolean;
};

function buildRuntimeOptions(target: Target): { cwd?: string; remoteEndpointId?: string } {
  return {
    cwd: target.cwd,
    ...(target.remoteEndpointId ? { remoteEndpointId: target.remoteEndpointId } : {}),
  };
}

function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match?.[1]?.trim() || trimmed;
}

function extractJsonObjectText(text: string): string | null {
  const stripped = stripCodeFences(text);
  if (!stripped) {
    return null;
  }
  if (stripped.startsWith("{") || stripped.startsWith("[")) {
    return stripped;
  }
  let start = -1;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < stripped.length; i++) {
    const char = stripped[i];
    if (start === -1) {
      if (char === "{") {
        start = i;
        depth = 1;
      }
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === "\\") {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) {
      continue;
    }
    if (char === "{") {
      depth += 1;
      continue;
    }
    if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return stripped.slice(start, i + 1).trim();
      }
    }
  }
  return null;
}

function parsePlannerJson(
  rawText: string,
): { ok: true; plan: TaskPlanDefinition } | { ok: false; error: string } {
  const jsonText = extractJsonObjectText(rawText);
  if (!jsonText) {
    return { ok: false, error: "Planner did not return a JSON object." };
  }
  try {
    return normalizeTaskPlanDefinition(JSON.parse(jsonText) as unknown);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

let activeService: OrchestrationService | null = null;

export function setOrchestrationService(service: OrchestrationService | null): void {
  activeService = service;
}

export function getOrchestrationService(): OrchestrationService | null {
  return activeService;
}

export function createOrchestrationService(deps: {
  rolesStore: RolesStore;
  targetsStore: TargetsStore;
  tasksStore: TasksStore;
  scheduler: TaskScheduler;
  acpManager: AcpSessionManager;
  cfg: () => OpenClawConfig;
  emit: (event: TaskSchedulerEvent) => void;
  getSessionBinding: (sessionKey: string) => SessionOrchestrationBinding | undefined;
  log?: {
    error?: (message: string) => void;
  };
}): OrchestrationService {
  const getCatalog = () =>
    buildOrchestrationCatalog({
      roles: deps.rolesStore.list(),
      targets: deps.targetsStore.list(),
    });

  return {
    getCatalog,
    listRoles: () => deps.rolesStore.list(),
    getRole: (roleId) => deps.rolesStore.get(roleId) ?? undefined,
    createRole: (role) => deps.rolesStore.set(role),
    deleteRole: (roleId) => deps.rolesStore.delete(roleId),
    listTargets: () => deps.targetsStore.list(),
    getTarget: (targetId) => deps.targetsStore.get(targetId) ?? undefined,
    createTarget: (target) => deps.targetsStore.set(target),
    deleteTarget: (targetId) => deps.targetsStore.delete(targetId),
    probeTarget: async (targetId) => {
      const target = deps.targetsStore.get(targetId);
      if (!target) {
        throw new Error(`Unknown target: ${targetId}`);
      }
      const cfg = deps.cfg();
      const sessionKey = `agent:${normalizeAgentId(target.agentId)}:acp:probe:${crypto.randomUUID()}`;
      try {
        const initialized = await deps.acpManager.initializeSession({
          cfg,
          sessionKey,
          agent: target.agentId,
          mode: "persistent",
          cwd: target.cwd,
          env: target.env,
          backendId: target.backendId,
          runtimeOptions: buildRuntimeOptions(target),
        });
        return {
          backend: initialized.handle.backend,
        };
      } finally {
        await deps.acpManager.closeSession({
          cfg,
          sessionKey,
          reason: "orchestration.probe",
          clearMeta: true,
          allowBackendUnavailable: true,
          requireAcpSession: false,
        });
      }
    },
    listExecutors: () => buildOrchestrationExecutorSummaries(getCatalog()),
    planTask: async (input) => {
      const goal = input.goal.trim();
      if (!goal) {
        throw new Error("goal is required");
      }
      const catalog = getCatalog();
      const bindingResult = resolveOrchestrationPlannerBinding({
        catalog,
        binding: deps.getSessionBinding(input.sessionKey),
        roleId: input.roleId,
        plannerTargetId: input.plannerTargetId,
        plannerMode: input.plannerMode,
      });
      if (!bindingResult.ok) {
        throw new Error(bindingResult.error);
      }
      const binding = bindingResult.binding;
      const role = deps.rolesStore.get(binding.roleId);
      if (!role) {
        throw new Error(`Unknown orchestration role: ${binding.roleId}`);
      }
      const plannerTarget = deps.targetsStore.get(binding.plannerTargetId);
      if (!plannerTarget) {
        throw new Error(`Unknown planner target: ${binding.plannerTargetId}`);
      }
      const cfg = deps.cfg();
      const sessionKey = `agent:${normalizeAgentId(plannerTarget.agentId)}:acp:orch-plan:${crypto.randomUUID()}`;
      const requestId = `orchestration-plan/${Date.now()}`;
      const prompt = buildOrchestrationPlannerPrompt({
        catalog,
        binding,
        role,
        plannerTarget,
        promptText: goal,
        executionHint:
          input.executionHint ??
          "The orchestration system will validate and optionally execute the plan after you return it. Still output a plan only.",
      });
      let rawText = "";
      try {
        await deps.acpManager.initializeSession({
          cfg,
          sessionKey,
          agent: plannerTarget.agentId,
          mode: "persistent",
          cwd: plannerTarget.cwd,
          env: plannerTarget.env,
          backendId: plannerTarget.backendId,
          runtimeOptions: buildRuntimeOptions(plannerTarget),
        });
        await deps.acpManager.runTurn({
          cfg,
          sessionKey,
          text: prompt,
          mode: "prompt",
          requestId,
          onEvent: (event) => {
            if (event.type !== "text_delta") {
              return;
            }
            if (event.stream && event.stream !== "output") {
              return;
            }
            rawText += event.text;
          },
        });
      } finally {
        await deps.acpManager.closeSession({
          cfg,
          sessionKey,
          reason: "orchestration-plan-terminal",
          clearMeta: false,
          allowBackendUnavailable: true,
          requireAcpSession: false,
        });
      }

      const parsed = parsePlannerJson(rawText);
      if (!parsed.ok) {
        return {
          rawText,
          parseError: parsed.error,
          binding,
          role,
          plannerTarget,
        };
      }
      const materialized = materializeTaskFromPlan(parsed.plan, deps);
      if (!materialized.ok) {
        return {
          rawText,
          parseError: materialized.error,
          binding,
          role,
          plannerTarget,
        };
      }
      return {
        rawText,
        parsedPlan: parsed.plan,
        binding,
        role,
        plannerTarget,
      };
    },
    listTasks: () => deps.tasksStore.list(),
    getTask: (taskId) => deps.tasksStore.get(taskId) ?? undefined,
    createTaskFromPlan: (plan, opts) => {
      const nextPlan = opts?.title?.trim() ? { ...plan, title: opts.title.trim() } : plan;
      const materialized = materializeTaskFromPlan(nextPlan, deps);
      if (!materialized.ok) {
        throw new Error(materialized.error);
      }
      const created = deps.tasksStore.create(materialized.task);
      deps.emit({ type: "task.updated", task: created });
      return created;
    },
    runTask: (taskId) => {
      const task = deps.tasksStore.get(taskId);
      if (!task) {
        throw new Error(`Unknown task: ${taskId}`);
      }
      if (deps.scheduler.isTaskRunning(taskId)) {
        return { task, started: false };
      }
      if (task.status !== "queued") {
        throw new Error(`Task is not runnable from status "${task.status}"`);
      }
      void deps.scheduler.runTask(taskId).catch((error) => {
        deps.log?.error?.(`task scheduler failed (${taskId}): ${String(error)}`);
      });
      return {
        task: deps.tasksStore.get(taskId) ?? task,
        started: true,
      };
    },
    cancelTask: async (taskId) => {
      if (!deps.tasksStore.get(taskId)) {
        throw new Error(`Unknown task: ${taskId}`);
      }
      await deps.scheduler.cancelTask(taskId);
      return deps.tasksStore.get(taskId) ?? undefined;
    },
    deleteTask: (taskId) => {
      const task = deps.tasksStore.get(taskId);
      if (!task) {
        throw new Error(`Unknown task: ${taskId}`);
      }
      const deleted = deps.tasksStore.delete(taskId);
      if (deleted) {
        deps.emit({ type: "task.deleted", taskId });
      }
      return deleted;
    },
  };
}
