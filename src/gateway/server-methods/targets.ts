import crypto from "node:crypto";
import type { AcpSessionManager } from "../../acp/control-plane/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { ErrorCodes, errorShape } from "../protocol/index.js";
import { TargetsStore } from "../task-orchestration/targets-store.js";
import type { Target } from "../task-orchestration/types.js";
import type { GatewayRequestHandlers } from "./types.js";

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readStringArray(value: unknown): string[] | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  const next = value
    .map((entry) => (typeof entry === "string" ? entry.trim() : ""))
    .filter((entry) => entry.length > 0);
  return next.length > 0 ? next : [];
}

function readEnvRecord(value: unknown): Record<string, string> | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!isObj(value)) {
    return undefined;
  }
  const next: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      return undefined;
    }
    next[key] = entry;
  }
  return next;
}

function parseTargetInput(params: unknown): Target | string {
  if (!isObj(params)) {
    return "target payload is required";
  }
  const targetId = readString(params.targetId);
  const backendId = readString(params.backendId);
  const agentId = readString(params.agentId);
  const cwd = readString(params.cwd);
  if (!targetId || !backendId || !agentId || !cwd) {
    return "targetId, backendId, agentId, and cwd are required strings";
  }
  const remoteEndpointId =
    params.remoteEndpointId === undefined ? undefined : readString(params.remoteEndpointId);
  if (params.remoteEndpointId !== undefined && !remoteEndpointId) {
    return "remoteEndpointId must be a non-empty string when provided";
  }
  const labels = readStringArray(params.labels);
  if (params.labels !== undefined && labels === undefined) {
    return "labels must be an array of strings";
  }
  const env = readEnvRecord(params.env);
  if (params.env !== undefined && env === undefined) {
    return "env must be an object of string values";
  }
  let concurrency: Target["concurrency"];
  if (params.concurrency !== undefined) {
    if (!isObj(params.concurrency) || typeof params.concurrency.maxActiveRuns !== "number") {
      return "concurrency.maxActiveRuns must be a number";
    }
    const maxActiveRuns = Math.max(1, Math.floor(params.concurrency.maxActiveRuns));
    concurrency = { maxActiveRuns };
  }
  return {
    targetId,
    backendId,
    agentId: normalizeAgentId(agentId),
    cwd,
    ...(remoteEndpointId ? { remoteEndpointId } : {}),
    ...(labels ? { labels } : {}),
    ...(env ? { env } : {}),
    ...(concurrency ? { concurrency } : {}),
  };
}

export function createTargetsHandlers(deps: {
  store: TargetsStore;
  acpManager: AcpSessionManager;
  cfg: () => OpenClawConfig;
}): GatewayRequestHandlers {
  return {
    "targets.list": ({ respond }) => {
      respond(true, { items: deps.store.list() });
    },
    "targets.get": ({ params, respond }) => {
      const targetId = readString(isObj(params) ? params.targetId : undefined);
      if (!targetId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "targetId is required"));
        return;
      }
      respond(true, { target: deps.store.get(targetId) });
    },
    "targets.create": ({ params, respond }) => {
      const parsed = parseTargetInput(params);
      if (typeof parsed === "string") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed));
        return;
      }
      const target = deps.store.set(parsed);
      respond(true, { ok: true, target });
    },
    "targets.delete": ({ params, respond }) => {
      const targetId = readString(isObj(params) ? params.targetId : undefined);
      if (!targetId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "targetId is required"));
        return;
      }
      respond(true, { ok: true, deleted: deps.store.delete(targetId) });
    },
    "targets.probe": async ({ params, respond }) => {
      const targetId = readString(isObj(params) ? params.targetId : undefined);
      if (!targetId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "targetId is required"));
        return;
      }
      const target = deps.store.get(targetId);
      if (!target) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, `Unknown target: ${targetId}`),
        );
        return;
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
          runtimeOptions: {
            cwd: target.cwd,
            ...(target.remoteEndpointId ? { remoteEndpointId: target.remoteEndpointId } : {}),
          },
        });
        await deps.acpManager.closeSession({
          cfg,
          sessionKey,
          reason: "targets.probe",
          clearMeta: true,
          allowBackendUnavailable: true,
          requireAcpSession: false,
        });
        respond(true, {
          ok: true,
          backend: initialized.handle.backend,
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
  };
}
