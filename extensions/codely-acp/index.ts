import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { createAcpEndpointHandlers } from "../../src/gateway/server-methods/acp-endpoints.js";
import { createCodelyPluginConfigSchema } from "./src/config.js";
import {
  createCodelyControlPlaneService,
  createCodelyControlPlaneState,
} from "./src/control-plane-service.js";
import { createCodelyRuntimeService } from "./src/service.js";

const plugin = {
  id: "codely-acp",
  name: "Codely ACP Runtime",
  description: "ACP runtime backend powered by codely --experimental-acp.",
  configSchema: createCodelyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    const controlPlaneState = createCodelyControlPlaneState();
    const endpointHandlers = createAcpEndpointHandlers({
      getEndpointStore: controlPlaneState.getEndpointStore,
    });
    for (const [method, handler] of Object.entries(endpointHandlers)) {
      api.registerGatewayMethod(method, handler);
    }
    api.registerService(
      createCodelyControlPlaneService({
        state: controlPlaneState,
      }),
    );
    api.registerService(
      createCodelyRuntimeService({
        pluginConfig: api.pluginConfig,
      }),
    );
  },
};

export default plugin;
