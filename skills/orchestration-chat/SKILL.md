---
name: orchestration-chat
description: Configure and operate OpenClaw task orchestration from chat or CLI. Use when the user wants to create orchestration roles or targets, choose a backend and working directory, bind the current chat session to a planner, start a task, or inspect task status for Codely, Codex, Claude, or other ACP backends.
metadata: { "openclaw": { "emoji": "🧭", "requires": { "bins": ["openclaw"] } } }
---

# Orchestration Chat

Use this skill when the user wants to drive OpenClaw task orchestration from chat instead of raw RPC.

Keep the model straight before acting:

- `agents.list` chat agents and orchestration `roles` / `targets` / `tasks` are separate.
- A chat "agent tab" in the UI is configured in `openclaw.json`.
- A task orchestration `target` is the execution environment: `backendId + agentId + cwd (+ remoteEndpointId)`.
- If the user says "create an agent" but is really asking for backend/workdir selection, create a `target`, not a new top-level chat agent.

Prefer `/orch` when you are already inside an authorized chat session.
Prefer `openclaw roles|targets|tasks ...` when the user wants shell commands, a watch loop, or CLI output.
Prefer `openclaw orchestration ...` when a shell-based agent such as Codely needs to inspect catalog state or bind and clear planner state without crafting RPC calls.
If the local `openclaw` binary is blocked by the repo's Node >=22.12 requirement, run the same CLI command as `bun dist/index.js ...` from the repo root instead.

## Chat workflow

1. Inspect current state first:
   - `/orch catalog`
   - `/orch executors`
2. Create or update a role:
   - `/orch role create <roleId> --title "..." --preamble "..."`
3. Prefer `/orch setup <targetId> --backend <backendId> --agent <agentId> [--cwd "<path>"] [--bind] [--probe]` when one chat needs a fresh target quickly.
4. Otherwise create or update a target:
   - `/orch target create <targetId> --backend <backendId> --agent <agentId> --cwd "<path>"`
   - Add `--remote-endpoint <id>` only for backends that need it.
5. Validate the target:
   - `/orch target probe <targetId>`
6. Bind the current chat session if the user wants plain chat prompts to generate plans:
   - `/orch bind --role <roleId> --target <targetId> --mode plan-only`
7. Plan, create, or run:
   - `/orch plan "<goal>"`
   - `/orch create --title "<title>" "<goal>"`
   - `/orch run --title "<title>" "<goal>"`
8. Query task state:
   - `/orch task list`
   - `/orch task get <taskId>`
   - `/orch task cancel <taskId>`

## CLI fallback

Use these when the user explicitly wants commands or you need richer task inspection:

- `openclaw roles list|get|create|delete ...`
- `openclaw targets list|get|create|probe|delete ...`
- `openclaw tasks list|get|watch|inspect|run|cancel|delete ...`

Useful command patterns:

```bash
openclaw orchestration catalog
openclaw orchestration status
openclaw orchestration setup codely-local --backend codely-cli --agent codely --bind --probe
openclaw orchestration bind --role planner --target codely-local
openclaw orchestration clear
openclaw roles create reviewer --title "Code Reviewer" --preamble "Review the implementation, identify behavioral risk, and return precise action items."
openclaw targets create local-codely --backend codely-cli --agent codely --cwd "/path/to/repo"
openclaw targets probe local-codely
openclaw tasks list
openclaw tasks get <taskId>
openclaw tasks watch <taskId>
```

## Working directory rules

- Never invent a `cwd`.
- If the user says "use the current workspace" or "use the current chat codely dir", resolve it from the current working directory first.
- If the user gives a repository path, use it verbatim after normal path resolution.
- If the user wants multiple repositories, create multiple targets instead of overloading one target.

## Backend rules

- `backendId` selects the transport, for example `codely-cli`, `codely-acp`, `codely-acp-ws`, or `acpx`.
- `agentId` selects the harness or worker identity, for example `codely`, `codex`, or `claude`.
- `remoteEndpointId` is required only for backends such as `codely-acp-ws`.

## Reset behavior

- `/new` and `/reset` should reset chat history without discarding the current orchestration binding.
- If the user wants to stop planner binding entirely, use `/orch bind --clear`.

## Default response pattern

When the user asks you to set this up, respond by doing the next concrete orchestration step instead of explaining the whole system.
Typical sequence:

1. show `/orch catalog`
2. create or confirm the role
3. create or confirm the target with the requested backend and cwd
4. probe the target
5. bind the session if requested
6. run or inspect the task
