# WSL2 源码部署/启动记录（本仓库）

本文记录一次在 **WSL2 (Ubuntu 20.04)** 下，从 **openclaw 源码仓库**把 Gateway + Control UI 跑起来的最小可复现步骤，以及本地可用的端口/URL。

## 环境前提

- Node.js：22+（本次为 22.20.0）
- 包管理器：pnpm（通过 Corepack 激活仓库要求版本）
- 说明：
  - Ubuntu 20.04 自带的 `cmake` 版本偏老，可能导致 `pnpm install` 失败（如 `node-llama-cpp` 构建要求 CMake >= 3.19）
  - WSL 中如果仓库在 `/mnt/<盘符>/...`，目录权限可能显示为 777，OpenClaw 会把部分 `extensions/*` 识别为 world-writable 并阻止加载（安全策略）

## 依赖准备（一次性）

### 1) 激活 pnpm

```bash
corepack enable
corepack prepare pnpm@10.23.0 --activate
pnpm --version
```

### 2) 安装 CMake / Ninja（避免 sudo）

> 用 Python pip 安装到用户目录：`~/.local/bin`。之后要确保该目录在 PATH 前面。

```bash
python3 -m pip install --user -U cmake ninja
export PATH="$HOME/.local/bin:$PATH"
cmake --version
ninja --version
```

### 3) 安装仓库依赖

```bash
cd /path/to/openclaw
export PATH="$HOME/.local/bin:$PATH"
pnpm install
```

## 启动 Gateway（前台运行）

在仓库根目录执行：

```bash
export PATH="$HOME/.local/bin:$PATH"
OPENCLAW_FORCE_BUILD=1 pnpm openclaw gateway run \
  --port 18789 \
  --allow-unconfigured \
  --verbose \
  --force
```

说明：

- `--allow-unconfigured`：允许在未完成完整配置时启动（开发/临时运行）
- `--force`：若端口被占用，会尝试释放端口
- `OPENCLAW_FORCE_BUILD=1`：强制触发一次 TS 构建（避免 runner 的“dist 是否 stale”判断受环境影响）

## Control UI 登录（带 token）

Gateway 默认开启 token 鉴权。Control UI / WebSocket RPC 没带 token 会出现：
`unauthorized: gateway token missing`

### 方式 A（推荐）：生成 tokenized URL，直接打开即登录

```bash
node ./openclaw.mjs dashboard --no-open
```

输出会包含类似（示例）：

- `http://127.0.0.1:18789/#token=<gateway_token>`

把该 URL 在浏览器打开即可。Control UI 会读取 token 后写入本地设置并清理 URL。

### 方式 B：在 UI 里手动粘贴 token

打开 `http://127.0.0.1:18789/` 后：

- 左侧进入 `Overview`
- 在 `Access` 区域找到 `Gateway Token` 输入框（placeholder 为 `OPENCLAW_GATEWAY_TOKEN`）
- 粘贴 token 后点击 `Connect`

### token 存储位置

token 会写入 WSL 的配置文件（不要提交到 git）：

- `~/.openclaw/openclaw.json` → `gateway.auth.token`

## Health 检查（CLI）

当你显式指定了 `--url` 时，CLI 不会自动从配置补齐凭据；必须显式传 `--token` 或 `--password`。

```bash
node ./openclaw.mjs gateway health \
  --url ws://127.0.0.1:18789 \
  --token "<gateway_token>" \
  --json
```

## 可用 endpoints（本机 loopback）

> 下列均为默认端口/默认绑定（loopback）。

- **Control UI (HTTP)**：`http://127.0.0.1:18789/`
- **Gateway WebSocket (RPC)**：`ws://127.0.0.1:18789`
- **Canvas host (HTTP)**：`http://127.0.0.1:18789/__openclaw__/canvas/`
- **Browser control (HTTP)**：`http://127.0.0.1:18791/`
  - 需要 token（启动日志会显示 `auth=token`）

## 常见问题

### `pnpm install` 报 CMake 版本太低

- 现象：`node-llama-cpp` 或其它原生依赖构建时报 `CMake 3.19 or higher is required`
- 解决：按上文用 pip 安装 `cmake` 并把 `~/.local/bin` 放到 PATH 前面

### `pnpm install` 报 Ninja 找不到（depot_tools shim）

- 现象：报错提示找不到 Ninja，且你的 PATH 里可能有 `/home/<user>/depot_tools/ninja`
- 解决：按上文用 pip 安装 `ninja`（提供真实 `ninja` 可执行文件）

### `extensions/*` 被标记为 world-writable 而被阻止加载

- 现象：启动日志出现大量 `blocked plugin candidate: world-writable path ... mode=777`
- 原因：仓库位于 `/mnt/<盘符>/...` 时常见
- 解决：把仓库 clone 到 WSL 的 Linux 文件系统（例如 `~/openclaw`）再运行
