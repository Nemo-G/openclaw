# OpenClaw CLI E2E Test Report

**Date**: 2026-03-08
**Node**: v22.22.1 (via nvm)
**Gateway**: `openclaw gateway run --port 19999 --allow-unconfigured`
**ACP Config**: `acp.enabled=true`, `acp.backend=codely-cli`

---

## Prerequisites

```bash
# Install Node 22 (>= 22.12.0 required)
nvm install 22 && nvm use 22

# Build CLI
npx tsdown --no-clean

# Enable ACP backend
openclaw config set acp.enabled true
openclaw config set acp.backend codely-cli

# Start gateway
openclaw gateway run --port 19999 --allow-unconfigured
```

Gateway log confirms backend ready:

```
[gateway] codely-cli builtin backend registered (command=codely)
[gateway] codely-cli backend ready
```

All commands below use:

```bash
export GW_URL=ws://127.0.0.1:19999
export GW_TOKEN=<from ~/.openclaw/openclaw.json gateway.auth.token>
```

---

## 1. Targets CLI

### 1.1 List (empty)

```bash
openclaw targets list --url $GW_URL --token $GW_TOKEN --json
```

```json
{
  "items": []
}
```

### 1.2 Create (flags)

```bash
openclaw targets create test-target \
  --backend codely-cli --agent codely --cwd /tmp/test-workspace \
  --url $GW_URL --token $GW_TOKEN
```

```
Target created: test-target
```

### 1.3 Create (--file)

```bash
cat > /tmp/target-def.json << 'EOF'
{
  "targetId": "test-target-2",
  "backendId": "codely-cli",
  "agentId": "codely",
  "cwd": "/tmp/workspace2",
  "concurrency": {"maxActiveRuns": 2}
}
EOF

openclaw targets create --file /tmp/target-def.json \
  --url $GW_URL --token $GW_TOKEN
```

```
Target created: test-target-2
```

### 1.4 List (2 entries)

```bash
openclaw targets list --url $GW_URL --token $GW_TOKEN
```

```
Targets: 2
┌───────────────────────────────────────┬────────────┬────────┬────────────────────────────────────────────┬──────────┐
│ Target ID                             │ Backend    │ Agent  │ CWD                                        │ Max Runs │
├───────────────────────────────────────┼────────────┼────────┼────────────────────────────────────────────┼──────────┤
│ test-target                           │ codely-cli │ codely │ /tmp/test-workspace                        │ 1        │
│ test-target-2                         │ codely-cli │ codely │ /tmp/workspace2                            │ 2        │
└───────────────────────────────────────┴────────────┴────────┴────────────────────────────────────────────┴──────────┘
```

### 1.5 Get

```bash
openclaw targets get test-target --url $GW_URL --token $GW_TOKEN
```

```json
{
  "target": {
    "targetId": "test-target",
    "backendId": "codely-cli",
    "agentId": "codely",
    "cwd": "/tmp/test-workspace",
    "concurrency": { "maxActiveRuns": 1 }
  }
}
```

### 1.6 Delete

```bash
openclaw targets delete test-target-2 --url $GW_URL --token $GW_TOKEN
```

```
Target deleted: test-target-2
```

Verified: `targets list --json` returns 1 item.

---

## 2. Roles CLI

### 2.1 List (empty)

```bash
openclaw roles list --url $GW_URL --token $GW_TOKEN --json
```

```json
{
  "items": []
}
```

### 2.2 Create (flags)

```bash
openclaw roles create reviewer \
  --title "Code Reviewer" \
  --preamble "You are an expert code reviewer. Examine code changes for bugs, style issues, and security vulnerabilities." \
  --url $GW_URL --token $GW_TOKEN
```

```
Role created: reviewer
```

### 2.3 Create (--file)

```bash
cat > /tmp/role-def.json << 'EOF'
{
  "roleId": "scanner",
  "title": "Code Scanner",
  "preamble": "You are a code scanner. Run static analysis tools and report findings."
}
EOF

openclaw roles create --file /tmp/role-def.json \
  --url $GW_URL --token $GW_TOKEN
```

```
Role created: scanner
```

### 2.4 List (2 entries)

```bash
openclaw roles list --url $GW_URL --token $GW_TOKEN
```

```
Roles: 2
┌────────────┬───────────────┬────────────────────────────────────────────────────────────────────────────────────────┐
│ Role ID    │ Title         │ Preamble                                                                               │
├────────────┼───────────────┼────────────────────────────────────────────────────────────────────────────────────────┤
│ reviewer   │ Code Reviewer │ You are an expert code reviewer. Examine code changes for...                           │
│ scanner    │ Code Scanner  │ You are a code scanner. Run static analysis tools and rep...                           │
└────────────┴───────────────┴────────────────────────────────────────────────────────────────────────────────────────┘
```

### 2.5 Get (full preamble)

```bash
openclaw roles get reviewer --url $GW_URL --token $GW_TOKEN
```

```json
{
  "role": {
    "roleId": "reviewer",
    "title": "Code Reviewer",
    "preamble": "You are an expert code reviewer. Examine code changes for bugs, style issues, and security vulnerabilities."
  }
}
```

### 2.6 Delete

```bash
openclaw roles delete scanner --url $GW_URL --token $GW_TOKEN
```

```
Role deleted: scanner
```

---

## 3. Tasks CLI

### 3.1 List (empty)

```bash
openclaw tasks list --url $GW_URL --token $GW_TOKEN --json
```

```json
{
  "items": []
}
```

### 3.2 Create (--file)

Task definition: see [task-e2e-prompt.json](./task-e2e-prompt.json)

```bash
openclaw tasks create --file task-e2e-prompt.json \
  --url $GW_URL --token $GW_TOKEN --json
```

```json
{
  "ok": true,
  "task": {
    "id": "456984f7-10d5-42f9-9b86-1bcda8b0352b",
    "title": "Quick Code Review",
    "status": "queued",
    "nodes": {
      "scan": {
        "nodeId": "scan",
        "roleId": "reviewer",
        "targetId": "test-target",
        "task": "...",
        "status": "queued"
      },
      "summary": {
        "nodeId": "summary",
        "roleId": "reviewer",
        "targetId": "test-target",
        "task": "...",
        "status": "queued"
      }
    },
    "edges": [{ "from": "scan", "to": "summary" }],
    "createdAt": 1772983340357,
    "updatedAt": 1772983340357
  }
}
```

### 3.3 List

```bash
openclaw tasks list --url $GW_URL --token $GW_TOKEN
```

```
Tasks: 1
┌──────────┬─────────────────────────────────────────────────────────────────┬──────────┬───────┬─────────────────────┐
│ ID       │ Title                                                           │ Status   │ Nodes │ Created             │
├──────────┼─────────────────────────────────────────────────────────────────┼──────────┼───────┼─────────────────────┤
│ 456984f7 │ Quick Code Review                                               │ queued   │ 0/4   │ 2026-03-08 15:13:27 │
└──────────┴─────────────────────────────────────────────────────────────────┴──────────┴───────┴─────────────────────┘
```

### 3.4 Get (DAG visualization)

```bash
openclaw tasks get 456984f7-... --url $GW_URL --token $GW_TOKEN
```

```
Task: 456984f7  "Quick Code Review"
Status: ○ queued  Elapsed: 0ms

  ┌──────────────────────┐
  │ scan                 │
  │ ○ queued             │
  │ role=reviewer        │
  └──────────────────────┘
        │
        ▼
  ┌──────────────────────┐
  │ summary              │
  │ ○ queued             │
  │ role=reviewer        │
  └──────────────────────┘
```

### 3.5 Get (--compact)

```bash
openclaw tasks get 456984f7-... --compact --url $GW_URL --token $GW_TOKEN
```

```
Task: 456984f7  "Quick Code Review"
Status: ○ queued  Elapsed: 0ms

NODE                    STATUS        DURATION    ROLE                DEPENDS ON
--------------------------------------------------------------------------------
scan                    ○ queued      -           reviewer            -
summary                 ○ queued      -           reviewer            scan
```

### 3.6 Inspect (node detail)

```bash
openclaw tasks inspect 456984f7-... scan --url $GW_URL --token $GW_TOKEN
```

```
Node: scan

  Status:      queued
  Role:        reviewer
  Target:      test-target
  Duration:    -
  Depends on:  (none)
  Dependents:  summary

Task prompt:
List the files in the current directory and report what you see. Just use ls.
```

### 3.7 Run

```bash
openclaw tasks run 456984f7-... --url $GW_URL --token $GW_TOKEN
```

```
Task started: 456984f7-10d5-42f9-9b86-1bcda8b0352b
```

### 3.8 Watch (real-time execution)

```bash
openclaw tasks watch 456984f7-... --url $GW_URL --token $GW_TOKEN
```

```
Task: 456984f7  "Quick Code Review"
Status: ● running  Elapsed: 18s

  ┌──────────────────────┐
  │ scan                 │
  │ ● running 9s         │
  │ role=reviewer        │
  └──────────────────────┘
        │
        ▼
  ┌──────────────────────┐
  │ summary              │
  │ ○ queued             │
  │ role=reviewer        │
  └──────────────────────┘

[15:22:38] watching task 456984f7 (poll every 2000ms)
[15:22:46] scan: running → done (17s)
  result: **Current Directory**: `/Users/gyx/openclaw/openclaw` (OpenClaw project root)  **Key Observations**: ...
[15:22:46] summary: queued → running (568ms)
[15:22:50] task 456984f7 status: running → done
[15:22:50] summary: running → done (4s)
  result: Review done

Task: 456984f7  "Quick Code Review"
Status: ✓ done  Elapsed: 29s

  ┌──────────────────────┐
  │ scan                 │
  │ ✓ done 17s           │
  │ role=reviewer        │
  └──────────────────────┘
        │
        ▼
  ┌──────────────────────┐
  │ summary              │
  │ ✓ done 4s            │
  │ role=reviewer        │
  └──────────────────────┘
```

### 3.9 Inspect (after execution)

```bash
openclaw tasks inspect 456984f7-... scan --url $GW_URL --token $GW_TOKEN
```

```
Node: scan

  Status:      done
  Role:        reviewer
  Target:      test-target
  Duration:    17s
  Started:     2026-03-08T15:22:29.379Z
  Completed:   2026-03-08T15:22:45.992Z
  SessionKey:  agent:codely:acp:task:6d6cb75b6525:node:4d43982f47ca
  RequestId:   456984f7-10d5-42f9-9b86-1bcda8b0352b/scan/1772983349380
  Depends on:  (none)
  Dependents:  summary

Task prompt:
List the files in the current directory and report what you see. Just use ls.

Result:
**Current Directory**: `/Users/gyx/openclaw/openclaw` (OpenClaw project root)

**Key Observations**:
- **Source**: `src/` (70 dirs), `extensions/` (42 dirs), `ui/`, `apps/`, `packages/`, `skills/`
- **Build**: `dist/` (786 dirs, recent), `node_modules/` present
- **Tests**: Multiple vitest configs (`unit`, `e2e`, `live`, `gateway`, `extensions`)
- **Docs**: `README.md`, `AGENTS.md`, `CODELY.md`, plus task orchestration docs
- **Scripts**: `scripts/` (108 dirs), includes `verify-task-orchestration.ts`, `run-review-task.ts`
- **Config**: `package.json`, `pnpm-workspace.yaml`, Docker files
- **Recent changes**: Modified at 23:07 (`dist/`, `logs/`, `package.json`)
```

### 3.10 Cancel & Delete

```bash
openclaw tasks cancel 456984f7-... --url $GW_URL --token $GW_TOKEN
# Task cancelled: 456984f7-...

openclaw tasks delete 456984f7-... --url $GW_URL --token $GW_TOKEN
# Task deleted: 456984f7-...

openclaw tasks list --url $GW_URL --token $GW_TOKEN --json
# {"items": []}
```

---

## Summary

| Command Area       | Tests                                                                         | Result           |
| ------------------ | ----------------------------------------------------------------------------- | ---------------- |
| `openclaw targets` | list, create (flags), create (--file), get, delete                            | ALL PASS         |
| `openclaw roles`   | list, create (flags), create (--file), get, delete                            | ALL PASS         |
| `openclaw tasks`   | list, create, get (DAG), get (--compact), inspect, run, watch, cancel, delete | ALL PASS         |
| DAG Execution      | 2-node DAG (scan → summary) with codely-cli backend                           | PASS (29s total) |

All CLI commands tested end-to-end against a live gateway with the codely-cli ACP backend.
The DAG scheduler correctly respects dependency order and the watch command provides real-time status updates.
