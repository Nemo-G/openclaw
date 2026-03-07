# 跨 Workspace / 跨 Endpoint 的多 Agent 任务架构分析

更新时间：2026-03-07

> 本文档基于 `docs/gateway-task-orchestration.md` 中已确定的 Targets+Roles+Tasks 设计进行现状分析和实现差距盘点。

---

## 目标架构（已确定，见 gateway-task-orchestration.md）

**核心抽象**：

| 概念       | 含义                                             | 存储                               |
| ---------- | ------------------------------------------------ | ---------------------------------- |
| **Target** | 执行环境 = backend + harness + cwd + endpoint    | `~/.openclaw/gateway/targets.json` |
| **Role**   | 行为策略 = prompt preamble + 输出契约            | `~/.openclaw/gateway/roles.json`   |
| **Task**   | DAG 任务图，每个 node = Role + Target + TaskText | `~/.openclaw/gateway/tasks.json`   |
| **Job**    | 一次调度单元 = `(roleId, targetId, taskText)`    | Task node                          |
| **Worker** | 稳定 ACP session，key = `(targetId, roleId)`     | Session store                      |

**关键决策**：

- Gateway 是有状态控制面（不是外部 planner）
- DAG 调度（不是简单的并行/串行）
- 混合 backend（同一个 task 内可以混用 codex/claude/codely/acp-ws）
- Worker 复用（stable session，累积上下文）
- Role 通过 prompt preamble 注入（每次 job 执行都前置 role.preamble）

---

## 现状盘点：哪些已具备，哪些需要新建

### 已具备（可直接复用）

#### 1. 多 Backend ACP Runtime 注册

代码：`src/acp/runtime/registry.ts`

已注册的 backend：

| backendId       | 类型 | 说明                                        |
| --------------- | ---- | ------------------------------------------- |
| `acpx`          | 插件 | codex/claude/gemini 等 harness 别名         |
| `codely-acp`    | 内置 | 本地 codely --experimental-acp              |
| `codely-acp-ws` | 内置 | 远端 codely endpoint（需 remoteEndpointId） |
| `codely-cli`    | 内置 | 直接 spawn codely CLI                       |

#### 2. Per-session backend 选择

代码：`src/acp/control-plane/manager.core.ts` → `initializeSession()`

```typescript
await acpManager.initializeSession({
  cfg,
  sessionKey,
  agent: target.agentId, // "codex" / "claude" / "codely"
  mode: "persistent", // worker 复用
  cwd: target.cwd,
  backendId: target.backendId, // "acpx" / "codely-acp-ws" / ...
});
```

**已支持**：`initializeSession` 接受 `backendId` 参数。
**缺口**：用户面向的 spawn 路径（`/acp spawn`、`sessions_spawn`）未暴露 backend 选择。Task 编排层需直接调用 `initializeSession`。

#### 3. RuntimeOptions 透传（cwd、remoteEndpointId）

代码：

- 类型：`src/config/sessions/types.ts` → `AcpSessionRuntimeOptions`
- 校验：`src/acp/control-plane/runtime-options.ts`
- WS 后端读取：`src/gateway/server-startup-codely-acp-ws.ts`

已支持字段：

| 字段                | 用途                               |
| ------------------- | ---------------------------------- |
| `cwd`               | 工作目录                           |
| `remoteEndpointId`  | codely-acp-ws 的远端 endpoint 路由 |
| `model`             | 模型覆盖                           |
| `permissionProfile` | 权限配置                           |
| `timeoutSeconds`    | 超时                               |
| `backendExtras`     | 后端特定参数                       |

#### 4. ACP Turn 执行 + 事件流

代码：

- `src/acp/control-plane/manager.core.ts` → `runTurn()`
- `src/auto-reply/reply/dispatch-acp.ts` → 事件流 → reply projector

`runTurn` 接受 `{ sessionKey, text, requestId }` 并流式输出事件。Task 编排层可以直接调用。

#### 5. Session Store 持久化

代码：`src/config/sessions/store.ts`

Session entry 已支持 ACP 元数据，包括 backend、agent、mode、state、runtimeOptions。

#### 6. Endpoint Store

代码：`src/gateway/acp-endpoints/store.ts`

已有 `acp.endpoints.list`、`sync`、`patch`、`delete` API。可作为 Target 注册时的 endpoint 来源。

#### 7. Gateway 事件总线

代码：`src/infra/agent-events.ts`

可扩展发射 `tasks.updated` / `tasks.node.updated` 事件。

---

### 需要新建

#### 1. Targets Store（`~/.openclaw/gateway/targets.json`）

**类型定义**（建议位置：`src/gateway/task-orchestration/targets.ts`）：

```typescript
type Target = {
  targetId: string; // "codex@/mnt/f/openclaw"
  backendId: string; // "acpx" | "codely-acp-ws" | ...
  agentId: string; // "codex" | "claude" | "codely"
  cwd: string; // 必填
  remoteEndpointId?: string; // codely-acp-ws 专用
  labels?: string[];
  env?: Record<string, string>;
  concurrency?: { maxActiveRuns: number };
};

type TargetsStore = {
  version: 1;
  targets: Record<string, Target>;
};
```

**Gateway API**：`targets.list`、`targets.get`、`targets.create`、`targets.update`、`targets.delete`

#### 2. Roles Store（`~/.openclaw/gateway/roles.json`）

**类型定义**（建议位置：`src/gateway/task-orchestration/roles.ts`）：

```typescript
type Role = {
  roleId: string; // "planner" | "coder" | "reviewer"
  title: string;
  preamble: string; // 注入到每次 job prompt 前
  labels?: string[];
};

type RolesStore = {
  version: 1;
  roles: Record<string, Role>;
};
```

**Gateway API**：`roles.list`、`roles.get`、`roles.create`、`roles.update`、`roles.delete`

#### 3. Tasks Store + DAG 调度器（`~/.openclaw/gateway/tasks.json`）

**类型定义**（建议位置：`src/gateway/task-orchestration/tasks.ts`）：

```typescript
type TaskNodeStatus = "queued" | "running" | "done" | "error" | "cancelled";
type TaskStatus = "queued" | "running" | "blocked" | "done" | "error" | "cancelled";

type TaskNode = {
  nodeId: string;
  roleId: string;
  targetId: string;
  task: string; // taskText
  status: TaskNodeStatus;
  sessionKey?: string; // 关联的 stable session
  lastRequestId?: string;
  lastError?: string | null;
  startedAt?: number;
  completedAt?: number;
  result?: string; // 摘要
};

type TaskEdge = {
  from: string; // nodeId
  to: string; // nodeId
};

type Task = {
  id: string;
  title: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  nodes: Record<string, TaskNode>;
  edges: TaskEdge[];
};

type TasksStore = {
  version: 1;
  tasks: Record<string, Task>;
};
```

**Gateway API**：`tasks.create`、`tasks.run`、`tasks.get`、`tasks.list`、`tasks.cancel`、`tasks.patch`

#### 4. DAG Scheduler（`src/gateway/task-orchestration/scheduler.ts`）

核心算法：

```
loop:
  for each task with status=running:
    for each node:
      if node.status == "queued" && all dependencies are "done":
        mark node as ready
    for each ready node (respecting concurrency):
      load target, load role
      compute sessionKey = deriveStableSessionKey(targetId, roleId)
      ensure ACP session (initializeSession if needed)
      finalPrompt = role.preamble + "\n\n" + node.task
      runTurn(sessionKey, finalPrompt, requestId=taskId/nodeId/attempt)
      subscribe to events → update node status on completion/error
  if all nodes done → task.status = "done"
  if any node error with no retry → task.status = "error"
```

**Session Key 派生**：

```typescript
function deriveStableSessionKey(targetId: string, roleId: string): string {
  const hash = createHash("sha256").update(targetId).digest("hex").slice(0, 12);
  const agentId = extractAgentIdFromTarget(target); // "codex"/"claude"/"codely"
  return `agent:${agentId}:acp:target:${hash}:role:${roleId}`;
}
```

#### 5. Gateway Method 注册

在 `src/gateway/server-methods-list.ts` 注册新方法，在 `src/gateway/server-methods/` 下实现。

#### 6. UI Tasks View（中期）

在 `ui/src/ui/views/` 新增 tasks 视图，显示 task 列表 + node 状态 + 关联 session 链接。

---

## 现有代码与目标架构的映射

| 目标架构组件                      | 现有代码                           | 状态              |
| --------------------------------- | ---------------------------------- | ----------------- |
| Target → backend 选择             | `initializeSession({ backendId })` | ✅ 已有           |
| Target → cwd 设置                 | `runtimeOptions.cwd`               | ✅ 已有           |
| Target → endpoint 路由            | `runtimeOptions.remoteEndpointId`  | ✅ 已有           |
| Target store (持久化)             | —                                  | ❌ 需新建         |
| Target API (CRUD)                 | —                                  | ❌ 需新建         |
| Role → prompt 注入                | 无直接机制，需在 scheduler 中拼接  | ❌ 需新建         |
| Role store (持久化)               | —                                  | ❌ 需新建         |
| Role API (CRUD)                   | —                                  | ❌ 需新建         |
| Task DAG 定义                     | —                                  | ❌ 需新建         |
| Task store (持久化)               | —                                  | ❌ 需新建         |
| Task API (CRUD + run)             | —                                  | ❌ 需新建         |
| DAG scheduler                     | —                                  | ❌ 需新建         |
| Stable session key 派生           | Session store 支持任意 key         | ✅ 基础已有       |
| ACP turn 执行                     | `acpManager.runTurn()`             | ✅ 已有           |
| 事件流 → UI                       | ACP reply projector                | ✅ 已有           |
| Turn 生命周期追踪                 | `requestId` in runTurn             | ✅ 已有           |
| Worker 复用（persistent session） | `mode: "persistent"`               | ✅ 已有           |
| 并发控制                          | `cfg.acp.maxConcurrentSessions`    | ✅ 已有（全局）   |
| Per-target 并发控制               | —                                  | ❌ 需新建         |
| Gateway 事件总线扩展              | `src/infra/agent-events.ts`        | ⚠️ 需扩展         |
| UI Tasks 视图                     | —                                  | ❌ 需新建（中期） |

---

## 实现优先级建议

### Phase 1：Store + API（基础设施）

1. 定义 TypeScript 类型（Target、Role、Task、TaskNode、TaskEdge）
2. 实现 targets store（读写 JSON + 内存缓存）
3. 实现 roles store
4. 实现 tasks store
5. 注册 Gateway API 方法（CRUD）
6. 单元测试

### Phase 2：Scheduler（核心逻辑）

1. DAG 拓扑排序 + ready node 检测
2. Node 执行（load target/role → initializeSession → runTurn）
3. Stable session key 派生
4. 事件监听 → node status 更新
5. Task 生命周期管理（running → done/error/cancelled）
6. Per-target 并发控制
7. 单元测试 + 集成测试

### Phase 3：入口 + UX

1. Chat 命令：`/tasks create`、`/tasks run`、`/tasks list`、`/tasks cancel`
2. 或复用现有 `/subagents` 命令扩展
3. 简单 CLI 脚本验证完整流程
4. UI Tasks 视图

### Phase 4：增强

1. Retry 策略
2. Result materialization（摘要 + transcript 链接）
3. Target 从 `acp.endpoints.list` 批量导入
4. Planner agent 自动生成 DAG → `tasks.create` + `tasks.run`

---

## 与之前 subagent 体系的关系

| 维度         | Subagent 体系                     | Task Orchestration                     |
| ------------ | --------------------------------- | -------------------------------------- |
| 控制面       | Agent 自身（AI 决定 spawn）       | Gateway（DAG scheduler）               |
| 调度模型     | 树形（parent → child）            | DAG（任意依赖）                        |
| 追踪粒度     | Session + Run                     | Task + Node                            |
| Backend 选择 | 固定（配置中的 acp.backend）      | Per-target（混合 backend）             |
| Workspace    | 固定（agent config）              | Per-target（每个 target 绑定 cwd）     |
| Role/Prompt  | 隐含在 task 描述中                | 独立 Role store，确定性注入            |
| Worker 复用  | 一次性（run mode）或 thread-bound | Stable session（targetId+roleId 派生） |

**两者可共存**：subagent 体系用于 AI 自主决策的场景，Task Orchestration 用于确定性、可追踪的 DAG 编排。

---

## 文件索引

| 类别                    | 文件                                               |
| ----------------------- | -------------------------------------------------- |
| 设计文档（已确定）      | `docs/gateway-task-orchestration.md`               |
| ACP Runtime 注册        | `src/acp/runtime/registry.ts`                      |
| ACP Session Manager     | `src/acp/control-plane/manager.core.ts`            |
| ACP RuntimeOptions 类型 | `src/config/sessions/types.ts`                     |
| ACP RuntimeOptions 校验 | `src/acp/control-plane/runtime-options.ts`         |
| ACP Dispatch            | `src/auto-reply/reply/dispatch-acp.ts`             |
| codely-acp-ws Runtime   | `src/gateway/server-startup-codely-acp-ws.ts`      |
| Endpoint Store          | `src/gateway/acp-endpoints/store.ts`               |
| Session Store           | `src/config/sessions/store.ts`                     |
| Agent Events            | `src/infra/agent-events.ts`                        |
| Gateway Methods List    | `src/gateway/server-methods-list.ts`               |
| Gateway Methods 实现    | `src/gateway/server-methods/`                      |
| **建议新建**            |                                                    |
| Target/Role/Task 类型   | `src/gateway/task-orchestration/types.ts`          |
| Targets Store           | `src/gateway/task-orchestration/targets.ts`        |
| Roles Store             | `src/gateway/task-orchestration/roles.ts`          |
| Tasks Store             | `src/gateway/task-orchestration/tasks.ts`          |
| DAG Scheduler           | `src/gateway/task-orchestration/scheduler.ts`      |
| Gateway Methods         | `src/gateway/server-methods/task-orchestration.ts` |
