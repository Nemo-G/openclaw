# Codely ACP / Control Plane 集成重构分析与最小侵入计划

> 目标：在**不削弱任何现有能力**（gateway + UI + scripts + endpoints 同步/CRUD + codely-acp / codely-acp-ws / codely-cli runtime 仍可用）的前提下，把当前“硬编码进 core 启动流程”的部分迁移为 **extension/plugin 可插拔模块**；允许测试随结构调整而变化。

更新时间：2026-03-07

---

## 1. 现状（当前实现的结构与侵入点）

### 1.1 已实现能力（必须保留）

- Gateway：
  - ACP endpoints store（落盘 + list/get/delete + sync from control plane）
  - Gateway methods：`acp.endpoints.*`
  - 协议 schema：`src/gateway/protocol/schema/acp-endpoints.ts`
  - codely-acp runtime backend（含内置启动逻辑）
  - codely-acp-ws runtime backend（连接远端 endpoint）
  - codely-cli backend（本地 codely CLI）
- Control UI：
  - Endpoints Tab（配置 control-plane URL、sync、列出/删除 endpoints）
  - Chat 多 agent bar / multi-view
- Scripts/Docs：
  - 启动/校验脚本、WSL/no-egress/编排文档等

### 1.2 主要侵入点（影响后续兼容其它能力）

1. **Gateway core 启动流程硬编码初始化 endpoints store 并注入 handlers**

- 现状：`src/gateway/server.impl.ts` 内直接 new `AcpEndpointStore` 并挂载 `createAcpEndpointHandlers()` 到 `extraHandlers`。
- 风险：未来任何“可选能力”都要改 core 启动流程，扩展性差。

2. **"built-in backend" 与 extension/plugin 并存，存在双真源**

- 现状：既有 `extensions/codely-acp/`，又有 `src/gateway/server-startup-codely-acp*.ts` 的内置注册。
- 风险：配置语义/生命周期容易分裂；后续替换实现时不可避免重复注册、状态不一致。

3. **UI 导航 tab 静态化**

- 现状：`ui/src/ui/navigation.ts` 中硬编码 tabs。
- 风险：UI 想做到“按 capability 插拔显示”需要额外机制。

### 1.3 Repo 已有的“可插拔”标准机制（应尽量复用）

OpenClaw 已有成熟的 plugin/extension 机制：

- 插件注册 Gateway methods：`api.registerGatewayMethod(method, handler)`
- 插件注册 service lifecycle：`api.registerService({ id, start, stop })`
- Gateway startup 合并插件 handlers：`src/gateway/server-plugins.ts` / `src/plugins/registry.ts`

结论：**acp.endpoints.\* 与 endpoints store 这类能力应当下沉到 plugin**，core 仅保留必要抽象（types/registry）。

---

## 2. 重构目标架构（最小侵入、可插拔）

### 2.1 目标原则

- **能力不打折**：所有现有 RPC、UI 功能、脚本可用性与行为保持一致。
- **最小 core 侵入**：
  - core 不直接初始化 endpoints store
  - core 不为某个 feature 特判注入 handlers
- **单一权威路径**：同一能力尽量只保留一种装配方式（plugin 优先）。
- **测试允许迁移**：测试可以从 `src/` 迁到 `extensions/`，或调整 vitest config，但覆盖面不降低。

### 2.2 目标模块边界

**迁移到 plugin（extensions/codely-acp 或新 extension）**：

- `AcpEndpointStore` 初始化/落盘路径
- `acp.endpoints.*` 的 gateway methods（list/get/delete/sync 等）
- control-plane URL 的配置与读取
- 可选：与 endpoints store 强相关的 schema 注册（如果 schema 目前必须在 core，至少把 handler 与 store 下沉）

**留在 core（通用能力）**：

- ACP runtime 通用接口与 registry：`src/acp/runtime/*`
- Gateway plugin handler 合并机制（已有）
- （如必须）协议 schema 的统一注册入口

**built-in 仅作为兜底（可选）**：

- 仅在“插件不可加载（如 WSL2/NTFS 安全限制）”或显式配置时启用
- built-in 只负责“装配/注册 runtime backend”，不直接承载 endpoints store/sync 业务

---

## 3. 分阶段重构计划（按最小风险排序）

> 说明：每阶段完成后都应保持功能可用，并能通过对应测试集。

### Phase 0：基线与验收定义（不改代码/轻改）

**验收标准（必须全部满足）**

- Gateway RPC：`acp.endpoints.list/get/delete/sync` 仍可调用
- endpoints 落盘文件仍在预期位置（或提供自动迁移）
- UI endpoints tab 正常：能 sync、能列出、能删除
- chat 多 agent bar / multi-view 行为不变
- 三种 backend 路径仍可用：
  - 本地 `codely-cli`
  - 内置 `codely-acp`（若保留）
  - `codely-acp-ws`（远端 endpoint）

**动作**

- 补一份“端到端最小回归 checklist”（脚本或文档即可）

### Phase 1：把 `acp.endpoints.*` gateway methods 下沉到 plugin（最大收益、最小侵入）

**目标**

- core 不再直接创建 `AcpEndpointStore` 并注入 handlers
- handlers 通过 `api.registerGatewayMethod()` 注册

**建议实现**

- 在 `extensions/codely-acp/index.ts`（或新增 `extensions/acp-endpoints`）中：
  - `register(api)`：
    - `api.registerService({ id: "acp-endpoints", start(ctx){...} })`
    - 在 service start 内：
      - 初始化 store（使用 `ctx.stateDir` 或配置目录下的专用路径）
      - 注册 gateway methods（或在 register 阶段注册，但把 store 引用封装在 service 内）

**core 变更点（应尽量小）**

- `src/gateway/server.impl.ts`：删除 endpoints store 初始化与 `createAcpEndpointHandlers` 注入（保持 plugin handlers 自动合并即可）

**落盘路径策略（重要）**

- 现状 store 位置：`<configDir>/gateway/acp-endpoints.json`（从 `CONFIG_PATH` 推导）
- plugin 建议使用：
  1. 继续沿用该位置（保证无迁移成本）
  2. 或迁到 plugin stateDir，但必须实现一次性迁移 + 向后兼容读取旧路径

### Phase 2：统一 backend 装配路径（消除双真源）

**目标**

- `codely-acp` / `codely-acp-ws` / `codely-cli` runtime backend 的注册尽量通过 plugin 完成

**建议方案**

- plugin 负责 register runtime backends（通过现有 ACP registry API / 或新增 plugin API 包装）
- core 中的 `server-startup-codely-*.ts`：
  - 要么完全删除（理想）
  - 要么改为“仅兜底”：
    - 插件加载失败或显式 `cfg.acp.forceBuiltinBackend === true` 才注册
    - 兜底模块只做 spawn/连接，不包含 endpoints store/handlers

### Phase 3（可选）：UI 按 capability 动态显示 Endpoints Tab

**目标**

- 未启用相关 plugin 时，不展示 endpoints tab 或显示“需要启用插件”的提示

**最小侵入版本**

- UI 保留 endpoints view/controller
- controller 调用 `acp.endpoints.list` 若 method 不存在，展示 callout（无需 core 增加 capability 系统）

**更完整版本（工作量更大）**

- Gateway 广播 capability
- UI navigation 依据 capability 构建 tabs

---

## 4. 测试迁移与调整计划（允许变动但覆盖不降）

### 4.1 建议的测试分层

- **core 单测（保留）**
  - ACP runtime 通用 registry/types
  - WsJsonRpcClient 等基础组件

- **plugin 单测（新增/迁移）**
  - `acp.endpoints.*` methods：
    - store CRUD
    - sync 合并策略
    - 错误处理
  - plugin service lifecycle：start/stop、落盘路径

- **UI 单测（保留/调整）**
  - endpoints controller 状态机
  - navigation/tab 相关（若有 capability 逻辑则补测）

### 4.2 需要调整的 vitest 配置

- 若把 tests 从 `src/` 移到 `extensions/`：
  - 更新 `vitest.*.config.ts` 的 include/exclude 或增加 extension 测试 config
  - 保持 `pnpm test:fast` / `pnpm test` 仍能覆盖关键路径

### 4.3 验收用例（建议固化为脚本）

- 启动 gateway + UI：
  - UI endpoints sync 成功
  - endpoints list 正常
  - 删除 endpoint 生效
- chat：
  - 多 agent bar 展示
  - multi-view 不影响原 chat 逻辑

---

## 5. 风险点与对策

1. **WSL/NTFS 插件加载受限**

- 对策：保留 built-in 兜底，但只作为 fallback；feature 业务仍在 plugin

2. **落盘路径变更导致用户丢 endpoints**

- 对策：优先沿用旧路径；如迁移必须实现自动迁移 + 兼容读取

3. **UI 与后端 method 缺失时的用户体验**

- 对策：UI 端对 “method not found” 做显式提示 + 指引启用插件

---

## 6. 交付物清单（完成重构后应当具备）

- 一个可启用/禁用的 extension：负责 endpoints store + `acp.endpoints.*` gateway methods +（可选）backend 注册
- core 中不再存在该 feature 的启动期硬编码注入
- tests：核心组件测试保留；feature 测试迁移到 extension（或按新结构重建）
- 文档：更新插件启用方式、配置项、WSL 兜底策略

---

## 7. 下一步（落地顺序建议）

1. Phase 1（handlers + store 下沉到 plugin）
2. 跑 `pnpm lint` + `pnpm test:fast`（必要时补一个 e2e 脚本回归）
3. Phase 2（backend 装配统一/兜底策略）
4. 可选 Phase 3（UI capability/缺失提示）
