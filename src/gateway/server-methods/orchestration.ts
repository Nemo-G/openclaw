import { buildOrchestrationCatalog } from "../../infra/orchestration-catalog-service.js";
import { RolesStore } from "../task-orchestration/roles-store.js";
import { TargetsStore } from "../task-orchestration/targets-store.js";
import type { GatewayRequestHandlers } from "./types.js";

export function createOrchestrationHandlers(deps: {
  rolesStore: RolesStore;
  targetsStore: TargetsStore;
}): GatewayRequestHandlers {
  return {
    "orchestration.catalog": ({ respond }) => {
      respond(
        true,
        buildOrchestrationCatalog({
          roles: deps.rolesStore.list(),
          targets: deps.targetsStore.list(),
        }),
      );
    },
  };
}
