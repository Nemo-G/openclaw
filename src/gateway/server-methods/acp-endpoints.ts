import { ErrorCodes, errorShape } from "../protocol/index.js";
import type { GatewayRequestHandlers } from "./types.js";

function isObj(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function createAcpEndpointHandlers(deps: {
  getEndpointStore: () => import("../acp-endpoints/store.js").AcpEndpointStore | null;
}): GatewayRequestHandlers {
  function requireStore(respond: Parameters<GatewayRequestHandlers[string]>[0]["respond"]) {
    const store = deps.getEndpointStore();
    if (!store) {
      respond(
        false,
        undefined,
        errorShape(ErrorCodes.UNAVAILABLE, "ACP endpoint store not available"),
      );
      return null;
    }
    return store;
  }

  return {
    "acp.endpoints.list": ({ respond }) => {
      const store = requireStore(respond);
      if (!store) {
        return;
      }
      const items = store.list();
      respond(true, { items });
    },

    "acp.endpoints.patch": ({ params, respond }) => {
      if (
        !isObj(params) ||
        typeof params.endpointId !== "string" ||
        typeof params.baseUrl !== "string"
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "endpointId and baseUrl are required strings"),
        );
        return;
      }
      const store = requireStore(respond);
      if (!store) {
        return;
      }
      const entry = store.patch({
        endpointId: params.endpointId,
        baseUrl: params.baseUrl.replace(/\/+$/, ""),
        wsPath: typeof params.wsPath === "string" ? params.wsPath : undefined,
        wsUrl: typeof params.wsUrl === "string" ? params.wsUrl : undefined,
        label: typeof params.label === "string" ? params.label : undefined,
        tags: Array.isArray(params.tags) ? params.tags : undefined,
      });
      respond(true, { ok: true, endpoint: entry });
    },

    "acp.endpoints.delete": ({ params, respond }) => {
      if (!isObj(params) || typeof params.endpointId !== "string") {
        respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, "endpointId is required"));
        return;
      }
      const store = requireStore(respond);
      if (!store) {
        return;
      }
      const deleted = store.delete(params.endpointId);
      respond(true, { ok: true, deleted });
    },

    "acp.endpoints.sync": async ({ params, respond }) => {
      if (
        !isObj(params) ||
        typeof params.controlPlaneUrl !== "string" ||
        !params.controlPlaneUrl.trim()
      ) {
        respond(
          false,
          undefined,
          errorShape(ErrorCodes.INVALID_REQUEST, "controlPlaneUrl is required"),
        );
        return;
      }
      const store = requireStore(respond);
      if (!store) {
        return;
      }
      const p = params as { controlPlaneUrl: string; removeStale?: boolean };

      const apiBase = p.controlPlaneUrl.replace(/\/+$/, "");
      const registryUrl = `${apiBase}/__codely__/control-plane/registry`;

      try {
        const res = await fetch(registryUrl);
        if (!res.ok) {
          respond(
            false,
            undefined,
            errorShape(ErrorCodes.UNAVAILABLE, `Failed to fetch registry: HTTP ${res.status}`),
          );
          return;
        }
        const data = (await res.json()) as {
          endpoints?: Array<{
            id: string;
            name?: string;
            baseUrl: string;
            tags?: string[];
          }>;
        };
        if (!data.endpoints || !Array.isArray(data.endpoints)) {
          respond(
            false,
            undefined,
            errorShape(
              ErrorCodes.INVALID_REQUEST,
              "Invalid registry response: missing endpoints array",
            ),
          );
          return;
        }
        const result = store.syncFrom(data.endpoints, {
          removeStale: p.removeStale ?? false,
          controlPlaneUrl: apiBase,
        });
        respond(true, { ok: true, ...result, total: store.list().length });
      } catch (err) {
        respond(
          false,
          undefined,
          errorShape(
            ErrorCodes.UNAVAILABLE,
            `Failed to sync from control-plane: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      }
    },
  };
}
