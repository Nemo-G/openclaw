# Codely ACP 集成与任务编排系统功能总结

> 更新时间：2026-03-16
> 关联 Commits: `60e8dc36c`, `e3e5fdf2f`, `b81b2e848`

---

## 一、功能概述

这三个关联 commit 共同实现了 **Codely ACP 集成** 与 **任务编排系统**，使 OpenClaw 能够：

1. **连接远程 Codely endpoints** — 通过 WebSocket JSON-RPC 协议与远程 `codely serve web-ui` 实例通信
2. **管理 endpoint 清单** — 从 control-plane 同步、本地存储、UI 展示
3. **编排多步骤任务** — 基于 DAG（有向无环图）的任务调度，支持多角色、多目标、并行执行
4. **多 Agent 协作** — 将每个 endpoint 作为独立的 team member，实现 swarm/team 模式

---

## 二、Codely Backend 详解

OpenClaw 支持三种 Codely backend，适用于不同场景：

### 2.1 `codely-cli` — 本地 CLI 进程模式

**特点：**

- 每次 turn spawn 一个新的 `codely` 子进程
- 使用 `stream-json` 输出格式解析流式响应
- **无上下文持久化** — 每次调用独立，不保留历史

**适用场景：**

- 快速测试、单次查询
- 不需要多轮对话上下文的场景

**启动命令：**

```bash
codely -p "<prompt>" --continue -y --output-format stream-json [--model <model>]
```

**配置示例：**

```json
{
  "acp": {
    "enabled": true,
    "backend": "codely-cli"
  },
  "plugins": {
    "entries": {
      "codely-cli": {
        "config": {
          "command": "codely",
          "cwd": "/Users/you/workspace",
          "model": "claude-sonnet-4-20250514"
        }
      }
    }
  }
}
```

**实现文件：** `src/gateway/server-startup-codely-cli.ts`

---

### 2.2 `codely-acp` — 本地 ACP 协议模式

**特点：**

- Spawn `codely --experimental-acp --yolo` 作为 ACP Server
- 通过 stdio 使用 NDJSON 协议通信（`@agentclientprotocol/sdk`）
- **上下文持久化** — 同一 sessionKey 复用同一进程，保留对话历史
- 支持 `agent_message_chunk`、`tool_call` 等 ACP 事件

**适用场景：**

- 需要多轮对话上下文
- 本地开发、WSL2 环境
- 需要完整 ACP 能力但不想配置远程 endpoint

**启动命令：**

```bash
codely --experimental-acp --yolo [--model <model>]
```

**协议流程：**

```
OpenClaw                          codely --experimental-acp
    |                                      |
    |  initialize(protocolVersion, ...)    |
    |------------------------------------->|
    |                                      |
    |  newSession({cwd, mcpServers})       |
    |------------------------------------->|
    |  <-------- sessionId                 |
    |                                      |
    |  [每轮 runTurn]                      |
    |  prompt({sessionId, prompt})         |
    |------------------------------------->|
    |  sessionUpdate (streaming)           |
    |  <-----------------------------------|
    |                                      |
```

**配置示例：**

```json
{
  "acp": {
    "enabled": true,
    "backend": "codely-acp",
    "defaultAgent": "codely"
  },
  "plugins": {
    "entries": {
      "codely-acp": {
        "config": {
          "command": "codely",
          "cwd": "/Users/you/workspace",
          "model": "claude-sonnet-4-20250514",
          "yolo": true
        }
      }
    }
  }
}
```

**实现文件：**

- `src/gateway/server-startup-codely-acp.ts` — 内置 backend
- `extensions/codely-acp/src/runtime.ts` — 插件版本

---

### 2.3 `codely-acp-ws` — 远程 WebSocket 模式

**特点：**

- 连接远程 `codely serve web-ui` 的 endpoint
- 通过 WebSocket JSON-RPC 使用 ACP 协议
- **上下文持久化** — 服务端管理 session 状态
- 支持 control-plane 代理（认证中继）
- 支持 `agent_thought_chunk`（reasoning 流）

**适用场景：**

- 多机器协作、分布式 agent team
- 需要远程 GPU/资源
- 企业部署、集中管理

**连接流程：**

```
OpenClaw                          Remote Endpoint (codely serve)
    |                                      |
    |  WebSocket connect                   |
    |  ws://endpoint/ws                    |
    |  或 ws://control-plane/__codely__/control-plane/ws/:endpointId
    |------------------------------------->|
    |                                      |
    |  initialize(protocolVersion, ...)    |
    |------------------------------------->|
    |  <-------- authMethods               |
    |                                      |
    |  authenticate({methodId})            |
    |------------------------------------->|
    |                                      |
    |  session/new({cwd, mcpServers})      |
    |------------------------------------->|
    |  <-------- sessionId                 |
    |                                      |
    |  [每轮 runTurn]                      |
    |  session/prompt({sessionId, prompt}) |
    |------------------------------------->|
    |  session/update (notification)       |
    |  <-----------------------------------|
    |                                      |
```

**配置示例：**

```json
{
  "acp": {
    "enabled": true,
    "backend": "codely-acp-ws",
    "defaultAgent": "codely"
  }
}
```

**Endpoint Store 配置：**
`~/.openclaw/gateway/acp-endpoints.json`:

```json
{
  "controlPlaneUrl": "https://codely.example.com",
  "endpoints": [
    {
      "endpointId": "worker-gpu",
      "baseUrl": "https://gpu-worker.example.com",
      "label": "GPU Worker",
      "tags": ["gpu", "linux"]
    },
    {
      "endpointId": "worker-cpu",
      "baseUrl": "https://cpu-worker.example.com",
      "label": "CPU Worker"
    }
  ]
}
```

**实现文件：**

- `src/gateway/server-startup-codely-acp-ws.ts` — Runtime 实现
- `src/acp/runtime/ws-jsonrpc.ts` — WebSocket JSON-RPC 客户端
- `src/gateway/acp-endpoints/store.ts` — Endpoint 存储

---

### 2.4 Backend 对比

| 特性           | codely-cli       | codely-acp    | codely-acp-ws      |
| -------------- | ---------------- | ------------- | ------------------ |
| 通信方式       | CLI stdin/stdout | stdio NDJSON  | WebSocket JSON-RPC |
| 上下文持久化   | ❌ 每次独立      | ✅ 进程内持久 | ✅ 服务端持久      |
| 部署位置       | 本地             | 本地          | 远程               |
| 认证           | 无               | 无            | OAuth/Token        |
| Reasoning 流   | ✅ (delta)       | ❌            | ✅                 |
| Tool call 事件 | ❌               | ✅            | ✅                 |
| 适用场景       | 单次查询         | 多轮对话      | 分布式协作         |

---

## 三、核心组件

### 3.1 ACP Endpoints 管理

| 组件            | 文件                                          | 功能                                                                |
| --------------- | --------------------------------------------- | ------------------------------------------------------------------- |
| Endpoint Store  | `src/gateway/acp-endpoints/store.ts`          | 持久化存储 endpoint 清单 (`~/.openclaw/gateway/acp-endpoints.json`) |
| Gateway Methods | `src/gateway/server-methods/acp-endpoints.ts` | `acp.endpoints.list/patch/delete/sync` RPC                          |
| WS Runtime      | `src/gateway/server-startup-codely-acp-ws.ts` | `codely-acp-ws` backend，通过 WS JSON-RPC 执行远程 ACP turn         |
| UI View         | `ui/src/ui/views/endpoints.ts`                | Control UI 的 Endpoints 标签页                                      |

**Endpoint 数据结构：**

```typescript
type AcpEndpointEntry = {
  endpointId: string; // 唯一标识
  baseUrl: string; // HTTP 基础 URL
  wsPath?: string; // WebSocket 路径 (默认 /ws)
  wsUrl?: string; // 完整 WebSocket URL (优先)
  label?: string; // 显示名称
  tags?: string[]; // 标签
  auth?: { methodId: string } | { kind: "none" };
};
```

### 3.2 任务编排系统

| 组件            | 文件                                                 | 功能                                              |
| --------------- | ---------------------------------------------------- | ------------------------------------------------- |
| Types           | `src/gateway/task-orchestration/types.ts`            | Task, TaskNode, Role, Target 类型定义             |
| Roles Store     | `src/gateway/task-orchestration/roles-store.ts`      | 角色存储（可复用的 prompt 模板）                  |
| Targets Store   | `src/gateway/task-orchestration/targets-store.ts`    | 目标存储（执行环境绑定）                          |
| Tasks Store     | `src/gateway/task-orchestration/tasks-store.ts`      | 任务持久化                                        |
| Scheduler       | `src/gateway/task-orchestration/scheduler.ts`        | DAG 调度器，layer-based 执行                      |
| Gateway Methods | `src/gateway/server-methods/tasks.ts`                | `tasks.list/get/create/run/cancel/delete` RPC     |
| CLI Commands    | `src/cli/orchestration-cli.ts`, `src/cli/tasks-cli/` | `openclaw orchestration` 和 `openclaw tasks` 命令 |
| Chat Commands   | `src/auto-reply/reply/commands-orchestration.ts`     | `/orch` 聊天命令族                                |
| UI View         | `ui/src/ui/views/tasks.ts`                           | Control UI 的 Tasks 标签页，DAG 可视化            |

**核心数据模型：**

```typescript
// 角色：可复用的 prompt 模板
type Role = {
  roleId: string;
  title: string;
  preamble: string; // 系统提示词
  labels?: string[];
};

// 目标：执行环境绑定
type Target = {
  targetId: string;
  backendId: string; // codely-cli | codely-acp | codely-acp-ws | acpx
  agentId: string; // codely | codex | claude
  cwd: string; // 工作目录
  remoteEndpointId?: string; // 远程 endpoint ID
  concurrency?: { maxActiveRuns: number };
};

// 任务节点
type TaskNode = {
  nodeId: string;
  roleId: string;
  targetId: string;
  task: string; // 任务描述
  status: TaskNodeStatus; // queued | running | done | error | cancelled
  sessionKey?: string; // 执行时的 session
  result?: string; // 输出结果
  lastError?: string;
};

// 任务：DAG 结构
type Task = {
  id: string;
  title: string;
  status: TaskStatus;
  nodes: Record<string, TaskNode>;
  edges: TaskEdge[]; // 依赖关系 { from, to }
  createdAt: number;
  updatedAt: number;
};
```

---

## 四、使用方法

### 4.1 CLI 命令

#### 查看编排目录

```bash
# 查看所有角色和目标
openclaw orchestration catalog

# 查看当前 session 的 planner 绑定
openclaw orchestration status
```

#### 管理角色

```bash
# 创建角色
openclaw roles create reviewer \
  --title "Code Reviewer" \
  --preamble "You review code changes and return precise action items."

# 列出角色
openclaw roles list

# 查看角色详情
openclaw roles get reviewer

# 删除角色
openclaw roles delete reviewer
```

#### 管理目标

```bash
# 创建本地目标
openclaw targets create local-codely \
  --backend codely-cli \
  --agent codely \
  --cwd "/Users/you/src/project"

# 创建远程目标
openclaw targets create remote-codely \
  --backend codely-acp-ws \
  --agent codely \
  --cwd "/home/user/project" \
  --remote-endpoint my-endpoint-id

# 探测目标是否可用
openclaw targets probe local-codely

# 列出/查看/删除
openclaw targets list
openclaw targets get local-codely
openclaw targets delete local-codely
```

#### 一键设置（推荐）

```bash
# 创建目标 + 绑定 planner + 探测
openclaw orchestration setup codely-local \
  --backend codely-cli \
  --agent codely \
  --bind \
  --probe
```

#### 管理任务

```bash
# 列出任务
openclaw tasks list

# 查看任务详情（含 DAG 状态）
openclaw tasks get <taskId>

# 运行任务
openclaw tasks run <taskId>

# 实时监控任务进度
openclaw tasks watch <taskId>

# 检查节点详情
openclaw tasks inspect <taskId> <nodeId>

# 取消/删除任务
openclaw tasks cancel <taskId>
openclaw tasks delete <taskId>
```

### 4.2 Chat 命令（/orch）

在授权的聊天会话中可直接使用：

```bash
# 查看目录和执行器
/orch catalog
/orch executors

# 管理角色和目标
/orch role create reviewer --title "Code Reviewer" --preamble "..."
/orch target create local-codely --backend codely-cli --agent codely --cwd "/path"

# 绑定 planner 到当前会话
/orch bind --role reviewer --target local-codely --mode plan-only

# 规划任务（只生成 DAG，不执行）
/orch plan "Review the current branch and produce a fix DAG"

# 创建任务（不立即运行）
/orch create --title "Branch review" "Review the current branch"

# 一键运行（规划 + 创建 + 启动）
/orch run --title "Branch review" "Review the current branch"

# 管理任务
/orch task list
/orch task get <taskId>
/orch task cancel <taskId>
```

### 4.3 Gateway RPC

通过 WebSocket JSON-RPC 调用：

```json
// 列出任务
{ "jsonrpc": "2.0", "id": 1, "method": "tasks.list", "params": {} }

// 创建任务
{
  "jsonrpc": "2.0",
  "id": 2,
  "method": "tasks.create",
  "params": {
    "title": "My Task",
    "nodes": [
      { "nodeId": "plan", "roleId": "planner", "targetId": "local", "task": "Plan the work" },
      { "nodeId": "implement", "roleId": "coder", "targetId": "local", "task": "Implement the plan" }
    ],
    "edges": [
      { "from": "plan", "to": "implement" }
    ]
  }
}

// 运行任务
{ "jsonrpc": "2.0", "id": 3, "method": "tasks.run", "params": { "taskId": "..." } }

// 查看任务状态
{ "jsonrpc": "2.0", "id": 4, "method": "tasks.get", "params": { "taskId": "..." } }
```

### 4.4 Control UI

1. **Endpoints 标签页** — 查看、同步、管理远程 endpoints
2. **Tasks 标签页** —
   - 任务列表：显示所有任务的状态、节点进度
   - DAG 可视化：图形化展示任务依赖关系
   - 节点检查：点击节点查看详情（prompt、result、error）
   - 实时刷新：运行中的任务自动轮询更新

---

## 五、典型工作流

### 5.1 本地单 Agent 任务

```bash
# 1. 创建角色
openclaw roles create planner --title "Planner" --preamble "You plan tasks."

# 2. 创建本地目标
openclaw targets create local \
  --backend codely-cli \
  --agent codely \
  --cwd "$(pwd)"

# 3. 探测目标
openclaw targets probe local

# 4. 创建并运行任务
openclaw tasks create --title "My Task" --role planner --target local "Analyze the codebase"
openclaw tasks run <taskId>
openclaw tasks watch <taskId>
```

### 5.2 远程多 Agent 协作

```bash
# 1. 同步远程 endpoints
openclaw orchestration catalog  # 假设已配置 controlPlaneUrl

# 2. 为每个 endpoint 创建目标
openclaw targets create worker-1 \
  --backend codely-acp-ws \
  --agent codely \
  --cwd "/workspace" \
  --remote-endpoint endpoint-1

openclaw targets create worker-2 \
  --backend codely-acp-ws \
  --agent codely \
  --cwd "/workspace" \
  --remote-endpoint endpoint-2

# 3. 创建多节点 DAG 任务
openclaw tasks create --title "Distributed Analysis" '{
  "nodes": [
    { "nodeId": "analyze-1", "roleId": "analyzer", "targetId": "worker-1", "task": "Analyze module A" },
    { "nodeId": "analyze-2", "roleId": "analyzer", "targetId": "worker-2", "task": "Analyze module B" },
    { "nodeId": "merge", "roleId": "merger", "targetId": "worker-1", "task": "Merge results" }
  ],
  "edges": [
    { "from": "analyze-1", "to": "merge" },
    { "from": "analyze-2", "to": "merge" }
  ]
}'

# 4. 运行并监控
openclaw tasks run <taskId>
openclaw tasks watch <taskId>
```

### 5.3 Chat 内快速编排

```bash
# 在聊天会话中
/orch setup my-worker --backend codely-cli --agent codely --bind --probe
/orch run "Review the PR and suggest improvements"
/orch task list
```

---

## 六、配置参考

### 6.1 Gateway 配置（默认 Chat Backend）

`~/.openclaw/openclaw.json`:

```json
{
  "acp": {
    "enabled": true,
    "backend": "codely-acp",
    "defaultAgent": "codely"
  },
  "agents": {
    "defaults": {
      "model": "claude-sonnet-4-20250514"
    }
  }
}
```

**配置字段说明：**

| 字段                    | 说明                                                        |
| ----------------------- | ----------------------------------------------------------- |
| `acp.enabled`           | 是否启用 ACP runtime                                        |
| `acp.backend`           | 默认 backend: `codely-cli` / `codely-acp` / `codely-acp-ws` |
| `acp.defaultAgent`      | 默认 agent ID（如 `codely`、`codex`、`claude`）             |
| `agents.defaults.model` | 默认模型（backend 可能覆盖）                                |

**选择建议：**

- **本地开发、需要上下文** → `codely-acp`
- **本地单次查询** → `codely-cli`
- **远程协作、分布式** → `codely-acp-ws`

### 6.2 Endpoint Store 配置

`~/.openclaw/gateway/acp-endpoints.json`:

```json
{
  "controlPlaneUrl": "https://codely.example.com",
  "endpoints": [
    {
      "endpointId": "worker-1",
      "baseUrl": "https://worker-1.example.com",
      "label": "Worker 1",
      "tags": ["gpu", "linux"]
    }
  ]
}
```

---

## 七、架构图

```
┌─────────────────────────────────────────────────────────────────────────┐
│                           OpenClaw Gateway                               │
├─────────────────────────────────────────────────────────────────────────┤
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────────────────┐  │
│  │ Roles Store │  │Targets Store│  │         Tasks Store             │  │
│  │ (prompt模板)│  │ (执行环境)  │  │    (DAG 任务持久化)             │  │
│  └─────────────┘  └─────────────┘  └─────────────────────────────────┘  │
│                                                                          │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │                       Task Scheduler                               │  │
│  │  • DAG 解析 → Layer 划分 → 拓扑排序                                │  │
│  │  • 并行执行无依赖节点 → 状态传播 → 错误/取消处理                   │  │
│  └───────────────────────────────────────────────────────────────────┘  │
│                              │                                           │
│  ┌───────────────────────────┼───────────────────────────────────────┐  │
│  │                           ▼                                       │  │
│  │                    ACP Runtime Registry                           │  │
│  │  ┌─────────────────────────────────────────────────────────────┐  │  │
│  │  │                     Backend Selection                        │  │  │
│  │  │  cfg.acp.backend  →  runtime.ensureSession()                │  │  │
│  │  └─────────────────────────────────────────────────────────────┘  │  │
│  │                              │                                     │  │
│  │         ┌────────────────────┼────────────────────┐               │  │
│  │         ▼                    ▼                    ▼               │  │
│  │  ┌──────────────┐   ┌──────────────┐   ┌──────────────────┐      │  │
│  │  │  codely-cli  │   │  codely-acp  │   │  codely-acp-ws   │      │  │
│  │  │              │   │              │   │                  │      │  │
│  │  │ 每turn spawn │   │ ACP stdio    │   │ WebSocket JSON-  │      │  │
│  │  │ 新进程       │   │ 持久session  │   │ RPC 远程endpoint │      │  │
│  │  │ 无上下文     │   │ 有上下文     │   │ 有上下文         │      │  │
│  │  └──────────────┘   └──────────────┘   └──────────────────┘      │  │
│  │         │                    │                    │               │  │
│  └─────────┼────────────────────┼────────────────────┼───────────────┘  │
│            │                    │                    │                  │
└────────────┼────────────────────┼────────────────────┼──────────────────┘
             │                    │                    │
             ▼                    ▼                    ▼
      ┌─────────────┐      ┌─────────────┐      ┌───────────────────┐
      │   codely    │      │   codely    │      │  Remote Endpoint  │
      │   CLI       │      │ --experimental-acp │  (codely serve)   │
      │ (单次调用)  │      │ (ACP Server)│      │  (ACP over WS)    │
      └─────────────┘      └─────────────┘      └───────────────────┘
             │                    │                    │
             │                    │                    │
             ▼                    ▼                    ▼
      ┌─────────────────────────────────────────────────────────────┐
      │                      AI Model Provider                       │
      │  (Claude / GPT / Gemini / 本地模型 / LiteLLM 代理)          │
      └─────────────────────────────────────────────────────────────┘
```

**数据流：**

```
用户消息 → Gateway → ACP Runtime → Codely Backend → AI Model
                ↑                                      │
                └─────────── 流式事件 ←────────────────┘
                             (text_delta, tool_call, done)
```

---

## 八、相关文档

- `docs/gateway/chat-orchestration.md` — Chat 命令详细文档
- `docs/gateway-task-orchestration-acceptance.md` — 验收标准与测试方法
- `docs/codely-acp-plan.md` — Codely ACP 扩展设计文档
- `docs/codely-endpoints-as-agents.md` — Endpoint 作为 Agent Team 成员的设计
- `skills/codely-openclaw-orchestration/SKILL.md` — Codely 侧编排技能
