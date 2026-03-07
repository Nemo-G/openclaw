import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { createCodelyPluginConfigSchema } from "./src/config.js";
import { createCodelyRuntimeService } from "./src/service.js";

const plugin = {
  id: "codely-acp",
  name: "Codely ACP Runtime",
  description: "ACP runtime backend powered by codely --experimental-acp.",
  configSchema: createCodelyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    api.registerService(
      createCodelyRuntimeService({
        pluginConfig: api.pluginConfig,
      }),
    );
  },
};

export default plugin;
