# Multi-Agent Chat UI and Task Dispatch Guide

## Chat UI: Agent Switching and Multi-Panel View

### Agent Tabs Bar

When multiple agents are configured in `openclaw.json`, the chat page shows a horizontal **agent tabs bar** at the top of the chat area. Each tab displays:

- **Status dot**: idle (gray), active (green), streaming (blue pulsing)
- **Agent name**: from `identity.name` or agent `id`
- **Default badge**: on the agent with `default: true`

Click any tab to switch to that agent's main session (`agent:<agentId>:main`).

### Multi-Panel View

Click the grid icon (right side of the agent bar) to toggle **multi-panel view**:

- Shows a grid of compact chat panels, one per agent
- Each panel displays the last 5 messages and live streaming text
- Click a panel to select that agent for input
- The compose area sends messages to the currently selected agent

### Configuration

Agents are defined in `~/.openclaw/openclaw.json`:

```json
{
  "agents": {
    "list": [
      {
        "id": "main",
        "name": "Main",
        "default": true,
        "workspace": "/path/to/workspace",
        "identity": { "name": "Main Agent", "emoji": "🤖" }
      },
      {
        "id": "dev",
        "name": "Dev",
        "workspace": "/path/to/workspace",
        "identity": { "name": "Dev Agent" }
      }
    ]
  }
}
```

The agent with `default: true` is the default chat agent. If none is set, the first agent in the list is used.

---

## Task Dispatch: Sending Tasks to Specific Agents

### Method 1: Chat Command `/subagents spawn`

From any chat session, type:

```
/subagents spawn <agentId> <task description>
```

Options:

- `--model <model>` - Override the model for this task
- `--thinking <level>` - Set thinking level (off/minimal/low/medium/high)

Example:

```
/subagents spawn dev Fix the login bug in auth.ts
/subagents spawn ops Deploy the staging environment --thinking high
```

### Method 2: Chat Command `/subagents send`

Send a follow-up message to a running subagent:

```
/subagents send <subagent-id-or-number> <message>
```

### Method 3: Agent-to-Agent Delegation (via `sessions_spawn` tool)

Agents can autonomously spawn tasks on other agents using the `sessions_spawn` tool. This is configured via agent config:

```json
{
  "id": "orchestrator",
  "subagents": {
    "allowAgents": ["dev", "ops", "qa"]
  }
}
```

The orchestrator agent can then use `sessions_spawn` to dispatch work:

- `mode: "run"` - One-shot task, auto-cleans up
- `mode: "session"` - Persistent session
- Results are announced back to the parent agent

### Method 4: Bindings-Based Routing

Route incoming messages from specific channels to specific agents:

```json
{
  "bindings": [
    {
      "agentId": "ops",
      "match": { "channel": "telegram", "peer": { "kind": "direct", "id": "12345" } }
    },
    {
      "agentId": "dev",
      "match": { "channel": "discord", "guildId": "67890" }
    }
  ]
}
```

Priority order: peer > guild+roles > guild > team > account > channel > default.

### Method 5: Agent RPC API

Programmatically send messages via the gateway WebSocket API:

```json
{
  "type": "req",
  "id": "1",
  "method": "agent",
  "params": {
    "agentId": "dev",
    "message": "Implement the feature",
    "sessionKey": "agent:dev:main"
  }
}
```

---

## Managing Subagents

List active subagents:

```
/subagents list
```

Stop a subagent:

```
/subagents kill <id>
```

Redirect a subagent:

```
/subagents steer <id> <new instructions>
```

---

## ACP Dispatch Flow

When `acp.dispatch.enabled: true` is set, inbound chat messages are routed through the ACP runtime backend instead of the built-in Pi agent. The flow is:

1. Message arrives via chat or channel
2. `dispatchInboundMessage()` checks for ACP session metadata
3. If ACP-enabled, routes to `acpManager.runTurn()`
4. ACP runtime streams events back to the chat

This allows Codely or other ACP-compatible backends to handle chat interactions.

---

## Key Files

| Feature                        | File                                                      |
| ------------------------------ | --------------------------------------------------------- |
| Agent tabs component           | `ui/src/ui/views/chat-agent-bar.ts`                       |
| Chat view (tabs integration)   | `ui/src/ui/views/chat.ts`                                 |
| Agent bar CSS                  | `ui/src/styles/chat/layout.css`                           |
| App render (agent data wiring) | `ui/src/ui/app-render.ts`                                 |
| Multi-panel event routing      | `ui/src/ui/app-gateway.ts`                                |
| Subagent spawn command         | `src/auto-reply/reply/commands-subagents/action-spawn.ts` |
| Sessions spawn tool            | `src/agents/tools/sessions-spawn-tool.ts`                 |
| ACP dispatch                   | `src/auto-reply/reply/dispatch-acp.ts`                    |
| Routing/bindings               | `src/routing/resolve-route.ts`                            |
| Agent config types             | `src/config/types.agents.ts`                              |
