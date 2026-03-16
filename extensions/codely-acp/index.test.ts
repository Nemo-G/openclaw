import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { describe, expect, it, vi } from "vitest";
import plugin from "./index.js";

function createPluginApiSpy() {
  const registerGatewayMethod = vi.fn();
  const registerService = vi.fn();
  const api = {
    id: "codely-acp",
    name: "codely-acp",
    source: "test",
    config: {},
    pluginConfig: {},
    runtime: {},
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
    registerTool() {},
    registerHook() {},
    registerHttpHandler() {},
    registerHttpRoute() {},
    registerChannel() {},
    registerGatewayMethod,
    registerCli() {},
    registerService,
    registerProvider() {},
    registerCommand() {},
    resolvePath: (input: string) => input,
    on() {},
  } as unknown as OpenClawPluginApi;
  return { api, registerGatewayMethod, registerService };
}

describe("codely-acp plugin", () => {
  it("registers endpoint methods and both services", () => {
    const { api, registerGatewayMethod, registerService } = createPluginApiSpy();

    plugin.register(api);

    expect(registerGatewayMethod.mock.calls.map(([method]) => method)).toEqual([
      "acp.endpoints.list",
      "acp.endpoints.patch",
      "acp.endpoints.delete",
      "acp.endpoints.sync",
    ]);
    expect(registerService).toHaveBeenCalledTimes(2);
    expect(registerService.mock.calls.map(([service]) => service.id).sort()).toEqual([
      "codely-acp-control-plane",
      "codely-acp-runtime",
    ]);
  });
});
