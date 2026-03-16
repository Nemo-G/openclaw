import type { SessionEntry } from "../../config/sessions.js";
import { splitArgsPreservingQuotes } from "../../daemon/arg-split.js";
import { logVerbose } from "../../globals.js";
import {
  normalizeSessionOrchestrationBinding,
  type SessionOrchestrationBinding,
} from "../../infra/orchestration-catalog-service.js";
import {
  getOrchestrationService,
  type OrchestrationPlanTaskResult,
} from "../../infra/orchestration-service.js";
import {
  resolveOrchestrationSetupBinding,
  resolveOrchestrationSetupTarget,
} from "../../infra/orchestration-setup.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { normalizeCommandBody } from "../commands-registry.js";
import { persistSessionEntry } from "./commands-session-store.js";
import type {
  CommandHandler,
  CommandHandlerResult,
  HandleCommandsParams,
} from "./commands-types.js";

const COMMAND = "/orch";

type ParsedCommandArgs = {
  positionals: string[];
  flags: Map<string, string | true>;
};

function stopWithText(text: string): CommandHandlerResult {
  return {
    shouldContinue: false,
    reply: { text },
  };
}

function buildHelpText(): string {
  return [
    "Task orchestration commands",
    "",
    "── Info ──",
    "/orch help                     Show this help message",
    "/orch catalog                  Show roles, targets, and current session binding",
    "/orch executors                List active executor sessions",
    "",
    "── Session binding ──",
    "Binding controls whether the current session uses the orchestration planner.",
    "When bound, every message is wrapped with planner context and returns a task DAG.",
    "",
    "/orch bind                     Show current session binding",
    "/orch bind --role <roleId> --target <targetId> [--mode plan-only|plan-and-run]",
    "                               Bind orchestration to the current session",
    "/orch bind --clear             Remove the binding (restore normal chat)",
    "",
    "── Roles ──",
    "Roles define the planner persona and preamble used when generating task plans.",
    "",
    "/orch role list                List all roles",
    "/orch role get <roleId>        Show role details including preamble",
    '/orch role create <roleId> --title "Title" --preamble "You are..."',
    "                               Create or update a role",
    "/orch role delete <roleId>     Delete a role",
    "",
    "── Targets ──",
    "Targets define where tasks execute (which agent, backend, and working directory).",
    "",
    "/orch target list              List all targets",
    "/orch target get <targetId>    Show target details",
    "/orch target create <targetId> --backend <backendId> --agent <agentId> --cwd <path>",
    "                               [--remote-endpoint <id>] [--max-runs <n>]",
    "                               Create or update a target",
    "/orch setup <targetId> --backend <backendId> --agent <agentId> [--cwd <path>]",
    "                               [--bind] [--probe] [--role <roleId>] [--mode ...]",
    "                               Quick setup for a target and optional planner binding",
    "/orch target probe <targetId>  Test target connectivity",
    "/orch target delete <targetId> Delete a target",
    "",
    "── Planning & execution ──",
    "/orch plan [--role <roleId>] [--target <targetId>] <goal>",
    "                               Generate a task DAG plan without executing",
    "/orch create [--title <title>] [--role <roleId>] [--target <targetId>] <goal>",
    "                               Generate a plan and create a task (not started)",
    "/orch run [--title <title>] [--role <roleId>] [--target <targetId>] <goal>",
    "                               Generate a plan, create, and immediately run the task",
    "",
    "── Task management ──",
    "/orch task list                List all tasks with status",
    "/orch task get <taskId>        Show task details and node status",
    "/orch task cancel <taskId>     Cancel a running task",
    "/orch task delete <taskId>     Delete a task",
    "",
    "── Example workflow ──",
    "",
    "1. Create a role and target:",
    '   /orch role create reviewer --title "Code Reviewer" --preamble "You review code for bugs and style issues."',
    '   /orch target create local-codely --backend codely-cli --agent main --cwd "/Users/me/myrepo"',
    "",
    "2. Or do it in one step from the current chat workspace:",
    "   /orch setup local-codely --backend codely-cli --agent codely --bind --probe",
    "",
    "3. Plan a task (dry run):",
    '   /orch plan "Review the authentication module for security issues"',
    "",
    "4. Or plan + execute in one step:",
    '   /orch run --title "Auth review" "Review the authentication module for security issues"',
    "",
    "5. Check task progress:",
    "   /orch task list",
    "   /orch task get <taskId>",
    "",
    "6. Optionally bind planner to session (all messages become plans):",
    "   /orch bind --role reviewer --target local-codely",
    "   (to undo: /orch bind --clear)",
  ].join("\n");
}

function resolveCommandText(params: HandleCommandsParams): string {
  const raw =
    params.ctx.CommandBody ??
    params.ctx.BodyForCommands ??
    params.ctx.RawBody ??
    params.ctx.Body ??
    params.command.commandBodyNormalized;
  return normalizeCommandBody(String(raw ?? ""));
}

function parseFlags(tokens: string[]): ParsedCommandArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string | true>();
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index];
    if (!token.startsWith("--") || token === "--") {
      positionals.push(token);
      continue;
    }
    const eqIndex = token.indexOf("=");
    if (eqIndex > 2) {
      flags.set(token.slice(2, eqIndex), token.slice(eqIndex + 1));
      continue;
    }
    const key = token.slice(2);
    const next = tokens[index + 1];
    if (next && !next.startsWith("--")) {
      flags.set(key, next);
      index += 1;
      continue;
    }
    flags.set(key, true);
  }
  return { positionals, flags };
}

function getStringFlag(parsed: ParsedCommandArgs, key: string): string | undefined | null {
  if (!parsed.flags.has(key)) {
    return undefined;
  }
  const value = parsed.flags.get(key);
  if (value === undefined) {
    return undefined;
  }
  if (value === true) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function getBooleanFlag(parsed: ParsedCommandArgs, key: string): boolean {
  return parsed.flags.has(key);
}

function parsePlannerMode(
  parsed: ParsedCommandArgs,
): SessionOrchestrationBinding["plannerMode"] | undefined | null {
  const raw = getStringFlag(parsed, "mode");
  if (raw === undefined) {
    return undefined;
  }
  if (raw === null) {
    return null;
  }
  return raw === "plan-only" || raw === "plan-and-run" ? raw : null;
}

function parsePositiveInt(value: string | undefined | null): number | null {
  if (!value) {
    return null;
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return null;
  }
  return Math.max(1, Math.floor(parsed));
}

function ensureSessionEntry(params: HandleCommandsParams): SessionEntry | null {
  if (params.sessionEntry) {
    return params.sessionEntry;
  }
  if (!params.sessionStore || !params.sessionKey) {
    return null;
  }
  const entry = params.sessionStore[params.sessionKey] ?? {
    sessionId: params.sessionKey,
    updatedAt: Date.now(),
  };
  params.sessionStore[params.sessionKey] = entry;
  params.sessionEntry = entry;
  return entry;
}

function formatJsonBlock(value: unknown): string {
  return `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
}

function formatTextBlock(value: string): string {
  return `\`\`\`\n${value.trim()}\n\`\`\``;
}

function formatBinding(binding?: SessionOrchestrationBinding): string {
  const normalized = normalizeSessionOrchestrationBinding(binding);
  if (!normalized) {
    return "Planner binding: none";
  }
  return [
    "Planner binding:",
    `- role: ${normalized.roleId ?? "(unset)"}`,
    `- target: ${normalized.plannerTargetId ?? "(unset)"}`,
    `- mode: ${normalized.plannerMode ?? "plan-only"}`,
  ].join("\n");
}

function formatRoleDetail(role: {
  roleId: string;
  title: string;
  preamble: string;
  labels?: string[];
}): string {
  const lines = [`Role ${role.roleId}`, `Title: ${role.title}`];
  if (role.labels?.length) {
    lines.push(`Labels: ${role.labels.join(", ")}`);
  }
  lines.push("Preamble:");
  lines.push(role.preamble);
  return lines.join("\n");
}

function formatTargetDetail(target: {
  targetId: string;
  agentId: string;
  backendId: string;
  cwd: string;
  remoteEndpointId?: string;
  concurrency?: { maxActiveRuns: number };
}): string {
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

function formatSetupReply(params: {
  target: {
    targetId: string;
    agentId: string;
    backendId: string;
    cwd: string;
    remoteEndpointId?: string;
    concurrency?: { maxActiveRuns: number };
  };
  binding?: SessionOrchestrationBinding;
  probedBackend?: string;
}): string {
  const lines = ["Setup complete.", formatTargetDetail(params.target)];
  if (params.probedBackend) {
    lines.push(`Probe: ready (${params.probedBackend})`);
  }
  if (params.binding) {
    lines.push(formatBinding(params.binding));
  } else {
    lines.push(
      `Next: /orch bind --role <roleId> --target ${params.target.targetId} to use this target from chat.`,
    );
  }
  return lines.join("\n");
}

function formatTaskSummary(task: {
  id: string;
  title: string;
  status: string;
  nodes: Record<string, { roleId: string; targetId: string; status: string; task: string }>;
  edges: Array<{ from: string; to: string }>;
}): string {
  const lines = [
    `Task ${task.id}`,
    `Title: ${task.title}`,
    `Status: ${task.status}`,
    `Nodes: ${Object.keys(task.nodes).length}`,
    `Edges: ${task.edges.length}`,
  ];
  for (const node of Object.values(task.nodes)) {
    lines.push(`- ${node.status} ${node.roleId}@${node.targetId}: ${node.task}`);
  }
  return lines.join("\n");
}

function formatPlanReply(result: OrchestrationPlanTaskResult): string {
  const lines = [
    "Task plan ready.",
    `Role: ${result.binding.roleId}`,
    `Target: ${result.binding.plannerTargetId}`,
    `Mode: ${result.binding.plannerMode}`,
  ];
  if (result.parseError || !result.parsedPlan) {
    lines.push(`Parse error: ${result.parseError ?? "unknown"}`);
    lines.push("Planner output:");
    lines.push(formatTextBlock(result.rawText));
    return lines.join("\n");
  }
  lines.push(
    `Plan: ${result.parsedPlan.title} (${result.parsedPlan.nodes.length} nodes, ${result.parsedPlan.edges.length} edges)`,
  );
  lines.push(formatJsonBlock(result.parsedPlan));
  return lines.join("\n");
}

function formatCatalogReply(params: HandleCommandsParams): string {
  const service = getOrchestrationService();
  if (!service) {
    return "Task orchestration service is unavailable.";
  }
  const catalog = service.getCatalog();
  const lines = [
    `Catalog: ${catalog.roles.length} roles, ${catalog.targets.length} targets`,
    formatBinding(params.sessionEntry?.orchestration),
    "",
    "Roles:",
    ...(catalog.roles.length > 0
      ? catalog.roles.map((role) => `- ${role.roleId}: ${role.title}`)
      : ["- none"]),
    "",
    "Targets:",
    ...(catalog.targets.length > 0
      ? catalog.targets.map(
          (target) =>
            `- ${target.targetId}: ${target.agentId} • ${target.backendId} • ${target.cwd}`,
        )
      : ["- none"]),
  ];
  return lines.join("\n");
}

function formatExecutorsReply(): string {
  const service = getOrchestrationService();
  if (!service) {
    return "Task orchestration service is unavailable.";
  }
  const executors = service.listExecutors();
  const lines = [`Executors: ${executors.length}`];
  if (executors.length === 0) {
    lines.push("- none");
    return lines.join("\n");
  }
  for (const executor of executors) {
    lines.push(
      `- ${executor.executorId}: ${executor.agentId} • ${executor.backendId} • ${executor.cwd}`,
    );
  }
  return lines.join("\n");
}

async function handleBindCommand(
  params: HandleCommandsParams,
  parsed: ParsedCommandArgs,
): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }
  const entry = ensureSessionEntry(params);
  if (!entry) {
    return stopWithText("Session storage is unavailable for planner binding.");
  }
  const current = normalizeSessionOrchestrationBinding(entry.orchestration);
  if (parsed.positionals.length === 0 && parsed.flags.size === 0) {
    return stopWithText(formatBinding(current));
  }
  if (getBooleanFlag(parsed, "clear")) {
    delete entry.orchestration;
    await persistSessionEntry(params);
    return stopWithText("Planner binding cleared.");
  }
  const roleId = getStringFlag(parsed, "role");
  if (roleId === null) {
    return stopWithText("Usage: /orch bind --role <roleId> --target <targetId> --mode <mode>");
  }
  const plannerTargetId = getStringFlag(parsed, "target");
  if (plannerTargetId === null) {
    return stopWithText("Usage: /orch bind --role <roleId> --target <targetId> --mode <mode>");
  }
  const plannerMode = parsePlannerMode(parsed);
  if (plannerMode === null) {
    return stopWithText('planner mode must be "plan-only" or "plan-and-run".');
  }
  if (roleId && !service.getRole(roleId)) {
    return stopWithText(`Unknown role: ${roleId}`);
  }
  if (plannerTargetId && !service.getTarget(plannerTargetId)) {
    return stopWithText(`Unknown target: ${plannerTargetId}`);
  }
  const next = normalizeSessionOrchestrationBinding({
    roleId: roleId ?? current?.roleId,
    plannerTargetId: plannerTargetId ?? current?.plannerTargetId,
    plannerMode: plannerMode ?? current?.plannerMode,
  });
  if (next) {
    entry.orchestration = next;
  } else {
    delete entry.orchestration;
  }
  await persistSessionEntry(params);
  return stopWithText(formatBinding(entry.orchestration));
}

async function handleRoleCommand(parsed: ParsedCommandArgs): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }
  const action = parsed.positionals[0]?.toLowerCase() ?? "list";
  if (action === "list") {
    const roles = service.listRoles();
    return stopWithText(
      roles.length > 0
        ? ["Roles:", ...roles.map((role) => `- ${role.roleId}: ${role.title}`)].join("\n")
        : "Roles: none",
    );
  }
  if (action === "get") {
    const roleId = parsed.positionals[1];
    if (!roleId) {
      return stopWithText("Usage: /orch role get <roleId>");
    }
    const role = service.getRole(roleId);
    return stopWithText(role ? formatRoleDetail(role) : `Role not found: ${roleId}`);
  }
  if (action === "create") {
    const roleId = parsed.positionals[1];
    const title = getStringFlag(parsed, "title");
    const preamble = getStringFlag(parsed, "preamble");
    if (!roleId || !title || !preamble) {
      return stopWithText(
        'Usage: /orch role create <roleId> --title "Title" --preamble "You are..."',
      );
    }
    const role = service.createRole({
      roleId,
      title,
      preamble,
    });
    return stopWithText(`Role saved.\n${formatRoleDetail(role)}`);
  }
  if (action === "delete") {
    const roleId = parsed.positionals[1];
    if (!roleId) {
      return stopWithText("Usage: /orch role delete <roleId>");
    }
    return stopWithText(
      service.deleteRole(roleId) ? `Role deleted: ${roleId}` : `Role not found: ${roleId}`,
    );
  }
  return stopWithText(buildHelpText());
}

async function handleTargetCommand(parsed: ParsedCommandArgs): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }
  const action = parsed.positionals[0]?.toLowerCase() ?? "list";
  if (action === "list") {
    const targets = service.listTargets();
    return stopWithText(
      targets.length > 0
        ? [
            "Targets:",
            ...targets.map(
              (target) =>
                `- ${target.targetId}: ${target.agentId} • ${target.backendId} • ${target.cwd}`,
            ),
          ].join("\n")
        : "Targets: none",
    );
  }
  if (action === "get") {
    const targetId = parsed.positionals[1];
    if (!targetId) {
      return stopWithText("Usage: /orch target get <targetId>");
    }
    const target = service.getTarget(targetId);
    return stopWithText(target ? formatTargetDetail(target) : `Target not found: ${targetId}`);
  }
  if (action === "create") {
    const targetId = parsed.positionals[1];
    const backendId = getStringFlag(parsed, "backend");
    const agentIdRaw = getStringFlag(parsed, "agent");
    const cwd = getStringFlag(parsed, "cwd");
    const remoteEndpointId = getStringFlag(parsed, "remote-endpoint");
    const maxRuns = parsePositiveInt(getStringFlag(parsed, "max-runs"));
    if (!targetId || !backendId || !agentIdRaw || !cwd) {
      return stopWithText(
        'Usage: /orch target create <targetId> --backend <id> --agent <id> --cwd "/path" [--remote-endpoint <id>] [--max-runs <n>]',
      );
    }
    if (getStringFlag(parsed, "max-runs") !== undefined && maxRuns === null) {
      return stopWithText("max-runs must be a positive integer.");
    }
    const target = service.createTarget({
      targetId,
      backendId,
      agentId: normalizeAgentId(agentIdRaw),
      cwd,
      ...(remoteEndpointId ? { remoteEndpointId } : {}),
      concurrency: { maxActiveRuns: maxRuns ?? 1 },
    });
    return stopWithText(`Target saved.\n${formatTargetDetail(target)}`);
  }
  if (action === "probe") {
    const targetId = parsed.positionals[1];
    if (!targetId) {
      return stopWithText("Usage: /orch target probe <targetId>");
    }
    try {
      const result = await service.probeTarget(targetId);
      return stopWithText(`Target ready: ${targetId}\nBackend: ${result.backend}`);
    } catch (error) {
      return stopWithText(error instanceof Error ? error.message : String(error));
    }
  }
  if (action === "delete") {
    const targetId = parsed.positionals[1];
    if (!targetId) {
      return stopWithText("Usage: /orch target delete <targetId>");
    }
    return stopWithText(
      service.deleteTarget(targetId)
        ? `Target deleted: ${targetId}`
        : `Target not found: ${targetId}`,
    );
  }
  return stopWithText(buildHelpText());
}

async function handleSetupCommand(
  params: HandleCommandsParams,
  parsed: ParsedCommandArgs,
): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }

  const targetId = parsed.positionals[0];
  if (!targetId) {
    return stopWithText(
      "Usage: /orch setup <targetId> --backend <id> --agent <id> [--cwd <path>] [--bind] [--probe] [--role <roleId>] [--mode <mode>]",
    );
  }

  const backendId = getStringFlag(parsed, "backend");
  const agentId = getStringFlag(parsed, "agent");
  const cwd = getStringFlag(parsed, "cwd");
  const remoteEndpointId = getStringFlag(parsed, "remote-endpoint");
  const roleId = getStringFlag(parsed, "role");
  const maxRunsRaw = getStringFlag(parsed, "max-runs");
  const plannerMode = parsePlannerMode(parsed);
  const probeRequested = getBooleanFlag(parsed, "probe");
  const bindRequested =
    getBooleanFlag(parsed, "bind") || roleId !== undefined || plannerMode !== undefined;

  if (
    backendId === null ||
    agentId === null ||
    cwd === null ||
    remoteEndpointId === null ||
    roleId === null
  ) {
    return stopWithText(
      "Usage: /orch setup <targetId> --backend <id> --agent <id> [--cwd <path>] [--bind] [--probe] [--role <roleId>] [--mode <mode>]",
    );
  }
  if (plannerMode === null) {
    return stopWithText('planner mode must be "plan-only" or "plan-and-run".');
  }

  const maxRuns =
    maxRunsRaw === undefined
      ? undefined
      : parsePositiveInt(maxRunsRaw === null ? null : maxRunsRaw);
  if (maxRunsRaw !== undefined && maxRuns === null) {
    return stopWithText("max-runs must be a positive integer.");
  }

  const existingTarget = service.getTarget(targetId);
  const resolvedTarget = resolveOrchestrationSetupTarget({
    targetId,
    existingTarget,
    backendId: backendId ?? undefined,
    agentId: agentId ?? undefined,
    cwd: cwd ?? undefined,
    fallbackCwd: params.workspaceDir,
    remoteEndpointId: remoteEndpointId ?? undefined,
    maxActiveRuns: maxRuns ?? undefined,
  });
  if (!resolvedTarget.ok) {
    return stopWithText(resolvedTarget.error);
  }

  const target = service.createTarget(resolvedTarget.target);
  let probedBackend: string | undefined;
  if (probeRequested) {
    try {
      const probe = await service.probeTarget(target.targetId);
      probedBackend = probe.backend;
    } catch (error) {
      return stopWithText(error instanceof Error ? error.message : String(error));
    }
  }

  let binding: SessionOrchestrationBinding | undefined;
  if (bindRequested) {
    const entry = ensureSessionEntry(params);
    if (!entry) {
      return stopWithText("Session storage is unavailable for planner binding.");
    }
    const resolvedBinding = resolveOrchestrationSetupBinding({
      catalog: service.getCatalog(),
      currentBinding: normalizeSessionOrchestrationBinding(entry.orchestration),
      targetId: target.targetId,
      roleId: roleId ?? undefined,
      plannerMode: plannerMode ?? undefined,
    });
    if (!resolvedBinding.ok) {
      return stopWithText(resolvedBinding.error);
    }
    entry.orchestration = resolvedBinding.binding;
    await persistSessionEntry(params);
    binding = entry.orchestration;
  }

  return stopWithText(formatSetupReply({ target, binding, probedBackend }));
}

async function handlePlanLikeCommand(
  params: HandleCommandsParams,
  action: "plan" | "create" | "run",
  parsed: ParsedCommandArgs,
): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }
  const plannerMode = parsePlannerMode(parsed);
  if (plannerMode === null) {
    return stopWithText('planner mode must be "plan-only" or "plan-and-run".');
  }
  const roleId = getStringFlag(parsed, "role");
  const plannerTargetId = getStringFlag(parsed, "target");
  const title = getStringFlag(parsed, "title");
  if (roleId === null || plannerTargetId === null || title === null) {
    return stopWithText(`Usage: /orch ${action} [--role <roleId>] [--target <targetId>] "goal"`);
  }
  const goal = parsed.positionals.join(" ").trim();
  if (!goal) {
    return stopWithText(`Usage: /orch ${action} [--role <roleId>] [--target <targetId>] "goal"`);
  }
  try {
    const plan = await service.planTask({
      sessionKey: params.sessionKey,
      goal,
      roleId: roleId ?? undefined,
      plannerTargetId: plannerTargetId ?? undefined,
      plannerMode,
    });
    if (action === "plan" || !plan.parsedPlan) {
      return stopWithText(formatPlanReply(plan));
    }
    const task = service.createTaskFromPlan(plan.parsedPlan, {
      title: title ?? undefined,
    });
    if (action === "create") {
      return stopWithText(`Task created.\n${formatTaskSummary(task)}`);
    }
    const started = service.runTask(task.id);
    return stopWithText(
      `Task ${started.started ? "started" : "already running"}.\n${formatTaskSummary(started.task)}`,
    );
  } catch (error) {
    return stopWithText(error instanceof Error ? error.message : String(error));
  }
}

async function handleTaskCommand(parsed: ParsedCommandArgs): Promise<CommandHandlerResult> {
  const service = getOrchestrationService();
  if (!service) {
    return stopWithText("Task orchestration service is unavailable.");
  }
  const action = parsed.positionals[0]?.toLowerCase() ?? "list";
  if (action === "list") {
    const tasks = service.listTasks();
    return stopWithText(
      tasks.length > 0
        ? [
            "Tasks:",
            ...tasks.map(
              (task) =>
                `- ${task.id}: ${task.status} • ${task.title} • ${Object.keys(task.nodes).length} nodes`,
            ),
          ].join("\n")
        : "Tasks: none",
    );
  }
  const taskId = parsed.positionals[1];
  if (!taskId) {
    return stopWithText("Usage: /orch task get|cancel|delete <taskId>");
  }
  if (action === "get") {
    const task = service.getTask(taskId);
    return stopWithText(task ? formatTaskSummary(task) : `Task not found: ${taskId}`);
  }
  if (action === "cancel") {
    try {
      const task = await service.cancelTask(taskId);
      return stopWithText(
        task ? `Task cancelled.\n${formatTaskSummary(task)}` : `Task not found: ${taskId}`,
      );
    } catch (error) {
      return stopWithText(error instanceof Error ? error.message : String(error));
    }
  }
  if (action === "delete") {
    try {
      service.deleteTask(taskId);
      return stopWithText(`Task deleted: ${taskId}`);
    } catch (error) {
      return stopWithText(error instanceof Error ? error.message : String(error));
    }
  }
  return stopWithText("Usage: /orch task list|get|cancel|delete ...");
}

export const handleOrchestrationCommand: CommandHandler = async (params, allowTextCommands) => {
  if (!allowTextCommands) {
    return null;
  }
  const normalized = params.command.commandBodyNormalized;
  if (normalized !== COMMAND && !normalized.startsWith(`${COMMAND} `)) {
    return null;
  }
  if (!params.command.isAuthorizedSender) {
    logVerbose(
      `Ignoring /orch from unauthorized sender: ${params.command.senderId || "<unknown>"}`,
    );
    return { shouldContinue: false };
  }

  const rawText = resolveCommandText(params);
  const rest = rawText.slice(COMMAND.length).trim();
  if (!rest) {
    return stopWithText(buildHelpText());
  }
  const tokens = splitArgsPreservingQuotes(rest, { escapeMode: "backslash-quote-only" });
  const section = tokens[0]?.toLowerCase();
  const parsed = parseFlags(tokens.slice(1));

  if (section === "help") {
    return stopWithText(buildHelpText());
  }
  if (section === "catalog") {
    return stopWithText(formatCatalogReply(params));
  }
  if (section === "executors") {
    return stopWithText(formatExecutorsReply());
  }
  if (section === "bind") {
    return await handleBindCommand(params, parsed);
  }
  if (section === "role" || section === "roles") {
    return await handleRoleCommand(parsed);
  }
  if (section === "target" || section === "targets") {
    return await handleTargetCommand(parsed);
  }
  if (section === "setup") {
    return await handleSetupCommand(params, parsed);
  }
  if (section === "plan" || section === "create" || section === "run") {
    const topLevel = parseFlags(tokens.slice(1));
    return await handlePlanLikeCommand(params, section, topLevel);
  }
  if (section === "task" || section === "tasks") {
    return await handleTaskCommand(parsed);
  }
  return stopWithText(buildHelpText());
};
