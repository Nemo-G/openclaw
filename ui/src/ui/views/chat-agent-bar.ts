import { html, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import type { GatewayAgentRow } from "../types.ts";

export type AgentBarAgent = {
  id: string;
  name: string;
  emoji?: string;
  isDefault?: boolean;
  lastActivityAt: number | null;
  streaming: boolean;
};

export type AgentBarProps = {
  agents: AgentBarAgent[];
  currentAgentId: string;
  multiView: boolean;
  onAgentSelect: (agentId: string) => void;
  onToggleMultiView: () => void;
};

export type AgentPanelEntry = {
  agentId: string;
  sessionKey: string;
  name: string;
  messages: unknown[];
  stream: string | null;
  loading: boolean;
};

export type AgentMultiPanelProps = {
  panels: AgentPanelEntry[];
  currentAgentId: string;
  onAgentSelect: (agentId: string) => void;
  onSendToAgent: (agentId: string, message: string) => void;
};

function statusClass(agent: AgentBarAgent): string {
  if (agent.streaming) {
    return "streaming";
  }
  if (agent.lastActivityAt && Date.now() - agent.lastActivityAt < 60_000) {
    return "active";
  }
  return "idle";
}

function statusLabel(agent: AgentBarAgent): string {
  if (agent.streaming) {
    return "Streaming";
  }
  if (agent.lastActivityAt) {
    const ago = Math.round((Date.now() - agent.lastActivityAt) / 1000);
    if (ago < 60) {
      return `${ago}s ago`;
    }
    if (ago < 3600) {
      return `${Math.round(ago / 60)}m ago`;
    }
    return `${Math.round(ago / 3600)}h ago`;
  }
  return "Idle";
}

export function resolveAgentBarData(
  agents: GatewayAgentRow[],
  defaultId: string,
  currentSessionKey: string,
  sessionsData: Array<{ key: string; updatedAt: number | null }> | null,
  streamingSessionKey: string | null,
): AgentBarAgent[] {
  return agents.map((agent) => {
    const sessionKey = `agent:${agent.id}:main`;
    const session = sessionsData?.find((s) => s.key === sessionKey);
    return {
      id: agent.id,
      name: agent.identity?.name ?? agent.name ?? agent.id,
      emoji: agent.identity?.emoji,
      isDefault: agent.id === defaultId,
      lastActivityAt: session?.updatedAt ?? null,
      streaming: streamingSessionKey === sessionKey,
    };
  });
}

export function resolveCurrentAgentId(sessionKey: string, defaultId: string): string {
  const match = sessionKey.match(/^agent:([^:]+):/);
  return match?.[1] ?? defaultId;
}

export function renderAgentBar(props: AgentBarProps) {
  if (props.agents.length <= 1) {
    return nothing;
  }

  const multiViewIcon = html`
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
    >
      <rect x="3" y="3" width="7" height="7"></rect>
      <rect x="14" y="3" width="7" height="7"></rect>
      <rect x="3" y="14" width="7" height="7"></rect>
      <rect x="14" y="14" width="7" height="7"></rect>
    </svg>
  `;

  return html`
    <div class="chat-agent-bar">
      <div class="chat-agent-tabs">
        ${repeat(
          props.agents,
          (a) => a.id,
          (agent) => html`
            <button
              type="button"
              class="chat-agent-tab ${props.currentAgentId === agent.id ? "chat-agent-tab--active" : ""}"
              @click=${() => props.onAgentSelect(agent.id)}
              title="${agent.name} (${statusLabel(agent)})"
            >
              <span class="chat-agent-tab__dot chat-agent-tab__dot--${statusClass(agent)}"></span>
              ${agent.emoji ? html`<span class="chat-agent-tab__emoji">${agent.emoji}</span>` : nothing}
              <span class="chat-agent-tab__name">${agent.name}</span>
              ${
                agent.isDefault
                  ? html`
                      <span class="chat-agent-tab__badge">default</span>
                    `
                  : nothing
              }
            </button>
          `,
        )}
      </div>
      <button
        type="button"
        class="btn btn--sm btn--icon chat-agent-bar__multi ${props.multiView ? "active" : ""}"
        @click=${props.onToggleMultiView}
        title="${props.multiView ? "Single view" : "Multi-agent view"}"
        aria-pressed=${props.multiView}
      >
        ${multiViewIcon}
      </button>
    </div>
  `;
}

function extractPreviewText(message: unknown): string {
  if (!message || typeof message !== "object") {
    return "";
  }
  const msg = message as Record<string, unknown>;
  if (typeof msg.content === "string") {
    return msg.content;
  }
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (
        block &&
        typeof block === "object" &&
        (block as Record<string, unknown>).type === "text"
      ) {
        const text = (block as Record<string, unknown>).text;
        if (typeof text === "string") {
          return text;
        }
      }
    }
  }
  if (typeof msg.text === "string") {
    return msg.text;
  }
  return "";
}

export function renderAgentMultiPanel(props: AgentMultiPanelProps) {
  return html`
    <div class="chat-multi-panel">
      ${repeat(
        props.panels,
        (p) => p.agentId,
        (panel) => {
          const isSelected = panel.agentId === props.currentAgentId;
          const lastMessages = panel.messages.slice(-5);
          return html`
            <div
              class="chat-multi-panel__card ${isSelected ? "chat-multi-panel__card--active" : ""}"
              @click=${() => props.onAgentSelect(panel.agentId)}
            >
              <div class="chat-multi-panel__header">
                <span class="chat-multi-panel__name">${panel.name}</span>
                ${
                  panel.stream
                    ? html`
                        <span class="chat-multi-panel__status chat-multi-panel__status--streaming">streaming</span>
                      `
                    : panel.loading
                      ? html`
                          <span class="chat-multi-panel__status">loading</span>
                        `
                      : html`
                          <span class="chat-multi-panel__status">idle</span>
                        `
                }
              </div>
              <div class="chat-multi-panel__messages">
                ${
                  panel.loading
                    ? html`
                        <div class="chat-multi-panel__loading">Loading...</div>
                      `
                    : lastMessages.length === 0
                      ? html`
                          <div class="chat-multi-panel__empty">No messages</div>
                        `
                      : lastMessages.map((msg) => {
                          const role = (msg as Record<string, unknown>).role as string;
                          const text = extractPreviewText(msg);
                          const truncated = text.length > 120 ? text.slice(0, 120) + "..." : text;
                          return html`
                          <div class="chat-multi-panel__msg chat-multi-panel__msg--${role === "user" ? "user" : "assistant"}">
                            <span class="chat-multi-panel__role">${role === "user" ? "You" : panel.name}:</span>
                            ${truncated}
                          </div>
                        `;
                        })
                }
                ${
                  panel.stream
                    ? html`<div class="chat-multi-panel__msg chat-multi-panel__msg--assistant chat-multi-panel__msg--streaming">
                      ${panel.stream.length > 120 ? panel.stream.slice(-120) + "..." : panel.stream}
                    </div>`
                    : nothing
                }
              </div>
            </div>
          `;
        },
      )}
    </div>
  `;
}
