# 路线 1：在 Codely Control Plane 集成 OpenClaw（兼容原有 Web UI / Control Plane）

更新时间：2026-03-03

## 目标（只做两件事）

- **Agent↔Agent 通信机制**：Control Plane 侧能够触发 A→B 的“会话内消息/任务交互”，复用 OpenClaw 已有的 `sessions_send` / a2a 流程（包含策略与可选 ping-pong）。
- **发布 Agent Task**：Control Plane 侧能够向指定 worker/session 发布 task（有 `runId`/状态/流式输出/可取消）。

## 非目标（刻意不做）

- 不在 Codely 侧重建 OpenClaw 的 channel/插件体系。
- 不要求把 OpenClaw 的 gateway 协议强行伪装成 ACP（ACP-facade 属于路线 2）。
- 不在第一阶段实现复杂的 tool/plan/commands 的 UI 100% 对齐（先保证“能跑、可追踪、可取消”）。

## 兼容性硬约束（必须满足）

为了保证“Codely 更改后 **不连接 OpenClaw 也依然 work**”，所有改动必须满足：

1. **默认行为不变**
   - `codely serve web-ui`：继续使用现有 ACP WebSocket bridge（`/ws`）+ spawned agent 流程。
   - `codely serve control-plane`：继续使用现有 endpoint registry（baseUrl）+ WS proxy（`/__codely__/control-plane/ws/:endpointId`）+ ACP 连接模型。

2. **OpenClaw 集成必须显式开启**
   - 新增一个明确的 backend 选择开关（示例之一即可）：
     - CLI：`codely serve control-plane --backend openclaw`
     - 或环境变量：`CODELY_CONTROL_PLANE_BACKEND=openclaw`
     - 或 injected config：`window.__CODELY__.controlPlaneBackend="openclaw"`
   - 不开启时：不尝试连接 OpenClaw，不新增任何强制依赖配置（比如 token/设备身份）。

3. **数据文件兼容**
   - 现有 `control-plane.registry.json` 继续可读、可写、可升级（引入 schemaVersion 或 `kind` 字段）。
   - 老格式 registry（endpoint/baseUrl）在默认 backend 下继续被完全支持。
   - OpenClaw worker 记录必须与 endpoint 记录隔离（同文件不同 kind，或不同文件路径，但不能破坏旧文件）。

4. **代码隔离**
   - 新增 OpenClaw 相关实现放在明确路径（例如 `packages/control-plane/src/openclaw/*`、`packages/web-ui/src/ui/control-plane/openclaw/*`）。
   - 现有 ACP 代码路径保持不动，避免“顺手重构”引入回归。

5. **测试覆盖**
   - 必须新增最小单测覆盖“backend 未启用时不触发 openclaw 连接/请求”。
   - 必须新增最小单测覆盖“backend=openclaw 时 task 发布/事件桥接基本链路”。

---

## 推荐整体架构（OpenClaw 做控制面执行引擎）

### 角色划分

- **OpenClaw Gateway**：控制面（task 发布、会话管理、事件流、a2a 工具能力 `sessions_send`）。
- **Codely Runtime（被 OpenClaw 驱动）**：作为 OpenClaw 的 ACP runtime backend（`codely-acp`），由 OpenClaw 侧为每个 `sessionKey` spawn `codely --experimental-acp` 并通过 ACP SDK 进行多轮对话。
- **Codely Control Plane Server（Node）**：浏览器与 OpenClaw 的安全代理（握手/auth/caps 不在浏览器实现），并提供稳定的 UI 端 API。
- **Codely Web UI（Control Plane 模式）**：复用现有 fleet/scheduler UI，底层 transport 在“ACP endpoints”和“OpenClaw backend”之间可切换。

### 为什么必须由 Control Plane server 做代理（而不是浏览器直连 OpenClaw）

- OpenClaw gateway 的 WS 协议有 connect challenge / auth / device identity 等逻辑，浏览器直连会带来实现与安全复杂度。
- Codely control-plane epic 本就约束“浏览器不直连 endpoints”，OpenClaw 也应遵循同样形态。

### OpenClaw 如何“走 Codely runtime”

OpenClaw 侧将 ACP runtime backend 设为 `codely-acp`，其运行方式是：

- **每个 OpenClaw `sessionKey` 对应一个 codely ACP 子进程**（`codely --experimental-acp`，可选 `--model`、`--yolo`）。
- **OpenClaw 通过 ACP SDK 的 `ClientSideConnection` 发送 `initialize/newSession/prompt/cancel`**，并把 `session/update` 转换为 OpenClaw 的事件（至少 text delta + tool call + done/error）。

启用方式（建议写进你的 OpenClaw 配置）：

- `acp.backend: "codely-acp"`
- （可选）`plugins.entries["codely-acp"].config`：`{ command, cwd, model, yolo }`

注意：

- 在 WSL2/NTFS 这类插件目录可能被判定为 world-writable 的环境下，OpenClaw 侧提供了 **built-in 注册**来绕开插件加载限制；但配置仍可复用 `plugins.entries["codely-acp"].config` 的字段。

---

## 关键能力落地：接口映射

### 1) 发布 task（Control Plane → OpenClaw）

使用 OpenClaw gateway RPC：

- `agent`：提交任务，返回 `runId`（使用 idempotencyKey）
- `agent.wait`：等待任务完成（可选，UI 也可以纯靠 event 结束）
- 事件：
  - `event:"chat"`：用于流式/最终文本（delta/final/error/aborted）
  - `event:"agent"`：用于 lifecycle/tool（tool 事件建议走 `caps:["tool-events"]` 的定向投递）

Control Plane server 对浏览器提供一个更简单的 API（建议）：

- `POST {apiBase}/openclaw/tasks`
  - 输入：`{ sessionKey, message, idempotencyKey?, timeoutMs? }`
  - 输出：`{ runId }`
- `POST {apiBase}/openclaw/tasks/abort`
  - 输入：`{ sessionKey, runId?, reason? }`
  - 输出：`{ ok:true }`
- `WS {apiBase}/openclaw/events?sessionKey=...`
  - 输出：转发 OpenClaw `{ type:"event", event:"chat"|"agent", payload, ... }`

### 2) agent↔agent 通信（通过 task 模板触发）

不在 control-plane 自造协议，做成“发起一个 task，让 agent 调用 OpenClaw 工具”：

- UI 操作：选择 source `sessionKey` + target `sessionKey` + message
- server：对 source 发 `agent` task，其 prompt 指示调用 `sessions_send` 把消息发送给 target

这样得到的是“真实 agent-to-agent”（由目标 agent 会话上下文处理），并且自然受 OpenClaw 的 a2a 策略控制。

### 3) 取消（必须）

为避免误用 `sessions.reset` 这类破坏性操作，建议在 OpenClaw gateway 增加一个最小取消方法：

- `acp.cancel`（或 `agent.abort`，名称以 OpenClaw 习惯为准）
  - 输入：`{ sessionKey, reason? }`
  - 行为：调用 `AcpSessionManager.cancelSession({ sessionKey })`
  - 归类到 `operator.write`

Control Plane 的 `forceCancel` 对应：

- 清除本地队列（已存在）
- 调用 `POST /openclaw/tasks/abort` → OpenClaw cancel

---

## Codely 改动项目（按包拆分）

### A) `packages/control-plane`（server）

**新增：OpenClaw 连接与事件桥接**

- 新目录：`packages/control-plane/src/openclaw/`
  - `gateway-client.ts`：Node WS client（复用 OpenClaw 协议 req/res/event），维持重连与健康状态
  - `bridge.ts`：把浏览器请求转换为 OpenClaw `agent` 请求；把 OpenClaw event 转发给浏览器
- `packages/control-plane/src/http-app.ts`
  - backend 选择：默认 `acp-endpoints`，新增 `openclaw` 路由组
  - 注册 `POST /openclaw/tasks`、`POST /openclaw/tasks/abort`
  - 注册 `WS /openclaw/events`

**兼容性要点**

- 不改现有 `/ws/:endpointId` proxy、health proxy、registry CRUD（endpoint 版本）。
- OpenClaw 路由仅在 backend=openclaw 时启用；否则返回 404/明确错误。

**测试**

- 新增 server 单测：
  - backend 未启用时：OpenClaw client 不启动、不尝试连接
  - backend 启用时：task 请求能生成 runId；events 能转发（可用 mock WS）

### B) `packages/web-ui`（control-plane UI）

**新增：OpenClaw fleet transport（不破坏 ACP fleet）**

- 新目录：`packages/web-ui/src/ui/control-plane/openclaw/`
  - `OpenclawFleetClient.ts`：封装 HTTP + WS events；按 sessionKey 过滤事件；提供 `sendTask/cancel/subscribe`
  - `openclaw-types.ts`：最小 event 类型（chat/agent）与状态映射

**改动：ControlPlaneApp 增加 backend 切换（仅 UI 层）**

- `packages/web-ui/src/ui/control-plane/ControlPlaneApp.tsx`
  - 根据 injected config（`window.__CODELY__`）显示当前 backend
  - backend=acp：沿用当前 UI 行为（endpoint registry + useFleet）
  - backend=openclaw：使用新的 registry view（worker/sessionKey）或同一 UI 但字段不同（见下一节）

**改动：registry UI 兼容两种记录类型**
两种实现二选一：

1. 同一个 registry 列表同时支持两种 kind（推荐）
   - 列表用 tag/图标区分：endpoint(baseUrl) vs worker(sessionKey)
   - 编辑弹窗随 kind 切换字段
2. OpenClaw 用独立页面/Tab（实现更简单，减少混淆）

**测试**

- UI 单测：
  - backend=acp：原有测试不破（确保默认仍跑 ACP）
  - backend=openclaw：新增最小测试覆盖“发送 task 会调用 /openclaw/tasks”

---

## OpenClaw 改动项目（按模块拆分）

### 0) 让 OpenClaw 的 ACP 执行由 Codely 驱动（必须）

- **ACP runtime backend**：新增/启用 `codely-acp` backend（spawn `codely --experimental-acp`，使用 ACP SDK 做多轮 session）
- **配置开关**：当 `acp.backend === "codely-acp"` 时注册该 runtime（插件或 built-in）

### 1) Gateway 新增取消方法（强烈建议）

- `src/gateway/server-methods/*`：新增 handler，例如 `acp.cancel`
- `src/gateway/server-methods-list.ts`：注册方法名
- `src/gateway/method-scopes.ts`：归类到 `operator.write`
- 单测：覆盖“传入 sessionKey 能触发 cancel，非法 sessionKey 返回错误”

### 2)（可选）轻量状态查询

如果 UI 需要展示 busy/idle、backend、agent 等，可新增：

- `acp.status { sessionKey }` → 返回 `AcpSessionManager.getSessionStatus(...)`

---

## 执行计划（按里程碑 + 验收标准）

### M0：后端选择与零侵入接入点（不改变默认）

**工作项**

- Codely：为 control-plane server 增加 `backend` 选择（默认 `acp-endpoints`）
- Codely：添加 OpenClaw 路由组但默认不启用

**验收**

- 不传开关时：现有 control-plane 全部功能不变（endpoint registry + ws proxy + broadcast）
- web-ui chat 模式不变（仍连 `/ws` ACP）

### M1：OpenClaw task 提交（无 UI，先用 API 验证）

**工作项**

- Codely：实现 `POST /openclaw/tasks` 转发到 OpenClaw `agent`
- Codely：实现 OpenClaw client 的基本连接与健康检查

**验收**

- backend=openclaw 时：curl 调用 `POST /openclaw/tasks` 返回 runId
- backend!=openclaw 时：该路由不可用或返回明确错误

### M2：事件桥接（chat 流式输出）

**工作项**

- Codely：实现 `WS /openclaw/events`，转发 OpenClaw `event:"chat"`（至少 delta/final/error/aborted）
- Web UI：在 openclaw backend 模式下订阅 events，展示输出

**验收**

- control-plane UI 能看到某个 sessionKey 的流式输出与结束态

### M3：Fleet（队列/重试/并发=1）复用

**工作项**

- Web UI：`WorkerScheduler` 不动，底层改为 `OpenclawFleetClient.sendTask(sessionKey, message)`

**验收**

- broadcast 到 N 个 sessionKey：能排队、重试、逐个完成；失败不影响其他 session

### M4：取消

**工作项**

- OpenClaw：新增 `acp.cancel`
- Codely：`POST /openclaw/tasks/abort` → 调 `acp.cancel`
- UI：forceCancel 触发 abort 并清队列

**验收**

- running 任务能被取消，UI 状态恢复 idle，可继续 enqueue

### M5：agent↔agent

**工作项**

- UI 增操作：source sessionKey → target sessionKey 发送消息（通过 task 模板触发 `sessions_send`）

**验收**

- target session 的事件流可见（chat/agent），并能在 UI 上显示结果

---

## 风险与缓解

- **事件量过大**：必须支持按 `sessionKey` 过滤订阅（服务端过滤优先，其次客户端过滤）。
- **tool 事件字段不对齐**：第一阶段只显示 title/status；细节延后。
- **取消语义**：避免用 reset 代替 cancel；优先补 `acp.cancel`。
- **权限/认证**：OpenClaw gateway 连接由 control-plane server 统一管理（不在浏览器实现 device identity）。
