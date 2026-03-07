# Gateway Task Orchestration — 实现计划

更新时间：2026-03-07

基于 `docs/gateway-task-orchestration.md` 的设计，本文给出具体的代码实现计划。

**核心前提**：OpenClaw 仅作为调度控制平面，不使用内置 Pi agent。所有执行都通过 ACP 后端分发到外部 harness（codex/claude/codely/gemini 等）。

---

## 现有可复用的基础设施

| 能力                                           | 状态        | 关键代码                                            |
| ---------------------------------------------- | ----------- | --------------------------------------------------- |
| ACP runtime 注册表                             | ✅ 已有     | `src/acp/runtime/registry.ts`                       |
| acpx 后端（codex/claude/gemini）               | ✅ 已有     | `extensions/acpx/`                                  |
| codely-cli 后端                                | ✅ 已有     | `src/gateway/server-startup-codely-cli.ts`          |
| codely-acp-ws 后端（远端 endpoint）            | ✅ 已有     | `src/gateway/server-startup-codely-acp-ws.ts`       |
| AcpSessionManager.initializeSession(backendId) | ✅ 已有     | `src/acp/control-plane/manager.core.ts:209`         |
| AcpSessionManager.runTurn()                    | ✅ 已有     | `src/acp/control-plane/manager.core.ts`             |
| AcpSessionManager.cancelSession()              | ✅ 已有     | `src/acp/control-plane/manager.core.ts`             |
| ACP 事件流 → Reply projector → UI              | ✅ 已有     | `src/auto-reply/reply/dispatch-acp.ts`              |
| Endpoint store（JSON 文件持久化）              | ✅ 已有     | `src/gateway/acp-endpoints/store.ts`                |
| Gateway RPC method 注册模式                    | ✅ 已有     | `src/gateway/server-methods-list.ts`                |
| Gateway event 广播                             | ✅ 已有     | `src/gateway/server-methods-list.ts:GATEWAY_EVENTS` |
| per-session backendId 选择                     | ✅ 代码支持 | `initializeSession({ backendId })`                  |
| per-session cwd / remoteEndpointId             | ✅ 已有     | `AcpSessionRuntimeOptions`                          |
| Targets store                                  | ❌ 不存在   | 需新建                                              |
| Roles store                                    | ❌ 不存在   | 需新建                                              |
| Tasks DAG store + scheduler                    | ❌ 不存在   | 需新建                                              |
| Gateway RPC: targets._/roles._/tasks.\*        | ❌ 不存在   | 需新建                                              |

---

## 实现分 4 个 Phase

### Phase 1：Targets Store + Gateway API

**目标**：能注册、列出、删除 target（执行环境）。

#### 1.1 新建 Targets Store

文件：`src/gateway/task-orchestration/targets-store.ts`

参照 `src/gateway/acp-endpoints/store.ts` 的模式：JSON 文件持久化 + 内存 Map。

```typescript
export type Target = {
  targetId: string; // 人类可读 ID，如 "codex@/mnt/f/openclaw"
  backendId: string; // "acpx" | "codely-cli" | "codely-acp-ws"
  agentId: string; // harness agent ID: "codex" | "claude" | "codely" | "gemini"
  cwd: string; // 必填，工作目录
  remoteEndpointId?: string; // codely-acp-ws 专用
  labels?: string[];
  env?: Record<string, string>;
  concurrency?: { maxActiveRuns: number };
};

export type TargetsStoreData = {
  version: 1;
  targets: Record<string, Target>;
};

export class TargetsStore {
  constructor(filePath: string) {}
  async init(): Promise<void> {}
  list(): Target[] {}
  get(targetId: string): Target | null {}
  set(target: Target): void {}
  delete(targetId: string): boolean {}
  private persist(): void {}
}
```

持久化路径：`~/.openclaw/gateway/targets.json`

#### 1.2 Gateway RPC methods

文件：`src/gateway/server-methods/targets.ts`

方法列表（加入 `server-methods-list.ts` 的 `BASE_METHODS`）：

| Method           | Params         | 行为                                         |
| ---------------- | -------------- | -------------------------------------------- |
| `targets.list`   | `{}`           | 返回全部 targets                             |
| `targets.get`    | `{ targetId }` | 返回单个 target                              |
| `targets.create` | `Target`       | 创建/更新 target                             |
| `targets.delete` | `{ targetId }` | 删除 target                                  |
| `targets.probe`  | `{ targetId }` | 尝试 initializeSession 检测 backend 是否可用 |

注册模式参照 `src/gateway/server-methods/acp-endpoints.ts`。

#### 1.3 测试

文件：`src/gateway/task-orchestration/targets-store.test.ts`

覆盖：CRUD、持久化读写、targetId 校验、重复 ID 覆盖。

#### 1.4 Targets 初始化

文件：`src/gateway/server.impl.ts`（修改）

在 gateway 启动时 `initTargetsStore()`，类似 endpoint store 的初始化。

---

### Phase 2：Roles Store + Gateway API

**目标**：能注册、列出、删除 role（行为策略）。

#### 2.1 新建 Roles Store

文件：`src/gateway/task-orchestration/roles-store.ts`

```typescript
export type Role = {
  roleId: string; // "planner" | "coder" | "reviewer" | ...
  title: string;
  preamble: string; // 注入到每次 prompt 前的指令
  labels?: string[];
};

export type RolesStoreData = {
  version: 1;
  roles: Record<string, Role>;
};

export class RolesStore {
  constructor(filePath: string) {}
  async init(): Promise<void> {}
  list(): Role[] {}
  get(roleId: string): Role | null {}
  set(role: Role): void {}
  delete(roleId: string): boolean {}
  private persist(): void {}
}
```

持久化路径：`~/.openclaw/gateway/roles.json`

#### 2.2 Gateway RPC methods

文件：`src/gateway/server-methods/roles.ts`

| Method         | Params       | 行为           |
| -------------- | ------------ | -------------- |
| `roles.list`   | `{}`         | 返回全部 roles |
| `roles.get`    | `{ roleId }` | 返回单个 role  |
| `roles.create` | `Role`       | 创建/更新 role |
| `roles.delete` | `{ roleId }` | 删除 role      |

#### 2.3 测试

文件：`src/gateway/task-orchestration/roles-store.test.ts`

---

### Phase 3：Tasks DAG Store + Scheduler

**目标**：能创建 DAG 任务、调度执行、追踪节点状态。这是核心。

#### 3.1 Task + DAG 类型定义

文件：`src/gateway/task-orchestration/types.ts`

```typescript
export type TaskNodeStatus = "queued" | "running" | "done" | "error" | "cancelled";
export type TaskStatus = "queued" | "running" | "blocked" | "done" | "error" | "cancelled";

export type TaskNode = {
  nodeId: string;
  roleId: string;
  targetId: string;
  task: string; // 任务文本
  status: TaskNodeStatus;
  sessionKey?: string; // 执行时生成的 stable session key
  lastRequestId?: string; // 最近一次 runTurn 的 requestId
  startedAt?: number;
  completedAt?: number;
  lastError?: string;
  result?: string; // 执行结论摘要
};

export type TaskEdge = {
  from: string; // nodeId
  to: string; // nodeId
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
```

#### 3.2 Tasks Store

文件：`src/gateway/task-orchestration/tasks-store.ts`

```typescript
export class TasksStore {
  constructor(filePath: string) {}
  async init(): Promise<void> {}
  list(): Task[] {}
  get(taskId: string): Task | null {}
  create(task: Task): void {}
  updateNode(taskId: string, nodeId: string, patch: Partial<TaskNode>): void {}
  updateStatus(taskId: string, status: TaskStatus): void {}
  delete(taskId: string): boolean {}
  private persist(): void {}
}
```

持久化路径：`~/.openclaw/gateway/tasks.json`

#### 3.3 DAG Scheduler

文件：`src/gateway/task-orchestration/scheduler.ts`

这是调度核心。依赖 `AcpSessionManager` 和 Targets/Roles stores。

```typescript
export class TaskScheduler {
  constructor(deps: {
    targetsStore: TargetsStore;
    rolesStore: RolesStore;
    tasksStore: TasksStore;
    acpManager: AcpSessionManager;
    cfg: () => OpenClawConfig;
    emit: (event: TaskEvent) => void;
  }) {}

  /**
   * 启动/恢复一个 task 的调度循环。
   * 找到所有 ready 节点（入边依赖全部 done），依次执行。
   */
  async runTask(taskId: string): Promise<void> {}

  /** 取消 task：cancel 所有 running 节点，标记 pending 为 cancelled */
  async cancelTask(taskId: string): Promise<void> {}

  // 内部方法
  private findReadyNodes(task: Task): TaskNode[] {}
  private async executeNode(task: Task, node: TaskNode): Promise<void> {}
  private computeStableSessionKey(targetId: string, roleId: string): string {}
  private buildPrompt(role: Role, taskText: string): string {}
  private updateTaskStatus(task: Task): void {}
}
```

**`executeNode` 核心逻辑**：

```typescript
private async executeNode(task: Task, node: TaskNode): Promise<void> {
  const target = this.deps.targetsStore.get(node.targetId);
  const role = this.deps.rolesStore.get(node.roleId);
  const cfg = this.deps.cfg();

  // 1. 计算 stable session key
  const sessionKey = this.computeStableSessionKey(node.targetId, node.roleId);

  // 2. 确保 ACP session 存在（复用或创建）
  const { handle } = await this.deps.acpManager.initializeSession({
    cfg,
    sessionKey,
    agent: target.agentId,
    mode: "persistent",
    cwd: target.cwd,
    backendId: target.backendId,
  });

  // 3. 如果是 codely-acp-ws，设置 remoteEndpointId
  if (target.remoteEndpointId) {
    await this.deps.acpManager.updateSessionRuntimeOptions({
      sessionKey,
      patch: { remoteEndpointId: target.remoteEndpointId },
    });
  }

  // 4. 构建 prompt = role.preamble + task
  const prompt = this.buildPrompt(role, node.task);

  // 5. 执行 turn
  const requestId = `${task.id}/${node.nodeId}/${Date.now()}`;
  this.deps.tasksStore.updateNode(task.id, node.nodeId, {
    status: "running",
    sessionKey,
    lastRequestId: requestId,
    startedAt: Date.now(),
  });
  this.deps.emit({ type: "node.started", taskId: task.id, nodeId: node.nodeId });

  try {
    let resultText = "";
    for await (const event of this.deps.acpManager.runTurn({
      cfg, sessionKey, text: prompt, requestId,
    })) {
      if (event.type === "text_delta" && event.stream !== "thought") {
        resultText += event.text;
      }
    }

    this.deps.tasksStore.updateNode(task.id, node.nodeId, {
      status: "done",
      completedAt: Date.now(),
      result: resultText.slice(0, 2000),
    });
    this.deps.emit({ type: "node.done", taskId: task.id, nodeId: node.nodeId });
  } catch (err) {
    this.deps.tasksStore.updateNode(task.id, node.nodeId, {
      status: "error",
      completedAt: Date.now(),
      lastError: err instanceof Error ? err.message : String(err),
    });
    this.deps.emit({ type: "node.error", taskId: task.id, nodeId: node.nodeId });
  }

  // 6. 检查是否有新的 ready 节点可以调度
  this.updateTaskStatus(task);
  const readyNodes = this.findReadyNodes(task);
  await Promise.all(readyNodes.map(n => this.executeNode(task, n)));
}
```

**Stable session key 计算**：

```typescript
private computeStableSessionKey(targetId: string, roleId: string): string {
  const hash = crypto.createHash("sha256")
    .update(targetId).digest("hex").slice(0, 12);
  // 从 target 中提取 agentId
  const target = this.deps.targetsStore.get(targetId);
  const agentId = target?.agentId ?? "main";
  return `agent:${agentId}:acp:target:${hash}:role:${roleId}`;
}
```

#### 3.4 Gateway RPC methods

文件：`src/gateway/server-methods/tasks.ts`

| Method         | Params                    | 行为           |
| -------------- | ------------------------- | -------------- |
| `tasks.create` | `{ title, nodes, edges }` | 创建 DAG task  |
| `tasks.run`    | `{ taskId }`              | 启动调度       |
| `tasks.get`    | `{ taskId }`              | 获取 task 状态 |
| `tasks.list`   | `{}`                      | 列出所有 tasks |
| `tasks.cancel` | `{ taskId }`              | 取消 task      |
| `tasks.delete` | `{ taskId }`              | 删除 task      |

#### 3.5 Gateway events

在 `GATEWAY_EVENTS` 中添加：

```
"tasks.updated"
"tasks.node.updated"
```

通过现有 event bus 广播，UI 可订阅。

#### 3.6 测试

- `src/gateway/task-orchestration/tasks-store.test.ts` — CRUD、持久化
- `src/gateway/task-orchestration/scheduler.test.ts` — DAG 调度逻辑：
  - 线性 A→B→C
  - 并行 A→{B,C}→D
  - 菱形 A→{B,C}→D（B 和 C 并行，D 等两者都完成）
  - 节点 error 时后续节点 blocked
  - 取消逻辑
  - stable session key 复用

---

### Phase 4：集成 + UI + 验证脚本

#### 4.1 Gateway 启动集成

文件：`src/gateway/server.impl.ts`（修改）

```typescript
// 在 gateway 启动时初始化三个 store
const targetsStore = new TargetsStore(path.join(stateDir, "gateway", "targets.json"));
const rolesStore = new RolesStore(path.join(stateDir, "gateway", "roles.json"));
const tasksStore = new TasksStore(path.join(stateDir, "gateway", "tasks.json"));
await targetsStore.init();
await rolesStore.init();
await tasksStore.init();

// 注入到 server context 供 RPC handlers 使用
```

#### 4.2 验证脚本

文件：`scripts/verify-task-orchestration.cjs`

端到端脚本：

1. 通过 Gateway WS API 创建 2 个 targets（一个 codely-cli 本地，一个 codely-acp-ws 远端）
2. 创建 2 个 roles（coder、reviewer）
3. 创建一个 DAG task：plan → {code-A, code-B} → review
4. 启动 task
5. 轮询 `tasks.get` 直到完成或超时
6. 验证各节点状态

#### 4.3 UI（最小可用）

由于每个节点都映射到一个 stable sessionKey，现有的 session UI + chat 视图已经可以展示 streaming 输出。

中期增加 `Tasks` tab（类似之前的多面板），展示 DAG 节点状态网格。

---

## 文件清单

### 新建文件

| 文件                                                   | 说明                      |
| ------------------------------------------------------ | ------------------------- |
| `src/gateway/task-orchestration/types.ts`              | Target/Role/Task/DAG 类型 |
| `src/gateway/task-orchestration/targets-store.ts`      | Targets 存储              |
| `src/gateway/task-orchestration/targets-store.test.ts` | Targets 测试              |
| `src/gateway/task-orchestration/roles-store.ts`        | Roles 存储                |
| `src/gateway/task-orchestration/roles-store.test.ts`   | Roles 测试                |
| `src/gateway/task-orchestration/tasks-store.ts`        | Tasks 存储                |
| `src/gateway/task-orchestration/tasks-store.test.ts`   | Tasks 测试                |
| `src/gateway/task-orchestration/scheduler.ts`          | DAG 调度器                |
| `src/gateway/task-orchestration/scheduler.test.ts`     | 调度器测试                |
| `src/gateway/server-methods/targets.ts`                | targets.\* RPC            |
| `src/gateway/server-methods/roles.ts`                  | roles.\* RPC              |
| `src/gateway/server-methods/tasks.ts`                  | tasks.\* RPC              |
| `scripts/verify-task-orchestration.cjs`                | E2E 验证脚本              |

### 修改文件

| 文件                                 | 改动                                                                           |
| ------------------------------------ | ------------------------------------------------------------------------------ |
| `src/gateway/server-methods-list.ts` | `BASE_METHODS` 加入 targets/roles/tasks 方法；`GATEWAY_EVENTS` 加入 tasks 事件 |
| `src/gateway/server.impl.ts`         | 初始化三个 store，注入到 server context                                        |
| `vitest.config.ts`                   | include 新测试文件                                                             |

---

## 执行顺序

```
Phase 1 (Targets)     ████████░░░░░░░░░░░░  ~2h
Phase 2 (Roles)       ░░░░░░░░████░░░░░░░░  ~1h（结构同 Phase 1）
Phase 3 (Tasks+DAG)   ░░░░░░░░░░░░████████  ~4h（核心调度逻辑）
Phase 4 (集成+验证)   ░░░░░░░░░░░░░░░░████  ~2h
```

Phase 1+2 完全独立，可以先落地验证。Phase 3 依赖 1+2。Phase 4 是集成。

---

## 与现有 subagent 体系的关系

| 维度        | subagent 体系（Pi agent）   | task orchestration（本方案）        |
| ----------- | --------------------------- | ----------------------------------- |
| 执行者      | Pi 内置 LLM agent           | 外部 harness（codex/claude/codely） |
| 调度方式    | sessions_spawn 工具         | Gateway DAG scheduler               |
| Session key | `agent:X:subagent:uuid`     | `agent:X:acp:target:hash:role:Y`    |
| 状态追踪    | SubagentRunRecord（内存）   | TasksStore（JSON 持久化）           |
| 回报机制    | auto-announce               | scheduler poll + event              |
| 并发控制    | maxConcurrent/maxSpawnDepth | per-target maxActiveRuns            |
| 工作目录    | agent 配置固定              | per-target 独立 cwd                 |
| 后端选择    | 配置级 acp.backend          | per-target backendId                |

两套体系并行存在，互不干扰。用户可以：

- 用 subagent 体系做简单的内置 agent 对话
- 用 task orchestration 做跨 harness、跨机器的正式任务调度

---

## 关键实现决策备忘

1. **Store 持久化用 JSON 文件**（同 endpoint store），不引入数据库
2. **Scheduler 是同步事件循环**，不是独立进程；在 `tasks.run` RPC 调用时启动
3. **Session 复用**：同一 (targetId, roleId) 复用同一个 persistent ACP session
4. **Prompt 注入**：`finalPrompt = role.preamble + "\n\n" + node.task`，简单拼接
5. **错误策略**：节点 error 时后续依赖节点标记为 blocked，不自动重试（首期）
6. **Backend 选择**：在 `initializeSession({ backendId: target.backendId })` 时指定，已有支持
