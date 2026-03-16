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
    { label: `Roles ${method}`, indeterminate: true, enabled: opts.json !== true },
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
      rich ? theme.error(`roles ${label} failed: ${msg}`) : `roles ${label} failed: ${msg}`,
    );
    defaultRuntime.exit(1);
  });
}

export function registerRolesCli(program: Command) {
  const roles = program
    .command("roles")
    .description("Manage task orchestration roles (agent behavior profiles)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw roles list", "List all registered roles."],
          ["openclaw roles get reviewer", "Show role details including full preamble."],
          [
            'openclaw roles create reviewer --title "Code Reviewer" --preamble "You are..."',
            "Create a role.",
          ],
          ["openclaw roles delete reviewer", "Remove a role."],
        ])}\n`,
    );

  orchCallOpts(
    roles
      .command("list")
      .description("List all registered roles")
      .action(async (opts: OrchRpcOpts) => {
        await runOrchCommand("list", async () => {
          const result = await orchCall<{ items: Array<Record<string, unknown>> }>(
            "roles.list",
            opts,
          );
          const items = Array.isArray(result.items) ? result.items : [];

          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }

          defaultRuntime.log(`Roles: ${items.length}`);
          if (items.length === 0) {
            return;
          }

          const tableWidth = Math.max(60, (process.stdout.columns ?? 120) - 1);
          const rows = items.map((r) => {
            const preamble = asDisplayString(r.preamble);
            return {
              ID: asDisplayString(r.roleId),
              Title: asDisplayString(r.title),
              Preamble: preamble.length > 60 ? `${preamble.slice(0, 57)}...` : preamble,
            };
          });
          defaultRuntime.log(
            renderTable({
              width: tableWidth,
              columns: [
                { key: "ID", header: "Role ID", minWidth: 12 },
                { key: "Title", header: "Title", minWidth: 14 },
                { key: "Preamble", header: "Preamble", minWidth: 20, flex: true },
              ],
              rows,
            }).trimEnd(),
          );
        });
      }),
  );

  orchCallOpts(
    roles
      .command("get")
      .description("Get details of a role (including full preamble)")
      .argument("<roleId>", "Role ID")
      .action(async (roleId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("get", async () => {
          const result = await orchCall("roles.get", opts, { roleId });
          defaultRuntime.log(JSON.stringify(result, null, 2));
        });
      }),
  );

  orchCallOpts(
    roles
      .command("create")
      .description("Create or update a role")
      .argument("[roleId]", "Role ID (required unless --file is used)")
      .option("--title <title>", "Role title")
      .option("--preamble <text>", "Preamble text injected before each task prompt")
      .option("--file <path>", "Create from JSON file")
      .action(
        async (
          roleId: string | undefined,
          opts: OrchRpcOpts & {
            title?: string;
            preamble?: string;
            file?: string;
          },
        ) => {
          await runOrchCommand("create", async () => {
            let params: Record<string, unknown>;
            if (opts.file) {
              const raw = await fs.readFile(opts.file, "utf8");
              params = JSON.parse(raw);
            } else {
              if (!roleId) {
                throw new Error("roleId argument is required (or use --file)");
              }
              if (!opts.title) {
                throw new Error("--title is required");
              }
              if (!opts.preamble) {
                throw new Error("--preamble is required");
              }
              params = { roleId, title: opts.title, preamble: opts.preamble };
            }
            const result = await orchCall("roles.create", opts, params);
            if (opts.json) {
              defaultRuntime.log(JSON.stringify(result, null, 2));
            } else {
              const id = asDisplayString(result.roleId ?? params.roleId ?? roleId);
              defaultRuntime.log(`Role created: ${id}`);
            }
          });
        },
      ),
  );

  orchCallOpts(
    roles
      .command("delete")
      .description("Delete a role")
      .argument("<roleId>", "Role ID")
      .action(async (roleId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("delete", async () => {
          await orchCall("roles.delete", opts, { roleId });
          if (!opts.json) {
            defaultRuntime.log(`Role deleted: ${roleId}`);
          }
        });
      }),
  );
}
