import type { AcpSessionManager } from "../../acp/control-plane/manager.js";
import type { OpenClawConfig } from "../../config/config.js";
import { sha256HexPrefix } from "../../logging/redact-identifier.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { RolesStore } from "./roles-store.js";
import { TargetsStore } from "./targets-store.js";
import { TasksStore } from "./tasks-store.js";
import {
  cloneTask,
  computeTaskStatus,
  findReadyTaskNodeIds,
  type Role,
  type Target,
  type Task,
  type TaskNode,
  type TaskSchedulerEvent,
} from "./types.js";

function isTerminalTaskStatus(status: Task["status"]): boolean {
  return status === "done" || status === "error" || status === "cancelled" || status === "blocked";
}

function resolveTargetConcurrency(target: Target): number {
  const raw = target.concurrency?.maxActiveRuns;
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return 1;
  }
  return Math.max(1, Math.floor(raw));
}

export class TaskScheduler {
  private readonly runningTasks = new Map<string, Promise<void>>();
  private readonly activeTargetRuns = new Map<string, number>();
  private readonly waiters = new Set<() => void>();

  constructor(
    private readonly deps: {
      targetsStore: TargetsStore;
      rolesStore: RolesStore;
      tasksStore: TasksStore;
      acpManager: AcpSessionManager;
      cfg: () => OpenClawConfig;
      emit: (event: TaskSchedulerEvent) => void;
    },
  ) {}

  isTaskRunning(taskId: string): boolean {
    return this.runningTasks.has(taskId);
  }

  runTask(taskId: string): Promise<void> {
    const existing = this.runningTasks.get(taskId);
    if (existing) {
      return existing;
    }
    const promise = this.runTaskLoop(taskId).finally(() => {
      this.runningTasks.delete(taskId);
      this.notifyWaiters();
    });
    this.runningTasks.set(taskId, promise);
    return promise;
  }

  async cancelTask(taskId: string): Promise<void> {
    const task = this.deps.tasksStore.get(taskId);
    if (!task) {
      return;
    }
    const cfg = this.deps.cfg();
    const cancelPromises: Array<Promise<void>> = [];
    for (const node of Object.values(task.nodes)) {
      if (node.status === "queued" || node.status === "running") {
        this.updateNodeAndEmit(taskId, node.nodeId, {
          status: "cancelled",
          completedAt: Date.now(),
          lastError: "Task cancelled.",
        });
      }
      if (node.status === "running" && node.sessionKey) {
        cancelPromises.push(
          this.deps.acpManager.cancelSession({
            cfg,
            sessionKey: node.sessionKey,
            reason: "task-cancelled",
          }),
        );
      }
    }
    const updatedTask = this.deps.tasksStore.updateStatus(taskId, "cancelled");
    if (updatedTask) {
      this.emitTaskUpdated(updatedTask);
    }
    this.notifyWaiters();
    await Promise.allSettled(cancelPromises);
  }

  private async runTaskLoop(taskId: string): Promise<void> {
    while (true) {
      let task = this.refreshTaskStatus(taskId);
      if (!task) {
        return;
      }
      if (isTerminalTaskStatus(task.status)) {
        return;
      }

      const readyNodes = this.findReadyNodes(task);
      if (readyNodes.length === 0) {
        if (task.status === "running") {
          await this.waitForSchedulerTick();
          continue;
        }
        return;
      }

      const claimedNodes = this.claimReadyNodes(task, readyNodes);
      if (claimedNodes.length === 0) {
        await this.waitForSchedulerTick();
        continue;
      }

      await Promise.allSettled(
        claimedNodes.map((node) =>
          this.executeNode({ taskId, nodeId: node.nodeId, targetId: node.targetId }),
        ),
      );
    }
  }

  private findReadyNodes(task: Task): TaskNode[] {
    return findReadyTaskNodeIds(task)
      .map((nodeId) => task.nodes[nodeId])
      .filter((node): node is TaskNode => Boolean(node));
  }

  private claimReadyNodes(task: Task, nodes: TaskNode[]): TaskNode[] {
    const claimed: TaskNode[] = [];
    for (const node of nodes) {
      if (!this.hasTargetCapacity(node.targetId)) {
        continue;
      }
      const updated = this.updateNodeAndEmit(task.id, node.nodeId, {
        status: "running",
        startedAt: Date.now(),
        completedAt: undefined,
        lastError: undefined,
        result: undefined,
      });
      if (!updated) {
        continue;
      }
      this.incrementTargetRun(node.targetId);
      claimed.push(updated.node);
    }
    if (claimed.length > 0) {
      const updatedTask = this.deps.tasksStore.updateStatus(task.id, "running");
      if (updatedTask) {
        this.emitTaskUpdated(updatedTask);
      }
    }
    return claimed;
  }

  private async executeNode(params: {
    taskId: string;
    nodeId: string;
    targetId: string;
  }): Promise<void> {
    const initialTask = this.deps.tasksStore.get(params.taskId);
    const initialNode = initialTask?.nodes[params.nodeId];
    const cfg = this.deps.cfg();
    let sessionKey: string | undefined;

    try {
      if (!initialTask || !initialNode) {
        return;
      }
      const target = this.deps.targetsStore.get(initialNode.targetId);
      const role = this.deps.rolesStore.get(initialNode.roleId);
      if (!target) {
        throw new Error(`Target not found: ${initialNode.targetId}`);
      }
      if (!role) {
        throw new Error(`Role not found: ${initialNode.roleId}`);
      }

      sessionKey = this.computeStableSessionKey({
        taskId: initialTask.id,
        nodeId: initialNode.nodeId,
        target,
        role,
      });
      const requestId = `${initialTask.id}/${initialNode.nodeId}/${Date.now()}`;
      this.updateNodeAndEmit(initialTask.id, initialNode.nodeId, {
        sessionKey,
        lastRequestId: requestId,
      });

      const runtimeOptions = this.buildRuntimeOptions(target);
      const resolution = this.deps.acpManager.resolveSession({
        cfg,
        sessionKey,
      });
      if (resolution.kind !== "ready") {
        await this.deps.acpManager.initializeSession({
          cfg,
          sessionKey,
          agent: target.agentId,
          mode: "persistent",
          cwd: target.cwd,
          env: target.env,
          backendId: target.backendId,
          runtimeOptions,
        });
      } else if (Object.keys(runtimeOptions).length > 0) {
        await this.deps.acpManager.updateSessionRuntimeOptions({
          cfg,
          sessionKey,
          patch: runtimeOptions,
        });
      }

      let resultText = "";
      await this.deps.acpManager.runTurn({
        cfg,
        sessionKey,
        text: this.buildPrompt(role, initialNode.task),
        mode: "prompt",
        requestId,
        onEvent: (event) => {
          if (event.type !== "text_delta") {
            return;
          }
          if (event.stream && event.stream !== "output") {
            return;
          }
          resultText += event.text;
        },
      });

      const currentTask = this.deps.tasksStore.get(initialTask.id);
      const currentNode = currentTask?.nodes[initialNode.nodeId];
      if (currentTask?.status === "cancelled" || currentNode?.status === "cancelled") {
        this.updateNodeAndEmit(initialTask.id, initialNode.nodeId, {
          status: "cancelled",
          completedAt: Date.now(),
          lastError: "Task cancelled.",
        });
        return;
      }

      this.updateNodeAndEmit(initialTask.id, initialNode.nodeId, {
        status: "done",
        completedAt: Date.now(),
        result: resultText.slice(0, 2000),
      });
    } catch (error) {
      const currentTask = this.deps.tasksStore.get(params.taskId);
      const currentNode = currentTask?.nodes[params.nodeId];
      if (currentTask?.status === "cancelled" || currentNode?.status === "cancelled") {
        this.updateNodeAndEmit(params.taskId, params.nodeId, {
          status: "cancelled",
          completedAt: Date.now(),
          lastError: "Task cancelled.",
        });
      } else {
        this.updateNodeAndEmit(params.taskId, params.nodeId, {
          status: "error",
          completedAt: Date.now(),
          lastError: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      this.decrementTargetRun(params.targetId);
      const latestTask = this.refreshTaskStatus(params.taskId);
      if (sessionKey) {
        await this.deps.acpManager
          .closeSession({
            cfg,
            sessionKey,
            reason: "task-node-terminal",
            clearMeta: false,
            allowBackendUnavailable: true,
            requireAcpSession: false,
          })
          .catch(() => undefined);
      }
      if (!latestTask || !isTerminalTaskStatus(latestTask.status)) {
        this.notifyWaiters();
      }
    }
  }

  private computeStableSessionKey(params: {
    taskId: string;
    nodeId: string;
    target: Target;
    role: Role;
  }): string {
    const agentId = normalizeAgentId(params.target.agentId);
    const targetFingerprint = sha256HexPrefix(
      JSON.stringify({
        backendId: params.target.backendId,
        cwd: params.target.cwd,
        remoteEndpointId: params.target.remoteEndpointId ?? null,
        env: params.target.env ?? null,
      }),
      12,
    );
    return `agent:${agentId}:acp:task:${sha256HexPrefix(params.taskId, 12)}:node:${sha256HexPrefix(
      `${params.nodeId}:${params.role.roleId}:${targetFingerprint}`,
      12,
    )}`;
  }

  private buildPrompt(role: Role, taskText: string): string {
    const preamble = role.preamble.trim();
    const task = taskText.trim();
    return preamble ? `${preamble}\n\n${task}` : task;
  }

  private buildRuntimeOptions(target: Target): { cwd?: string; remoteEndpointId?: string } {
    return {
      cwd: target.cwd,
      ...(target.remoteEndpointId ? { remoteEndpointId: target.remoteEndpointId } : {}),
    };
  }

  private hasTargetCapacity(targetId: string): boolean {
    const target = this.deps.targetsStore.get(targetId);
    if (!target) {
      return false;
    }
    return (this.activeTargetRuns.get(targetId) ?? 0) < resolveTargetConcurrency(target);
  }

  private incrementTargetRun(targetId: string): void {
    this.activeTargetRuns.set(targetId, (this.activeTargetRuns.get(targetId) ?? 0) + 1);
  }

  private decrementTargetRun(targetId: string): void {
    const current = this.activeTargetRuns.get(targetId) ?? 0;
    if (current <= 1) {
      this.activeTargetRuns.delete(targetId);
      return;
    }
    this.activeTargetRuns.set(targetId, current - 1);
  }

  private waitForSchedulerTick(): Promise<void> {
    return new Promise((resolve) => {
      this.waiters.add(resolve);
    });
  }

  private notifyWaiters(): void {
    const waiters = Array.from(this.waiters);
    this.waiters.clear();
    for (const waiter of waiters) {
      waiter();
    }
  }

  private updateNodeAndEmit(
    taskId: string,
    nodeId: string,
    patch: Partial<Omit<TaskNode, "nodeId" | "roleId" | "targetId" | "task">>,
  ): { task: Task; node: TaskNode } | null {
    const updated = this.deps.tasksStore.updateNode(taskId, nodeId, patch);
    if (updated) {
      this.deps.emit({
        type: "task.node.updated",
        taskId,
        nodeId,
        node: updated.node,
        taskStatus: updated.task.status,
      });
    }
    return updated;
  }

  private emitTaskUpdated(task: Task): void {
    this.deps.emit({
      type: "task.updated",
      task: cloneTask(task),
    });
  }

  private refreshTaskStatus(taskId: string): Task | null {
    const task = this.deps.tasksStore.get(taskId);
    if (!task) {
      return null;
    }
    const nextStatus = computeTaskStatus(task);
    if (task.status === nextStatus) {
      return task;
    }
    const updated = this.deps.tasksStore.updateStatus(taskId, nextStatus);
    if (updated) {
      this.emitTaskUpdated(updated);
      return updated;
    }
    return task;
  }
}
