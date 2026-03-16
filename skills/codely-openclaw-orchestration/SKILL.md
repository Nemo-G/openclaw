---
name: openclaw-orchestration
description: Use OpenClaw's CLI to configure and run task orchestration from Codely. Use when the user wants chat to create or inspect orchestration roles, targets, or tasks; pick a backend and working directory; bind a planner to a chat session; or watch task progress without hand-writing Gateway RPC calls.
---

# OpenClaw Orchestration

Use this skill when the user wants Codely to control OpenClaw task orchestration.

Always keep the model straight:

- A top-level chat agent is not the same thing as an orchestration worker.
- In OpenClaw orchestration, the execution environment is a `target`.
- A `target` owns `backendId`, `agentId`, and `cwd`.
- If the user says "create an agent" but they are really choosing backend or workdir, create a `target`.

Prefer the OpenClaw CLI over raw WebSocket RPC.

If the local `openclaw` binary fails with `Node >=22.12.0` while you are working from the OpenClaw repo checkout, run the same command as `bun dist/index.js ...` from the repo root.

## Primary commands

Inspect catalog and planner binding:

```bash
openclaw orchestration catalog
openclaw orchestration status
openclaw orchestration status <sessionKey>
openclaw orchestration setup <targetId> --backend <backendId> --agent <agentId> [--cwd "<path>"] [--bind] [--probe]
openclaw orchestration bind --role <roleId> --target <targetId>
openclaw orchestration bind <sessionKey> --role <roleId> --target <targetId> --mode plan-and-run
openclaw orchestration clear
openclaw orchestration clear <sessionKey>
```

Manage roles:

```bash
openclaw roles list
openclaw roles get <roleId>
openclaw roles create <roleId> --title "..." --preamble "..."
openclaw roles delete <roleId>
```

Manage targets:

```bash
openclaw targets list
openclaw targets get <targetId>
openclaw targets create <targetId> --backend <backendId> --agent <agentId> --cwd "<path>"
openclaw targets probe <targetId>
openclaw targets delete <targetId>
```

Manage tasks:

```bash
openclaw tasks list
openclaw tasks get <taskId>
openclaw tasks run <taskId>
openclaw tasks watch <taskId>
openclaw tasks inspect <taskId> <nodeId>
openclaw tasks cancel <taskId>
openclaw tasks delete <taskId>
```

## Recommended workflow

1. Read current state first:
   - `openclaw orchestration catalog`
   - `openclaw orchestration status`
2. Create or update the role if it does not already exist.
3. Prefer `openclaw orchestration setup ...` when you need to create/update one target and optionally bind the chat in one step.
4. Otherwise create or update the target with the requested backend and working directory.
5. Probe the target before planning or execution.
6. Bind the session only when the user explicitly wants planner binding on that chat.
7. Start or inspect tasks with `openclaw tasks ...`.

## Working directory rules

- Never invent a path.
- Use the user-provided repository path exactly after normal resolution.
- If one role needs to run in two repositories, create two targets instead of mutating one target back and forth.

## Backend rules

- `backendId` is the transport, for example `codely-cli`, `codely-acp`, `codely-acp-ws`, or `acpx`.
- `agentId` is the worker identity, for example `codely`, `codex`, or `claude`.
- `remoteEndpointId` is only for backends that require remote endpoint routing.

## Reset and binding

- `/new` or `/reset` should not be used as a reason to recreate roles or targets.
- If the user wants to stop planner binding, clear it explicitly with `openclaw orchestration clear` or `/orch bind --clear`.

## Output style

When you act on this skill:

- execute the concrete OpenClaw CLI commands
- summarize what was created, changed, or started
- include the exact role id, target id, backend, and cwd you used
