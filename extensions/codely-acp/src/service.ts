import type {
  AcpRuntime,
  OpenClawPluginService,
  OpenClawPluginServiceContext,
  PluginLogger,
} from "openclaw/plugin-sdk";
import { registerAcpRuntimeBackend, unregisterAcpRuntimeBackend } from "openclaw/plugin-sdk";
import { CODELY_BACKEND_ID, resolveCodelyPluginConfig } from "./config.js";
import { CodelyAcpRuntime } from "./runtime.js";

type CodelyRuntimeLike = AcpRuntime & {
  probeAvailability(): Promise<void>;
  isHealthy(): boolean;
  closeAll(): Promise<void>;
};

type CreateCodelyRuntimeServiceParams = {
  pluginConfig?: unknown;
  runtimeFactory?: (params: {
    config: ReturnType<typeof resolveCodelyPluginConfig>;
    logger?: PluginLogger;
  }) => CodelyRuntimeLike;
};

function createDefaultRuntime(params: {
  config: ReturnType<typeof resolveCodelyPluginConfig>;
  logger?: PluginLogger;
}): CodelyRuntimeLike {
  return new CodelyAcpRuntime(params.config, { logger: params.logger });
}

export function createCodelyRuntimeService(
  params: CreateCodelyRuntimeServiceParams = {},
): OpenClawPluginService {
  let runtime: CodelyRuntimeLike | null = null;

  return {
    id: "codely-acp-runtime",
    async start(ctx: OpenClawPluginServiceContext): Promise<void> {
      const config = resolveCodelyPluginConfig({
        rawConfig: params.pluginConfig,
        workspaceDir: ctx.workspaceDir,
      });
      const factory = params.runtimeFactory ?? createDefaultRuntime;
      runtime = factory({ config, logger: ctx.logger });

      registerAcpRuntimeBackend({
        id: CODELY_BACKEND_ID,
        runtime,
        healthy: () => runtime?.isHealthy() ?? false,
      });
      ctx.logger.info(
        `codely-acp runtime registered (command: ${config.command}, model: ${config.model ?? "default"}, yolo: ${config.yolo})`,
      );

      // Probe in background — don't block plugin startup.
      void runtime.probeAvailability().then(() => {
        if (runtime?.isHealthy()) {
          ctx.logger.info("codely-acp runtime ready");
        } else {
          ctx.logger.warn(`codely-acp runtime probe failed — is '${config.command}' on PATH?`);
        }
      });
    },
    async stop(_ctx: OpenClawPluginServiceContext): Promise<void> {
      unregisterAcpRuntimeBackend(CODELY_BACKEND_ID);
      await runtime?.closeAll().catch(() => undefined);
      runtime = null;
    },
  };
}
