# 执行方案：OpenClaw 复用 infra + 远程 Codely Web-UI ACP（跨机器 endpoint 注册）

更新时间：2026-03-06

## 1. 需求澄清（本方案覆盖的范围）

**跨机器注册一批 `codely serve web-ui` 的 WS endpoint**（ACP JSON-RPC over WebSocket，默认 `/ws`），OpenClaw 作为 control-plane 调度远程 ACP 任务。

目标效果：

- **OpenClaw 作为 control-plane**：`agent` 发布 bgtask、runId、lane/队列、事件流、以及通过 `sessions_send` 做 A2A 通信。
- **执行引擎为远程 ACP endpoint**：OpenClaw 对每个 sessionKey 绑定一个远程 endpoint，通过 WS+JSON-RPC 调用 ACP：`initialize` → `session/new` → `session/prompt`，取消用 `session/cancel`（notification），并消费 `session/update` 流。

核心隔离原则：

- **Codely 零修改**：不在 Codely-cli repo 中引入任何 OpenClaw 代码/依赖。Codely 的 control-plane 和 web-ui 完全不感知 OpenClaw 的存在。
- **两套 UI 独立并行**：Codely web-ui 照常直连 endpoints（浏览器 → WS proxy → endpoint `/ws`）；OpenClaw 通过自己的 channels/web UI 展示远程 ACP 任务结果。
- **OpenClaw 单向消费**：OpenClaw 读取 Codely control-plane 的 registry API 发现 endpoints，直连 endpoint 的 ACP WS。Codely 不需要知道 OpenClaw 的存在。

---

## 2. 架构总览

### 2.1 Codely（完全不变）

Codely control-plane 已暴露 OpenClaw 所需的全部 API：

| Codely API                                            | 用途                                                                      |
| ----------------------------------------------------- | ------------------------------------------------------------------------- |
| `GET /__codely__/control-plane/registry`              | 列出全部 endpoints（`{ endpoints: [{ id, name, baseUrl, tags, ... }] }`） |
| `GET /__codely__/control-plane/registry/:id`          | 获取单个 endpoint                                                         |
| `GET /__codely__/control-plane/health?endpointId=...` | 健康检查                                                                  |
| `WS /__codely__/control-plane/ws/:endpointId`         | WS 代理到 `endpoint.baseUrl + /ws`                                        |

**Codely 改动：0 个文件，0 行代码。**

Codely web-ui 继续照常工作：浏览器 → WS proxy → endpoint → `AcpSessionClient` 管理 ACP session。

### 2.2 OpenClaw（全部改动在此 repo）

新增 **ACP runtime backend `codely-acp-ws`**（远程 WS JSON-RPC client）：

- 通过 sessionKey 对应的 `SessionAcpMeta` 找到绑定的 endpoint
- 直连 endpoint 的 ACP WS（`baseUrl + /ws`）
- 用 JSON-RPC 调 ACP 方法
- 把 `session/update` 转成 OpenClaw 的 turn events

并补齐：

- **endpoint registry**：跨机器维护 `endpointId → baseUrl + metadata`
- **endpoint 发现（可选）**：从 Codely control-plane 的 `GET /registry` 自动同步 endpoints
- **session binding**：通过 `SessionAcpMeta.runtimeOptions.remoteEndpointId` 绑定 session 到 endpoint

### 2.3 连接拓扑

```
┌─────────────────────┐
│  Codely Web-UI      │──WS proxy──▶ endpoint A /ws  (独立 ACP session)
│  (浏览器, 不变)      │──WS proxy──▶ endpoint B /ws  (独立 ACP session)
└─────────────────────┘

┌─────────────────────┐                 ┌──────────────────────┐
│  OpenClaw Gateway   │──WS 直连──────▶│ endpoint A /ws       │
│  (codely-acp-ws)    │──WS 直连──────▶│ endpoint B /ws       │
│                     │                 │ (codely serve web-ui)│
│  可选: 轮询 Codely   │◀─HTTP GET─────│                      │
│  registry 发现新 ep  │  /registry     └──────────────────────┘
└─────────────────────┘
```

每个 WS 连接到 `codely serve web-ui` 的 `/ws` 端点会 spawn 一个独立的 `codely --experimental-acp` agent 进程。Codely UI 和 OpenClaw 各自连接各自管理，互不干扰。

---

## 3. 数据模型

### 3.1 Endpoint Registry（OpenClaw 内部存储）

最小字段：

- `endpointId: string`（稳定 id；若从 Codely 同步则与 `RegistryEndpoint.id` 一致）
- `baseUrl: string`（例如 `http://10.0.0.12:3939`）
- `wsPath?: string`（默认 `/ws`）
- `wsUrl?: string`（可选覆盖：若存在则优先；否则由 `baseUrl + wsPath` 拼接）
- `label?: string`（展示名；对应 Codely `RegistryEndpoint.name`）
- `tags?: string[]`
- `auth?: { methodId: string } | { kind: "none" }`（第一阶段只支持 none）
- `sourceControlPlaneUrl?: string`（可选：标记此 endpoint 来自哪个 Codely control-plane，用于自动同步）

落盘位置：`~/.openclaw/gateway/acp-endpoints.json`

### 3.2 Session Binding（OpenClaw session → endpoint）

利用现有 `SessionAcpMeta` 机制：

- `SessionAcpMeta.backend = "codely-acp-ws"` — 选择远程 WS backend
- `SessionAcpMeta.agent` — agent 标识符（默认 `"main"`）
- `SessionAcpMeta.mode` — `"persistent" | "oneshot"`（远程场景一般用 `"persistent"`）
- `AcpSessionRuntimeOptions.remoteEndpointId` — **新增字段**，绑定到 endpoint registry 中的某个 endpoint
- `SessionEntry.acpCwdOverride` — **复用已有字段**，传给 `session/new { cwd }`

**不在 `SessionEntry` 顶层新增字段**，与现有架构一致。

推荐 sessionKey 命名：`agent:main:codely:<endpointId>`

---

## 4. OpenClaw repo 改动清单

### 4.1 新增 ACP runtime backend：远程 WS JSON-RPC（核心）

**目标**：实现 `AcpRuntime` 接口（`src/acp/runtime/types.ts`），用 WS+JSON-RPC 驱动远程 endpoint 的 ACP。

新增文件：

- `src/gateway/server-startup-codely-acp-ws.ts`
  - 仿照 `src/gateway/server-startup-codely-acp.ts` 的模式（单文件 + 模块级注册函数）
  - 实现 `CodelyAcpWsRuntime implements AcpRuntime`
  - 构造时注入 endpoint store 引用
  - 关键方法实现：

**`ensureSession(input: AcpRuntimeEnsureInput)`**

- 接收完整输入：`{ sessionKey, agent, mode, cwd?, env? }`
- 从 runtimeOptions（需通过扩展传入，见 4.3）读取 `remoteEndpointId`
- 查询 endpoint store 得到 `wsUrl`
- 建 WS 连接 → JSON-RPC `initialize`（`protocolVersion: 1`, `clientInfo: { name: "openclaw-codely-acp-ws" }`）
- JSON-RPC `session/new { cwd, mcpServers: [] }` → 保存 `sessionId`
- 返回 `AcpRuntimeHandle { sessionKey, backend: "codely-acp-ws", runtimeSessionName: sessionId, cwd, backendSessionId: sessionId }`

**`runTurn(input: AcpRuntimeTurnInput)`**

- 接收完整输入：`{ handle, text, mode, requestId, signal? }`
- JSON-RPC `session/prompt { sessionId, prompt:[{type:"text",text}] }`
- 消费 `session/update` notifications 并映射到 `AcpRuntimeEvent`：
  - `agent_message_chunk` → `{ type: "text_delta", text, stream: "output" }`
  - `agent_thought_chunk` → `{ type: "text_delta", text, stream: "thought" }`
  - `tool_call` → `{ type: "tool_call", text: title }`
  - `tool_call_update` → `{ type: "tool_call", text: title }`
- prompt 响应后 yield `{ type: "done", stopReason }`
- `input.signal` abort → JSON-RPC notify `session/cancel { sessionId }`

**`cancel(input: { handle, reason? })`**

- JSON-RPC notify `session/cancel { sessionId }`

**`close(input: { handle, reason })`**

- 关闭 WS 连接，清理 session 状态

**`getStatus(input: { handle })`**

- 返回 WS 连接状态 + sessionId

**`doctor()`**

- 检查 endpoint store 是否有已注册 endpoints，返回可用性报告

新增文件（JSON-RPC 客户端）：

- `src/acp/runtime/ws-jsonrpc.ts`
  - 最小实现：`request(method, params)`, `notify(method, params)`, `on(method, handler)`
  - 依赖 `ws` 包（OpenClaw 已有此依赖）

注册 backend：

- 在 `src/gateway/server-startup.ts` 的 `startGatewaySidecars` 中增加 wiring
- 当 `cfg.acp.backend === "codely-acp-ws"` 时调用 `startBuiltinCodelyAcpWsBackend({ cfg, log, endpointStore })`

### 4.2 Endpoint Registry：gateway methods

新增 gateway methods：

- `acp.endpoints.list`（scope: `operator.read`）
  - 输出：`{ items: [{ endpointId, baseUrl, wsPath?, label?, tags? }] }`
- `acp.endpoints.patch`（scope: `operator.write`）
  - 输入：`{ endpointId, baseUrl, wsPath?, label?, tags?, auth? }`
  - 输出：`{ ok: true }`
- `acp.endpoints.delete`（scope: `operator.write`）
  - 输入：`{ endpointId }`
  - 输出：`{ ok: true }`
- `acp.endpoints.sync`（scope: `operator.write`，可选/M2+）
  - 输入：`{ controlPlaneUrl }` （例如 `http://10.0.0.5:4040`）
  - 行为：HTTP GET `{controlPlaneUrl}/__codely__/control-plane/registry` → 同步到本地 store
  - 输出：`{ added, updated, removed }`

文件：

- `src/gateway/server-methods/acp-endpoints.ts`
- `src/gateway/server-methods-list.ts`（注册 method 名到 `BASE_METHODS`）
- `src/gateway/method-scopes.ts`（归类到 `OperatorScope`）
- `src/gateway/protocol/schema/acp-endpoints.ts`
- `src/gateway/protocol/schema/protocol-schemas.ts`

存储：

- `src/gateway/acp-endpoints/store.ts`（file-backed JSON，原子写）

### 4.3 扩展 AcpSessionRuntimeOptions

在 `src/config/sessions/types.ts` 的 `AcpSessionRuntimeOptions` 中新增：

```typescript
remoteEndpointId?: string;  // 绑定远程 ACP endpoint
```

**设计选择（需决定）**：`AcpRuntimeEnsureInput` 当前不包含 `runtimeOptions`，runtime 需要访问 `remoteEndpointId`：

- **方案 A（推荐）**：扩展 `AcpRuntimeEnsureInput` 增加 `runtimeOptions?: AcpSessionRuntimeOptions`
- **方案 B**：runtime 构造时注入 session store 引用，自行按 sessionKey 查找
- **方案 C**：在 `env` 字段中传递 `{ REMOTE_ENDPOINT_ID: "..." }`（hack 但零接口改动）

### 4.4 取消

复用已有机制：

- `chat.abort({ sessionKey })` → AbortController → `runtime.cancel` → JSON-RPC `session/cancel`
- `AcpSessionManager.cancelSession` 也可直接使用

可选新增 `acp.cancel` gateway method 作为便捷入口（如果 `chat.abort` 不够用）。

### 4.5 Endpoint 自动发现（可选，M2+）

可选功能：定时从 Codely control-plane 同步 endpoints。

配置方式（`openclaw.yaml` 或 `config set`）：

```yaml
acp:
  backend: codely-acp-ws
  endpoints:
    sources:
      - url: http://10.0.0.5:4040/__codely__/control-plane
        pollIntervalSeconds: 30
```

实现：

- `src/gateway/acp-endpoints/auto-sync.ts`
- 定时 HTTP GET `{sourceUrl}/registry` → 与本地 store diff → patch/delete
- 首次启动全量同步；后续增量

不做此功能时，手动注册：

```bash
openclaw gateway call acp.endpoints.patch '{"endpointId":"ep1","baseUrl":"http://10.0.0.12:3939"}'
```

### 4.6 测试

- `src/gateway/acp-endpoints/store.test.ts`：endpoint CRUD、upsert、原子写
- `src/acp/runtime/ws-jsonrpc.test.ts`：JSON-RPC id 匹配、事件分发、超时
- `src/gateway/server-startup-codely-acp-ws.test.ts`：
  - ensureSession → mock WS server → 验证 initialize + session/new
  - runTurn → mock session/update → 验证事件映射
  - cancel → 验证 session/cancel notification
  - 断连 → session 标记不健康
- `src/gateway/server-methods/acp-endpoints.test.ts`：gateway method 请求/响应

---

## 5. Codely-cli 改动

**无。零个文件，零行代码。**

Codely control-plane 和 web-ui 的行为完全不变。OpenClaw 是 Codely 的一个"消费者"，通过已有 HTTP/WS API 与 endpoints 交互。

两套系统独立并行工作：

- Codely web-ui：浏览器 → WS proxy → endpoint `/ws`（每个连接 spawn 独立 agent 进程）
- OpenClaw：gateway → 直连 endpoint `/ws`（每个连接 spawn 独立 agent 进程）

---

## 6. 里程碑

### M0：endpoint registry 可写可读 + AcpSessionRuntimeOptions 扩展

- `acp.endpoints.patch/list/delete` 可用
- `AcpSessionRuntimeOptions.remoteEndpointId` 新增
- `AcpRuntimeEnsureInput` 扩展（方案 A）

### M1：`codely-acp-ws` runtime 能跑通一次 turn

- 手动注册 endpoint → 初始化 session → `agent({sessionKey, message})` → 远程执行 → 流式输出
- 事件映射完整：`text_delta`（output + thought）、`tool_call`、`done`、`error`

### M2：取消 + 自动发现

- `chat.abort({ sessionKey })` 能取消远程 turn
- 可选：`acp.endpoints.sync` 或定时轮询 Codely registry

### M3：A2A 跨 endpoint 通信

- 用 `sessions_send` 做 source → target endpoint 通信
- OpenClaw UI 能看到 target 侧的输出

---

## 7. 风险与缓解

- **ACP endpoint 认证**：`initialize` 可能返回 `authMethods`。第一阶段要求 endpoints 无需 auth（内网部署）；第二阶段 endpoint registry 增加 `auth.methodId`。
- **事件量**：OpenClaw gateway events 已按 sessionKey 过滤，不会广播无关事件。
- **断线重连（OpenClaw ↔ endpoint）**：WS 断开时 runtime 标记 session 不健康（`SessionAcpMeta.state = "error"`），`ensureRuntimeHandle` 下次调用时重建连接。
- **endpoint 并发**：每个 WS 连接到 `codely serve web-ui` 都 spawn 独立 agent。Codely UI 和 OpenClaw 各自的连接互不影响。
- **`AcpRuntimeEnsureInput` 扩展**：增加 `runtimeOptions` 字段需确保其他 backend（`acpx`, `codely-acp`）兼容（忽略即可）。
- **WebSocket 依赖**：OpenClaw 已有 `ws` 包，无需引入新依赖。
- **Registry 一致性**：OpenClaw endpoint registry 是独立的数据源。手动注册时由 operator 负责一致性；自动同步时通过轮询 + diff 保证最终一致。

---

## 附录 A：关键类型参考

### AcpRuntime 接口（`src/acp/runtime/types.ts`）

```typescript
interface AcpRuntime {
  ensureSession(input: AcpRuntimeEnsureInput): Promise<AcpRuntimeHandle>;
  runTurn(input: AcpRuntimeTurnInput): AsyncIterable<AcpRuntimeEvent>;
  getCapabilities?(input: { handle?: AcpRuntimeHandle }): ...;
  getStatus?(input: { handle: AcpRuntimeHandle }): Promise<AcpRuntimeStatus>;
  setMode?(input: { handle: AcpRuntimeHandle; mode: string }): Promise<void>;
  setConfigOption?(input: { handle: AcpRuntimeHandle; key: string; value: string }): Promise<void>;
  doctor?(): Promise<AcpRuntimeDoctorReport>;
  cancel(input: { handle: AcpRuntimeHandle; reason?: string }): Promise<void>;
  close(input: { handle: AcpRuntimeHandle; reason: string }): Promise<void>;
}
```

### AcpRuntimeEnsureInput（现有 + 建议扩展）

```typescript
type AcpRuntimeEnsureInput = {
  sessionKey: string;
  agent: string; // 必填，如 "main"
  mode: "persistent" | "oneshot"; // 必填
  cwd?: string;
  env?: Record<string, string>;
  runtimeOptions?: AcpSessionRuntimeOptions; // 新增（方案 A）
};
```

### AcpRuntimeTurnInput

```typescript
type AcpRuntimeTurnInput = {
  handle: AcpRuntimeHandle; // 由 ensureSession 返回
  text: string;
  mode: "prompt" | "steer";
  requestId: string;
  signal?: AbortSignal;
};
```

### AcpRuntimeEvent

```typescript
type AcpRuntimeEvent =
  | { type: "text_delta"; text: string; stream?: "output" | "thought" }
  | { type: "status"; text: string }
  | { type: "tool_call"; text: string }
  | { type: "done"; stopReason?: string }
  | { type: "error"; message: string; code?: string; retryable?: boolean };
```

### AcpSessionRuntimeOptions（现有 + 建议扩展）

```typescript
type AcpSessionRuntimeOptions = {
  runtimeMode?: string;
  model?: string;
  cwd?: string;
  permissionProfile?: string;
  timeoutSeconds?: number;
  backendExtras?: Record<string, string>;
  remoteEndpointId?: string; // 新增
};
```

### Codely RegistryEndpoint（`packages/control-plane/src/registry.ts`，不修改）

```typescript
type RegistryEndpoint = {
  id: string;
  name: string;
  baseUrl: string;
  tags: string[];
  createdAt: string;
  updatedAt: string;
};
```

### Codely Control-Plane API（已有，OpenClaw 直接消费）

| Method | Path                                              | Response                              |
| ------ | ------------------------------------------------- | ------------------------------------- |
| GET    | `/__codely__/control-plane/registry`              | `{ endpoints: RegistryEndpoint[] }`   |
| GET    | `/__codely__/control-plane/registry/:id`          | `{ endpoint: RegistryEndpoint }`      |
| GET    | `/__codely__/control-plane/health?endpointId=...` | `{ ok, status?, error?, durationMs }` |
| WS     | `/__codely__/control-plane/ws/:endpointId`        | 透明代理到 `endpoint.baseUrl + /ws`   |
