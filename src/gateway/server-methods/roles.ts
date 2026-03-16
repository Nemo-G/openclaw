import { ErrorCodes, errorShape } from "../protocol/index.js";
import { RolesStore } from "../task-orchestration/roles-store.js";
import type { Role } from "../task-orchestration/types.js";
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

function parseRoleInput(params: unknown): Role | string {
  if (!isObj(params)) {
    return "role payload is required";
  }
  const roleId = readString(params.roleId);
  const title = readString(params.title);
  if (!roleId || !title || typeof params.preamble !== "string") {
    return "roleId, title, and preamble are required";
  }
  const labels = readStringArray(params.labels);
  if (params.labels !== undefined && labels === undefined) {
    return "labels must be an array of strings";
  }
  return {
    roleId,
    title,
    preamble: params.preamble,
    ...(labels ? { labels } : {}),
  };
}

export function createRolesHandlers(deps: { store: RolesStore }): GatewayRequestHandlers {
  return {
    "roles.list": ({ respond }) => {
      respond(true, { items: deps.store.list() });
    },
    "roles.get": ({ params, respond }) => {
      const roleId = readString(isObj(params) ? params.roleId : undefined);
      if (!roleId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "roleId is required"));
        return;
      }
      respond(true, { role: deps.store.get(roleId) });
    },
    "roles.create": ({ params, respond }) => {
      const parsed = parseRoleInput(params);
      if (typeof parsed === "string") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, parsed));
        return;
      }
      const role = deps.store.set(parsed);
      respond(true, { ok: true, role });
    },
    "roles.delete": ({ params, respond }) => {
      const roleId = readString(isObj(params) ? params.roleId : undefined);
      if (!roleId) {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "roleId is required"));
        return;
      }
      respond(true, { ok: true, deleted: deps.store.delete(roleId) });
    },
  };
}
