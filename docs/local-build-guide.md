# 本地构建与更新 openclaw binary

## 一键构建

```bash
./scripts/rebuild-local.sh
```

该脚本执行两步操作：

1. `pnpm build` — 将 `src/` 编译到 `dist/`
2. `npm link` — 将 `dist/` 产物注册为全局 `openclaw` 命令

## 手动执行

```bash
cd /mnt/f/openclaw
pnpm build && npm link
```

## 使用

构建完成后，可直接执行：

```bash
openclaw plugins install ./extensions/feishu
openclaw gateway run
openclaw --version
```

## WSL2 性能提示

WSL2 的 9P 文件系统会导致 Node.js 全局命令启动较慢。如果 `openclaw` 命令响应缓慢，可直接调用入口文件跳过 shim：

```bash
node /mnt/f/openclaw/dist/entry.js plugins install ./extensions/feishu
node /mnt/f/openclaw/dist/entry.js --version
```

## 前置条件

- Node 22+
- pnpm（已通过 `pnpm install` 安装依赖）
