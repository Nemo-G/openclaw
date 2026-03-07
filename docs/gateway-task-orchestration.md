---
summary: "Design: Gateway-managed DAG task orchestration across multiple ACP backends using Targets+Roles+Tasks stores"
title: "Gateway Task Orchestration (Targets + Roles + DAG Tasks)"
status: draft
updated: "2026-03-07"
---

# Gateway Task Orchestration (Targets + Roles + DAG Tasks)

This document captures the current analysis + proposed solution discussed in chat.
The goal is to enable **Gateway-managed orchestration** of multi-step tasks (DAG) across **multiple external harness agents** (Codex/Claude/Codely/etc.) running under **different ACP backends**, with:

- A2A communication mediated by OpenClaw
- Progress streaming in UI (session views)
- Notifications / lifecycle tracking
- Gateway as the stateful control-plane (not the external planner)

> Key constraint: harness CLIs often **cannot run without a concrete project/workdir**.

---

## Decisions already made

1. **Targets store location**: `~/.openclaw/gateway/targets.json`
2. **Roles store location**: `~/.openclaw/gateway/roles.json`
3. **Target ID naming**: human-readable (scheme A)
4. **Role application strategy**: scheme A (prepend role preamble to every job prompt)
5. **Worker reuse**: stable workers (reuse persistent ACP sessions)
6. **Scheduling**: DAG required (not just parallel/serial)
7. **Gateway maintains task state** (planner behaves like an OpenClaw “agent”, but orchestration is in Gateway)
8. \*\*Mixed backends are required within a single task"

---

## Problem statement

We want to start a task from chat or an external planner harness and have OpenClaw:

- Discover what collaborative workers exist
- Accept a plan as a DAG
- Schedule and run nodes of that DAG on appropriate “workers”
- Track status and progress at the **task level** (not just session/run level)
- Stream output to UI and provide notifications

Constraints:

- Execution requires **project binding** (workdir/cwd).
- Some environments are remote “endpoints” tied to a specific harness + cwd.
- Harnesses are implemented as CLIs; OpenClaw should be the control-plane, not the executor.

---

## Existing OpenClaw capabilities (reused)

### ACP session persistence

- Session store supports ACP metadata (`SessionEntry.acp`).
- ACP metadata includes:
  - backend id
  - harness agent id
  - persistent/oneshot mode
  - runtimeOptions (includes `cwd`, `remoteEndpointId`, `backendExtras`)
  - state (`idle|running|error`)

Relevant code:

- `src/config/sessions/types.ts`

### ACP dispatch + streaming integration

Inbound messages for ACP sessions are dispatched via:

- `src/auto-reply/reply/dispatch-acp.ts`

This integrates streaming events back into the normal reply projector/dispatcher.

### Multi-backend ACP runtime infrastructure

OpenClaw has a runtime registry and multiple backends already present:

- `acpx` plugin backend (harness aliases like `codex`, `claude`, `gemini`, …)
  - docs: `docs/tools/acp-agents.md`
- built-in `codely-acp`
- built-in `codely-acp-ws` (remote endpoints)

Relevant code:

- Runtime registry: `src/acp/runtime/registry.ts`
- codely-acp-ws reads runtimeOptions.remoteEndpointId:
  - `src/gateway/server-startup-codely-acp-ws.ts`

### Per-session backend selection is already possible in code

`AcpSessionManager.initializeSession()` accepts an optional `backendId`.

Relevant code:

- `src/acp/control-plane/manager.core.ts` (initializeSession)

**However**: current user-facing spawn paths (`/acp spawn`, `sessions_spawn`) do not expose backend choice.
Our orchestration layer must call `initializeSession({ backendId: … })` explicitly.

---

## Proposed model

### Core abstraction: Job = Role + Target + TaskText

We deliberately do **not** treat “role” as an executable entity.

- **Target** chooses the execution engine + environment (backend/harness/cwd/endpoint).
- **Role** chooses the _operational policy / instructions_ (prompt preamble, output contract).
- **Job** is the unit the scheduler runs: `(roleId, targetId, taskText)`.

This resolves the ambiguity:

- Harness alone is meaningless without cwd
- Role alone is meaningless without an execution environment
- Target provides the stable execution environment; role provides behavior

---

## Stores (Gateway-owned)

### 1) targets.json

Location:

- `~/.openclaw/gateway/targets.json`

Purpose:

- Defines the _actual schedulable worker slots_.
- Each target binds harness/backend + a fixed project/cwd.

Target shape (draft):

```json5
{
  version: 1,
  targets: {
    "codex@/mnt/f/openclaw": {
      targetId: "codex@/mnt/f/openclaw",
      backendId: "acpx",
      agentId: "codex",
      cwd: "/mnt/f/openclaw",
      labels: ["ts", "repo:openclaw"],
      env: {},
      concurrency: { maxActiveRuns: 1 },
    },
    "codely(ep-7)@/repoA": {
      targetId: "codely(ep-7)@/repoA",
      backendId: "codely-acp-ws",
      agentId: "codely",
      cwd: "/repoA",
      remoteEndpointId: "ep-7",
      labels: ["codely", "remote"],
      concurrency: { maxActiveRuns: 1 },
    },
  },
}
```

Notes:

- `cwd` is mandatory.
- `remoteEndpointId` is only needed for backends that require it (ex: codely-acp-ws).
- Keep `labels`/`env` as optional extensions.

### 2) roles.json

Location:

- `~/.openclaw/gateway/roles.json`

Purpose:

- Defines reusable work “roles” (planner/coder/reviewer/etc.).
- Roles are **prompt policy** plus optional validation contract.

Role shape (draft):

```json5
{
  version: 1,
  roles: {
    planner: {
      roleId: "planner",
      title: "Planner",
      preamble: "You are the planning agent... Output a DAG...",
      labels: ["planning"],
    },
    coder: {
      roleId: "coder",
      title: "Coder",
      preamble: "You are the coding agent... Make minimal diffs... Run tests...",
      labels: ["coding"],
    },
  },
}
```

Decision: role application strategy A

- Every node execution uses:
  - `finalPrompt = role.preamble + "\n\n" + node.task`

This avoids role drift and makes runs deterministic.

### 3) tasks.json

Location:

- `~/.openclaw/gateway/tasks.json`

Purpose:

- Task-level tracking and DAG state machine.
- Nodes map to jobs (role+target+taskText).

Task shape (draft):

```json5
{
  version: 1,
  tasks: {
    "task-uuid": {
      id: "task-uuid",
      title: "Ship feature X",
      status: "queued|running|blocked|done|error|cancelled",
      createdAt: 0,
      updatedAt: 0,
      nodes: {
        plan: {
          nodeId: "plan",
          roleId: "planner",
          targetId: "claude@/tmp",
          task: "Write a plan...",
          status: "queued|running|done|error|cancelled",
          sessionKey: "agent:claude:acp:target:<hash>:role:planner",
          lastRequestId: "run-uuid",
          lastError: null,
        },
        impl: { "...": "..." },
      },
      edges: [{ from: "plan", to: "impl" }],
    },
  },
}
```

---

## Worker reuse: stable session keys

We want “worker semantics”: stable sessions with accumulated context.
But role differences must not contaminate each other.

**Rule**: stable ACP session key is derived from `(targetId, roleId)`.

Suggested session key format:

- `agent:<agentId>:acp:target:<hash(targetId)>:role:<roleId>`

Where:

- `<agentId>` is from target (ex: `codex`, `claude`, `codely`)
- `<hash(targetId)>` is a stable short hash of the human-readable targetId
- `<roleId>` is the role

Notes:

- This allows multiple roles on the same target without context collisions.
- It also allows a role to span multiple targets without collisions.

---

## DAG scheduler behavior (Gateway)

### Execution rules

- Node is **ready** when all inbound dependencies are `done`.
- Node can be `blocked` if dependencies include `error/cancelled` (policy-defined).
- Scheduler should respect:
  - global concurrency limits (ex: cfg.acp.maxConcurrentSessions)
  - per-target `maxActiveRuns` if provided

### Node execution algorithm

Given a node with `(roleId, targetId, task)`:

1. Load `target` from targets store.
2. Load `role` from roles store.
3. Compute stable `sessionKey` from `(targetId, roleId)`.
4. Ensure ACP session exists with correct backend and runtime options:
   - `initializeSession({ backendId: target.backendId, agent: target.agentId, mode: "persistent", cwd: target.cwd })`
   - `updateSessionRuntimeOptions({ patch: { cwd: target.cwd, remoteEndpointId: target.remoteEndpointId, backendExtras: ... } })`
5. Build prompt:
   - `finalPrompt = role.preamble + "\n\n" + node.task`
6. Run turn:
   - `acpManager.runTurn({ sessionKey, text: finalPrompt, requestId })`
7. Track events:
   - stream events are routed to UI via existing session dispatch pipeline
   - scheduler writes node status transitions into tasks store
8. On completion:
   - `done` if turn succeeded
   - `error` if turn failed
   - write `lastRequestId`, timestamps, error summary

### Cancellation

- Cancelling a task should:
  - mark pending nodes as cancelled
  - cancel running turns via `acpManager.cancelSession` (turn-scoped cancel if available)
  - optionally keep sessions alive (worker reuse) while cancelling only the current node run

---

## Gateway API surface (proposed)

### Targets

- `targets.list`
- `targets.get`
- `targets.create`
- `targets.update`
- `targets.delete`

### Roles

- `roles.list`
- `roles.get`
- `roles.create`
- `roles.update`
- `roles.delete`

### Tasks / DAG

- `tasks.create` — persists DAG
- `tasks.run` — starts scheduling loop
- `tasks.get` / `tasks.list`
- `tasks.cancel`
- optional: `tasks.patch` (edit DAG / node params)

### Events

- `tasks.events.subscribe` (optional)
- or reuse existing gateway event bus by emitting `tasks.updated` + `tasks.node.updated`

---

## UI integration strategy

Short-term (minimal):

- Each node maps to a stable `sessionKey`.
- Existing session UI already shows streaming output and state.
- Task-level UI can be added later.

Medium-term:

- Add a tasks view that lists tasks and node statuses.
- For each node, link to the corresponding session view.

---

## Security / policy considerations

- Enforce allowlists:
  - backend allowlist
  - `agentId` allowlist per backend (existing: `cfg.acp.allowedAgents` is used in policy)
- Restrict `cwd` to absolute paths (existing validation exists for runtime options).
- Consider sandbox policies (OpenClaw has sandboxing docs; apply where possible).
- Do not store secrets in targets/roles/tasks.

---

## Open questions / TODOs

1. **Per-session backend selection exposure**
   - The orchestration scheduler can call `initializeSession({ backendId })` internally.
   - If external planners need to spawn sessions directly, we may also expose a public method for that.

2. **Turn lifecycle tracking**
   - For embedded runs there is `agent.wait` runId tracking.
   - For ACP turns we can track using `requestId` (we can define requestId = `taskId/nodeId/attempt`).

3. **Retry policy**
   - Node retry count/backoff strategy.
   - Whether retries reuse the same worker session context or reset.

4. **Result materialization**
   - Keep large outputs in session transcripts.
   - Store only summaries/links in task record.

5. **Target registration UX**
   - Shell / UI to register targets
   - Potential import from `acp.endpoints.list` + chosen cwd

---

## Appendix: why we do not schedule “agent roles” directly

A role is a policy/instruction set. It becomes meaningful only when applied to a concrete execution environment.
Scheduling “roles” as executable entities causes ambiguity and redundant state.

By defining:

- `Target` = _execution environment (backend+harness+cwd+endpoint)_
- `Role` = _how to behave (preamble/contract)_
- `Job` = _Role + Target + Task_

we get deterministic orchestration and stable worker reuse.
