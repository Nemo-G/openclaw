import fs from "node:fs/promises";
import type { Command } from "commander";
import { callGateway } from "../gateway/call.js";
import { defaultRuntime } from "../runtime.js";
import { renderTable } from "../terminal/table.js";
import { isRich, theme } from "../terminal/theme.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../utils/message-channel.js";
import { runCommandWithRuntime } from "./cli-utils.js";
import { formatHelpExamples } from "./help-format.js";
import { withProgress } from "./progress.js";

type OrchRpcOpts = {
  url?: string;
  token?: string;
  timeout?: string;
  json?: boolean;
  compact?: boolean;
};

function asDisplayString(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return "";
}

function orchCallOpts(cmd: Command): Command {
  return cmd
    .option("--url <url>", "Gateway WebSocket URL")
    .option("--token <token>", "Gateway token")
    .option("--timeout <ms>", "Timeout in ms", "30000")
    .option("--json", "Output JSON", false);
}

async function orchCall<T = Record<string, unknown>>(
  method: string,
  opts: OrchRpcOpts,
  params?: unknown,
): Promise<T> {
  return (await withProgress(
    { label: `Targets ${method}`, indeterminate: true, enabled: opts.json !== true },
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
      rich ? theme.error(`targets ${label} failed: ${msg}`) : `targets ${label} failed: ${msg}`,
    );
    defaultRuntime.exit(1);
  });
}

export function registerTargetsCli(program: Command) {
  const targets = program
    .command("targets")
    .description("Manage task orchestration targets (execution environments)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw targets list", "List all registered targets."],
          ["openclaw targets get my-target", "Show target details."],
          [
            "openclaw targets create my-target --backend codely-cli --agent codely --cwd /path",
            "Create a target.",
          ],
          ["openclaw targets probe my-target", "Test if a target backend is reachable."],
          ["openclaw targets delete my-target", "Remove a target."],
        ])}\n`,
    );

  orchCallOpts(
    targets
      .command("list")
      .description("List all registered targets")
      .action(async (opts: OrchRpcOpts) => {
        await runOrchCommand("list", async () => {
          const result = await orchCall<{ items: Array<Record<string, unknown>> }>(
            "targets.list",
            opts,
          );
          const items = Array.isArray(result.items) ? result.items : [];

          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }

          defaultRuntime.log(`Targets: ${items.length}`);
          if (items.length === 0) {
            return;
          }

          const tableWidth = Math.max(60, (process.stdout.columns ?? 120) - 1);
          const rows = items.map((t) => ({
            ID: asDisplayString(t.targetId),
            Backend: asDisplayString(t.backendId),
            Agent: asDisplayString(t.agentId),
            CWD: asDisplayString(t.cwd),
            Concurrency: String((t.concurrency as { maxActiveRuns?: number })?.maxActiveRuns ?? 1),
          }));
          defaultRuntime.log(
            renderTable({
              width: tableWidth,
              columns: [
                { key: "ID", header: "Target ID", minWidth: 14, flex: true },
                { key: "Backend", header: "Backend", minWidth: 12 },
                { key: "Agent", header: "Agent", minWidth: 8 },
                { key: "CWD", header: "CWD", minWidth: 16, flex: true },
                { key: "Concurrency", header: "Max Runs", minWidth: 8 },
              ],
              rows,
            }).trimEnd(),
          );
        });
      }),
  );

  orchCallOpts(
    targets
      .command("get")
      .description("Get details of a target")
      .argument("<targetId>", "Target ID")
      .action(async (targetId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("get", async () => {
          const result = await orchCall("targets.get", opts, { targetId });
          defaultRuntime.log(JSON.stringify(result, null, 2));
        });
      }),
  );

  orchCallOpts(
    targets
      .command("create")
      .description("Create or update a target")
      .argument("[targetId]", "Target ID (required unless --file is used)")
      .option("--backend <id>", "Backend ID (codely-cli, codely-acp, codely-acp-ws, acpx)")
      .option("--agent <id>", "Agent ID (codely, claude, codex, gemini)")
      .option("--cwd <path>", "Working directory")
      .option("--remote-endpoint <id>", "Remote endpoint ID (codely-acp-ws)")
      .option("--max-runs <n>", "Max concurrent runs", "1")
      .option("--file <path>", "Create from JSON file")
      .action(
        async (
          targetId: string | undefined,
          opts: OrchRpcOpts & {
            backend?: string;
            agent?: string;
            cwd?: string;
            remoteEndpoint?: string;
            maxRuns?: string;
            file?: string;
          },
        ) => {
          await runOrchCommand("create", async () => {
            let params: Record<string, unknown>;
            if (opts.file) {
              const raw = await fs.readFile(opts.file, "utf8");
              params = JSON.parse(raw);
            } else {
              if (!targetId) {
                throw new Error("targetId argument is required (or use --file)");
              }
              if (!opts.backend) {
                throw new Error("--backend is required");
              }
              if (!opts.agent) {
                throw new Error("--agent is required");
              }
              if (!opts.cwd) {
                throw new Error("--cwd is required");
              }
              params = {
                targetId,
                backendId: opts.backend,
                agentId: opts.agent,
                cwd: opts.cwd,
                ...(opts.remoteEndpoint ? { remoteEndpointId: opts.remoteEndpoint } : {}),
                concurrency: { maxActiveRuns: Number(opts.maxRuns ?? 1) },
              };
            }
            const result = await orchCall("targets.create", opts, params);
            if (opts.json) {
              defaultRuntime.log(JSON.stringify(result, null, 2));
            } else {
              const id = asDisplayString(result.targetId ?? params.targetId ?? targetId);
              defaultRuntime.log(`Target created: ${id}`);
            }
          });
        },
      ),
  );

  orchCallOpts(
    targets
      .command("delete")
      .description("Delete a target")
      .argument("<targetId>", "Target ID")
      .action(async (targetId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("delete", async () => {
          await orchCall("targets.delete", opts, { targetId });
          if (!opts.json) {
            defaultRuntime.log(`Target deleted: ${targetId}`);
          }
        });
      }),
  );

  orchCallOpts(
    targets
      .command("probe")
      .description("Test if a target backend is reachable")
      .argument("<targetId>", "Target ID")
      .action(async (targetId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("probe", async () => {
          const result = await orchCall("targets.probe", opts, { targetId });
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
          } else {
            defaultRuntime.log(`Target ${targetId}: ready`);
          }
        });
      }),
  );
}
