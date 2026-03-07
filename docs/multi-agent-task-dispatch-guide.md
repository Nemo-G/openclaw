# OpenClaw 多 Agent 任务下发与进度追踪指南

更新时间：2026-03-07

## 概述

OpenClaw 支持配置多个 Agent（如 Coder、Reviewer），通过 Orchestrator 模式自动或手动派发任务，实时追踪每个 Agent 的执行进度和结论。

核心组件：

| 组件                | 文件                                       | 作用                                 |
| ------------------- | ------------------------------------------ | ------------------------------------ |
| Agent 配置          | `src/config/types.agents.ts`               | 定义 `AgentConfig` 类型              |
| Agent 解析          | `src/agents/agent-scope.ts`                | `resolveAgentConfig()` 合并 defaults |
| Subagent spawn      | `src/agents/subagent-spawn.ts`             | `spawnSubagentDirect()` 创建子 agent |
| ACP spawn           | `src/agents/acp-spawn.ts`                  | `spawnAcpDirect()` 创建 ACP 子 agent |
| sessions_spawn 工具 | `src/agents/tools/sessions-spawn-tool.ts`  | AI 自动调用的 spawn 工具             |
| /subagents 命令     | `src/auto-reply/reply/commands-subagents/` | 用户手动 chat 命令                   |
| 自动回报            | `src/agents/subagent-announce.ts`          | 子 agent 完成后自动汇报              |
| 事件广播            | `src/infra/agent-events.ts`                | 进度/状态事件流                      |
| Bindings 路由       | `src/routing/resolve-route.ts`             | 按 channel/account 路由到 agent      |

---

## 1. Agent 配置（`~/.openclaw/openclaw.json`）

### 1.1 AgentConfig 字段

```typescript
// src/config/types.agents.ts
type AgentConfig = {
  id: string; // 唯一标识（小写）
  default?: boolean; // 默认 agent（首个 default=true 或首个 entry）
  name?: string; // 显示名称
  workspace?: string; // 工作目录
  agentDir?: string; // agent 状态目录
  model?: AgentModelConfig; // 模型："provider/model" 或 { primary, fallbacks }
  skills?: string[]; // 技能白名单（省略=全部，空数组=无）
  identity?: {
    // 显示身份
    name?: string;
    theme?: string;
    emoji?: string;
    avatar?: string;
  };
  subagents?: {
    allowAgents?: string[]; // 允许 spawn 的 agent ID 列表，"*" = 任意
    model?: AgentModelConfig;
  };
  tools?: AgentToolsConfig;
};
```

### 1.2 Defaults 配置

`agents.defaults` 中的 subagents 相关字段：

| 字段                            | 默认值 | 说明                                    |
| ------------------------------- | ------ | --------------------------------------- |
| `subagents.maxSpawnDepth`       | 1      | 最大嵌套层级（orchestrator→coder→... ） |
| `subagents.maxConcurrent`       | -      | 全局最大并发子 agent 数                 |
| `subagents.maxChildrenPerAgent` | -      | 单个 agent 最大子 agent 数              |
| `subagents.model`               | -      | 子 agent 默认模型                       |
| `subagents.thinking`            | -      | 子 agent 默认 thinking 级别             |
| `subagents.runTimeoutSeconds`   | -      | 子 agent 运行超时                       |
| `subagents.announceTimeoutMs`   | -      | 完成回报超时                            |

### 1.3 Coder + Reviewer 配置示例

```json
{
  "gateway": {
    "mode": "local",
    "auth": { "mode": "none", "rateLimit": { "maxAttempts": 999999, "lockoutMs": 1000 } },
    "controlUi": { "dangerouslyDisableDeviceAuth": true, "allowInsecureAuth": true }
  },
  "acp": {
    "enabled": true,
    "backend": "codely-cli",
    "dispatch": { "enabled": true }
  },
  "agents": {
    "defaults": {
      "subagents": {
        "maxSpawnDepth": 2,
        "maxConcurrent": 3,
        "maxChildrenPerAgent": 5
      }
    },
    "list": [
      {
        "id": "main",
        "name": "Orchestrator",
        "default": true,
        "workspace": "/mnt/f/openclaw",
        "identity": { "name": "Orchestrator", "emoji": "🎯" },
        "subagents": { "allowAgents": ["*"] }
      },
      {
        "id": "coder",
        "name": "Coder",
        "workspace": "/mnt/f/openclaw",
        "identity": { "name": "Coder", "emoji": "💻" }
      },
      {
        "id": "reviewer",
        "name": "Reviewer",
        "workspace": "/mnt/f/openclaw",
        "identity": { "name": "Reviewer", "emoji": "🔍" }
      }
    ]
  }
}
```

关键设计：

- `main` 为默认入口（Orchestrator），设置 `subagents.allowAgents: ["*"]` 允许向任意 agent 派发
- `maxSpawnDepth: 2` 允许两层嵌套
- 每个 agent 有独立的 `identity` 用于 UI 区分

---

## 2. 任务下发方式

### 2.1 Chat 命令手动派发（`/subagents spawn`）

语法：

```
/subagents spawn <agentId> <任务描述> [--model <模型>] [--thinking <级别>]
```

示例：

```
/subagents spawn coder 实现用户登录模块，支持手机号和邮箱
/subagents spawn reviewer review src/auth/ 的最新改动，关注安全性和性能
```

代码入口：`src/auto-reply/reply/commands-subagents/action-spawn.ts`

流程：

1. 解析 agentId 和 task
2. 调用 `spawnSubagentDirect()` 创建子 agent session
3. 返回 session key 和 run ID

### 2.2 AI 自动派发（`sessions_spawn` 工具）

当 orchestrator agent 判断需要分工时，会自动调用 `sessions_spawn` 工具：

```typescript
// src/agents/tools/sessions-spawn-tool.ts
const SessionsSpawnToolSchema = Type.Object({
  task: Type.String(), // 必填：任务描述
  label: Type.Optional(Type.String()),
  runtime: optionalStringEnum(["subagent", "acp"]), // 运行时
  agentId: Type.Optional(Type.String()), // 目标 agent
  model: Type.Optional(Type.String()),
  thinking: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()), // ACP only
  runTimeoutSeconds: Type.Optional(Type.Number()),
  thread: Type.Optional(Type.Boolean()),
  mode: optionalStringEnum(["run", "session"]), // 单次 vs 持久
  cleanup: optionalStringEnum(["delete", "keep"]),
});
```

两种运行时：

| runtime             | 调用函数                | 适用场景                              |
| ------------------- | ----------------------- | ------------------------------------- |
| `"subagent"` (默认) | `spawnSubagentDirect()` | Pi 内置 agent                         |
| `"acp"`             | `spawnAcpDirect()`      | 外部 CLI agent（codely/claude/codex） |

使用方式：直接对 main agent 说自然语言任务，如：

> "帮我实现用户登录模块，然后让 reviewer review 代码"

main agent 会自动：

1. `sessions_spawn(task="实现用户登录模块", agentId="coder")`
2. 等待 coder 完成，收到回报
3. `sessions_spawn(task="review coder 的代码", agentId="reviewer")`
4. 汇总两个 agent 的结论

### 2.3 发送后续消息（`/subagents send` / `steer`）

```
/subagents send <id|#> <消息>    # 追加消息给运行中的子 agent
/subagents steer <id|#> <消息>   # 中断当前运行，用新指令重新启动
```

`steer` 会先 abort 当前 run，等待 settle，然后发送新消息。

### 2.4 Bindings 路由（按 channel/account 自动路由）

配置 `bindings[]` 可以按来源渠道自动路由到不同 agent：

```json
{
  "bindings": [
    {
      "agentId": "coder",
      "match": {
        "channel": "discord",
        "accountId": "xxx",
        "peer": { "kind": "dm", "id": "user123" }
      }
    },
    {
      "agentId": "reviewer",
      "match": { "channel": "slack", "accountId": "*" }
    }
  ]
}
```

优先级（从高到低）：

1. `peer` 精确匹配
2. `peer.parent` 父线程继承
3. `guild + roles` (Discord)
4. `guild` only
5. `team` (Slack)
6. `account` (非通配)
7. `channel` (通配 `*`)
8. `default` fallback

代码：`src/routing/resolve-route.ts` → `resolveAgentRoute()`

---

## 3. 进度追踪

### 3.1 Chat 命令查看

| 命令                    | 作用                        |
| ----------------------- | --------------------------- | ------------ |
| `/subagents list`       | 列出所有子 agent 及状态     |
| `/subagents info <id>`  | 查看某个子 agent 详情       |
| `/subagents log <id>`   | 查看某个子 agent 的日志输出 |
| `/subagents focus <id>` | 聚焦到某个子 agent 的输出流 |
| `/subagents unfocus`    | 取消聚焦                    |
| `/subagents kill <id    | all>`                       | 终止子 agent |
| `/subagents agents`     | 列出可用的 agent ID         |

### 3.2 UI 多面板模式

在 Control UI (`http://127.0.0.1:18789/chat`) 中：

1. **Agent Tabs**：顶部 tab 栏显示所有 agent，点击切换会话
2. **Multi 按钮**：进入多面板模式，同屏显示所有 agent 的实时消息流
3. **状态指示器**：每个 agent tab 上有状态点
   - 绿色脉动 = streaming（正在输出）
   - 绿色静止 = active（最近有活动）
   - 灰色 = idle

相关文件：

- `ui/src/ui/views/chat-agent-bar.ts` — Agent tabs 和多面板组件
- `ui/src/ui/app-gateway.ts` → `routeChatEventToMultiPanel()` — 事件路由到面板
- `ui/src/styles/chat/layout.css` — 样式

### 3.3 事件系统（自动回报）

代码：`src/infra/agent-events.ts`

```typescript
// 事件类型
type AgentEventPayload = {
  sessionKey: string;
  runId: string;
  stream: "lifecycle" | "tool" | "assistant" | "error";
  phase: "start" | "end" | "error" | "delta" | ...;
  seq: number;
  ts: number;
};
```

**Auto-announce 流程**（`src/agents/subagent-announce.ts`）：

1. 子 agent 运行结束 → `onAgentEvent()` 监听到 `phase: "end"`
2. `completeSubagentRun()` 触发
3. `runSubagentAnnounceFlow()` 读取子 agent 最终输出
4. 构建 completion message 发回给 requester（orchestrator）
5. 如果 requester 也是子 agent，继续向上层冒泡

这一切是自动的，不需要轮询。

---

## 4. ACP Dispatch 流程

当使用 ACP 后端（codely/claude code/codex）时：

**配置要求**：

```json
{
  "acp": {
    "enabled": true,
    "backend": "codely-cli", // 或 "codely-acp-ws"
    "dispatch": { "enabled": true } // 必须显式开启
  }
}
```

**Policy 检查**（`src/acp/policy.ts`）：

- `acp.enabled !== false` — 全局开关
- `acp.dispatch.enabled === true` — dispatch 开关（opt-in）

**流程**（`src/auto-reply/reply/dispatch-acp.ts`）：

1. `tryDispatchAcpReply()` 在 reply pipeline 中被调用
2. `acpManager.resolveSession()` 解析 ACP session
3. 如果是 ACP session → `acpManager.runTurn()` 执行
4. 事件流通过 `createAcpReplyProjector()` 转换为回复消息
5. 如果不是 ACP session → 返回 null，走正常 Pi pipeline

**ACP spawn**（`src/agents/acp-spawn.ts`）：

```
sessions_spawn(task="...", agentId="coder", runtime="acp")
```

1. 检查 `isAcpEnabledByPolicy()`
2. 创建 session key: `agent:<agentId>:acp:<uuid>`
3. `acpManager.initializeSession()` 初始化
4. `callGateway({ method: "agent" })` 发送初始任务

---

## 5. 完整操作流程

### 5.1 启动

```bash
# 一键启动（含 UI 构建）
SKIP_BUILD=1 SKIP_LINK=1 ./scripts/start-gateway.sh

# 打开 UI
open http://127.0.0.1:18789/chat
```

### 5.2 手动派发流程

```
# 在 main agent 会话中

# 1. 查看可用 agent
/subagents agents

# 2. 派发编码任务
/subagents spawn coder 在 src/auth/ 下实现手机号登录功能

# 3. 查看进度
/subagents list

# 4. coder 完成后，派发 review
/subagents spawn reviewer review src/auth/ 最新改动，关注安全和性能

# 5. 查看 reviewer 结论
/subagents log reviewer

# 6. 如果需要补充指令
/subagents send coder 补充验证码过期时间为 5 分钟

# 7. 终止
/subagents kill all
```

### 5.3 自动编排流程

直接对 main agent（Orchestrator）说：

> "实现一个用户注册接口，完成后让 reviewer 做 code review，把两个结果汇总给我"

Orchestrator 会自动：

1. `sessions_spawn(agentId="coder", task="实现用户注册接口...")` → coder 开始工作
2. 等待 coder auto-announce 完成回报
3. `sessions_spawn(agentId="reviewer", task="review coder 的改动...")` → reviewer 开始工作
4. 等待 reviewer auto-announce 完成回报
5. 汇总两者结论回复你

---

## 6. 注意事项

### 6.1 角色/Prompt 注入

OpenClaw 的 agent 配置中没有 `systemPrompt` 字段。角色区分依赖：

- **任务描述**：在 spawn 时通过 `task` 参数传入角色指令（如"你是一个 code reviewer，关注..."）
- **工作目录**：不同 `workspace` 隔离各 agent 的文件访问
- **技能白名单**：`skills[]` 控制 agent 可用的能力

子 agent 的 system prompt 由 `src/agents/subagent-announce.ts` → `buildSubagentSystemPrompt()` 动态生成，其中会包含任务描述和角色指引。

### 6.2 runtime 选择

| 场景          | runtime                             | 说明                       |
| ------------- | ----------------------------------- | -------------------------- |
| Pi 内置 agent | `"subagent"` (默认)                 | 直接使用 OpenClaw 内置 LLM |
| Codely CLI    | `"acp"` + backend `"codely-cli"`    | spawn codely 进程          |
| Codely ACP-WS | `"acp"` + backend `"codely-acp-ws"` | 连接远端 codely serve      |
| Claude Code   | `"acp"` + 对应 backend              | 连接 Claude Code CLI       |

使用 ACP 时在 sessions_spawn 中指定 `runtime: "acp"`。

### 6.3 并发控制

- `maxConcurrent`：全局 agent 并发上限
- `maxChildrenPerAgent`：单个 orchestrator 的子 agent 上限
- `maxSpawnDepth`：嵌套层级上限（防止无限递归）

depth < maxSpawnDepth 时，子 agent 的 system prompt 会包含 "You CAN spawn your own sub-agents"；
depth = maxSpawnDepth 时，包含 "You are a leaf worker and CANNOT spawn further sub-agents"。

---

## 相关文件索引

| 类别                  | 文件                                                      |
| --------------------- | --------------------------------------------------------- |
| Agent 配置类型        | `src/config/types.agents.ts`                              |
| Agent 默认配置类型    | `src/config/types.agent-defaults.ts`                      |
| Agent 解析            | `src/agents/agent-scope.ts`                               |
| Subagent spawn        | `src/agents/subagent-spawn.ts`                            |
| ACP spawn             | `src/agents/acp-spawn.ts`                                 |
| sessions_spawn 工具   | `src/agents/tools/sessions-spawn-tool.ts`                 |
| subagents 工具        | `src/agents/tools/subagents-tool.ts`                      |
| /subagents 命令入口   | `src/auto-reply/reply/commands-subagents.ts`              |
| /subagents spawn      | `src/auto-reply/reply/commands-subagents/action-spawn.ts` |
| /subagents send/steer | `src/auto-reply/reply/commands-subagents/action-send.ts`  |
| /subagents list       | `src/auto-reply/reply/commands-subagents/action-list.ts`  |
| /subagents kill       | `src/auto-reply/reply/commands-subagents/action-kill.ts`  |
| /subagents info       | `src/auto-reply/reply/commands-subagents/action-info.ts`  |
| /subagents log        | `src/auto-reply/reply/commands-subagents/action-log.ts`   |
| Auto-announce         | `src/agents/subagent-announce.ts`                         |
| 事件系统              | `src/infra/agent-events.ts`                               |
| Subagent 注册表       | `src/agents/subagent-registry.ts`                         |
| ACP dispatch          | `src/auto-reply/reply/dispatch-acp.ts`                    |
| ACP policy            | `src/acp/policy.ts`                                       |
| ACP manager           | `src/acp/control-plane/manager.core.ts`                   |
| Bindings 路由         | `src/routing/resolve-route.ts`                            |
| Bindings 工具         | `src/routing/bindings.ts`                                 |
| UI Agent Tabs         | `ui/src/ui/views/chat-agent-bar.ts`                       |
| UI 事件路由           | `ui/src/ui/app-gateway.ts`                                |
| 一键启动脚本          | `scripts/start-gateway.sh`                                |
| 启动校验模块          | `scripts/gateway-startup-checks.ts`                       |
