import fs from "node:fs/promises";
import type { Command } from "commander";
import { callGateway } from "../../gateway/call.js";
import { defaultRuntime } from "../../runtime.js";
import { renderTable } from "../../terminal/table.js";
import { isRich, theme } from "../../terminal/theme.js";
import { GATEWAY_CLIENT_MODES, GATEWAY_CLIENT_NAMES } from "../../utils/message-channel.js";
import { runCommandWithRuntime } from "../cli-utils.js";
import { formatHelpExamples } from "../help-format.js";
import { withProgress } from "../progress.js";
import { renderDag, renderWatchLine } from "./render-dag.js";

type OrchRpcOpts = {
  url?: string;
  token?: string;
  timeout?: string;
  json?: boolean;
  compact?: boolean;
  interval?: string;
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
  opts: OrchRpcOpts,
  params?: unknown,
): Promise<T> {
  return (await withProgress(
    { label: `Tasks ${method}`, indeterminate: true, enabled: opts.json !== true },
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

async function orchCallNoProgress<T = Record<string, unknown>>(
  method: string,
  opts: OrchRpcOpts,
  params?: unknown,
): Promise<T> {
  return (await callGateway({
    url: opts.url,
    token: opts.token,
    method,
    params,
    timeoutMs: Number(opts.timeout ?? 30_000),
    clientName: GATEWAY_CLIENT_NAMES.CLI,
    mode: GATEWAY_CLIENT_MODES.CLI,
  })) as T;
}

function runOrchCommand(label: string, action: () => Promise<void>) {
  return runCommandWithRuntime(defaultRuntime, action, (err) => {
    const rich = isRich();
    const msg = err instanceof Error ? err.message : String(err);
    defaultRuntime.error(
      rich ? theme.error(`tasks ${label} failed: ${msg}`) : `tasks ${label} failed: ${msg}`,
    );
    defaultRuntime.exit(1);
  });
}

function isTerminalStatus(status: string): boolean {
  return status === "done" || status === "error" || status === "blocked" || status === "cancelled";
}

type TaskSnapshot = {
  id: string;
  title: string;
  status: string;
  nodes: Record<
    string,
    {
      nodeId: string;
      roleId: string;
      targetId: string;
      task: string;
      status: string;
      sessionKey?: string;
      lastRequestId?: string;
      startedAt?: number;
      completedAt?: number;
      lastError?: string;
      result?: string;
    }
  >;
  edges: Array<{ from: string; to: string }>;
  createdAt: number;
  updatedAt: number;
};

export function registerTasksCli(program: Command) {
  const tasks = program
    .command("tasks")
    .description("Manage task orchestration tasks (DAG scheduling)")
    .addHelpText(
      "after",
      () =>
        `\n${theme.heading("Examples:")}\n${formatHelpExamples([
          ["openclaw tasks list", "List all tasks."],
          ["openclaw tasks get <id>", "Show task DAG with node statuses."],
          ["openclaw tasks get <id> --compact", "Show task as a flat table."],
          ["openclaw tasks create --file task.json", "Create a task from a JSON file."],
          ["openclaw tasks run <id>", "Start task execution."],
          ["openclaw tasks watch <id>", "Watch task progress in real-time."],
          ["openclaw tasks inspect <id> <nodeId>", "Show full details of a single node."],
          ["openclaw tasks cancel <id>", "Cancel a running task."],
        ])}\n`,
    );

  orchCallOpts(
    tasks
      .command("list")
      .description("List all tasks")
      .action(async (opts: OrchRpcOpts) => {
        await runOrchCommand("list", async () => {
          const result = await orchCall<{ items: TaskSnapshot[] }>("tasks.list", opts);
          const items = Array.isArray(result.items) ? result.items : [];

          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }

          defaultRuntime.log(`Tasks: ${items.length}`);
          if (items.length === 0) {
            return;
          }

          const tableWidth = Math.max(60, (process.stdout.columns ?? 120) - 1);
          const rows = items.map((t) => {
            const nodeCount = Object.keys(t.nodes).length;
            const doneCount = Object.values(t.nodes).filter((n) => n.status === "done").length;
            return {
              ID: t.id.slice(0, 8),
              Title: t.title.length > 40 ? `${t.title.slice(0, 37)}...` : t.title,
              Status: t.status,
              Nodes: `${doneCount}/${nodeCount}`,
              Created: new Date(t.createdAt).toISOString().slice(0, 19).replace("T", " "),
            };
          });
          defaultRuntime.log(
            renderTable({
              width: tableWidth,
              columns: [
                { key: "ID", header: "ID", minWidth: 10 },
                { key: "Title", header: "Title", minWidth: 20, flex: true },
                { key: "Status", header: "Status", minWidth: 10 },
                { key: "Nodes", header: "Nodes", minWidth: 7 },
                { key: "Created", header: "Created", minWidth: 19 },
              ],
              rows,
            }).trimEnd(),
          );
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("get")
      .description("Show task details with DAG visualization")
      .argument("<taskId>", "Task ID (full or prefix)")
      .option("--compact", "Use flat table view instead of ASCII DAG", false)
      .action(async (taskId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("get", async () => {
          const result = await orchCall<{ task: TaskSnapshot | null }>("tasks.get", opts, {
            taskId,
          });
          if (!result.task) {
            defaultRuntime.error(`Task not found: ${taskId}`);
            defaultRuntime.exit(1);
            return;
          }

          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
            return;
          }

          defaultRuntime.log(renderDag(result.task, Boolean(opts.compact)));
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("create")
      .description("Create a new task from a JSON file")
      .option("--file <path>", "JSON file with task definition (title, nodes, edges)")
      .option("--params <json>", "Inline JSON task definition")
      .action(async (opts: OrchRpcOpts & { file?: string; params?: string }) => {
        await runOrchCommand("create", async () => {
          let taskDef: Record<string, unknown>;
          if (opts.file) {
            const raw = await fs.readFile(opts.file, "utf8");
            taskDef = JSON.parse(raw);
          } else if (opts.params) {
            taskDef = JSON.parse(opts.params);
          } else {
            throw new Error("Either --file or --params is required");
          }
          const result = await orchCall<{ task: { id: string } }>("tasks.create", opts, taskDef);
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
          } else {
            defaultRuntime.log(`Task created: ${result.task.id}`);
          }
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("run")
      .description("Start task execution")
      .argument("<taskId>", "Task ID")
      .action(async (taskId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("run", async () => {
          const result = await orchCall("tasks.run", opts, { taskId });
          if (opts.json) {
            defaultRuntime.log(JSON.stringify(result, null, 2));
          } else {
            defaultRuntime.log(`Task started: ${taskId}`);
          }
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("cancel")
      .description("Cancel a running task")
      .argument("<taskId>", "Task ID")
      .action(async (taskId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("cancel", async () => {
          await orchCall("tasks.cancel", opts, { taskId });
          if (!opts.json) {
            defaultRuntime.log(`Task cancelled: ${taskId}`);
          }
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("delete")
      .description("Delete a task")
      .argument("<taskId>", "Task ID")
      .action(async (taskId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("delete", async () => {
          await orchCall("tasks.delete", opts, { taskId });
          if (!opts.json) {
            defaultRuntime.log(`Task deleted: ${taskId}`);
          }
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("watch")
      .description("Watch task progress in real-time")
      .argument("<taskId>", "Task ID")
      .option("--interval <ms>", "Polling interval in ms", "2000")
      .action(async (taskId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("watch", async () => {
          const interval = Number(opts.interval ?? 2000);
          let prevNodeStatuses: Record<string, string> = {};
          let prevTaskStatus: string | undefined;
          let first = true;

          while (true) {
            const result = await orchCallNoProgress<{ task: TaskSnapshot | null }>(
              "tasks.get",
              opts,
              { taskId },
            );
            if (!result.task) {
              defaultRuntime.error(`Task not found: ${taskId}`);
              defaultRuntime.exit(1);
              return;
            }

            const task = result.task;

            if (first) {
              defaultRuntime.log(renderDag(task, false));
              defaultRuntime.log("");
              first = false;
              prevTaskStatus = task.status;
              prevNodeStatuses = Object.fromEntries(
                Object.entries(task.nodes).map(([id, n]) => [id, n.status]),
              );
              if (isTerminalStatus(task.status)) {
                const ts = new Date().toISOString().slice(11, 19);
                defaultRuntime.log(
                  `[${ts}] task ${taskId.slice(0, 8)} already in terminal state: ${task.status}`,
                );
                break;
              }
              const ts = new Date().toISOString().slice(11, 19);
              defaultRuntime.log(
                `[${ts}] watching task ${taskId.slice(0, 8)} (poll every ${interval}ms)`,
              );
              continue;
            }

            if (task.status !== prevTaskStatus) {
              const ts = new Date().toISOString().slice(11, 19);
              defaultRuntime.log(
                `[${ts}] task ${taskId.slice(0, 8)} status: ${prevTaskStatus} \u2192 ${task.status}`,
              );
              prevTaskStatus = task.status;
            }

            for (const [nodeId, node] of Object.entries(task.nodes)) {
              if (node.status !== prevNodeStatuses[nodeId]) {
                defaultRuntime.log(
                  renderWatchLine({
                    nodeId,
                    prevStatus: prevNodeStatuses[nodeId],
                    newStatus: node.status,
                    result: node.result,
                    lastError: node.lastError,
                    startedAt: node.startedAt,
                    completedAt: node.completedAt,
                  }),
                );
                prevNodeStatuses[nodeId] = node.status;
              }
            }

            if (isTerminalStatus(task.status)) {
              defaultRuntime.log("");
              defaultRuntime.log(renderDag(task, false));
              break;
            }

            await new Promise((resolve) => setTimeout(resolve, interval));
          }
        });
      }),
  );

  orchCallOpts(
    tasks
      .command("inspect")
      .description("Show full details of a single task node")
      .argument("<taskId>", "Task ID")
      .argument("<nodeId>", "Node ID")
      .action(async (taskId: string, nodeId: string, opts: OrchRpcOpts) => {
        await runOrchCommand("inspect", async () => {
          const result = await orchCall<{ task: TaskSnapshot | null }>("tasks.get", opts, {
            taskId,
          });
          if (!result.task) {
            defaultRuntime.error(`Task not found: ${taskId}`);
            defaultRuntime.exit(1);
            return;
          }
          const node = result.task.nodes[nodeId];
          if (!node) {
            defaultRuntime.error(`Node not found: ${nodeId} in task ${taskId}`);
            defaultRuntime.exit(1);
            return;
          }

          if (opts.json) {
            defaultRuntime.log(JSON.stringify(node, null, 2));
            return;
          }

          const deps = result.task.edges.filter((e) => e.to === nodeId).map((e) => e.from);
          const dependents = result.task.edges.filter((e) => e.from === nodeId).map((e) => e.to);
          const dur =
            typeof node.startedAt === "number"
              ? typeof node.completedAt === "number"
                ? `${Math.round((node.completedAt - node.startedAt) / 1000)}s`
                : `${Math.round((Date.now() - node.startedAt) / 1000)}s (running)`
              : "-";

          const rich = isRich();
          const heading = (s: string) => (rich ? theme.heading(s) : s);
          const muted = (s: string) => (rich ? theme.muted(s) : s);

          defaultRuntime.log(heading(`Node: ${nodeId}`));
          defaultRuntime.log("");
          defaultRuntime.log(`  Status:      ${node.status}`);
          defaultRuntime.log(`  Role:        ${node.roleId}`);
          defaultRuntime.log(`  Target:      ${node.targetId}`);
          defaultRuntime.log(`  Duration:    ${dur}`);
          if (node.startedAt) {
            defaultRuntime.log(`  Started:     ${new Date(node.startedAt).toISOString()}`);
          }
          if (node.completedAt) {
            defaultRuntime.log(`  Completed:   ${new Date(node.completedAt).toISOString()}`);
          }
          if (node.sessionKey) {
            defaultRuntime.log(`  SessionKey:  ${node.sessionKey}`);
          }
          if (node.lastRequestId) {
            defaultRuntime.log(`  RequestId:   ${node.lastRequestId}`);
          }
          defaultRuntime.log(
            `  Depends on:  ${deps.length > 0 ? deps.join(", ") : muted("(none)")}`,
          );
          defaultRuntime.log(
            `  Dependents:  ${dependents.length > 0 ? dependents.join(", ") : muted("(none)")}`,
          );
          defaultRuntime.log("");

          defaultRuntime.log(heading("Task prompt:"));
          defaultRuntime.log(node.task);
          defaultRuntime.log("");

          if (node.result) {
            defaultRuntime.log(heading("Result:"));
            defaultRuntime.log(node.result);
            defaultRuntime.log("");
          }
          if (node.lastError) {
            defaultRuntime.log(heading("Error:"));
            defaultRuntime.log(node.lastError);
            defaultRuntime.log("");
          }
        });
      }),
  );
}
