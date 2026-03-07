# Codely-CLI Chat 集成分析报告

## 概述

本文档记录了将 codely CLI 作为 ACP 后端对接到 OpenClaw gateway webchat 管道的调试过程、发现的问题及修复方案。

## 验证脚本

| 脚本                                  | 用途                                                      |
| ------------------------------------- | --------------------------------------------------------- |
| `scripts/verify-chat-e2e.js`          | 端到端验证 codely-cli 是否正确对接到 gateway chat 管道    |
| `scripts/verify-reasoning-direct.js`  | 直接调用 codely CLI 验证 `reasoning_content` 是否输出     |
| `scripts/verify-reasoning-gateway.js` | 通过 gateway WebSocket API 验证 reasoning 是否被广播到 UI |

---

## 问题 1：Webchat dispatcher 丢弃 ACP block 回复

### 现象

`chat.send` 返回 `status: "started"`，随后收到 `chat` 事件 `state: "final"` 但无任何文本内容。codely 实际已执行并返回回复。

### 根因

`src/gateway/server-methods/chat.ts` 中 webchat 的 `createReplyDispatcher` 的 `deliver` 回调原先只处理 `kind === "final"`：

```typescript
deliver: async (payload, info) => {
  if (info.kind !== "final") {
    return; // ← block 回复在此被丢弃
  }
  // ...
};
```

ACP projector 的文本内容通过 `deliver("block", payload)` 发送，全部被忽略。

### 修复

在 deliver 回调中增加 block 处理，通过 `context.broadcast("chat", ...)` 广播 block 事件：

```typescript
deliver: async (payload, info) => {
  const text = payload.text?.trim() ?? "";
  if (info.kind === "block" && text) {
    const seq = nextChatSeq({ agentRunSeq: context.agentRunSeq }, clientRunId);
    context.broadcast("chat", {
      runId: clientRunId,
      sessionKey: rawSessionKey,
      seq,
      state: "block",
      text,
    });
    finalReplyParts.push(text);
    return;
  }
  if (info.kind !== "final") {
    return;
  }
  // ...final handling...
};
```

### 文件

- `src/gateway/server-methods/chat.ts`

---

## 问题 2：Reasoning content 被 ACP projector 过滤

### 现象

codely CLI 在 `stream-json` 输出中正常返回 `reasoning_content`（已通过 `verify-reasoning-direct.js` 确认），但 gateway 广播的 chat block 事件中无 reasoning 内容。

### 根因链路

| 环节                                                | 是否携带 reasoning | 说明                                                 |
| --------------------------------------------------- | ------------------ | ---------------------------------------------------- |
| codely CLI stream-json 输出                         | **是**             | `reasoning_content` 字段正常输出                     |
| codely-cli runtime (`server-startup-codely-cli.ts`) | **是**             | 正确转为 `{ type: "text_delta", stream: "thought" }` |
| ACP projector (`acp-projector.ts`)                  | **否**             | `stream !== "output"` 的事件被过滤丢弃               |
| webchat block 广播 (`chat.ts`)                      | **否**             | block 事件只有 `text` 字段                           |
| UI 显示                                             | **否**             | 上游已丢弃                                           |

`src/auto-reply/reply/acp-projector.ts` 第 113-116 行：

```typescript
if (event.type === "text_delta") {
  if (event.stream && event.stream !== "output") {
    return; // ← reasoning (stream="thought") 在此被丢弃
  }
}
```

### 修复方向

1. **ACP Projector**：增加 thought 流处理，将 reasoning 内容单独积累并通过 `deliver("block", { text, reasoning })` 传递
2. **Webchat block 广播**：在 chat 事件 payload 中增加 `reasoning` 字段
3. **UI**：前端 chat 组件渲染 `reasoning` 字段（如折叠展示思考过程）

### 文件

- `src/gateway/server-startup-codely-cli.ts` — codely-cli ACP runtime
- `src/auto-reply/reply/acp-projector.ts` — ACP 事件投影器
- `src/gateway/server-methods/chat.ts` — webchat block 广播

---

## 问题 3：Rate limit 导致 "too many failed authentication attempts"

### 现象

浏览器连接 gateway 时报错：`unauthorized: too many failed authentication attempts (retry later)`

### 根因

调试期间切换了 `gateway.auth.mode` 从 `none` 改为 `token`，浏览器 UI 不知道 token 值，反复连接失败。gateway 的内存速率限制器（rate limiter）记录了过多失败次数，随后拒绝所有来自 `127.0.0.1` 和 `::1` 的连接。

### 修复

**重启 gateway** 清除内存中的速率限制状态，同时将 `auth.mode` 切回 `none`。速率限制器状态不持久化，重启即重置。

### 预防

- 避免在 gateway 运行期间将 `auth.mode` 从 `none` 切换为 `token`（浏览器不感知 token 变化会反复失败触发限流）
- 如需 token auth 用于脚本验证，在独立 gateway 实例或重启后配置

---

## 问题 4：codely CLI 版本不匹配（`--continue` 参数不支持）

### 现象

codely-cli runtime 执行时报错：`Unknown argument: continue`

### 根因

系统中存在两个 codely 版本：

- `/usr/local/bin/codely` — v1.0.0-beta.19（旧版，不支持 `--continue`）
- `/home/gyx/.nvm/versions/node/v22.20.0/bin/codely` — v1.0.0-beta.49（新版，支持 `--continue`）

gateway 进程的 PATH 优先找到了旧版。

### 修复

```bash
sudo ln -sf /home/gyx/.nvm/versions/node/v22.20.0/bin/codely /usr/local/bin/codely
```

---

## Gateway WebSocket 握手协议要点

调试过程中总结的关键协议细节（已写入 `scripts/verify-chat-e2e.js` 注释）：

- **帧格式**：`{ type: "req", id, method, params }`（不是 jsonrpc 格式）
- **client 参数**：必须是对象 `{ id, version, platform, mode }`，`id` 必须是已知常量（如 `"openclaw-control-ui"`）
- **role**：只接受 `"operator"` 或 `"node"`
- **connect 响应**：`{ type: "res", ok: true, payload: { type: "hello-ok" } }`
- **chat.send 参数**：`{ message, sessionKey, idempotencyKey }`（参数名是 `message` 不是 `text`）
- **chat 事件**：`{ type: "event", event: "chat", payload: { state: "block"|"final"|"error" } }`
- **origin header**：localhost 连接必须设置
- **auth=none + device identity**：`auth=none` 模式下浏览器可以通过 SubtleCrypto（secure context）创建 device identity 连接；脚本验证需用 token 模式 + `dangerouslyDisableDeviceAuth`

---

## Gateway 配置参考

### 正常运行（浏览器访问）

```json
{
  "gateway": {
    "mode": "local",
    "auth": { "mode": "none" }
  },
  "acp": {
    "enabled": true,
    "backend": "codely-cli",
    "dispatch": { "enabled": true }
  }
}
```

### 脚本验证用（token auth）

```json
{
  "gateway": {
    "mode": "local",
    "auth": { "mode": "token", "token": "test-verify-token" },
    "controlUi": {
      "allowInsecureAuth": true,
      "dangerouslyDisableDeviceAuth": true
    }
  },
  "acp": {
    "enabled": true,
    "backend": "codely-cli",
    "dispatch": { "enabled": true }
  }
}
```

注意：切换 auth 模式后必须重启 gateway，避免浏览器触发 rate limit。

---

## 相关文件索引

| 文件                                                 | 说明                                      |
| ---------------------------------------------------- | ----------------------------------------- |
| `src/gateway/server-startup-codely-cli.ts`           | codely-cli ACP runtime，spawn codely 进程 |
| `src/auto-reply/reply/acp-projector.ts`              | ACP 事件投影器，过滤 thought 流           |
| `src/gateway/server-methods/chat.ts`                 | webchat chat.send 处理和 block 广播       |
| `src/auto-reply/reply/reply-dispatcher.ts`           | 回复调度器                                |
| `src/auto-reply/reply/dispatch-acp.ts`               | ACP 回复分发                              |
| `src/acp/control-plane/manager.core.ts`              | ACP session 管理和 resolveSession         |
| `src/acp/runtime/registry.ts`                        | ACP runtime 后端注册表                    |
| `src/gateway/server/ws-connection/connect-policy.ts` | 连接策略（device identity 检查）          |
| `src/gateway/server/ws-connection/auth-context.ts`   | 认证上下文                                |
| `src/gateway/role-policy.ts`                         | 角色权限策略                              |
| `src/acp/policy.ts`                                  | ACP dispatch 策略                         |
| `~/.openclaw/openclaw.json`                          | gateway 配置文件                          |
