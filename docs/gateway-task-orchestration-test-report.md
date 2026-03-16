# Gateway Task Orchestration 测试报告

更新时间：`2026-03-08`

关联文档：单后端验收结论与验收脚本说明见 `docs/gateway-task-orchestration-acceptance.md`

## 结论

本次围绕 Gateway Task Orchestration 做了两类真实验证：

- 真实 `codely-acp` 单后端验收
- 真实 `codely-cli + codely-acp + codely-acp-ws` 三后端混合 live e2e

结果：

- 所有本次新增/修改的相关单测通过
- 新增的三后端真实 live e2e 通过
- Gateway 已能在同一个实例中用 `backendId` 显式调度 3 类 codely engine
- `targets.* / roles.* / tasks.*` RPC、调度、事件广播、终态验收通知均已实际跑通

## 本次实际测试范围

### 1. 单后端真实验收

脚本：`scripts/verify-task-orchestration.ts`

覆盖内容：

- 临时状态目录启动 gateway
- 创建 `codely-acp` target
- 创建 role
- 创建 DAG 任务
- 调用 `tasks.run`
- 轮询 `tasks.get`
- 验证任务最终 `done`
- 验证节点结果符合预期

已有结果文档：`docs/gateway-task-orchestration-acceptance.md`

### 2. 三后端真实 live e2e

测试文件：`src/gateway/task-orchestration.codely.live.test.ts`

覆盖内容：

- 真实启动 gateway
- 真实连接两个 WS 客户端
  - 一个调用 RPC
  - 一个订阅 `tasks.updated` / `tasks.node.updated`
- 注册 3 个真实 target
  - `codely-cli`
  - `codely-acp`
  - `codely-acp-ws`
- 创建 3 个 role
- 创建线性 DAG：
  - `cli-node -> acp-node -> acp-ws-node`
- 调用 `tasks.run`
- 动态检测任务状态变化
- 动态检测每个 node 的 `running -> done`
- 验证最终 `tasks.updated` 终态通知
- 验证最终 task snapshot 和 node result

`codely-acp-ws` 这支本次默认走的是“本地真实 `codely serve web-ui` endpoint”，不是 mock，也不是 fake server。

## 实际执行命令与结果

### 1. 三后端混合 live e2e

命令：

```bash
OPENCLAW_LIVE_TEST=1 npm exec pnpm -- vitest run --config vitest.live.config.ts src/gateway/task-orchestration.codely.live.test.ts
```

结果：

- `Test Files`: `1 passed`
- `Tests`: `1 passed`
- `Duration`: `99.84s`

验证通过的事实：

- Gateway 中 3 个 codely target 都成功创建
- `tasks.run` 成功触发
- 订阅端收到了 `tasks.updated`
- 订阅端收到了 `tasks.node.updated`
- 3 个节点都经历了真实执行
- 最终 task 进入 `done`

### 2. builtin backend 回归测试

命令：

```bash
npm exec pnpm -- vitest run --config vitest.gateway.config.ts src/gateway/server-startup-codely-cli.test.ts src/gateway/server-startup-codely-acp-ws.test.ts
```

结果：

- `Test Files`: `2 passed`
- `Tests`: `21 passed`

覆盖点：

- `codely-cli` backend 注册
- `codely-acp-ws` backend 注册
- 运行期 session/turn 行为
- “默认 backend 不是自己时也能注册”的新行为

### 3. codely control-plane 回归测试

命令：

```bash
npm exec pnpm -- vitest run --config vitest.extensions.config.ts extensions/codely-acp/src/control-plane-service.test.ts
```

结果：

- `Test Files`: `1 passed`
- `Tests`: `2 passed`

覆盖点：

- endpoint store 初始化
- `codely-acp-ws` runtime 注册
- `codely-acp` 默认后端下仍保留 `codely-acp-ws` 显式路由能力

## 实际测到了什么

### 已真实验证

- target 注册：
  - `targets.create`
  - `targets.list`
  - `targets.probe`
- role 注册：
  - `roles.create`
- task 编排：
  - `tasks.create`
  - `tasks.run`
  - `tasks.get`
- 事件广播：
  - `tasks.updated`
  - `tasks.node.updated`
- 3 类 codely backend 真正被调度执行：
  - `codely-cli`
  - `codely-acp`
  - `codely-acp-ws`
- DAG 节点顺序执行与最终验收通知

### 本次未真实验证

- 远端 `codely-acp-ws` control-plane (`http://10.86.98.137:4040/`) 的在线 endpoint 执行

原因：

- 主机 `10.86.98.137` 可 `ping` 通
- 但 `10.86.98.137:4040` 当前 `connection refused`
- 因此无法把该地址作为活的 control-plane 纳入本次实跑

已做的兼容准备：

- `src/gateway/task-orchestration.codely.live.test.ts` 已支持通过环境变量切换到远端 control-plane：
  - `OPENCLAW_LIVE_CODELY_CONTROL_PLANE_URL`
  - `OPENCLAW_LIVE_CODELY_ACP_WS_ENDPOINT_ID`

当 `4040` 服务恢复后，可以直接复跑同一条 live test。

## 本次发现并修复的问题

### 1. 三种 codely backend 不能在同一个 gateway 里共存

问题：

- `codely-cli` 和 `codely-acp-ws` 以前只有在 `cfg.acp.backend` 等于自己时才注册
- 这会导致 task target 虽然可以写 `backendId`，但同一个 gateway 实际上没有同时挂上 3 个 backend

修复：

- 修改 `src/gateway/server-startup-codely-cli.ts`
- 修改 `src/gateway/server-startup-codely-acp-ws.ts`
- 改为“只要 ACP 启用，就注册 backend；实际调度时由 target 的 `backendId` 决定”

效果：

- `codely-cli`
- `codely-acp`
- `codely-acp-ws`

现在可以在同一个 DAG 中分别作为 3 个 target 被真实调度。

### 2. `codely-acp-ws` 在 `codely-acp` 默认模式下缺少显式路由能力

问题：

- control-plane service 之前在 `backend=codely-acp` 时不注册 `codely-acp-ws`
- 这会让同一 gateway 中的 `codely-acp-ws` target 无法工作

修复：

- 调整 `extensions/codely-acp/src/control-plane-service.test.ts` 的预期
- 配合 builtin backend 注册策略，保留 endpoint store 和 ws runtime 的可用性

### 3. `codely-acp` live 噪音日志

现象：

- live 执行期间仍会出现 `mcp_info_update` / `context_usage_update` 的 `Invalid params` 日志

影响：

- 不影响本次 task orchestration 的真实执行和最终结果

状态：

- 记录为已知噪音，未阻塞当前交付

## 本次新增/变更的测试资产

- `src/gateway/task-orchestration.codely.live.test.ts`
- `src/gateway/server-startup-codely-cli.test.ts`
- `src/gateway/server-startup-codely-acp-ws.test.ts`
- `extensions/codely-acp/src/control-plane-service.test.ts`

## 复跑方式

### 默认：本地真实三后端

```bash
OPENCLAW_LIVE_TEST=1 npm exec pnpm -- vitest run --config vitest.live.config.ts src/gateway/task-orchestration.codely.live.test.ts
```

### 远端 control-plane 版本

当前提是远端 `4040` 可连，且已知可用 endpointId：

```bash
OPENCLAW_LIVE_TEST=1 \
OPENCLAW_LIVE_CODELY_CONTROL_PLANE_URL=http://10.86.98.137:4040 \
OPENCLAW_LIVE_CODELY_ACP_WS_ENDPOINT_ID=<endpoint-id> \
npm exec pnpm -- vitest run --config vitest.live.config.ts src/gateway/task-orchestration.codely.live.test.ts
```

## 总结

本次不是只做了“脚本验收”，而是已经完成了一个真实 live e2e：

- 真实 gateway
- 真实 codely backend
- 真实三类 engine
- 真实事件订阅
- 真实 DAG 调度
- 真实终态验收

当前唯一未实际跑通的是你提供的远端 `10.86.98.137:4040` control-plane，因为该端口在测试时拒绝连接；一旦服务恢复，可直接用同一条测试切过去复验。
