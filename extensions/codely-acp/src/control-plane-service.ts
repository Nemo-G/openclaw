import path from "node:path";
import type { OpenClawPluginService, OpenClawPluginServiceContext } from "openclaw/plugin-sdk";
import { AcpEndpointStore } from "../../../src/gateway/acp-endpoints/store.js";
import {
  startBuiltinCodelyAcpWsBackend,
  stopBuiltinCodelyAcpWsBackend,
} from "../../../src/gateway/server-startup-codely-acp-ws.js";

export type CodelyControlPlaneState = {
  getEndpointStore: () => AcpEndpointStore | null;
  setEndpointStore: (store: AcpEndpointStore | null) => void;
};

export function createCodelyControlPlaneState(): CodelyControlPlaneState {
  let endpointStore: AcpEndpointStore | null = null;
  return {
    getEndpointStore: () => endpointStore,
    setEndpointStore: (store) => {
      endpointStore = store;
    },
  };
}

export function resolveCodelyEndpointStorePath(stateDir: string): string {
  return path.join(stateDir, "gateway", "acp-endpoints.json");
}

export function createCodelyControlPlaneService(params: {
  state: CodelyControlPlaneState;
}): OpenClawPluginService {
  return {
    id: "codely-acp-control-plane",
    async start(ctx: OpenClawPluginServiceContext): Promise<void> {
      const endpointStore = new AcpEndpointStore(resolveCodelyEndpointStorePath(ctx.stateDir));
      await endpointStore.init();
      params.state.setEndpointStore(endpointStore);

      try {
        startBuiltinCodelyAcpWsBackend({
          cfg: ctx.config,
          log: {
            info: (msg) => ctx.logger.info(msg),
            warn: (msg) => ctx.logger.warn(msg),
          },
          endpointStore,
        });
      } catch (err) {
        params.state.setEndpointStore(null);
        throw err;
      }

      ctx.logger.info("codely-acp control-plane ready");
    },
    async stop(_ctx: OpenClawPluginServiceContext): Promise<void> {
      stopBuiltinCodelyAcpWsBackend();
      params.state.setEndpointStore(null);
    },
  };
}
