import fs from "node:fs";
import path from "node:path";
import {
  cloneTask,
  cloneTaskNode,
  type Task,
  type TaskNode,
  type TasksStoreData,
} from "./types.js";

function emptyStoreData(): TasksStoreData {
  return {
    version: 1,
    tasks: {},
  };
}

export class TasksStore {
  private readonly filePath: string;
  private readonly tasks = new Map<string, Task>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TasksStoreData>;
    for (const [taskId, task] of Object.entries(parsed.tasks ?? {})) {
      if (task && typeof task === "object" && typeof task.id === "string") {
        this.tasks.set(taskId, cloneTask(task));
      }
    }
  }

  list(): Task[] {
    return Array.from(this.tasks.values()).map((task) => cloneTask(task));
  }

  get(taskId: string): Task | null {
    const task = this.tasks.get(taskId);
    if (task) {
      return cloneTask(task);
    }
    // Prefix match: allow short IDs (e.g. first 8 chars from CLI output)
    if (taskId.length >= 4) {
      const lower = taskId.toLowerCase();
      for (const [id, candidate] of this.tasks) {
        if (id.toLowerCase().startsWith(lower)) {
          return cloneTask(candidate);
        }
      }
    }
    return null;
  }

  /** Resolve a possibly-prefixed taskId to its full ID. */
  resolveId(taskId: string): string | null {
    if (this.tasks.has(taskId)) {
      return taskId;
    }
    if (taskId.length >= 4) {
      const lower = taskId.toLowerCase();
      for (const id of this.tasks.keys()) {
        if (id.toLowerCase().startsWith(lower)) {
          return id;
        }
      }
    }
    return null;
  }

  create(task: Task): Task {
    const next = cloneTask(task);
    this.tasks.set(task.id, next);
    this.persist();
    return cloneTask(next);
  }

  update(
    taskId: string,
    patch: Partial<Omit<Task, "id" | "nodes" | "edges" | "createdAt">>,
  ): Task | null {
    const task = this.tasks.get(taskId);
    if (!task) {
      return null;
    }
    const next: Task = {
      ...task,
      ...patch,
      updatedAt: Date.now(),
    };
    this.tasks.set(taskId, next);
    this.persist();
    return cloneTask(next);
  }

  updateNode(
    taskId: string,
    nodeId: string,
    patch: Partial<Omit<TaskNode, "nodeId" | "roleId" | "targetId" | "task">>,
  ): { task: Task; node: TaskNode } | null {
    const task = this.tasks.get(taskId);
    const node = task?.nodes[nodeId];
    if (!task || !node) {
      return null;
    }
    const nextNode: TaskNode = {
      ...node,
      ...patch,
    };
    const nextTask: Task = {
      ...task,
      nodes: {
        ...task.nodes,
        [nodeId]: nextNode,
      },
      updatedAt: Date.now(),
    };
    this.tasks.set(taskId, nextTask);
    this.persist();
    return {
      task: cloneTask(nextTask),
      node: cloneTaskNode(nextNode),
    };
  }

  updateStatus(taskId: string, status: Task["status"]): Task | null {
    return this.update(taskId, { status });
  }

  delete(taskId: string): boolean {
    const deleted = this.tasks.delete(taskId);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  private persist(): void {
    const data: TasksStoreData = emptyStoreData();
    for (const [taskId, task] of this.tasks) {
      data.tasks[taskId] = cloneTask(task);
    }
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}
