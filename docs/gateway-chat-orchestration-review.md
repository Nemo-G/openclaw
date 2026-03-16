# Gateway Chat + Task Orchestration Review

更新时间：2026-03-10

## 背景

目标是让 OpenClaw 的 chat 能识别当前注册的 orchestration agent role，并基于当前注册的 role/target 信息生成 task DAG。

期望的 DAG 节点语义：

- 每个 task node = `agent role prompt + backend + workdir`
- backend 目前包括：`codely`、`codex`、`claude`、`codely-acp`、`codely-acp-ws`
- 若 backend 是 `codely-acp-ws`，希望可以直接使用 endpoint link，而不是只能先注册 endpoint id

当前判断是：

- chat 侧还不能直接驱动 `tasks.create/tasks.run`
- 但可以先把 planner prompt 注入给当前默认 chat backend（目前默认是 `codely-cli`）来生成计划
- 前提是 chat 必须知道当前注册的 role 和 task 调度方式

本文档基于当前未提交实现和最近一个 commit 做 review，并给出建议方案。

## 最近一个 commit

最近一个 commit 是：`e3e5fdf`

提交内容只新增了：`docs/codely-acp-refactor-min-invasive-plan.md`

结论：

- 最近一个 commit 只是 Codely ACP 插件化重构方案文档
- 没有实现 chat 识别 orchestration role
- 没有实现 planner -> task DAG 的闭环

## 当前未提交实现里已经有的能力

### 1. Gateway 已有 task orchestration 基础设施

当前未提交改动已经在 gateway 中加入了三类 store 和对应 RPC：

- `roles.*`
- `targets.*`
- `tasks.*`

代码入口：

- `src/gateway/server.impl.ts`
- `src/gateway/server-methods/roles.ts`
- `src/gateway/server-methods/targets.ts`
- `src/gateway/server-methods/tasks.ts`
- `src/gateway/task-orchestration/*`

其中：

- `Role` 目前是 `roleId + title + preamble`
- `Target` 目前是 `targetId + backendId + agentId + cwd + remoteEndpointId + env + concurrency`
- `Task` 目前是静态 DAG，节点只引用 `roleId + targetId + task`

### 2. Scheduler 已经会把 role preamble 注入到 task node prompt

当前 task scheduler 在执行 node 时，会：

1. 从 `RolesStore` 取 `role`
2. 从 `TargetsStore` 取 `target`
3. 用 `role.preamble + "\n\n" + node.task` 构造 prompt
4. 调用 `acpManager.runTurn(...)`

相关代码：

- `src/gateway/task-orchestration/scheduler.ts:172`
- `src/gateway/task-orchestration/scheduler.ts:218`
- `src/gateway/task-orchestration/scheduler.ts:310`

这说明 task orchestration 侧已经能做到“role prompt + target backend/workdir”执行。

### 3. UI / CLI 已经能看到 tasks，但 chat 还没接 role orchestration

当前 UI 已有 task tab：

- `ui/src/ui/controllers/tasks.ts`
- `ui/src/ui/views/tasks.ts`

当前 CLI 已有：

- `src/cli/roles-cli.ts`
- `src/cli/targets-cli.ts`
- `src/cli/tasks-cli/register.ts`

但 chat agent bar 现在还是只基于 `agents.list` 工作，而不是 orchestration catalog：

- `ui/src/ui/views/chat-agent-bar.ts`
- `src/gateway/server-methods/agents.ts:348`
- `src/gateway/session-utils.ts:344`

## 当前方案的关键缺口

### 1. Chat 完全不知道 orchestration role

当前 `chat.send` 的处理流程里，只会把用户输入写到：

- `Body`
- `BodyForAgent`
- `BodyForCommands`

然后进入 `dispatchInboundMessage(...)`。

相关代码：

- `src/gateway/server-methods/chat.ts:734`
- `src/gateway/server-methods/chat.ts:814`
- `src/gateway/server-methods/chat.ts:873`

ACP dispatch 最终取 prompt 的方式也只是从上下文里选第一个文本字段：

- `src/auto-reply/reply/dispatch-acp.ts:51`
- `src/auto-reply/reply/dispatch-acp.ts:234`
- `src/auto-reply/reply/dispatch-acp.ts:287`

结论：

- chat 目前不会读取 `RolesStore`
- chat 目前不会读取 `TargetsStore`
- chat 目前不会附带 `roleId`
- chat 目前不会附带 scheduler policy / planner schema

所以它无法“知道当前注册的 agent role 和 task 调度方式”。

### 2. `agents.list` 不是 orchestration catalog

当前 `agents.list` 返回的只是普通 chat agent 摘要：

- `id`
- `name`
- `identity`

schema 定义：

- `src/gateway/protocol/schema/agents-models-skills.ts:15`

处理逻辑：

- `src/gateway/server-methods/agents.ts:348`
- `src/gateway/session-utils.ts:344`

它没有：

- role 列表
- target 列表
- backend/workdir/endpoint 信息
- planner 输出 schema
- 调度规则

因此不能拿 `agents.list` 来代替 orchestration 元数据。

### 3. Scheduler 还没有实现真正的 worker reuse 语义

设计文档里建议 stable worker session key 来自 `(targetId, roleId)`：

- `docs/gateway-task-orchestration.md:259`

但当前实现里 session key 实际是基于：

- `taskId`
- `nodeId`
- `roleId`
- target fingerprint

相关代码：

- `src/gateway/task-orchestration/scheduler.ts:181`
- `src/gateway/task-orchestration/scheduler.ts:288`

并且 node 完成后会主动 `closeSession(...)`：

- `src/gateway/task-orchestration/scheduler.ts:270`

结论：

- 当前 scheduler 更像“每个 node 一次性 session”
- 不是“稳定 worker / 累积上下文”
- 对 planner -> implement -> review 这类链路会损失连续上下文

### 4. `codely-acp-ws` 目前不支持直接 endpoint link

当前 target 模型只支持：

- `cwd`
- 可选 `remoteEndpointId`

相关代码：

- `src/gateway/task-orchestration/types.ts:1`
- `src/gateway/server-methods/targets.ts:48`

而 `codely-acp-ws` runtime 在 `ensureSession()` 中强依赖：

- `runtimeOptions.remoteEndpointId`

相关代码：

- `src/gateway/server-startup-codely-acp-ws.ts:101`

结论：

- 现在还不能把 ws target 直接建模成 endpoint URL
- 必须先注册 endpoint store，再通过 `remoteEndpointId` 引用

### 5. 当前没有 planner 专用 API

当前 `tasks.create` 只接收已经 materialize 好的 DAG：

- `src/gateway/server-methods/tasks.ts:124`

所以现在系统里没有：

- `tasks.plan`
- `planner.preview`
- `chat -> 规划 DAG -> 用户确认 -> 创建任务` 的专用流程

你现在说“先把一段 planner prompt 注入给 codely cli 生成计划”，这个判断是成立的，因为系统还没到可直接 chat 驱动任务编排的程度。

## 推荐方案

## 方案总览

建议分三层拆开，不要把概念混在一个字段里：

- `roleId`: prompt profile，负责“这个 worker/agent 应该怎么做事”
- `agentId`: 执行 agent，例如 `codely`、`codex`、`claude`
- `backendId`: runtime transport，例如 `codely-cli`、`codely-acp`、`codely-acp-ws`、`acpx`

其中：

- `Role` 继续表达 prompt/preamble
- `Target` 继续表达 backend/workdir/endpoint 等执行位置
- `TaskNode` 继续只引用 `roleId + targetId + task`

这样 planner 只需要输出 DAG，而不需要在每个 node 展开重复配置。

### 1. 新增统一 orchestration catalog API

不要复用 `agents.list`，建议新增一个 gateway method，例如：

- `orchestration.catalog`

返回内容建议至少包含：

- `roles`: 当前注册 roles
- `targets`: 当前注册 targets
- `schedulerPolicy`: 调度约束摘要
- `plannerOutputSchemaVersion`
- `supportedBackends`
- `defaultPlannerTargetId` 或 `defaultPlannerRoleId`

这个 API 的意义是：

- chat 可以一次性知道现在有哪些 role/target
- planner prompt 可以由服务端统一构造
- UI 可以基于同一份 catalog 展示 planner 相关配置

### 2. 在 session 上绑定 orchestration planner context

建议在 `SessionEntry` 里增加一个专门字段，而不是把 role 塞进杂项字符串里。

建议结构：

```ts
type SessionOrchestrationBinding = {
  roleId?: string;
  plannerTargetId?: string;
  plannerMode?: "plan-only" | "plan-and-run";
};
```

然后在 `SessionEntry` 中增加：

```ts
orchestration?: SessionOrchestrationBinding;
```

理由：

- 这比把 roleId 塞进 `backendExtras` 更清晰
- 这比只在 `chat.send` 做临时参数更适合 session 级 planner
- 后续 UI / CLI / TUI 都可以共享

对应要改的地方：

- `src/config/sessions/types.ts`
- `src/gateway/protocol/schema/sessions.ts`
- `src/gateway/sessions-patch.ts`
- `src/gateway/server-methods/chat.ts`
- `chat.history` 返回值里最好把当前 session orchestration binding 也带出来

### 3. Planner prompt injection 放到服务端统一做

不建议只在前端拼 prompt。

推荐在 ACP dispatch 路径统一注入，这样 WebChat / TUI / 未来其他 chat 入口都能共享同样语义。

最合适的注入点：

- `src/auto-reply/reply/dispatch-acp.ts`

当前这里已经拿到了：

- `sessionKey`
- prompt 文本
- 最终调用 `acpManager.runTurn(...)` 的位置

因此可以在 `promptText` 生成后做一层包装：

1. 根据 `sessionKey` 读取 `SessionEntry.orchestration`
2. 若存在 `roleId`，用 `RolesStore` 取 role preamble
3. 若存在 `plannerTargetId`，用 `TargetsStore` 取 target 摘要
4. 追加当前 orchestration catalog / planner 输出 schema / 调度规则
5. 拼成最终 planner prompt，再送给当前默认 chat backend

这样：

- `codely-cli` 不需要协议改造
- `codex/claude/acpx` 也不需要额外知道 roleId 字段
- 现有 backend 只需要继续吃字符串 prompt

### 4. 先做 `tasks.plan`，不要直接 chat 驱动 `tasks.create`

建议第一阶段新增一个 planner-only API，例如：

- `tasks.plan`

输入：

- `sessionKey`
- `goal`
- 可选 `roleId`
- 可选 `plannerTargetId`

服务端内部行为：

1. 读取 orchestration catalog
2. 读取 session orchestration binding
3. 组装 planner prompt
4. 调当前默认 chat backend 生成 JSON plan
5. 尝试 parse 为 task DAG

返回：

```ts
{
  rawText: string;
  parsedPlan?: TaskPlan;
  parseError?: string;
}
```

这样可以先实现：

- chat 知道 role / target / 调度规则
- planner 能稳定产出 DAG JSON
- 用户确认后再调用 `tasks.create` / `tasks.run`

这比直接把 `chat.send` 变成“会自动落任务”的黑盒更稳。

### 5. 修正 worker session reuse 语义

当前实现的 session key 和生命周期不适合 worker reuse。

建议分阶段：

#### 第一阶段

先把 worker key 改成：

- `workflowId + targetId + roleId`

这样：

- 同一个 workflow 里，相同 `(target, role)` 复用上下文
- 不同 workflow 之间不会相互污染

#### 第二阶段

如果确认要做长期 worker，再考虑提升为：

- `targetId + roleId`

但这会引入更强的上下文污染风险，第一阶段没必要。

同时，不应在每个 node 结束后无条件 `closeSession()`。

### 6. 扩展 ws target 模型，支持直接 endpoint URL

当前 `codely-acp-ws` 强依赖 `remoteEndpointId`，这和你要的“直接给 endpoint link”不一致。

建议把 target location 显式建模成两类：

```ts
type LocalTargetLocation = {
  kind: "local";
  cwd: string;
};

type RemoteWsTargetLocation = {
  kind: "remote-ws";
  endpointUrl: string;
};
```

兼容过渡期可以保留：

- `remoteEndpointId`
- `endpointUrl`

runtime 内部 normalize 成统一的 runtime options。

这样有几个好处：

- target 语义更准确
- `cwd` 不会被误用于 remote ws target
- planner 也更容易知道一个 target 是本地执行还是远端 ws 执行

## 推荐实施顺序

### Phase 1: 让 chat 认知 orchestration catalog

新增：

- `orchestration.catalog`

目标：

- chat/UI/CLI 能读到当前 roles + targets + scheduler policy

### Phase 2: session 绑定 planner role/target

修改：

- `SessionEntry`
- `sessions.patch`
- `chat.history`

目标：

- 每个 chat session 可以记住当前 planner role 和 planner target

### Phase 3: 服务端 planner prompt injection

修改：

- `src/auto-reply/reply/dispatch-acp.ts`

目标：

- 当前默认 chat backend 在生成计划前，能拿到 role/target/scheduler context

### Phase 4: 新增 `tasks.plan`

目标：

- chat 可以稳定产出 plan JSON
- 但先不自动执行

### Phase 5: 修 scheduler worker reuse

目标：

- 让同一 workflow 内的 role worker 真正具备稳定上下文

### Phase 6: 支持 ws endpoint URL target

目标：

- `codely-acp-ws` 支持“直接给 endpoint link”

## 我对当前实现的结论

### 结论 1

当前未提交实现已经有：

- roles/targets/tasks 三套基础设施
- scheduler role prompt 注入
- 基础 task DAG 调度能力

所以 orchestration 底座已经具备。

### 结论 2

chat 还没有接入 orchestration 语义。

它现在仍然只是普通 chat：

- 不识别当前 role
- 不识别 target/backend/workdir
- 不知道 scheduler policy
- 不能直接生成结构化 DAG

### 结论 3

你现在提出的“先把 planner prompt 注入给默认 chat backend，让它生成 plan”是正确的第一步。

但要真正可用，前提是先补三件事：

1. orchestration catalog
2. session 级 role/target binding
3. 服务端 prompt injection

### 结论 4

如果按最小可用版本推进，建议第一批只做：

- `orchestration.catalog`
- session `orchestration.roleId/plannerTargetId`
- `dispatch-acp` 中的 planner prompt injection

这样 chat 就先能：

- 识别当前注册 role
- 识别当前注册 targets
- 理解 task 调度方式
- 用当前默认 backend 产出 DAG plan

等这一步稳定后，再补：

- `tasks.plan`
- workflow worker reuse
- ws endpoint URL target
