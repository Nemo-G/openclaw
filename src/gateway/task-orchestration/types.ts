export type Target = {
  targetId: string;
  backendId: string;
  agentId: string;
  cwd: string;
  remoteEndpointId?: string;
  labels?: string[];
  env?: Record<string, string>;
  concurrency?: { maxActiveRuns: number };
};

export type Role = {
  roleId: string;
  title: string;
  preamble: string;
  labels?: string[];
};

export type TaskNodeStatus = "queued" | "running" | "done" | "error" | "cancelled";
export type TaskStatus = "queued" | "running" | "blocked" | "done" | "error" | "cancelled";

export type TaskNode = {
  nodeId: string;
  roleId: string;
  targetId: string;
  task: string;
  status: TaskNodeStatus;
  sessionKey?: string;
  lastRequestId?: string;
  startedAt?: number;
  completedAt?: number;
  lastError?: string;
  result?: string;
};

export type TaskEdge = {
  from: string;
  to: string;
};

export type Task = {
  id: string;
  title: string;
  status: TaskStatus;
  nodes: Record<string, TaskNode>;
  edges: TaskEdge[];
  createdAt: number;
  updatedAt: number;
};

export type TargetsStoreData = {
  version: 1;
  targets: Record<string, Target>;
};

export type RolesStoreData = {
  version: 1;
  roles: Record<string, Role>;
};

export type TasksStoreData = {
  version: 1;
  tasks: Record<string, Task>;
};

export const TASKS_UPDATED_EVENT = "tasks.updated";
export const TASKS_NODE_UPDATED_EVENT = "tasks.node.updated";

export type TaskSchedulerEvent =
  | { type: "task.updated"; task: Task }
  | { type: "task.deleted"; taskId: string }
  | {
      type: "task.node.updated";
      taskId: string;
      nodeId: string;
      node: TaskNode;
      taskStatus: TaskStatus;
    };

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function cloneTarget(target: Target): Target {
  return cloneJson(target);
}

export function cloneRole(role: Role): Role {
  return cloneJson(role);
}

export function cloneTaskNode(node: TaskNode): TaskNode {
  return cloneJson(node);
}

export function cloneTask(task: Task): Task {
  return cloneJson(task);
}

export function getTaskDependencyIds(task: Task, nodeId: string): string[] {
  return task.edges.filter((edge) => edge.to === nodeId).map((edge) => edge.from);
}

export function hasFailedDependency(task: Task, nodeId: string): boolean {
  return getTaskDependencyIds(task, nodeId).some((dependencyId) => {
    const dependency = task.nodes[dependencyId];
    return dependency?.status === "error" || dependency?.status === "cancelled";
  });
}

export function isTaskNodeReady(task: Task, nodeId: string): boolean {
  const node = task.nodes[nodeId];
  if (!node || node.status !== "queued") {
    return false;
  }
  const dependencyIds = getTaskDependencyIds(task, nodeId);
  if (dependencyIds.length === 0) {
    return true;
  }
  return dependencyIds.every((dependencyId) => task.nodes[dependencyId]?.status === "done");
}

export function findReadyTaskNodeIds(task: Task): string[] {
  return Object.keys(task.nodes).filter((nodeId) => isTaskNodeReady(task, nodeId));
}

export function computeTaskStatus(task: Task): TaskStatus {
  const nodes = Object.values(task.nodes);
  if (nodes.length === 0) {
    return "queued";
  }
  if (nodes.every((node) => node.status === "done")) {
    return "done";
  }
  if (nodes.some((node) => node.status === "running")) {
    return "running";
  }
  if (nodes.every((node) => node.status === "done" || node.status === "cancelled")) {
    return nodes.some((node) => node.status === "cancelled") ? "cancelled" : "done";
  }
  const hasQueued = nodes.some((node) => node.status === "queued");
  if (hasQueued && findReadyTaskNodeIds(task).length === 0) {
    const blockedByFailure = Object.keys(task.nodes).some((nodeId) =>
      hasFailedDependency(task, nodeId),
    );
    if (blockedByFailure) {
      return "blocked";
    }
  }
  if (nodes.some((node) => node.status === "error")) {
    return "error";
  }
  if (nodes.some((node) => node.status === "cancelled")) {
    return "cancelled";
  }
  return "queued";
}
