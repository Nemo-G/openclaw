# Codely ACP Extension — 分析与执行计划

## 背景

用户使用自研 codely CLI（类似 Gemini CLI）作为 AI agent。当前已有两条集成路径：

1. **Model Provider（已做）**：通过 LiteLLM 端点 `https://codely-litellm.tuanjie.cn/v1`，pi-ai 直接调用 API，上下文由 OpenClaw 自行管理。
2. **CLI Backend（已做，有缺陷）**：stdin 模式调用 `codely --output-format stream-json --yolo`，每次**新进程**，无上下文持久化。

### CLI Backend 当前的两个已知问题

| #   | 问题                        | 根因                                                                                          |
| --- | --------------------------- | --------------------------------------------------------------------------------------------- |
| 1   | UI 输出碎片化（每个词一行） | `texts.join("\n")` 把 streaming delta chunks 用换行拼接，而 codely 每个 delta 只有 1~3 个字符 |
| 2   | 跨轮次无上下文              | `-p`/stdin 模式每次 spawn 新进程，codely 不记得历史                                           |

---

## 修复一：UI delta 拼接（立即可做）

### 问题定位

`src/agents/cli-runner/helpers.ts` → `parseCliJsonl`：

```typescript
// 现在的做法：所有 text 块用 "\n" 拼接
const text = texts.join("\n").trim();
```

codely 的 stream-json 格式：每个 delta 消息是一个字符到几个字符的小块：

```json
{"type":"message","role":"assistant","content":"Hi","delta":true}
{"type":"message","role":"assistant","content":"!","delta":true}
```

结果：`"Hi\n!"` → UI 显示成两行。

### 修复方案

在 `parseCliJsonl` 里把 codely 的 delta chunks 单独累积，用 `""` 拼接（不用 `"\n"`）：

```typescript
let codelyDeltaBuffer = "";

// 在 for...of lines 循环中：
if (lineType === "message" && lineRole === "assistant" && content !== "") {
  codelyDeltaBuffer += content; // 字符串拼接，不加换行
}

// 循环结束后：
if (codelyDeltaBuffer) {
  texts.push(codelyDeltaBuffer); // 作为一整个 text 块加入
}
```

已有的 `item.text` 路径（codex 格式）不受影响。

---

## 修复二：codely-acp 扩展（上下文持久化）

### 核心思路

codely 的 `--experimental-acp` 模式把自身作为一个 **ACP Server** 运行，通过 stdin/stdout 使用 `@agentclientprotocol/sdk` 的 NDJSON 协议通信。

OpenClaw 已有 `src/acp/client.ts` 里的 `createAcpClient`，它会 spawn 一个 ACP server 进程并用 `ClientSideConnection` 与之通信。

**关键发现**：`createAcpClient` 默认 spawn 的是 `openclaw acp`（OpenClaw 自身的 ACP server）。只需把 spawn 命令换成 `codely --experimental-acp --yolo`，就能接入 codely。

### 协议交互流程

```
OpenClaw (AcpRuntime)          codely --experimental-acp --yolo
       |                                      |
       |  spawn (stdio: pipe/pipe/inherit)    |
       |------------------------------------->|
       |                                      |
       |  ClientSideConnection.initialize()   |
       |  {protocolVersion, clientCapabilities, clientInfo}  --|NDJSON|-->
       |                                      |
       |  ClientSideConnection.newSession({cwd})              --|NDJSON|-->
       |                              <-- sessionId -----------|
       |                                      |
       | [每轮 runTurn]                        |
       |  client.prompt({sessionId, prompt})  --|NDJSON|-->
       |  sessionUpdate callback(chunk)  <----|  (streaming)
       |  yield text_delta events             |
       |  prompt() resolves                   |
       |  yield done                          |
       |                                      |
       | [close]                              |
       |  child.kill()                        |
```

### AcpRuntime 接口映射

| `AcpRuntime` 方法      | codely 对应行为                                                                                                     |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `ensureSession(input)` | spawn `codely --experimental-acp --yolo [--model <m>]`，调用 `initialize()` + `newSession({cwd})`，存入 session map |
| `runTurn(input)`       | 用 event queue 桥接 `sessionUpdate` callback → AsyncIterable，调用 `client.prompt()`                                |
| `cancel(input)`        | abort signal → 终止当前 prompt（kill child）                                                                        |
| `close(input)`         | `child.kill()`，从 session map 移除                                                                                 |

### AsyncIterable 桥接（runTurn 关键设计）

`ClientSideConnection.prompt()` 是 Promise-based，streaming 通过 `sessionUpdate` callback 推送。需要桥接到 `AsyncGenerator`：

```typescript
async *runTurn(input): AsyncIterable<AcpRuntimeEvent> {
  const session = this.sessions.get(input.handle.sessionKey);

  // 1. 用队列 + deferred 桥接 callback → async iterator
  const queue: AcpRuntimeEvent[] = [];
  let resolve: (() => void) | null = null;

  const push = (event: AcpRuntimeEvent) => {
    queue.push(event);
    resolve?.();
    resolve = null;
  };

  // 2. 临时覆盖 sessionUpdate handler（推送流式事件）
  session.onUpdate = (notification) => {
    const update = notification.update;
    if ("sessionUpdate" in update) {
      if (update.sessionUpdate === "agent_message_chunk" && update.content?.type === "text") {
        push({ type: "text_delta", text: update.content.text, stream: "output" });
      } else if (update.sessionUpdate === "tool_call") {
        push({ type: "tool_call", text: update.title ?? "tool" });
      }
    }
  };

  // 3. 并发调用 prompt（不 await，并行消费队列）
  const promptDone = session.client.prompt({
    sessionId: session.sessionId,
    prompt: [{ type: "text", text: input.text }],
  }).then(r => { push({ type: "done", stopReason: r.stopReason }); })
    .catch(err => { push({ type: "error", message: String(err) }); });

  // 4. yield 队列中的事件，直到 done/error
  while (true) {
    if (queue.length > 0) {
      const event = queue.shift()!;
      yield event;
      if (event.type === "done" || event.type === "error") break;
    } else {
      await new Promise<void>(r => { resolve = r; });
    }
  }
  await promptDone;
}
```

---

## 文件结构

```
extensions/codely-acp/
  package.json              # name: @openclaw/codely-acp, dep: @agentclientprotocol/sdk
  openclaw.plugin.json      # id: codely-acp, configSchema
  index.ts                  # 注册 plugin service
  src/
    config.ts               # 解析 plugin config（command, cwd, model, yolo）
    runtime.ts              # CodelyAcpRuntime implements AcpRuntime
    service.ts              # OpenClawPluginService (start/stop lifecycle)
```

---

## 配置方式（完成后）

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
      "model": "codely-cli/glm-4.7-fp8"
    }
  }
}
```

插件配置（Control UI 或 json）：

```json
{
  "plugins": {
    "codely-acp": {
      "cwd": "/home/gyx",
      "model": "glm-4.7-fp8"
    }
  }
}
```

---

## 执行顺序

1. **[Fix-1]** `src/agents/cli-runner/helpers.ts` — 修复 delta 拼接，UI 立即好看
2. **[Ext-1]** `extensions/codely-acp/package.json` + `openclaw.plugin.json`
3. **[Ext-2]** `extensions/codely-acp/src/config.ts`
4. **[Ext-3]** `extensions/codely-acp/src/runtime.ts` — CodelyAcpRuntime 核心
5. **[Ext-4]** `extensions/codely-acp/src/service.ts` + `index.ts`
6. **[Ext-5]** 在 `pnpm-workspace.yaml` 注册扩展包
7. **[Deploy]** `pnpm install` + rebuild + restart gateway
8. **[Verify]** 测试多轮会话上下文保持

---

## 风险与备注

- codely 的 `--experimental-acp` 是否完整实现了 ACP SDK 0.14.1 协议待验证（协议不兼容时会报初始化错误，可捕获并 fallback 到 stdin 模式）
- `sessionUpdate` callback 覆盖方式需要注意并发安全（同一 session 不能同时跑两个 turn）
- `sessionMode: "none"` 的 CLI backend 保留作为 fallback
- 扩展目录在 `/mnt/f/` 下权限是 777，需要确认 world-writable 检查不会阻止加载（或把扩展放到 `~/` 下）
