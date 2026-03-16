import type { Target } from "../gateway/task-orchestration/types.js";
import { normalizeAgentId } from "../routing/session-key.js";
import {
  normalizeSessionOrchestrationBinding,
  type OrchestrationCatalog,
  type SessionOrchestrationBinding,
} from "./orchestration-catalog-service.js";

export type ResolveOrchestrationSetupTargetParams = {
  targetId: string;
  existingTarget?: Target;
  backendId?: string;
  agentId?: string;
  cwd?: string;
  fallbackCwd?: string;
  remoteEndpointId?: string;
  maxActiveRuns?: number;
};

export function resolveOrchestrationSetupTarget(
  params: ResolveOrchestrationSetupTargetParams,
): { ok: true; target: Target } | { ok: false; error: string } {
  const backendId = params.backendId ?? params.existingTarget?.backendId;
  if (!backendId) {
    return { ok: false, error: "backendId is required when creating a new target" };
  }

  const agentId = params.agentId ?? params.existingTarget?.agentId;
  if (!agentId) {
    return { ok: false, error: "agentId is required when creating a new target" };
  }

  const cwd = params.cwd ?? params.existingTarget?.cwd ?? params.fallbackCwd;
  if (!cwd) {
    return { ok: false, error: "cwd is required when creating a new target" };
  }

  return {
    ok: true,
    target: {
      targetId: params.targetId,
      backendId,
      agentId: normalizeAgentId(agentId),
      cwd,
      ...((params.remoteEndpointId ?? params.existingTarget?.remoteEndpointId)
        ? {
            remoteEndpointId: params.remoteEndpointId ?? params.existingTarget?.remoteEndpointId,
          }
        : {}),
      concurrency: {
        maxActiveRuns: Math.max(
          1,
          Math.floor(
            params.maxActiveRuns ?? params.existingTarget?.concurrency?.maxActiveRuns ?? 1,
          ),
        ),
      },
    },
  };
}

export function resolveOrchestrationSetupBinding(params: {
  catalog: OrchestrationCatalog;
  currentBinding?: SessionOrchestrationBinding;
  targetId: string;
  roleId?: string;
  plannerMode?: SessionOrchestrationBinding["plannerMode"];
}): { ok: true; binding: SessionOrchestrationBinding } | { ok: false; error: string } {
  const roleId =
    params.roleId ?? params.currentBinding?.roleId ?? params.catalog.defaultPlannerRoleId;
  if (!roleId) {
    return {
      ok: false,
      error: "No planner role is available. Create one first or pass --role <roleId>.",
    };
  }
  if (!params.catalog.roles.some((role) => role.roleId === roleId)) {
    return {
      ok: false,
      error: `Unknown orchestration role: ${roleId}`,
    };
  }
  const binding = normalizeSessionOrchestrationBinding({
    roleId,
    plannerTargetId: params.targetId,
    plannerMode: params.plannerMode ?? params.currentBinding?.plannerMode ?? "plan-only",
  });
  if (!binding) {
    return {
      ok: false,
      error: "Failed to build planner binding.",
    };
  }
  return { ok: true, binding };
}
