import { isRich, theme } from "../../terminal/theme.js";

type DagNode = {
  nodeId: string;
  status: string;
  roleId?: string;
  targetId?: string;
  startedAt?: number;
  completedAt?: number;
  result?: string;
  lastError?: string;
};

type DagEdge = { from: string; to: string };

type DagInput = {
  id: string;
  title: string;
  status: string;
  nodes: Record<string, DagNode>;
  edges: DagEdge[];
  createdAt?: number;
  updatedAt?: number;
};

const STATUS_ICONS: Record<string, string> = {
  done: "\u2713",
  running: "\u25CF",
  queued: "\u25CB",
  error: "\u2717",
  cancelled: "\u2298",
  blocked: "\u25A1",
};

function statusIcon(status: string): string {
  return STATUS_ICONS[status] ?? "?";
}

function statusColor(status: string, text: string): string {
  if (!isRich()) {
    return text;
  }
  switch (status) {
    case "done":
      return theme.success(text);
    case "running":
      return theme.info(text);
    case "error":
      return theme.error(text);
    case "blocked":
    case "cancelled":
      return theme.warn(text);
    default:
      return theme.muted(text);
  }
}

function stripAnsi(text: string): string {
  let result = "";
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 27 && text[i + 1] === "[") {
      let j = i + 2;
      while (j < text.length) {
        const code = text.charCodeAt(j);
        if ((code >= 48 && code <= 57) || code === 59) {
          j += 1;
          continue;
        }
        break;
      }
      if (text[j] === "m") {
        i = j;
        continue;
      }
    }
    result += text[i];
  }
  return result;
}

function formatDuration(startedAt?: number, completedAt?: number): string {
  if (typeof startedAt !== "number") {
    return "";
  }
  const end = typeof completedAt === "number" ? completedAt : Date.now();
  const ms = end - startedAt;
  if (ms < 1000) {
    return `${ms}ms`;
  }
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`;
}

function computeLayers(nodes: DagNode[], edges: DagEdge[]): string[][] {
  const inDegree = new Map<string, number>();
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    inDegree.set(n.nodeId, 0);
    children.set(n.nodeId, []);
  }
  for (const e of edges) {
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
    children.get(e.from)?.push(e.to);
  }

  const layers: string[][] = [];
  const placed = new Set<string>();
  let current = nodes.filter((n) => (inDegree.get(n.nodeId) ?? 0) === 0).map((n) => n.nodeId);

  while (current.length > 0) {
    layers.push(current);
    for (const id of current) {
      placed.add(id);
    }
    const next = new Set<string>();
    for (const id of current) {
      for (const child of children.get(id) ?? []) {
        if (placed.has(child)) {
          continue;
        }
        const allParentsPlaced = edges
          .filter((e) => e.to === child)
          .every((e) => placed.has(e.from));
        if (allParentsPlaced) {
          next.add(child);
        }
      }
    }
    current = [...next];
  }

  const unplaced = nodes.filter((n) => !placed.has(n.nodeId)).map((n) => n.nodeId);
  if (unplaced.length > 0) {
    layers.push(unplaced);
  }

  return layers;
}

function getDependencies(edges: DagEdge[], nodeId: string): string[] {
  return edges.filter((e) => e.to === nodeId).map((e) => e.from);
}

export function renderDagAscii(task: DagInput): string {
  const nodes = Object.values(task.nodes);
  const edges = task.edges;
  const layers = computeLayers(nodes, edges);
  const lines: string[] = [];

  const taskDuration = formatDuration(
    task.createdAt,
    task.status === "running" ? undefined : task.updatedAt,
  );
  const statusText = statusColor(task.status, `${statusIcon(task.status)} ${task.status}`);
  lines.push(`Task: ${task.id.slice(0, 8)}  "${task.title}"`);
  lines.push(`Status: ${statusText}${taskDuration ? `  Elapsed: ${taskDuration}` : ""}`);
  lines.push("");

  for (let layerIdx = 0; layerIdx < layers.length; layerIdx++) {
    const layer = layers[layerIdx];

    if (layerIdx > 0) {
      const prevLayer = layers[layerIdx - 1];
      const connectors: string[] = [];
      if (prevLayer.length === 1 && layer.length === 1) {
        connectors.push("        \u2502");
        connectors.push("        \u25BC");
      } else if (prevLayer.length === 1 && layer.length > 1) {
        connectors.push(
          "        \u251C" +
            "\u2500".repeat(layer.length > 1 ? 12 * (layer.length - 1) : 0) +
            "\u2510",
        );
        connectors.push("        " + layer.map(() => "\u25BC").join("            "));
      } else if (prevLayer.length > 1 && layer.length === 1) {
        connectors.push("        " + prevLayer.map(() => "\u2502").join("            "));
        connectors.push(
          "        \u2514" +
            "\u2500".repeat(prevLayer.length > 1 ? 12 * (prevLayer.length - 1) : 0) +
            "\u2518",
        );
        connectors.push("        " + " ".repeat(Math.floor(6 * (prevLayer.length - 1))) + "\u25BC");
      } else {
        connectors.push("        " + layer.map(() => "\u2502").join("            "));
        connectors.push("        " + layer.map(() => "\u25BC").join("            "));
      }
      for (const c of connectors) {
        lines.push(c);
      }
    }

    const nodeBoxes = layer.map((nodeId) => {
      const node = task.nodes[nodeId];
      const dur = formatDuration(node.startedAt, node.completedAt);
      const icon = statusIcon(node.status);
      const label = nodeId.length > 22 ? nodeId.slice(0, 20) + ".." : nodeId;
      const statusLine =
        statusColor(node.status, `${icon} ${node.status}`) + (dur ? ` ${dur}` : "");
      const roleLine = node.roleId ? theme.muted(`role=${node.roleId}`) : "";
      return { label, statusLine, roleLine, width: Math.max(label.length, 18) + 4 };
    });

    const topBorder = nodeBoxes.map((b) => `\u250C${"\u2500".repeat(b.width)}\u2510`).join("  ");
    const labelLine = nodeBoxes
      .map((b) => `\u2502 ${b.label.padEnd(b.width - 2)} \u2502`)
      .join("  ");
    const statusLine = nodeBoxes
      .map((b) => {
        const rawLen = stripAnsi(b.statusLine).length;
        const pad = Math.max(0, b.width - 2 - rawLen);
        return `\u2502 ${b.statusLine}${" ".repeat(pad)} \u2502`;
      })
      .join("  ");
    const roleLine = nodeBoxes
      .map((b) => {
        const rawLen = stripAnsi(b.roleLine).length;
        const pad = Math.max(0, b.width - 2 - rawLen);
        return `\u2502 ${b.roleLine}${" ".repeat(pad)} \u2502`;
      })
      .join("  ");
    const bottomBorder = nodeBoxes.map((b) => `\u2514${"\u2500".repeat(b.width)}\u2518`).join("  ");

    lines.push(`  ${topBorder}`);
    lines.push(`  ${labelLine}`);
    lines.push(`  ${statusLine}`);
    lines.push(`  ${roleLine}`);
    lines.push(`  ${bottomBorder}`);
  }

  return lines.join("\n");
}

export function renderDagCompact(task: DagInput): string {
  const nodes = Object.values(task.nodes);
  const edges = task.edges;
  const lines: string[] = [];

  const taskDuration = formatDuration(
    task.createdAt,
    task.status === "running" ? undefined : task.updatedAt,
  );
  const statusText = statusColor(task.status, `${statusIcon(task.status)} ${task.status}`);
  lines.push(`Task: ${task.id.slice(0, 8)}  "${task.title}"`);
  lines.push(`Status: ${statusText}${taskDuration ? `  Elapsed: ${taskDuration}` : ""}`);
  lines.push("");

  const rows: string[] = [];
  const hdr = [
    "NODE".padEnd(22),
    "STATUS".padEnd(12),
    "DURATION".padEnd(10),
    "ROLE".padEnd(18),
    "DEPENDS ON",
  ].join("  ");
  rows.push(hdr);
  rows.push("-".repeat(hdr.length));

  for (const node of nodes) {
    const icon = statusIcon(node.status);
    const dur = formatDuration(node.startedAt, node.completedAt);
    const deps = getDependencies(edges, node.nodeId);
    rows.push(
      [
        node.nodeId.padEnd(22),
        statusColor(node.status, `${icon} ${node.status}`).padEnd(
          12 + (statusColor(node.status, "").length - "".length),
        ),
        (dur || "-").padEnd(10),
        (node.roleId ?? "").padEnd(18),
        deps.length > 0 ? deps.join(", ") : "-",
      ].join("  "),
    );
  }

  lines.push(...rows);
  return lines.join("\n");
}

export function renderDag(task: DagInput, compact: boolean): string {
  const nodeCount = Object.keys(task.nodes).length;
  if (compact || nodeCount > 10) {
    return renderDagCompact(task);
  }
  return renderDagAscii(task);
}

export function renderWatchLine(params: {
  nodeId: string;
  prevStatus: string | undefined;
  newStatus: string;
  result?: string;
  lastError?: string;
  startedAt?: number;
  completedAt?: number;
}): string {
  const ts = new Date().toISOString().slice(11, 19);
  const dur = formatDuration(params.startedAt, params.completedAt);
  const arrow = params.prevStatus
    ? `${params.prevStatus} \u2192 ${params.newStatus}`
    : params.newStatus;
  const durSuffix = dur ? ` (${dur})` : "";
  const line = `[${ts}] ${params.nodeId}: ${statusColor(params.newStatus, arrow)}${durSuffix}`;
  const extra: string[] = [];
  if (params.newStatus === "done" && params.result) {
    const preview = params.result.replace(/\n/g, " ").slice(0, 200);
    extra.push(`  result: ${preview}${params.result.length > 200 ? "..." : ""}`);
  }
  if (params.newStatus === "error" && params.lastError) {
    extra.push(`  error: ${params.lastError}`);
  }
  return extra.length > 0 ? `${line}\n${extra.join("\n")}` : line;
}
