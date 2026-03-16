import { html, nothing } from "lit";
import type {
  TaskOrchSnapshot,
  TaskOrchSummary,
  TaskOrchNodeSnapshot,
  TaskOrchEdge,
} from "../types.ts";

export type TasksProps = {
  loading: boolean;
  error: string | null;
  tasks: TaskOrchSummary[];
  selectedTaskId: string | null;
  detail: TaskOrchSnapshot | null;
  detailLoading: boolean;
  selectedNodeId: string | null;
  onNodeSelect: (nodeId: string | null) => void;
  onRefresh: () => void;
  onSelect: (taskId: string) => void;
  onBack: () => void;
  onRun: (taskId: string) => void;
  onCancel: (taskId: string) => void;
  onDelete: (taskId: string) => void;
  // Create task
  createDraft: string;
  createError: string | null;
  creating: boolean;
  showCreateForm: boolean;
  onToggleCreateForm: () => void;
  onCreateDraftChange: (json: string) => void;
  onCreate: () => void;
};

const STATUS_ICONS: Record<string, string> = {
  done: "\u2713",
  running: "\u25CF",
  queued: "\u25CB",
  error: "\u2717",
  cancelled: "\u2298",
  blocked: "\u25A1",
};

const STATUS_CLASSES: Record<string, string> = {
  done: "task-status--done",
  running: "task-status--running",
  error: "task-status--error",
  cancelled: "task-status--cancelled",
  blocked: "task-status--blocked",
  queued: "task-status--queued",
};

function statusIcon(status: string): string {
  return STATUS_ICONS[status] ?? "?";
}

function statusClass(status: string): string {
  return STATUS_CLASSES[status] ?? "task-status--queued";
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

function formatTimestamp(ts: number): string {
  return new Date(ts).toISOString().slice(0, 19).replace("T", " ");
}

function computeLayers(nodes: TaskOrchNodeSnapshot[], edges: TaskOrchEdge[]): string[][] {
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
        const allDone = edges.filter((e) => e.to === child).every((e) => placed.has(e.from));
        if (allDone) {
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

function renderDag(task: TaskOrchSnapshot, onNodeClick: (nodeId: string) => void) {
  const nodes = Object.values(task.nodes);
  const edges = task.edges;
  const layers = computeLayers(nodes, edges);

  return html`
    <div class="task-dag">
      ${layers.map(
        (layer, layerIdx) => html`
          ${
            layerIdx > 0
              ? html`<div class="task-dag__connector">
                ${layer.map(
                  () =>
                    html`
                      <span class="task-dag__arrow">\u25BC</span>
                    `,
                )}
              </div>`
              : nothing
          }
          <div class="task-dag__layer">
            ${layer.map((nodeId) => {
              const node = task.nodes[nodeId];
              const dur = formatDuration(node.startedAt, node.completedAt);
              return html`
                <button
                  class="task-dag__node ${statusClass(node.status)}"
                  @click=${() => onNodeClick(nodeId)}
                  title="Click to inspect node ${nodeId}"
                >
                  <div class="task-dag__node-id">${nodeId}</div>
                  <div class="task-dag__node-status">
                    <span class="task-dag__node-icon">${statusIcon(node.status)}</span>
                    ${node.status}${dur ? ` ${dur}` : ""}
                  </div>
                  <div class="task-dag__node-role">${node.roleId}</div>
                </button>
              `;
            })}
          </div>
        `,
      )}
    </div>
  `;
}

function renderNodeDetail(task: TaskOrchSnapshot, nodeId: string, onClose: () => void) {
  const node = task.nodes[nodeId];
  if (!node) {
    return nothing;
  }
  const deps = task.edges.filter((e) => e.to === nodeId).map((e) => e.from);
  const dependents = task.edges.filter((e) => e.from === nodeId).map((e) => e.to);
  const dur = formatDuration(node.startedAt, node.completedAt);

  const isRunning = node.status === "running";

  return html`
    <div class="task-node-detail">
      <div class="task-node-detail__header">
        <h3>Node: ${nodeId}</h3>
        <button class="btn btn--sm" @click=${onClose}>Close</button>
      </div>
      ${
        isRunning
          ? html`
              <div class="task-node-detail__live">Running...</div>
            `
          : nothing
      }
      <dl class="task-node-detail__fields">
        <dt>Status</dt>
        <dd><span class="task-status-chip ${statusClass(node.status)}">${statusIcon(node.status)} ${node.status}</span></dd>
        <dt>Role</dt>
        <dd>${node.roleId}</dd>
        <dt>Target</dt>
        <dd>${node.targetId}</dd>
        <dt>Duration</dt>
        <dd>${dur || "-"}</dd>
        ${node.startedAt ? html`<dt>Started</dt><dd>${formatTimestamp(node.startedAt)}</dd>` : nothing}
        ${node.completedAt ? html`<dt>Completed</dt><dd>${formatTimestamp(node.completedAt)}</dd>` : nothing}
        ${node.sessionKey ? html`<dt>Session Key</dt><dd class="mono">${node.sessionKey}</dd>` : nothing}
        <dt>Depends on</dt>
        <dd>${
          deps.length > 0
            ? deps.join(", ")
            : html`
                <span class="muted">(none)</span>
              `
        }</dd>
        <dt>Dependents</dt>
        <dd>${
          dependents.length > 0
            ? dependents.join(", ")
            : html`
                <span class="muted">(none)</span>
              `
        }</dd>
      </dl>
      ${
        node.task
          ? html`
            <details class="task-node-detail__section" open>
              <summary>Task prompt</summary>
              <pre class="task-node-detail__pre">${node.task}</pre>
            </details>
          `
          : nothing
      }
      ${
        node.result
          ? html`
            <details class="task-node-detail__section" open>
              <summary>Result</summary>
              <pre class="task-node-detail__pre">${node.result}</pre>
            </details>
          `
          : nothing
      }
      ${
        node.lastError
          ? html`
            <details class="task-node-detail__section" open>
              <summary>Error</summary>
              <pre class="task-node-detail__pre task-node-detail__pre--error">${node.lastError}</pre>
            </details>
          `
          : nothing
      }
    </div>
  `;
}

export function renderTasks(props: TasksProps) {
  if (props.selectedTaskId && props.detail) {
    return renderTaskDetail(props);
  }
  return renderTasksList(props);
}

function renderCreateForm(props: TasksProps) {
  if (!props.showCreateForm) {
    return nothing;
  }
  const placeholder = JSON.stringify(
    {
      title: "My Task",
      nodes: [
        { nodeId: "step1", roleId: "reviewer", targetId: "test-target", task: "Do something" },
      ],
      edges: [],
    },
    null,
    2,
  );
  return html`
    <div class="tasks-create">
      ${props.createError ? html`<div class="callout danger">${props.createError}</div>` : nothing}
      <label class="field">
        <span>Task JSON</span>
        <textarea
          class="tasks-create__input"
          .value=${props.createDraft}
          placeholder=${placeholder}
          rows="8"
          @input=${(e: Event) => props.onCreateDraftChange((e.target as HTMLTextAreaElement).value)}
        ></textarea>
      </label>
      <div class="tasks-create__actions">
        <button
          class="btn btn--sm btn--primary"
          ?disabled=${props.creating || !props.createDraft.trim()}
          @click=${props.onCreate}
        >
          ${props.creating ? "Creating\u2026" : "Create Task"}
        </button>
        <button class="btn btn--sm" @click=${props.onToggleCreateForm}>Cancel</button>
      </div>
    </div>
  `;
}

function renderTasksList(props: TasksProps) {
  return html`
    <div class="tasks-view">
      <div class="tasks-view__toolbar">
        <button class="btn btn--sm" @click=${props.onRefresh} ?disabled=${props.loading}>
          ${props.loading ? "Loading\u2026" : "Refresh"}
        </button>
        <button class="btn btn--sm" @click=${props.onToggleCreateForm}>
          ${props.showCreateForm ? "Hide" : "Create Task"}
        </button>
      </div>
      ${props.error ? html`<div class="callout danger">${props.error}</div>` : nothing}
      ${renderCreateForm(props)}
      ${
        props.tasks.length === 0 && !props.loading
          ? html`
              <div class="tasks-view__empty">
                No tasks found. Use "Create Task" or run <code>/orch create</code> in chat.
              </div>
            `
          : nothing
      }
      <div class="tasks-list">
        ${props.tasks.map((task) => {
          const nodeCount = Object.keys(task.nodes).length;
          const doneCount = Object.values(task.nodes).filter((n) => n.status === "done").length;
          const elapsed = formatDuration(
            task.createdAt,
            task.status === "running" ? undefined : task.updatedAt,
          );
          return html`
            <button class="tasks-list__item" @click=${() => props.onSelect(task.id)}>
              <div class="tasks-list__item-title">${task.title}</div>
              <div class="tasks-list__item-meta">
                <span class="task-status-chip ${statusClass(task.status)}">
                  ${statusIcon(task.status)} ${task.status}
                </span>
                <span class="tasks-list__item-nodes">${doneCount}/${nodeCount} nodes</span>
                ${
                  elapsed ? html`<span class="tasks-list__item-elapsed">${elapsed}</span>` : nothing
                }
                <span class="tasks-list__item-id mono">${task.id.slice(0, 8)}</span>
                <span class="tasks-list__item-time">${formatTimestamp(task.createdAt)}</span>
              </div>
            </button>
          `;
        })}
      </div>
    </div>
  `;
}

function renderTaskDetail(props: TasksProps) {
  const task = props.detail!;
  const isRunning = task.status === "running";
  const isTerminal =
    task.status === "done" ||
    task.status === "error" ||
    task.status === "cancelled" ||
    task.status === "blocked";
  const elapsed = formatDuration(task.createdAt, isRunning ? undefined : task.updatedAt);

  return html`
    <div class="tasks-view">
      <div class="tasks-view__toolbar">
        <button class="btn btn--sm" @click=${props.onBack}>\u2190 Back</button>
        <div class="tasks-view__toolbar-actions">
          ${
            task.status === "queued"
              ? html`<button class="btn btn--sm btn--primary" @click=${() => props.onRun(task.id)}>Run</button>`
              : nothing
          }
          ${
            isRunning
              ? html`<button class="btn btn--sm btn--warn" @click=${() => props.onCancel(task.id)}>Cancel</button>`
              : nothing
          }
          ${
            isTerminal
              ? html`<button class="btn btn--sm btn--danger" @click=${() => props.onDelete(task.id)}>Delete</button>`
              : nothing
          }
          <button class="btn btn--sm" @click=${props.onRefresh} ?disabled=${props.detailLoading}>
            Refresh
          </button>
        </div>
      </div>
      ${props.error ? html`<div class="callout danger">${props.error}</div>` : nothing}
      <div class="tasks-detail__header">
        <h2 class="tasks-detail__title">${task.title}</h2>
        <div class="tasks-detail__meta">
          <span class="task-status-chip ${statusClass(task.status)} task-status-chip--lg">
            ${statusIcon(task.status)} ${task.status}
          </span>
          ${elapsed ? html`<span>Elapsed: ${elapsed}</span>` : nothing}
          <span class="mono">${task.id.slice(0, 8)}</span>
          <span>Created: ${formatTimestamp(task.createdAt)}</span>
        </div>
      </div>
      ${renderDag(task, (nodeId) => props.onNodeSelect(nodeId))}
      <div class="tasks-detail__inspector">
        ${
          props.selectedNodeId
            ? renderNodeDetail(task, props.selectedNodeId, () => props.onNodeSelect(null))
            : html`
                <h3>Click a node above to inspect it</h3>
              `
        }
      </div>
      <details class="tasks-detail__all-nodes">
        <summary>All nodes (${Object.keys(task.nodes).length})</summary>
        <div class="tasks-nodes-table">
          <table>
            <thead>
              <tr>
                <th>Node</th>
                <th>Status</th>
                <th>Duration</th>
                <th>Role</th>
                <th>Depends on</th>
              </tr>
            </thead>
            <tbody>
              ${Object.values(task.nodes).map((node) => {
                const deps = task.edges.filter((e) => e.to === node.nodeId).map((e) => e.from);
                const dur = formatDuration(node.startedAt, node.completedAt);
                return html`
                  <tr>
                    <td class="mono">${node.nodeId}</td>
                    <td>
                      <span class="task-status-chip ${statusClass(node.status)}">
                        ${statusIcon(node.status)} ${node.status}
                      </span>
                    </td>
                    <td>${dur || "-"}</td>
                    <td>${node.roleId}</td>
                    <td>${deps.length > 0 ? deps.join(", ") : "-"}</td>
                  </tr>
                `;
              })}
            </tbody>
          </table>
        </div>
      </details>
    </div>
  `;
}
