import type { Command } from "commander";
import { callGateway } from "../gateway/call.js";
import type {
  OrchestrationCatalog,
  SessionOrchestrationBinding,
} from "../infra/orchestration-catalog-service.js";
import {
  resolveOrchestrationSetupBinding,
  resolveOrchestrationSetupTarget,
} from "../infra/orchestration-setup.js";
import { defaultRuntime } from "../runtime.js";
import { renderTable } from "../terminal/table.js";
import { isRich, theme } from "../terminal/theme.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { formatHelpExamples } from "./help-format.js";
import { withProgress } from "./progress.js";

type OrchCliOpts = {
  url?: string;
  token?: string;
  timeout?: string;
  json?: boolean;
};

type PlannerBinding = SessionOrchestrationBinding;
type CatalogTarget = OrchestrationCatalog["targets"][number];
type OrchestrationCatalogResult = OrchestrationCatalog;

type ChatHistoryResult = {
  sessionKey?: string;
  orchestration?: PlannerBinding;
};

function orchCallOpts(cmd: Command): Command {
  return cmd
    .option("--url <url>", "Gateway WebSocket URL")
    .option("--token <token>", "Gateway token")
    .option("--timeout <ms>", "Timeout in ms", "30000")
    .option("--json", "Output JSON", false);
}

async function orchCall<T = Record<string, unknown>>(
  method: string,
  opts: OrchCliOpts,
  params?: unknown,
): Promise<T> {
  return (await withProgress(
    { label: `Orchestration ${method}`, indeterminate: true, enabled: opts.json !== true },
    async () =>
      await callGateway({
        url: opts.url,
        token: opts.token,
        method,
        params,
        timeoutMs: Number(opts.timeout ?? 30_000),
        clientName: GATEWAY_CLIENT_NAMES.CLI,
        mode: GATEWAY_CLIENT_MODES.CLI,
      }),
  )) as T;
}

function runOrchCommand(label: string, action: () => Promise<void>) {
  return runCommandWithRuntime(defaultRuntime, action, (err) => {
    const rich = isRich();
    const msg = err instanceof Error ? err.message : String(err);
    defaultRuntime.error(
      rich
        ? theme.error(`orchestration ${label} failed: ${msg}`)
        : `orchestration ${label} failed: ${msg}`,
    );
    defaultRuntime.exit(1);
  });
}

function renderBinding(binding: PlannerBinding | undefined | null): string {
  if (!binding) {
    return "Planner binding: none";
  }
  return [
    "Planner binding:",
    `- role: ${binding.roleId ?? "(unset)"}`,
    `- target: ${binding.plannerTargetId ?? "(unset)"}`,
    `- mode: ${binding.plannerMode ?? "plan-only"}`,
  ].join("\n");
}

function renderTarget(target: CatalogTarget): string {
  const lines = [
    `Target ${target.targetId}`,
    `Agent: ${target.agentId}`,
    `Backend: ${target.backendId}`,
    `CWD: ${target.cwd}`,
    `Max runs: ${target.concurrency?.maxActiveRuns ?? 1}`,
  ];
  if (target.remoteEndpointId) {
    lines.push(`Remote endpoint: ${target.remoteEndpointId}`);
  }
  return lines.join("\n");
}

function parsePositiveInt(value: string | undefined): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return Math.max(1, Math.floor(parsed));
}

export function registerOrchestrationCli(program: Command) {
  const orchestration = program
    .command("orchestration")
    .alias("orch")
    .description("Inspect orchestration catalog and manage planner bindings for chat sessions")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw orchestration catalog", "Show registered roles and targets."],
          ["openclaw orchestration status", "Show planner binding for the main session."],
          [
            "openclaw orchestration bind --role planner --target codely-local",
            "Bind the main session to a planner role and target.",
          ],
          [
            "openclaw orchestration bind agent:main:main --role planner --target codely-local --mode plan-and-run",
            "Bind a specific session key.",
          ],
          [
            "openclaw orchestration setup codely-local --backend codely-cli --agent codely --bind --probe",
            "Create/update a target from the current shell cwd and bind the main session.",
          ],
          ["openclaw orchestration clear", "Clear planner binding for the main session."],
        ])}\n`,
    );

  orchCallOpts(
    orchestration
      .command("catalog")
      .description("Show orchestration roles and targets")
      .action(async (opts: OrchCliOpts) => {
        await runOrchCommand("catalog", async () => {
          const result = await orchCall<OrchestrationCatalogResult>(
            "orchestration.catalog",
            opts,
            {},
          );
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }

          const roles = Array.isArray(result.roles) ? result.roles : [];
          const targets = Array.isArray(result.targets) ? result.targets : [];
          defaultRuntime.log(`Catalog: ${roles.length} roles, ${targets.length} targets`);
          if (result.defaultPlannerRoleId || result.defaultPlannerTargetId) {
            defaultRuntime.log(
              `Defaults: role=${result.defaultPlannerRoleId ?? "(unset)"} target=${result.defaultPlannerTargetId ?? "(unset)"}`,
            );
          }
          if (result.supportedBackends?.length) {
            defaultRuntime.log(`Backends: ${result.supportedBackends.join(", ")}`);
          }

          const width = Math.max(60, (process.stdout.columns ?? 120) - 1);
          if (roles.length > 0) {
            defaultRuntime.log("");
            defaultRuntime.log("Roles:");
            defaultRuntime.log(
              renderTable({
                width,
                columns: [
                  { key: "ID", header: "Role ID", minWidth: 12 },
                  { key: "Title", header: "Title", minWidth: 16 },
                  { key: "Preamble", header: "Preamble", minWidth: 24, flex: true },
                ],
                rows: roles.map((role) => ({
                  ID: role.roleId,
                  Title: role.title,
                  Preamble:
                    role.preamble.length > 72 ? `${role.preamble.slice(0, 69)}...` : role.preamble,
                })),
              }).trimEnd(),
            );
          }

          if (targets.length > 0) {
            defaultRuntime.log("");
            defaultRuntime.log("Targets:");
            defaultRuntime.log(
              renderTable({
                width,
                columns: [
                  { key: "ID", header: "Target ID", minWidth: 14 },
                  { key: "Backend", header: "Backend", minWidth: 12 },
                  { key: "Agent", header: "Agent", minWidth: 10 },
                  { key: "CWD", header: "CWD", minWidth: 18, flex: true },
                ],
                rows: targets.map((target) => ({
                  ID: target.targetId,
                  Backend: target.backendId,
                  Agent: target.agentId,
                  CWD: target.cwd,
                })),
              }).trimEnd(),
            );
          }
        });
      }),
  );

  orchCallOpts(
    orchestration
      .command("status")
      .description("Show the current planner binding for a session")
      .argument("[sessionKey]", "Session key", "main")
      .action(async (sessionKey: string, opts: OrchCliOpts) => {
        await runOrchCommand("status", async () => {
          const result = await orchCall<ChatHistoryResult>("chat.history", opts, { sessionKey });
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }
          defaultRuntime.log(`Session: ${result.sessionKey ?? sessionKey}`);
          defaultRuntime.log(renderBinding(result.orchestration));
        });
      }),
  );

  orchCallOpts(
    orchestration
      .command("setup")
      .description("Create or update a target and optionally bind a planner to a session")
      .argument("<targetId>", "Target ID")
      .option("--backend <backendId>", "Backend ID (for new targets)")
      .option("--agent <agentId>", "Agent ID (for new targets)")
      .option("--cwd <path>", "Working directory (defaults to current shell cwd)")
      .option("--remote-endpoint <id>", "Remote endpoint ID")
      .option("--max-runs <n>", "Max concurrent runs")
      .option("--bind", "Bind this target to a planner after saving", false)
      .option("--probe", "Probe the target after saving", false)
      .option("--role <roleId>", "Planner role ID used when binding")
      .option("--mode <mode>", 'Planner mode: "plan-only" or "plan-and-run"')
      .option("--session <sessionKey>", "Session key used when binding", "main")
      .action(
        async (
          targetId: string,
          opts: OrchCliOpts & {
            backend?: string;
            agent?: string;
            cwd?: string;
            remoteEndpoint?: string;
            maxRuns?: string;
            bind?: boolean;
            probe?: boolean;
            role?: string;
            mode?: string;
            session?: string;
          },
        ) => {
          await runOrchCommand("setup", async () => {
            if (opts.mode && opts.mode !== "plan-only" && opts.mode !== "plan-and-run") {
              throw new Error('mode must be "plan-only" or "plan-and-run"');
            }

            const maxRuns = opts.maxRuns === undefined ? undefined : parsePositiveInt(opts.maxRuns);
            if (opts.maxRuns !== undefined && maxRuns === null) {
              throw new Error("max-runs must be a positive integer");
            }

            const catalog = await orchCall<OrchestrationCatalogResult>(
              "orchestration.catalog",
              opts,
              {},
            );
            const existingTarget = catalog.targets.find((target) => target.targetId === targetId);
            const resolvedTarget = resolveOrchestrationSetupTarget({
              targetId,
              existingTarget,
              backendId: opts.backend,
              agentId: opts.agent,
              cwd: opts.cwd,
              fallbackCwd: process.cwd(),
              remoteEndpointId: opts.remoteEndpoint,
              maxActiveRuns: maxRuns,
            });
            if (!resolvedTarget.ok) {
              throw new Error(resolvedTarget.error);
            }

            const createResult = await orchCall<{ ok?: boolean; target?: CatalogTarget }>(
              "targets.create",
              opts,
              resolvedTarget.target,
            );
            const target = createResult.target ?? resolvedTarget.target;

            let probedBackend: string | undefined;
            if (opts.probe) {
              const probeResult = await orchCall<{ ok?: boolean; backend?: string }>(
                "targets.probe",
                opts,
                { targetId: target.targetId },
              );
              probedBackend = probeResult.backend ?? target.backendId;
            }

            const bindRequested = Boolean(opts.bind || opts.role || opts.mode);
            let bindingResult:
              | {
                  sessionKey?: string;
                  orchestration?: PlannerBinding;
                }
              | undefined;
            let sessionKey = opts.session ?? "main";
            if (bindRequested) {
              const history = await orchCall<ChatHistoryResult>("chat.history", opts, {
                sessionKey,
              });
              sessionKey = history.sessionKey ?? sessionKey;
              const resolvedBinding = resolveOrchestrationSetupBinding({
                catalog,
                currentBinding: history.orchestration,
                targetId: target.targetId,
                roleId: opts.role,
                plannerMode: opts.mode as PlannerBinding["plannerMode"] | undefined,
              });
              if (!resolvedBinding.ok) {
                throw new Error(resolvedBinding.error);
              }
              bindingResult = await orchCall<{
                sessionKey?: string;
                orchestration?: PlannerBinding;
              }>("chat.orchestration.set", opts, {
                sessionKey,
                roleId: resolvedBinding.binding.roleId ?? null,
                plannerTargetId: resolvedBinding.binding.plannerTargetId ?? null,
                plannerMode: resolvedBinding.binding.plannerMode ?? null,
              });
            }

            if (opts.json) {
              defaultRuntime.log(
                JSON.stringify(
                  {
                    target,
                    ...(probedBackend ? { probedBackend } : {}),
                    ...(bindingResult
                      ? { sessionKey, orchestration: bindingResult.orchestration }
                      : {}),
                  },
                  null,
                  2,
                ),
              );
              return;
            }

            defaultRuntime.log("Setup complete.");
            defaultRuntime.log(renderTarget(target));
            if (probedBackend) {
              defaultRuntime.log(`Probe: ready (${probedBackend})`);
            }
            if (bindingResult) {
              defaultRuntime.log(`Session: ${bindingResult.sessionKey ?? sessionKey}`);
              defaultRuntime.log(renderBinding(bindingResult.orchestration));
            } else {
              defaultRuntime.log(
                `Next: openclaw orchestration bind ${sessionKey} --role <roleId> --target ${target.targetId}`,
              );
            }
          });
        },
      ),
  );

  orchCallOpts(
    orchestration
      .command("bind")
      .description("Bind a chat session to an orchestration planner role and target")
      .argument("[sessionKey]", "Session key", "main")
      .option("--role <roleId>", "Planner role ID")
      .option("--target <targetId>", "Planner target ID")
      .option("--mode <mode>", 'Planner mode: "plan-only" or "plan-and-run"')
      .action(
        async (
          sessionKey: string,
          opts: OrchCliOpts & { role?: string; target?: string; mode?: string },
        ) => {
          await runOrchCommand("bind", async () => {
            if (!opts.role && !opts.target && !opts.mode) {
              const result = await orchCall<ChatHistoryResult>("chat.history", opts, {
                sessionKey,
              });
              if (opts.json) {
                defaultRuntime.log(JSON.stringify(result, null, 2));
                return;
              }
              defaultRuntime.log(`Session: ${result.sessionKey ?? sessionKey}`);
              defaultRuntime.log(renderBinding(result.orchestration));
              return;
            }
            if (opts.mode && opts.mode !== "plan-only" && opts.mode !== "plan-and-run") {
              throw new Error('mode must be "plan-only" or "plan-and-run"');
            }
            if (!opts.role && !opts.target) {
              throw new Error("bind requires at least --role or --target");
            }
            const result = await orchCall<{
              sessionKey?: string;
              orchestration?: PlannerBinding;
            }>("chat.orchestration.set", opts, {
              sessionKey,
              roleId: opts.role ?? null,
              plannerTargetId: opts.target ?? null,
              plannerMode: opts.mode ?? null,
            });
            if (opts.json) {
              defaultRuntime.log(JSON.stringify(result, null, 2));
              return;
            }
            defaultRuntime.log(`Session: ${result.sessionKey ?? sessionKey}`);
            defaultRuntime.log(renderBinding(result.orchestration));
          });
        },
      ),
  );

  orchCallOpts(
    orchestration
      .command("clear")
      .description("Clear orchestration planner binding for a session")
      .argument("[sessionKey]", "Session key", "main")
      .action(async (sessionKey: string, opts: OrchCliOpts) => {
        await runOrchCommand("clear", async () => {
          const result = await orchCall<{
            sessionKey?: string;
            orchestration?: PlannerBinding;
          }>("chat.orchestration.set", opts, {
            sessionKey,
            roleId: null,
            plannerTargetId: null,
            plannerMode: null,
          });
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }
          defaultRuntime.log(`Session: ${result.sessionKey ?? sessionKey}`);
          defaultRuntime.log(renderBinding(result.orchestration));
        });
      }),
  );
}
