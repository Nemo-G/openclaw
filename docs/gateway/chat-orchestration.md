---
summary: "Use /orch chat commands to manage roles, targets, executors, and DAG tasks"
read_when:
  - You want to drive task orchestration from chat instead of RPC or CLI
  - You need to register prompt roles and execution targets for Gateway tasks
title: "Chat Task Orchestration"
---

# Chat task orchestration

OpenClaw exposes Gateway task orchestration over chat through the `/orch` command family.

This path uses the same stores and orchestration service as the Gateway RPC layer:

- roles
- targets
- derived executors
- persisted DAG tasks

Use it when you want to stay inside an authorized chat session and still:

- register a new prompt role
- register an execution target with a fixed backend and workdir
- inspect available executors
- ask the planner to produce a DAG
- create or run a task

## Mental model

The command set is easiest to use if you keep the data model straight:

- **Role**: reusable prompt policy. A role is just instructions, such as "Code Reviewer" or "Planner".
- **Target**: concrete execution environment. A target binds `agentId`, `backendId`, `cwd`, and optional `remoteEndpointId`.
- **Executor**: derived combination of `role + target`. It is shown as `roleId@targetId` and is not stored separately.
- **Task**: persisted DAG. Each node references a `roleId`, `targetId`, and task text.

Important: the workdir belongs to the **target**, not the task. If you want the same role to run in two repositories, create two targets.

## Prerequisites

- The Gateway process is running.
- Text commands are enabled for the chat surface.
- The sender is authorized under the normal DM or group policy.
- At least one usable backend is available for the target you create.

If commands are ignored or execution fails, start with [Gateway Runbook](/gateway) and [Troubleshooting](/gateway/troubleshooting).

## Command map

```text
/orch
/orch catalog
/orch executors
/orch bind [--role <roleId>] [--target <targetId>] [--mode plan-only|plan-and-run] [--clear]
/orch role list|get|create|delete ...
/orch target list|get|create|probe|delete ...
/orch plan [--role <roleId>] [--target <targetId>] "goal"
/orch create [--title <taskTitle>] [--role <roleId>] [--target <targetId>] "goal"
/orch run [--title <taskTitle>] [--role <roleId>] [--target <targetId>] "goal"
/orch task list|get|cancel|delete ...
```

## Register a role

Create a role when you want a reusable prompt preamble.

```bash
/orch role create reviewer \
  --title "Code Reviewer" \
  --preamble "You review code changes, identify behavioral risk, and return precise action items."
```

Inspect the result:

```bash
/orch role list
/orch role get reviewer
```

## Register a target

Create a target when you want to bind a backend, agent, and workdir into a schedulable environment.

```bash
/orch target create local-codex \
  --backend codely-cli \
  --agent codex \
  --cwd "/Users/you/src/openclaw"
```

Optional fields:

- `--remote-endpoint <id>` for backends that require a remote endpoint
- `--max-runs <n>` to raise target concurrency above the default of `1`

Inspect or validate the target:

```bash
/orch target list
/orch target get local-codex
/orch target probe local-codex
```

## View available executors

Executors are derived from every role and target combination. They are shown as:

```text
roleId@targetId
```

For example, once you have role `reviewer` and target `local-codex`, the executor id becomes:

```text
reviewer@local-codex
```

List them with:

```bash
/orch executors
```

## Bind planner defaults to the current chat session

If you do not want to repeat `--role` and `--target` on every command, bind them to the current session:

```bash
/orch bind --role reviewer --target local-codex --mode plan-only
```

Check or clear the binding:

```bash
/orch bind
/orch bind --clear
```

Planner mode meanings:

- `plan-only`: planner should only return a DAG
- `plan-and-run`: stored as a planner preference, but ordinary free-form chat still does not auto-run tasks; use `/orch run` when you want execution

## Plan a task

Use `/orch plan` when you want the planner output first.

```bash
/orch plan "Review the current branch and produce a DAG for fixing the failing gateway chat flow"
```

The reply includes either:

- the parsed plan as JSON, or
- a parse error plus the raw planner output

This is the safest path when you are still tuning roles and targets.

## Create a task without running it

Use `/orch create` when you want a persisted task in the queue but do not want to start it yet.

```bash
/orch create \
  --title "Review gateway chat flow" \
  "Review the current branch and produce a DAG for fixing the failing gateway chat flow"
```

The created task keeps node references to the chosen role and target.

## Run a task

Use `/orch run` to plan, create, and start a task in one step:

```bash
/orch run \
  --title "Review gateway chat flow" \
  "Review the current branch and produce a DAG for fixing the failing gateway chat flow"
```

If you want to override the current session binding for a single run:

```bash
/orch run \
  --role reviewer \
  --target local-codex \
  "Audit the current branch and implement the minimal fix"
```

## Inspect and manage tasks

```bash
/orch task list
/orch task get <taskId>
/orch task cancel <taskId>
/orch task delete <taskId>
```

Use `get` to inspect node status and the role and target attached to each node.

## End-to-end example

```bash
/orch role create reviewer --title "Code Reviewer" --preamble "Review code and return precise action items."
/orch target create local-codex --backend codely-cli --agent codex --cwd "/Users/you/src/openclaw"
/orch executors
/orch bind --role reviewer --target local-codex --mode plan-only
/orch plan "Create a review DAG for the current branch"
/orch run --title "Current branch review" "Create a review DAG for the current branch"
/orch task list
```

## Troubleshooting

If `/orch` replies with an availability or validation error, check these first:

- Unknown role or target: run `/orch role list` or `/orch target list`
- Backend not ready: run `/orch target probe <targetId>`
- Gateway not healthy: run `openclaw gateway status` and `openclaw logs --follow`
- Command ignored: verify the sender is authorized and text commands are enabled for that surface

Related pages:

- [Gateway Runbook](/gateway)
- [Gateway Configuration](/gateway/configuration)
- [Gateway Troubleshooting](/gateway/troubleshooting)
