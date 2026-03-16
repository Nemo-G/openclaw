# Gateway Chat and Agent Role (Task-Orchestration Roles)

## 现状

- **Task orchestration（任务编排）**：scheduler 在跑每个 task node 时，会从 `RolesStore` 取出对应 `roleId` 的 `Role`，用 `role.preamble` + 任务内容拼成完整 prompt，再调用 `acpManager.runTurn({ text: buildPrompt(role, task) })`。因此 **task 侧** 的 codely/ACP 能拿到「角色说明 + 任务」。
- **Chat（会话聊天）**：用户通过 `chat.send` 发消息时，只会把**用户输入原文**作为 `text` 传给 `acpManager.runTurn({ text: promptText })`。
  - `AcpRunTurnInput` / `AcpRuntimeTurnInput` 里没有 `roleId` 或 `preamble`。
  - 默认的 **codely-cli** 后端在 `runTurn` 里只收到 `input.text`，直接 `codely -p "<text>" --continue -y`，**没有任何角色/前置说明的注入入口**。
- 因此：**chat 目前无法让 codely 知道「当前是哪个 agent role」**；codely CLI 也没有机会在现有协议里拿到这个信息。

## 目标

让 chat 会话能绑定/使用 task-orchestration 里定义的 **roles**（如 "Change Scanner"、"Implementation Reviewer"），使得发往 codely 的 prompt 带上对应 role 的 preamble，从而 codely 以该角色身份回复。

## 可行方案

### 1. 会话级 roleId（推荐）

- **存哪**：在 session 上存「当前角色」，例如：
  - 在 `SessionEntry` 或 ACP 相关 meta 里增加可选 `roleId?: string`；或
  - 通过现有 `runtimeOptions` / `backendExtras` 存 roleId（若不想改 SessionEntry 结构）。
- **谁写**：由前端/客户端在「选择角色」时调用新 RPC，例如 `sessions.setRole` 或 `chat.setRole`，把当前 session 的 `roleId` 写入上述存储。
- **谁读**：在**真正调用 `acpManager.runTurn` 的地方**（例如 gateway 里处理 chat 的 dispatch 路径，或 `AcpSessionManager.runTurn` 内）：
  1. 根据 `sessionKey` 读出该 session 的 `roleId`；
  2. 若存在，用 gateway 已有的 `RolesStore` 查 `roleId` 拿到 `Role`，将 `role.preamble` 与用户消息拼成最终 `text`（例如 `preamble + "\n\n" + userMessage`）；
  3. 用拼好的 `text` 调用 `runTurn`。
- **效果**：codely-cli 仍只看到「一段 prompt 文本」，但这段文本已包含角色说明，无需改 codely 或 ACP 协议。

### 2. 在 runTurn 入参里带 roleId

- 在 `AcpRunTurnInput`（以及可选的 `AcpRuntimeTurnInput`）中增加可选 `roleId?: string`。
- 在 **manager** 里：若 `roleId` 存在，则用 `RolesStore` 解析 preamble，拼到 `text` 上，再调用 `runtime.runTurn`（此时不再给 runtime 传 roleId，只传拼好的 text）；  
  或把 roleId 一路传到 runtime，由 **codely-cli 实现** 在 spawn 前查 gateway 的 roles API 取 preamble 再拼进 prompt（耦合较大，不推荐）。
- chat 路径在调用 `runTurn` 时，从 session 的「当前角色」读出 `roleId` 传入即可；若采用方案 1 的「在调用 runTurn 前就拼好 text」，则也可以不扩展 `AcpRunTurnInput`，只在 gateway 侧拼好再传。

### 3. 仅当次请求带 role（chat.send 可选参数）

- 在 `chat.send` 的 params 里增加可选 `roleId?: string`。
- 处理 `chat.send` 时，若带了 `roleId`，则查 role、拼 preamble + 用户消息，再走现有 dispatch → runTurn。
- 不存到 session，只影响当次请求；适合「每次发消息时临时选角色」的交互。

## 实现要点（以方案 1 为主）

1. **角色数据从哪来**：gateway 已有 `roles.list` / `roles.get` 和 `RolesStore`，直接复用即可。
2. **注入点**：
   - **推荐**：在 gateway 的 chat 处理路径中，在调用 `dispatchInboundMessage` / 最终到 `acpManager.runTurn` 之前，根据 session 的 roleId 拼好带 preamble 的 prompt，再交给现有 ACP/codely 流程。
   - 或：在 `AcpSessionManager.runTurn` 内根据 session meta 的 roleId 拼 text（需要 manager 能访问 `RolesStore` 或通过 deps 注入）。
3. **codely-cli**：无需改协议或二进制；它仍然只收到「一段已经包含角色说明的 prompt 文本」。
4. **默认行为**：未设置 roleId 的 session 保持现状，只发用户原文，不拼 preamble。

## 小结

- **当前**：chat 没有机会把「不同 agent role」告诉 codely；默认 codely CLI 只收到用户消息原文。
- **做法**：在 session 或请求层引入 `roleId`，在调用 `runTurn` 前用 `RolesStore` 把对应 role 的 preamble 拼到用户消息前，再传 `text` 给 codely。这样 chat 就能以「不同 agent role」与 codely 对话，且无需改 codely 或 ACP 协议。
