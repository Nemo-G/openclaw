import type { Role, Target } from "../gateway/task-orchestration/types.js";
import type {
  OrchestrationCatalog,
  SessionOrchestrationBinding,
  SessionOrchestrationPlannerMode,
} from "./orchestration-catalog-service.js";

export type OrchestrationExecutorSummary = {
  executorId: string;
  roleId: string;
  targetId: string;
  title: string;
  agentId: string;
  backendId: string;
  cwd: string;
};

export type ResolvedOrchestrationPlannerBinding = {
  roleId: string;
  plannerTargetId: string;
  plannerMode: SessionOrchestrationPlannerMode;
};

export function buildOrchestrationExecutorSummaries(
  catalog: OrchestrationCatalog,
): OrchestrationExecutorSummary[] {
  const executors: OrchestrationExecutorSummary[] = [];
  for (const role of catalog.roles) {
    for (const target of catalog.targets) {
      executors.push({
        executorId: `${role.roleId}@${target.targetId}`,
        roleId: role.roleId,
        targetId: target.targetId,
        title: role.title.trim() || role.roleId,
        agentId: target.agentId,
        backendId: target.backendId,
        cwd: target.cwd,
      });
    }
  }
  return executors;
}

export function formatOrchestrationRoleSummary(catalog: OrchestrationCatalog): string {
  if (catalog.roles.length === 0) {
    return "- none registered";
  }
  return catalog.roles
    .map((role) => {
      const title = role.title.trim() || role.roleId;
      const labels =
        Array.isArray(role.labels) && role.labels.length > 0 ? ` [${role.labels.join(", ")}]` : "";
      return `- ${role.roleId}: ${title}${labels}`;
    })
    .join("\n");
}

export function formatOrchestrationTargetSummary(catalog: OrchestrationCatalog): string {
  if (catalog.targets.length === 0) {
    return "- none registered";
  }
  return catalog.targets
    .map((target) => {
      const parts = [`agent=${target.agentId}`, `backend=${target.backendId}`, `cwd=${target.cwd}`];
      if (target.remoteEndpointId) {
        parts.push(`remoteEndpointId=${target.remoteEndpointId}`);
      }
      if (target.concurrency?.maxActiveRuns) {
        parts.push(`maxActiveRuns=${target.concurrency.maxActiveRuns}`);
      }
      return `- ${target.targetId}: ${parts.join(", ")}`;
    })
    .join("\n");
}

function resolvePlannerMode(
  value: SessionOrchestrationBinding["plannerMode"] | undefined,
): SessionOrchestrationPlannerMode {
  return value === "plan-and-run" ? "plan-and-run" : "plan-only";
}

export function resolveOrchestrationPlannerBinding(params: {
  catalog: OrchestrationCatalog;
  binding?: SessionOrchestrationBinding;
  roleId?: string;
  plannerTargetId?: string;
  plannerMode?: SessionOrchestrationBinding["plannerMode"];
}): { ok: true; binding: ResolvedOrchestrationPlannerBinding } | { ok: false; error: string } {
  const roleId = params.roleId ?? params.binding?.roleId ?? params.catalog.defaultPlannerRoleId;
  const plannerTargetId =
    params.plannerTargetId ??
    params.binding?.plannerTargetId ??
    params.catalog.defaultPlannerTargetId;
  if (!roleId) {
    return { ok: false, error: "No orchestration role is available." };
  }
  if (!plannerTargetId) {
    return { ok: false, error: "No orchestration target is available." };
  }
  return {
    ok: true,
    binding: {
      roleId,
      plannerTargetId,
      plannerMode: resolvePlannerMode(params.plannerMode ?? params.binding?.plannerMode),
    },
  };
}

export function buildOrchestrationPlannerPrompt(params: {
  catalog: OrchestrationCatalog;
  binding: SessionOrchestrationBinding;
  role?: Role;
  plannerTarget?: Target;
  promptText: string;
  executionHint?: string;
}): string {
  const plannerMode = resolvePlannerMode(params.binding.plannerMode);
  const plannerNotes: string[] = [
    "You are OpenClaw's orchestration planner.",
    "Return a task DAG JSON plan for the user goal below.",
    "Return JSON only. Do not wrap the result in markdown fences.",
    'Use the shape: {"title": string, "nodes": TaskNode[], "edges": TaskEdge[]}.',
    'Each TaskNode must include "nodeId", "roleId", "targetId", and "task".',
    'Each TaskEdge must include "from" and "to".',
    "Use only roleId and targetId values that exist in the catalog.",
    "The graph must be a DAG with no cycles.",
    "Keep task text concise and implementation-focused.",
    `Planner mode: ${plannerMode}.`,
  ];
  if (params.executionHint?.trim()) {
    plannerNotes.push(params.executionHint.trim());
  }

  const bindingLines = [
    `roleId: ${params.binding.roleId ?? params.catalog.defaultPlannerRoleId ?? "(unset)"}`,
    `plannerTargetId: ${params.binding.plannerTargetId ?? params.catalog.defaultPlannerTargetId ?? "(unset)"}`,
  ];
  if (!params.role && params.binding.roleId) {
    bindingLines.push(`roleStatus: missing (${params.binding.roleId})`);
  }
  if (!params.plannerTarget && params.binding.plannerTargetId) {
    bindingLines.push(`plannerTargetStatus: missing (${params.binding.plannerTargetId})`);
  }

  const sections = [
    plannerNotes.join("\n"),
    `Current planner binding:\n${bindingLines.map((line) => `- ${line}`).join("\n")}`,
    `Available roles:\n${formatOrchestrationRoleSummary(params.catalog)}`,
    `Available targets:\n${formatOrchestrationTargetSummary(params.catalog)}`,
    `Scheduler policy:
- graphType: ${params.catalog.schedulerPolicy.graphType}
- nodeFields: ${params.catalog.schedulerPolicy.nodeFields.join(", ")}
- workerSessionReuse: ${params.catalog.schedulerPolicy.workerSessionReuse}
- targetConcurrency: ${params.catalog.schedulerPolicy.targetConcurrency}
- executionContext: ${params.catalog.schedulerPolicy.executionContext}`,
    `Planner output schema version: ${params.catalog.plannerOutputSchemaVersion}`,
  ];
  if (params.role?.preamble?.trim()) {
    sections.push(`Planner role preamble:\n${params.role.preamble.trim()}`);
  }
  if (params.plannerTarget) {
    sections.push(
      `Planner target summary:
- targetId: ${params.plannerTarget.targetId}
- agentId: ${params.plannerTarget.agentId}
- backendId: ${params.plannerTarget.backendId}
- cwd: ${params.plannerTarget.cwd}`,
    );
  }
  sections.push(`User goal:\n${params.promptText.trim()}`);
  return sections.join("\n\n");
}
