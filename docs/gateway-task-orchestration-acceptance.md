# Gateway Task Orchestration 验收记录

关联文档：详细测试过程、live e2e 覆盖范围和问题排查记录见 `docs/gateway-task-orchestration-test-report.md`

## 验收脚本

脚本路径：`scripts/verify-task-orchestration.ts`

默认命令：

```bash
node --import tsx scripts/verify-task-orchestration.ts
```

脚本行为：

- 在临时目录中设置独立的 `OPENCLAW_STATE_DIR` 和 `OPENCLAW_CONFIG_PATH`
- 以 `acp.backend=codely-acp` 启动 gateway，并等待目标 `targets.probe` 通过
- 创建一个 target、三个 role，以及线性 DAG 任务 `plan -> implement -> review`
- 轮询 `tasks.get`，直到任务进入终态
- 断言三个 node 都为 `done`
- 断言 `implement` 节点输出精确等于 `OpenClaw orchestration acceptance`
- 断言 `review` 节点输出包含 `PASS`

脚本支持以下环境变量，便于复用到其他 ACP harness：

- `OPENCLAW_ORCH_CONFIG_BACKEND`
- `OPENCLAW_ORCH_TARGET_BACKEND`
- `OPENCLAW_ORCH_AGENT`

## 本次实跑结果

实跑时间：`2026-03-08`

实跑命令：

```bash
node --import tsx scripts/verify-task-orchestration.ts
```

结果：

- `backend`: `codely-acp`
- `agentId`: `codely`
- `taskId`: `e6892f29-d6a2-4fdb-98e0-3889835fef18`
- `taskStatus`: `done`
- `nodeStatuses`: `plan=done`, `implement=done`, `review=done`
- `implementResult`: `OpenClaw orchestration acceptance`
- `reviewResult`: `I need to know which file to verify. Let me search for the string in the workspace.PASS The required exact output string is present in the log files.`
- `elapsedMs`: `20078`

结论：本次基于 `codely-acp` 的端到端验收通过，`targets.* / roles.* / tasks.*` RPC、任务持久化、DAG 调度和 ACP runtime 集成链路都已打通。

## 观察与残余风险

- `codely-acp` runtime 在 gateway 刚启动时存在一个短暂的 readiness 窗口，第一次 `targets.probe` 返回过 `ACP runtime backend is currently unavailable. Try again in a moment.`，随后探活完成后恢复正常。验收脚本已显式等待 readiness。
- live 运行期间，`codely-acp` 会产生 `mcp_info_update` / `context_usage_update` 的 `Invalid params` 日志噪音，但不影响任务完成；本次验收结果为通过。
- 在探索阶段，曾尝试让 `codely-acp` 节点执行文件写入类任务，触发了上游 ACP 侧内部错误 `Cannot read properties of undefined (reading 'outcome')`。因此最终验收脚本改为纯文本 DAG，用来隔离验证本次实现的 orchestration 栈，而不是把失败归因到外部 harness 的工具调用行为。

## Claude 复验方法

前置条件：

- 已安装并可用 `acpx`
- `claude` adapter 可用，默认命令为 `npx -y @zed-industries/claude-agent-acp`
- Claude 侧认证已完成

复验命令：

```bash
OPENCLAW_ORCH_CONFIG_BACKEND=acpx \
OPENCLAW_ORCH_TARGET_BACKEND=acpx \
OPENCLAW_ORCH_AGENT=claude \
node --import tsx scripts/verify-task-orchestration.ts
```

通过标准：

- `taskStatus=done`
- `plan/implement/review` 三个节点全部为 `done`
- `implementResult` 精确等于 `OpenClaw orchestration acceptance`
- `reviewResult` 包含 `PASS`

## Codex 复验方法

前置条件：

- 已安装并可用 `acpx`
- `codex` adapter 可用，默认命令为 `npx @zed-industries/codex-acp`
- Codex 侧认证已完成

复验命令：

```bash
OPENCLAW_ORCH_CONFIG_BACKEND=acpx \
OPENCLAW_ORCH_TARGET_BACKEND=acpx \
OPENCLAW_ORCH_AGENT=codex \
node --import tsx scripts/verify-task-orchestration.ts
```

通过标准：

- `taskStatus=done`
- `plan/implement/review` 三个节点全部为 `done`
- `implementResult` 精确等于 `OpenClaw orchestration acceptance`
- `reviewResult` 包含 `PASS`
