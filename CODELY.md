# CODELY.md — OpenClaw repo context

## Project overview

**OpenClaw** is a **personal AI assistant** you run on your own devices. The core is a **local-first Gateway (control plane)** that connects to many chat/messaging surfaces (WhatsApp/Telegram/Slack/Discord/etc.), plus companion apps/nodes (macOS/iOS/Android) and a web Control UI.

Key surfaces:

- **CLI**: `openclaw …` (entry: `openclaw.mjs`)
- **Gateway**: WebSocket control plane (default port **18789**) used by CLI/UI/apps
- **Control UI**: served by the Gateway; developed in `ui/`
- **Extensions / plugins / skills**: additional capabilities under `extensions/` and `skills/`

Primary runtime: **Node.js >= 22.12** (ESM).

## Tech stack

- **TypeScript** monorepo (ESM, `moduleResolution: NodeNext`, `strict: true`)
- Package manager: **pnpm** (workspace)
- Unit/e2e/live testing: **Vitest** (multiple config files in repo root)
- Lint/format:
  - **oxlint** (type-aware)
  - **oxfmt** (formatting)
- Docker support (dev/prod images + `docker-compose.yml`)
- Some Python tooling for `skills/` tests/linting (`pytest`, `ruff` via `pyproject.toml`)

## Repository layout (high level)

Common top-level directories:

- `src/` — core Gateway/CLI implementation (TypeScript)
- `ui/` — Control UI package (Lit-based)
- `extensions/` — feature/channel/tool extensions (TypeScript)
- `packages/` — shared internal packages (workspace packages)
- `apps/` — native apps/nodes (Android/iOS/macOS)
- `scripts/` — build/dev/test utilities (Node + shell)
- `skills/` — skills and skill-related Python tests
- `docs/` — documentation
- `assets/`, `vendor/`, `patches/` — supporting content

Workspace definition: `pnpm-workspace.yaml` includes `.` (root), `ui`, `packages/*`, `extensions/*`.

## How to build & run (from source)

OpenClaw is designed to be built with **pnpm**.

### Install deps

```bash
pnpm install
```

### Build

Build pipeline is orchestrated by scripts in `package.json`:

```bash
pnpm build
```

UI build (also run during `prepack` and Docker builds):

```bash
pnpm ui:build
```

### One-click gateway startup (recommended for WSL2)

```bash
# Full build + config fix + start + health checks
./scripts/start-gateway.sh

# Skip build (already built), just restart
SKIP_BUILD=1 SKIP_LINK=1 ./scripts/start-gateway.sh

# Skip everything, just restart + verify
SKIP_BUILD=1 SKIP_UI=1 SKIP_LINK=1 ./scripts/start-gateway.sh
```

The script automatically handles:

- `pnpm build` + `pnpm ui:build` (prevents "Control UI assets not found")
- Config validation: auto-patches `auth.mode`, `rateLimit`, `dangerouslyDisableDeviceAuth`, `allowInsecureAuth`
- WSL2 9P workaround: copies `dist/`, `node_modules/`, and `docs/reference/templates/` to `/tmp/openclaw-run`
- Port readiness, HTTP 200, and WebSocket handshake verification

For Codely control-plane integration:

```bash
CODELY_CONTROL_PLANE=http://10.86.98.137:4040 ./scripts/start-codely-gateway.sh
```

Env vars: `GATEWAY_PORT` (default 18789), `GATEWAY_BIND` (default loopback), `SKIP_BUILD`, `SKIP_UI`, `SKIP_LINK`.

### Development loop

Gateway dev/watch loop (auto-reload on TS changes):

```bash
pnpm gateway:watch
```

Alternative dev entrypoints:

```bash
pnpm dev
pnpm start
```

### Run CLI against source

Repo scripts provide a `pnpm openclaw …` entry that runs via `tsx` (TypeScript directly):

```bash
pnpm openclaw onboard --install-daemon
pnpm openclaw gateway --port 18789 --verbose
pnpm openclaw agent --message "Ship checklist" --thinking high
```

## Testing

Tests are driven by `vitest` and a custom parallel runner:

Common commands:

```bash
pnpm test
pnpm test:fast        # vitest unit config
pnpm test:coverage    # unit + coverage
pnpm test:e2e         # e2e config
pnpm test:live        # live/integration style tests (requires env)
```

Notes:

- There are multiple Vitest config files in the repo root (unit/e2e/live/extensions/gateway). Use the script that matches the test class you’re touching.
- The `vitest.unit.config.ts` includes `src/**/*.test.ts` (excluding gateway) and excludes `src/gateway/**` and `extensions/**`.

## Linting / formatting / quality gates

Use the project’s own scripts (they encode repo policy and temporary safety checks).

```bash
pnpm format           # oxfmt --write
pnpm format:check     # oxfmt --check

pnpm lint             # oxlint --type-aware

pnpm check            # format:check + tsgo + lint + custom policy checks
pnpm check:docs       # doc formatting + markdownlint + link audit
```

## Docker workflow

The repo ships a production-oriented `Dockerfile` and a `docker-compose.yml` with two services:

- `openclaw-gateway`: runs the gateway
- `openclaw-cli`: interactive CLI container

`docker-compose.yml` expects environment variables for mounting your local config/workspace:

- `OPENCLAW_CONFIG_DIR` → mounted at `/home/node/.openclaw`
- `OPENCLAW_WORKSPACE_DIR` → mounted at `/home/node/.openclaw/workspace`
- `OPENCLAW_GATEWAY_TOKEN` → auth token for gateway
- `OPENCLAW_GATEWAY_PORT` (default 18789), `OPENCLAW_BRIDGE_PORT` (default 18790)

The `Dockerfile`:

- builds on `node:22-bookworm`
- enables `corepack`
- installs dependencies with `pnpm install --frozen-lockfile`
- runs `pnpm build` and `pnpm ui:build`
- optionally installs Chromium for Playwright automation when `OPENCLAW_INSTALL_BROWSER=1`

## TypeScript/architecture conventions

- ESM project (`"type": "module"`), TS config uses **NodeNext** module + resolution.
- `tsconfig.json` is strict and `noEmit: true` (build output is produced by `tsdown` / build scripts).
- Path aliases exist for the Plugin SDK:
  - `openclaw/plugin-sdk` → `src/plugin-sdk/index.ts`

### UI decorators (important)

The Control UI uses **Lit** with **legacy decorators** (repo tooling currently expects this):

```ts
@state() foo = "bar";
@property({ type: Number }) count = 0;
```

`tsconfig.json` is configured for this (`experimentalDecorators: true`, `useDefineForClassFields: false`). Avoid switching to standard decorators unless you’re also updating UI build tooling.

## Python (skills) conventions

There is Python tooling primarily for the `skills/` area:

- `pytest` is configured with `testpaths = ["skills"]`.
- `ruff` is configured with `line-length = 100` and a small lint selection.

Typical commands (if you’re working in `skills/`):

```bash
python -m pytest
python -m ruff check .
```

## Security & secrets

- OpenClaw connects to real messaging surfaces; treat inbound messages as **untrusted input**.
- Default DM policy is typically **pairing/allowlist**, not open inbound DMs.
- Repo contains secret-scanning tooling (`.detect-secrets.cfg`, `.secrets.baseline`).
- Never commit tokens/cookies/session keys. Prefer `.env.example` patterns and runtime env vars.

## Contribution workflow (repo expectations)

From `CONTRIBUTING.md`:

- Keep PRs focused; test locally.
- Suggested pre-PR run:
  ```bash
  pnpm build && pnpm check && pnpm test
  ```

## WSL2 notes

- Repos on Windows mounts (`/mnt/c`, `/mnt/f`) suffer 9P filesystem overhead. The startup scripts copy runtime files to `/tmp/openclaw-run`.
- **Workspace templates** (`docs/reference/templates/`) must be present alongside `dist/` at runtime. Missing templates cause `Error: Missing workspace template: AGENTS.md` when non-default agents bootstrap. The startup scripts handle this automatically.

## Practical guidance for future CLI agents working in this repo

When making changes:

1. Identify the correct workspace/package (root vs `ui/` vs an `extensions/*` package).
2. Prefer `pnpm` scripts already defined in `package.json`.
3. Run the narrowest relevant test config first (`pnpm test:fast`, specific vitest file), then the broader `pnpm test` / `pnpm check` when appropriate.
4. Preserve established patterns:
   - ESM + NodeNext imports
   - strict typing
   - oxfmt/oxlint formatting + lint rules
   - legacy decorators in `ui/`

## Local notes

- `TOOLS.md` is intended for **developer-specific** notes (hosts, camera names, TTS prefs, etc.). Keep it environment-specific and non-secret.
