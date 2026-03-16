import type { Role, Target } from "../gateway/task-orchestration/types.js";

export const ORCHESTRATION_PLANNER_OUTPUT_SCHEMA_VERSION = "openclaw.task-plan.v1" as const;

const KNOWN_ORCHESTRATION_BACKENDS = ["acpx", "codely-acp", "codely-acp-ws", "codely-cli"] as const;
const PLANNER_NODE_FIELDS = ["nodeId", "roleId", "targetId", "task"] as const;

export type SessionOrchestrationPlannerMode = "plan-only" | "plan-and-run";

export type SessionOrchestrationBinding = {
  roleId?: string;
  plannerTargetId?: string;
  plannerMode?: SessionOrchestrationPlannerMode;
};

export type OrchestrationCatalog = {
  roles: Role[];
  targets: Target[];
  supportedBackends: string[];
  plannerOutputSchemaVersion: typeof ORCHESTRATION_PLANNER_OUTPUT_SCHEMA_VERSION;
  schedulerPolicy: {
    graphType: "dag";
    nodeFields: string[];
    targetConcurrency: "target.concurrency.maxActiveRuns";
    workerSessionReuse: "per-node-ephemeral";
    executionContext: "role.preamble + target.backendId + target.cwd";
  };
  defaultPlannerRoleId?: string;
  defaultPlannerTargetId?: string;
};

export type OrchestrationCatalogProvider = {
  getCatalog: () => OrchestrationCatalog;
  getSessionBinding: (sessionKey: string) => SessionOrchestrationBinding | undefined;
  getRole: (roleId: string) => Role | undefined;
  getTarget: (targetId: string) => Target | undefined;
};

let activeProvider: OrchestrationCatalogProvider | null = null;

function normalizeBindingId(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeSessionOrchestrationBinding(
  binding: SessionOrchestrationBinding | null | undefined,
): SessionOrchestrationBinding | undefined {
  if (!binding) {
    return undefined;
  }
  const roleId = normalizeBindingId(binding.roleId);
  const plannerTargetId = normalizeBindingId(binding.plannerTargetId);
  const plannerMode =
    binding.plannerMode === "plan-only" || binding.plannerMode === "plan-and-run"
      ? binding.plannerMode
      : undefined;
  if (!roleId && !plannerTargetId && !plannerMode) {
    return undefined;
  }
  return {
    ...(roleId ? { roleId } : {}),
    ...(plannerTargetId ? { plannerTargetId } : {}),
    ...(plannerMode ? { plannerMode } : {}),
  };
}

export function hasSessionOrchestrationBinding(
  binding: SessionOrchestrationBinding | null | undefined,
): boolean {
  return Boolean(normalizeSessionOrchestrationBinding(binding));
}

export function buildOrchestrationCatalog(params: {
  roles: Role[];
  targets: Target[];
}): OrchestrationCatalog {
  const roles = params.roles.map((role) => ({ ...role }));
  const targets = params.targets.map((target) => ({ ...target }));
  const supportedBackends = Array.from(
    new Set([
      ...KNOWN_ORCHESTRATION_BACKENDS,
      ...targets
        .map((target) => target.backendId?.trim())
        .filter((backendId): backendId is string => Boolean(backendId)),
    ]),
  );
  const defaultPlannerTargetId = targets[0]?.targetId;
  const defaultPlannerRoleId = roles[0]?.roleId;
  return {
    roles,
    targets,
    supportedBackends,
    plannerOutputSchemaVersion: ORCHESTRATION_PLANNER_OUTPUT_SCHEMA_VERSION,
    schedulerPolicy: {
      graphType: "dag",
      nodeFields: [...PLANNER_NODE_FIELDS],
      targetConcurrency: "target.concurrency.maxActiveRuns",
      workerSessionReuse: "per-node-ephemeral",
      executionContext: "role.preamble + target.backendId + target.cwd",
    },
    ...(defaultPlannerRoleId ? { defaultPlannerRoleId } : {}),
    ...(defaultPlannerTargetId ? { defaultPlannerTargetId } : {}),
  };
}

export function setOrchestrationCatalogProvider(
  provider: OrchestrationCatalogProvider | null,
): void {
  activeProvider = provider;
}

export function getOrchestrationCatalogProvider(): OrchestrationCatalogProvider | null {
  return activeProvider;
}
