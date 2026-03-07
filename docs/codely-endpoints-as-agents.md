# 将 Codely Control-Plane Endpoints 作为 OpenClaw Agent Team/Swarm 成员（设计落盘）

更新时间：2026-03-07

## 背景与目标

你希望：

- OpenClaw 连接远端 `codely serve web-ui` 的 endpoints（ACP JSON-RPC over WebSocket）。
- **不需要**在 OpenClaw 侧指定 model（模型由远端 codely 在 spawn agent 时携带/配置）。
- 把每个 endpoint 当成一个“可被调度的 agent 成员”（类似 codex/claude 这类 CLI agent），从而在 OpenClaw 内形成 **agent team / swarm 模式**，由 OpenClaw 负责：
  - 成员管理（可见、可选、可绑定）
  - 任务分派（send/dispatch）
  - 进度与结果展示（UI/事件流）

本文档聚焦：OpenClaw 侧现状、缺口、以及最小闭环改动方案。

---

## 现状盘点（OpenClaw 已具备的组件）

### 1) Endpoint registry（把 control-plane endpoints 变成 OpenClaw 可管理的“worker 清单”）

- 存储：`src/gateway/acp-endpoints/store.ts`
  - 落盘：`~/.openclaw/gateway/acp-endpoints.json`
  - 关键行为：当 store 里存在 `controlPlaneUrl` 时，`resolveWsUrl(endpointId)` 会优先返回 control-plane 的 WS 代理：
    - `ws(s)://<controlPlane>/__codely__/control-plane/ws/:endpointId`
  - 否则直连 endpoint：`ws(s)://<endpointBaseUrl>/ws`（可通过 `wsPath/wsUrl` 覆盖）

- Gateway methods：`src/gateway/server-methods/acp-endpoints.ts`
  - `acp.endpoints.list`
  - `acp.endpoints.patch`
  - `acp.endpoints.delete`
  - `acp.endpoints.sync`（拉取 `${controlPlaneUrl}/__codely__/control-plane/registry` 同步 endpoints）

结论：**endpoint 清单与同步机制已完成**，可以把 endpoints 当作可调度的远端 worker 列表。

### 2) 远端执行 backend（codely-acp-ws）

- Runtime：`src/gateway/server-startup-codely-acp-ws.ts`
  - backend id：`codely-acp-ws`
  - 连接：对 endpoint `/ws` 做 WS JSON-RPC
  - 协议：ACP JSON-RPC
    - `initialize` → `authenticate`（可选）→ `session/new` → `session/prompt`
    - 监听 `session/update` notification 映射为 OpenClaw `AcpRuntimeEvent`
    - abort 触发 `session/cancel`（notification）

结论：**OpenClaw 已能执行远端 endpoint 的 ACP turn**，具备把 endpoint 用作“执行引擎”的能力。

### 3) 多会话 / 子代理（swarm 的基础设施）

- OpenClaw 已有 subagents / sessions tools 体系（`sessions_spawn`, `sessions_send`, `subagents` 工具等）。
- UI/事件层已经能按 sessionKey + runId 追踪进度（gateway 的 `agent`/`agent.wait`/事件广播）。

结论：**只要 endpoint ↔ session 绑定可用，就能自然组成 swarm**。

---

## 目标落地模型（推荐的 team 成员映射）

你已选择：

- **固定成员**：每个 endpointId 是一个固定 team member
- **sessionKey 绑定**：每个成员有稳定 sessionKey，长期复用上下文

推荐映射：

- 每个 endpointId → 一个固定 sessionKey：
  - `agent:main:codely:<endpointId>`
- 该 sessionKey 的 ACP 元数据：
  - `backend = "codely-acp-ws"`
  - `runtimeOptions.remoteEndpointId = <endpointId>`

这样：

- OpenClaw 的 orchestrator（主 agent 或 subagent）可以通过 `sessions_send` 把任务投递给指定成员。
- 进度/日志/完成态自然落在成员 sessionKey 上，可在 UI 中按 session 展示。
- 不需要在 OpenClaw 侧指定 model：model 由 endpoint 端（`codely serve web-ui`）决定。

---

## 关键缺口（当前实现会在真实运行时断链）

### 缺口 A：`remoteEndpointId` 无法写入/校验 runtimeOptions

- `AcpSessionRuntimeOptions` 定义：`src/config/sessions/types.ts`
  - 当前 **不包含** `remoteEndpointId`
- runtimeOptions patch 校验白名单：`src/acp/control-plane/runtime-options.ts` → `validateRuntimeOptionPatch()`
  - 仅允许：`runtimeMode/model/cwd/permissionProfile/timeoutSeconds/backendExtras`
  - 因此即便通过 manager 更新 runtimeOptions，也会抛 `ACP_INVALID_RUNTIME_OPTION: Unknown runtime option "..."`

影响：无法用“正式的 runtimeOptions 存储 + patch”机制来保存 endpointId 绑定。

### 缺口 B：manager 调用 runtime.ensureSession 时未透传 runtimeOptions

- `codely-acp-ws` runtime 在 `ensureSession()` 中读取：
  - `input.runtimeOptions?.remoteEndpointId`
- 但 `AcpRuntimeEnsureInput`（`src/acp/runtime/types.ts`）没有 `runtimeOptions` 字段
- 且 `AcpSessionManager.initializeSession()` / `ensureRuntimeHandle()` 调用 `runtime.ensureSession({...})` 只传 `{sessionKey, agent, mode, cwd}`

影响：即使 meta 里存了 endpointId，runtime 也拿不到。
在真实运行时会触发：

- `remoteEndpointId is required in runtimeOptions for codely-acp-ws backend.`

---

## 最小闭环改动方案（使 endpoints 变成可用的 team member agents）

> 不包含 UI 深改；先打通“可绑定 + 可运行 + 可追踪”。

### 方案 1（推荐）：把 endpointId 当作 ACP runtime option 持久化，并透传到 runtime

#### 1) 扩展 runtimeOptions 类型

- 文件：`src/config/sessions/types.ts`
- 修改：
  - 在 `AcpSessionRuntimeOptions` 增加：
    - `remoteEndpointId?: string`

#### 2) 扩展 runtimeOptions patch 校验

- 文件：`src/acp/control-plane/runtime-options.ts`
- 修改：
  - `validateRuntimeOptionPatch()` allowedKeys 增加 `remoteEndpointId`
  - 加简单校验：
    - 非空
    - 长度限制（建议 1..200）
    - 禁止控制字符
  - 是否要求与 endpoint store 中存在相匹配：
    - **建议不在校验层做 store 依赖**（保持纯校验）；运行时再报“endpoint not found”。

#### 3) 扩展 runtime.ensureSession 输入，透传 runtimeOptions

- 文件：`src/acp/runtime/types.ts`
  - 在 `AcpRuntimeEnsureInput` 增加：
    - `runtimeOptions?: AcpSessionRuntimeOptions`
- 文件：`src/acp/control-plane/manager.core.ts`
  - 在 `initializeSession()` 调用 `runtime.ensureSession` 时，传入 runtimeOptions（初始化时可以是 `{ cwd }` 或来自请求）。
  - 在 `ensureRuntimeHandle()` 调用 `runtime.ensureSession` 时，传入：
    - `runtimeOptions: resolveRuntimeOptionsFromMeta(meta)`

#### 4) 提供“绑定 endpoint 到 session”的控制入口

你希望三者最终都支持：API / 配置 / UI；短期先支持 **脚本 + API**。

可选落地方式：

- A) 复用已有 `/acp` runtime-options 命令（最快）
  - 文件：`src/auto-reply/reply/commands-acp/runtime-options.ts`
  - 增加一个子命令：例如
    - `/acp endpoint <session> <endpointId>`
  - 其内部调用：
    - `getAcpSessionManager().updateSessionRuntimeOptions({ patch: { remoteEndpointId } })`

- B) 新增 gateway method（更适合 UI/API）
  - 方法名建议：`acp.sessions.bindEndpoint`
  - 入参：`{ sessionKey: string; endpointId: string }`
  - 行为：`updateSessionRuntimeOptions({ patch: { remoteEndpointId: endpointId } })`

> 注意：当前 `sessions.patch` schema 不支持 patch `acp.*`，因此推荐走 A/B，而不是扩展 `sessions.patch`。

---

## Swarm/team 如何用（操作流程）

### 0) 前置：配置 OpenClaw 使用远端 backend

`~/.openclaw/openclaw.json`：

- `acp.enabled = true`
- `acp.backend = "codely-acp-ws"`

### 1) 同步/维护 endpoints 清单

- `acp.endpoints.sync`（输入 controlPlaneUrl）
- 或直接写 `~/.openclaw/gateway/acp-endpoints.json`

### 2) 为每个 endpoint 创建一个稳定成员 sessionKey

对每个 endpointId：

1. `sessions.patch` 创建 session entry（可设置 label）
2. 绑定 endpoint：
   - `/acp endpoint agent:main:codely:<endpointId> <endpointId>`（或 gateway method）

### 3) 调度执行

- orchestrator session 使用 `sessions_send` 给某个成员 session 发消息（任务）
- 成员 session 的执行由 `agent`/ACP turn 驱动，事件会在该成员 sessionKey 上产出
- UI 可按 sessionKey 展示成员进度（runId / lifecycle / chat blocks）

---

## UI 支持（后续增强，不阻塞最小闭环）

短期（不改 UI）：

- 通过现有 sessions 列表 + runId event 就能观察成员执行与输出。

中期（建议）：

- UI 在 sessions/agents 列表里识别 `agent:main:codely:*` 作为 “Codely Worker”
- 展示 endpoint label/tags（来自 `AcpEndpointStore`）
- 一键：创建/绑定/发送任务/取消

---

## 风险与注意事项

1. **endpoint 认证**：

- `codely-acp-ws` runtime 目前在 `initialize` 后会尝试 `authenticate`（优先 `codely-oauth`），但不处理浏览器交互。
- 如果 endpoints 需要交互式 OAuth，这条链路可能失败；建议 endpoints 配置为可自动认证或无认证（内网）。

2. **连接与资源**：

- 每个 endpoint 的 `/ws` 连接通常会 spawn 独立 agent 进程（在 endpoint 机器上）。
- swarm 成员数过大时，需要控制并发/队列策略。

3. **thought 流展示**：

- CLI 路径 `commands/agent.ts` 目前过滤 `event.stream !== "output"`，会丢弃 thought。
- 若需要 UI 展示 reasoning，可按需改造（非本方案硬依赖）。

---

## 验收标准（最小闭环）

- 能从 control-plane registry 同步 endpoints 到 OpenClaw endpoint store。
- 能为指定 endpointId 创建一个稳定 sessionKey，并将其绑定到该 endpoint。
- 对该 sessionKey 发送任务时：
  - OpenClaw 能正确连接到 endpoint `/ws`（或 control-plane proxy WS）
  - 能完成至少一次 turn，并在 OpenClaw 事件流/日志/UI 中看到输出与完成态。

---

## 相关文件索引

- Endpoint registry/store
  - `src/gateway/acp-endpoints/store.ts`
  - `src/gateway/server-methods/acp-endpoints.ts`
- 远端 runtime
  - `src/gateway/server-startup-codely-acp-ws.ts`
  - `src/acp/runtime/ws-jsonrpc.ts`
- ACP manager/runtime options
  - `src/acp/control-plane/manager.core.ts`
  - `src/acp/control-plane/runtime-options.ts`
  - `src/config/sessions/types.ts`
  - `src/acp/runtime/types.ts`
- ACP 命令入口（可扩展绑定 endpoint）
  - `src/auto-reply/reply/commands-acp/runtime-options.ts`
