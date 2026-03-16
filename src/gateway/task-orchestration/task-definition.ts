import crypto from "node:crypto";
import { RolesStore } from "./roles-store.js";
import { TargetsStore } from "./targets-store.js";
import type { Task, TaskNode } from "./types.js";

export type TaskPlanNode = {
  nodeId: string;
  roleId: string;
  targetId: string;
  task: string;
};

export type TaskPlanEdge = {
  from: string;
  to: string;
};

export type TaskPlanDefinition = {
  title: string;
  nodes: TaskPlanNode[];
  edges: TaskPlanEdge[];
};

function isObj(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseTaskPlanNodes(
  input: unknown,
): { ok: true; nodes: TaskPlanNode[] } | { ok: false; error: string } {
  const entries: Array<[string, unknown]> = Array.isArray(input)
    ? input.map((node, index) => [String(index), node] as [string, unknown])
    : isObj(input)
      ? Object.entries(input)
      : [];
  if (entries.length === 0) {
    return { ok: false, error: "nodes must be a non-empty array or object" };
  }
  const seen = new Set<string>();
  const nodes: TaskPlanNode[] = [];
  for (const [fallbackNodeId, rawNode] of entries) {
    if (!isObj(rawNode)) {
      return { ok: false, error: "each node must be an object" };
    }
    const nodeId = readString(rawNode.nodeId) ?? fallbackNodeId;
    const roleId = readString(rawNode.roleId);
    const targetId = readString(rawNode.targetId);
    const taskText = readString(rawNode.task);
    if (!nodeId || !roleId || !targetId || !taskText) {
      return { ok: false, error: "each node requires nodeId, roleId, targetId, and task" };
    }
    if (seen.has(nodeId)) {
      return { ok: false, error: `duplicate nodeId: ${nodeId}` };
    }
    seen.add(nodeId);
    nodes.push({
      nodeId,
      roleId,
      targetId,
      task: taskText,
    });
  }
  return { ok: true, nodes };
}

function parseTaskPlanEdges(
  input: unknown,
  nodeIds: Set<string>,
): { ok: true; edges: TaskPlanEdge[] } | { ok: false; error: string } {
  if (!Array.isArray(input)) {
    return { ok: false, error: "edges must be an array" };
  }
  const edges: TaskPlanEdge[] = [];
  for (const rawEdge of input) {
    if (!isObj(rawEdge)) {
      return { ok: false, error: "each edge must be an object" };
    }
    const from = readString(rawEdge.from);
    const to = readString(rawEdge.to);
    if (!from || !to) {
      return { ok: false, error: "each edge requires from and to" };
    }
    if (!nodeIds.has(from) || !nodeIds.has(to)) {
      return { ok: false, error: `edge references unknown node: ${from} -> ${to}` };
    }
    edges.push({ from, to });
  }
  return { ok: true, edges };
}

export function hasTaskPlanCycle(nodeIds: string[], edges: TaskPlanEdge[]): boolean {
  const adjacency = new Map<string, string[]>();
  for (const nodeId of nodeIds) {
    adjacency.set(nodeId, []);
  }
  for (const edge of edges) {
    adjacency.get(edge.from)?.push(edge.to);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (nodeId: string): boolean => {
    if (visited.has(nodeId)) {
      return false;
    }
    if (visiting.has(nodeId)) {
      return true;
    }
    visiting.add(nodeId);
    for (const next of adjacency.get(nodeId) ?? []) {
      if (visit(next)) {
        return true;
      }
    }
    visiting.delete(nodeId);
    visited.add(nodeId);
    return false;
  };
  return nodeIds.some((nodeId) => visit(nodeId));
}

export function normalizeTaskPlanDefinition(
  input: unknown,
): { ok: true; plan: TaskPlanDefinition } | { ok: false; error: string } {
  if (!isObj(input)) {
    return { ok: false, error: "task payload is required" };
  }
  const title = readString(input.title);
  if (!title) {
    return { ok: false, error: "title is required" };
  }
  const parsedNodes = parseTaskPlanNodes(input.nodes);
  if (!parsedNodes.ok) {
    return parsedNodes;
  }
  const nodeIds = new Set(parsedNodes.nodes.map((node) => node.nodeId));
  const parsedEdges = parseTaskPlanEdges(input.edges ?? [], nodeIds);
  if (!parsedEdges.ok) {
    return parsedEdges;
  }
  if (hasTaskPlanCycle(Array.from(nodeIds), parsedEdges.edges)) {
    return { ok: false, error: "task graph must be acyclic" };
  }
  return {
    ok: true,
    plan: {
      title,
      nodes: parsedNodes.nodes,
      edges: parsedEdges.edges,
    },
  };
}

export function validateTaskPlanReferences(
  plan: TaskPlanDefinition,
  deps: {
    targetsStore: TargetsStore;
    rolesStore: RolesStore;
  },
): { ok: true } | { ok: false; error: string } {
  for (const node of plan.nodes) {
    if (!deps.targetsStore.get(node.targetId)) {
      return { ok: false, error: `Unknown target: ${node.targetId}` };
    }
    if (!deps.rolesStore.get(node.roleId)) {
      return { ok: false, error: `Unknown role: ${node.roleId}` };
    }
  }
  return { ok: true };
}

export function createQueuedTaskFromPlan(
  plan: TaskPlanDefinition,
  opts?: {
    taskId?: string;
    now?: number;
  },
): Task {
  const now = opts?.now ?? Date.now();
  const nodes: Record<string, TaskNode> = {};
  for (const node of plan.nodes) {
    nodes[node.nodeId] = {
      ...node,
      status: "queued",
    };
  }
  return {
    id: opts?.taskId ?? crypto.randomUUID(),
    title: plan.title,
    status: "queued",
    nodes,
    edges: plan.edges.map((edge) => ({ ...edge })),
    createdAt: now,
    updatedAt: now,
  };
}

export function materializeTaskFromPlan(
  plan: TaskPlanDefinition,
  deps: {
    targetsStore: TargetsStore;
    rolesStore: RolesStore;
  },
  opts?: {
    taskId?: string;
    now?: number;
  },
): { ok: true; task: Task } | { ok: false; error: string } {
  const validated = validateTaskPlanReferences(plan, deps);
  if (!validated.ok) {
    return validated;
  }
  return {
    ok: true,
    task: createQueuedTaskFromPlan(plan, opts),
  };
}
