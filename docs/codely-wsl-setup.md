# OpenClaw + Codely WSL 部署指南

从零在一个新的 WSL2 实例中构建并启动 OpenClaw Gateway，对接 Codely control-plane。

## 前置条件

- WSL2（Ubuntu 推荐）
- Node.js >= 22.12.0（推荐用 [nvm](https://github.com/nvm-sh/nvm) 安装）
- pnpm 10.x（`corepack enable && corepack prepare pnpm@10.23.0 --activate`）

## 1. 克隆仓库

```bash
git clone https://github.com/openclaw/openclaw.git
cd openclaw
```

## 2. 安装依赖

```bash
pnpm install
```

## 3. 构建

```bash
pnpm build     # 打包 dist/ + plugin-sdk 类型
pnpm ui:build  # 构建 Control UI（Web 界面）
```

## 4. WSL2 性能优化（重要）

WSL2 通过 9P 协议访问 Windows 磁盘（`/mnt/c`、`/mnt/f` 等），Node.js 大量 I/O 时可能卡死。

**如果仓库在 Windows 磁盘上**（如 `/mnt/f/openclaw`），需要将运行时文件拷贝到 Linux 原生文件系统：

```bash
# 创建运行目录
mkdir -p /tmp/openclaw-run

# 拷贝构建产物
rsync -a /mnt/f/openclaw/dist/ /tmp/openclaw-run/dist/
cp /mnt/f/openclaw/package.json /tmp/openclaw-run/

# 拷贝 workspace templates（agent 初始化必需）
mkdir -p /tmp/openclaw-run/docs/reference
rsync -a /mnt/f/openclaw/docs/reference/templates/ /tmp/openclaw-run/docs/reference/templates/

# 拷贝 node_modules（用 tar 管道，比 rsync/cp 更稳定）
cd /mnt/f/openclaw
tar cf - node_modules | tar xf - -C /tmp/openclaw-run/
```

> 耗时约 10-15 分钟，取决于 9P 性能。

**如果仓库在 Linux 原生路径**（如 `~/openclaw`），则无需拷贝，直接在原目录启动即可。

## 5. 配置 OpenClaw

### 5.1 主配置

编辑 `~/.openclaw/openclaw.json`：

```json
{
  "gateway": {
    "mode": "local",
    "auth": {
      "mode": "none"
    }
  },
  "acp": {
    "enabled": true,
    "backend": "codely-acp-ws",
    "defaultAgent": "main",
    "dispatch": {
      "enabled": true
    }
  },
  "agents": {
    "defaults": {
      "model": "codely-cli/glm-4.7-fp8"
    }
  }
}
```

关键字段：

- `acp.backend`: 设为 `"codely-acp-ws"` 启用远程 Codely ACP 后端
- `agents.defaults.model`: 设为你要使用的 Codely 模型

### 5.2 同步 Codely 受控端点

从 Codely control-plane 拉取端点列表并写入 store 文件：

```bash
CONTROL_PLANE="http://10.86.98.137:4040"

mkdir -p ~/.openclaw/gateway

curl -s "${CONTROL_PLANE}/__codely__/control-plane/registry" | python3 -c "
import json, sys
data = json.load(sys.stdin)
store = {
    'controlPlaneUrl': '${CONTROL_PLANE}',
    'endpoints': []
}
for ep in data.get('endpoints', []):
    store['endpoints'].append({
        'endpointId': ep['id'],
        'baseUrl': ep['baseUrl'].rstrip('/'),
        'label': ep.get('name'),
        'tags': ep.get('tags', []),
    })
with open('$HOME/.openclaw/gateway/acp-endpoints.json', 'w') as f:
    json.dump(store, f, indent=2)
    f.write('\n')
print(f'写入 {len(store[\"endpoints\"])} 个端点')
"
```

也可以在 gateway 运行后通过 WebSocket API 调用 `acp.endpoints.sync` 方法动态同步。

## 6. 一键启动（推荐）

使用 `scripts/start-gateway.sh` 自动完成构建、配置校验、启动和健康检查：

```bash
# 完整流程（首次使用，含构建）
./scripts/start-gateway.sh

# 跳过构建（已构建过），仅启动
SKIP_BUILD=1 SKIP_LINK=1 ./scripts/start-gateway.sh

# 全部跳过（仅重启 + 验证）
SKIP_BUILD=1 SKIP_UI=1 SKIP_LINK=1 ./scripts/start-gateway.sh
```

脚本自动处理：

- 构建 `pnpm build` + `pnpm ui:build`（可跳过）
- 校验 `~/.openclaw/openclaw.json` 配置，自动修复 auth/device-auth 问题
- WSL2 9P 文件系统自动拷贝运行时到 `/tmp/openclaw-run`（含 `docs/reference/templates`）
- 等待端口就绪 + HTTP 200 验证 + WebSocket 握手验证
- 输出 UI 访问地址和停止命令

环境变量：

| 变量           | 默认值     | 说明                            |
| -------------- | ---------- | ------------------------------- |
| `GATEWAY_PORT` | `18789`    | 监听端口                        |
| `GATEWAY_BIND` | `loopback` | 绑定地址（`loopback` 或 `all`） |
| `SKIP_BUILD`   | -          | 设为 `1` 跳过 `pnpm build`      |
| `SKIP_UI`      | -          | 设为 `1` 跳过 `pnpm ui:build`   |
| `SKIP_LINK`    | -          | 设为 `1` 跳过 `npm link`        |

### 对接 Codely control-plane 的一键启动

```bash
CODELY_CONTROL_PLANE=http://10.86.98.137:4040 ./scripts/start-codely-gateway.sh
```

此脚本额外自动同步 Codely control-plane 的端点列表。

## 6.1 手动启动（可选）

```bash
# 如果在 Linux 原生路径
cd ~/openclaw
node dist/entry.js gateway run --bind loopback --port 18789 --force

# 如果从 /tmp/openclaw-run 启动（WSL2 + Windows 磁盘场景）
cd /tmp/openclaw-run
node dist/entry.js gateway run --bind loopback --port 18789 --force
```

后台运行：

```bash
nohup node dist/entry.js gateway run --bind loopback --port 18789 --force > /tmp/openclaw-gateway.log 2>&1 &
```

启动成功后应看到日志：

```
[gateway] codely-acp-ws builtin backend registered (14 endpoint(s))
[gateway] listening on ws://127.0.0.1:18789, ws://[::1]:18789
```

## 7. 验证

```bash
# 检查端口
ss -tlnp | grep 18789

# 检查日志
tail -20 /tmp/openclaw-gateway.log

# HTTP 访问（如果构建了 UI）
curl http://localhost:18789/
```

## 8. 开发模式（可选）

如果需要开发调试 UI：

```bash
cd /mnt/f/openclaw   # 在仓库目录
pnpm ui:dev          # 启动 Vite 开发服务器（自带热更新）
```

## 常见问题

### Gateway 启动卡住无输出

检查是否有残留锁文件或进程：

```bash
# 清理锁文件
rm -f /tmp/openclaw-$(id -u)/gateway.*.lock

# 杀掉残留进程
pkill -9 -f "openclaw"
```

### 9P 文件系统卡死

如果 `ps -o stat,wchan` 显示进程在 `p9_client_rpc`：

```bash
# 必须将文件拷贝到 Linux 原生 FS（见第 4 步）
# 或者重启 WSL2（从 Windows PowerShell）：
wsl --shutdown
```

### Missing workspace template: AGENTS.md

非 main agent 启动时报 `Missing workspace template: AGENTS.md (/tmp/openclaw-run/docs/reference/templates/AGENTS.md)`：

```bash
# 手动修复：拷贝模板目录
mkdir -p /tmp/openclaw-run/docs/reference
rsync -a /mnt/f/openclaw/docs/reference/templates/ /tmp/openclaw-run/docs/reference/templates/
```

使用 `scripts/start-gateway.sh` 一键启动脚本会自动处理此问题。

### ACP_BACKEND_MISSING / ACP_BACKEND_UNAVAILABLE

1. 确认 `~/.openclaw/openclaw.json` 中 `acp.backend` 为 `"codely-acp-ws"`
2. 确认 `~/.openclaw/gateway/acp-endpoints.json` 存在且包含端点
3. 重启 gateway

## 文件结构总结

```
~/.openclaw/
├── openclaw.json                    # 主配置
└── gateway/
    └── acp-endpoints.json           # Codely 端点 store

/tmp/openclaw-run/                   # WSL2 运行目录（可选）
├── dist/                            # 构建产物
├── docs/reference/templates/        # Agent workspace 模板
├── node_modules/                    # 依赖
└── package.json

/tmp/openclaw/                       # 日志目录
└── openclaw-YYYY-MM-DD.log
```
