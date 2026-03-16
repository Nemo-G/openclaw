import type { OrchestrationService } from "../../infra/orchestration-service.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { RolesStore } from "../task-orchestration/roles-store.js";
import { TaskScheduler } from "../task-orchestration/scheduler.js";
import { TargetsStore } from "../task-orchestration/targets-store.js";
import {
  materializeTaskFromPlan,
  normalizeTaskPlanDefinition,
} from "../task-orchestration/task-definition.js";
import { TasksStore } from "../task-orchestration/tasks-store.js";
import type { TaskSchedulerEvent } from "../task-orchestration/types.js";
import type { GatewayRequestHandlers } from "./types.js";

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

export function createTasksHandlers(deps: {
  targetsStore: TargetsStore;
  rolesStore: RolesStore;
  tasksStore: TasksStore;
  scheduler: TaskScheduler;
  emit: (event: TaskSchedulerEvent) => void;
  orchestrationService?: OrchestrationService;
}): GatewayRequestHandlers {
  return {
    "tasks.list": ({ respond }) => {
      respond(true, { items: deps.tasksStore.list() });
    },
    "tasks.get": ({ params, respond }) => {
      const taskId = readString(isObj(params) ? params.taskId : undefined);
      if (!taskId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "taskId is required"));
        return;
      }
      respond(true, { task: deps.tasksStore.get(taskId) });
    },
    "tasks.create": ({ params, respond }) => {
      if (!isObj(params)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "task payload is required"),
        );
        return;
      }
      const title = readString(params.title);
      if (!title) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "title is required"));
        return;
      }
      const normalized = normalizeTaskPlanDefinition(params);
      if (!normalized.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, normalized.error));
        return;
      }
      const materialized = materializeTaskFromPlan(normalized.plan, deps);
      if (!materialized.ok) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, materialized.error));
        return;
      }
      const created = deps.tasksStore.create(materialized.task);
      deps.emit({ type: "task.updated", task: created });
      respond(true, { ok: true, task: created });
    },
    "tasks.plan": async ({ params, respond }) => {
      if (!isObj(params)) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey and goal are required"),
        );
        return;
      }
      const sessionKey = readString(params.sessionKey);
      const goal = readString(params.goal);
      if (!sessionKey || !goal) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "sessionKey and goal are required"),
        );
        return;
      }
      const plannerMode =
        params.plannerMode === "plan-only" || params.plannerMode === "plan-and-run"
          ? params.plannerMode
          : undefined;
      if (params.plannerMode !== undefined && !plannerMode) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            'plannerMode must be "plan-only" or "plan-and-run"',
          ),
        );
        return;
      }
      if (!deps.orchestrationService) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.UNAVAILABLE, "orchestration planner is unavailable"),
        );
        return;
      }
      try {
        const result = await deps.orchestrationService.planTask({
          sessionKey,
          goal,
          roleId: readString(params.roleId) ?? undefined,
          plannerTargetId: readString(params.plannerTargetId) ?? undefined,
          plannerMode,
        });
        respond(true, {
          rawText: result.rawText,
          parsedPlan: result.parsedPlan,
          parseError: result.parseError,
          binding: result.binding,
        });
      } catch (error) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            error instanceof Error ? error.message : String(error),
          ),
        );
      }
    },
    "tasks.run": ({ params, respond, context }) => {
      const rawId = readString(isObj(params) ? params.taskId : undefined);
      if (!rawId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "taskId is required"));
        return;
      }
      const taskId = deps.tasksStore.resolveId(rawId);
      if (!taskId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Unknown task: ${rawId}`));
        return;
      }
      const task = deps.tasksStore.get(taskId)!;
      if (deps.scheduler.isTaskRunning(taskId)) {
        respond(true, { ok: true, started: false, task });
        return;
      }
      if (task.status !== "queued") {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.INVALID_REQUEST,
            `Task is not runnable from status "${task.status}"`,
          ),
        );
        return;
      }
      void deps.scheduler.runTask(taskId).catch((error) => {
        context.logGateway.error(`task scheduler failed (${taskId}): ${String(error)}`);
      });
      respond(true, { ok: true, started: true, task: deps.tasksStore.get(taskId) });
    },
    "tasks.cancel": async ({ params, respond }) => {
      const rawId = readString(isObj(params) ? params.taskId : undefined);
      if (!rawId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "taskId is required"));
        return;
      }
      const taskId = deps.tasksStore.resolveId(rawId);
      if (!taskId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Unknown task: ${rawId}`));
        return;
      }
      await deps.scheduler.cancelTask(taskId);
      respond(true, { ok: true, task: deps.tasksStore.get(taskId) });
    },
    "tasks.delete": ({ params, respond }) => {
      const rawId = readString(isObj(params) ? params.taskId : undefined);
      if (!rawId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "taskId is required"));
        return;
      }
      const taskId = deps.tasksStore.resolveId(rawId);
      if (!taskId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, `Unknown task: ${rawId}`));
        return;
      }
      const task = deps.tasksStore.get(taskId)!;
      if (deps.scheduler.isTaskRunning(taskId) || task.status === "running") {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "Cancel the running task before deleting it"),
        );
        return;
      }
      const deleted = deps.tasksStore.delete(taskId);
      if (deleted) {
        deps.emit({ type: "task.deleted", taskId });
      }
      respond(true, { ok: true, deleted });
    },
  };
}
