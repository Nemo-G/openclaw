import { html, nothing } from "lit";
import type { AcpEndpointEntry } from "../controllers/acp-endpoints.ts";
import { formatRelativeTimestamp } from "../format.ts";

export type EndpointsProps = {
  loading: boolean;
  endpoints: AcpEndpointEntry[];
  error: string | null;
  syncing: boolean;
  syncError: string | null;
  syncResult: { added: number; updated: number; removed: number; total: number } | null;
  controlPlaneUrl: string;
  onControlPlaneUrlChange: (url: string) => void;
  onSync: () => void;
  onRefresh: () => void;
  onDelete: (endpointId: string) => void;
};

function renderSyncResult(result: EndpointsProps["syncResult"]) {
  if (!result) {
    return nothing;
  }
  return html`
    <div class="callout success" style="margin-top: 8px;">
      Synced: ${result.added} added, ${result.updated} updated, ${result.removed} removed
      (${result.total} total)
    </div>
  `;
}

function renderEndpoint(ep: AcpEndpointEntry, onDelete: (id: string) => void) {
  const tags = ep.tags?.length ? ep.tags.join(", ") : "";
  const updated = ep.updatedAt ? formatRelativeTimestamp(ep.updatedAt) : "";
  return html`
    <div class="list-item" style="display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--border);">
      <div style="flex: 1; min-width: 0;">
        <div style="font-weight: 500;">${ep.label || ep.endpointId}</div>
        <div class="muted mono" style="font-size: 0.85em; margin-top: 2px;">
          ${ep.baseUrl}
        </div>
        ${tags ? html`<div class="muted" style="font-size: 0.8em; margin-top: 2px;">Tags: ${tags}</div>` : nothing}
        ${updated ? html`<div class="muted" style="font-size: 0.8em; margin-top: 2px;">Updated ${updated}</div>` : nothing}
      </div>
      <div style="flex-shrink: 0;">
        <code class="mono" style="font-size: 0.75em; color: var(--muted);">${ep.endpointId.substring(0, 8)}…</code>
      </div>
      <button
        class="btn btn--sm btn--danger"
        @click=${() => onDelete(ep.endpointId)}
        title="Remove endpoint"
      >✕</button>
    </div>
  `;
}

export function renderEndpoints(props: EndpointsProps) {
  return html`
    <section class="card">
      <div class="card-title">Codely Control Plane</div>
      <div class="card-sub">Register a Codely control-plane to sync remote ACP endpoints.</div>
      <div style="margin-top: 12px; display: flex; gap: 8px; align-items: center;">
        <input
          type="text"
          class="input"
          placeholder="http://10.86.98.137:4040"
          .value=${props.controlPlaneUrl}
          @input=${(e: Event) => {
            const target = e.target as HTMLInputElement;
            props.onControlPlaneUrlChange(target.value);
          }}
          style="flex: 1;"
        />
        <button
          class="btn btn--primary"
          ?disabled=${props.syncing || !props.controlPlaneUrl.trim()}
          @click=${props.onSync}
        >
          ${props.syncing ? "Syncing…" : "Sync"}
        </button>
      </div>
      ${props.syncError ? html`<div class="callout danger" style="margin-top: 8px;">${props.syncError}</div>` : nothing}
      ${renderSyncResult(props.syncResult)}
    </section>

    <section class="card" style="margin-top: 16px;">
      <div class="row" style="justify-content: space-between;">
        <div>
          <div class="card-title">ACP Endpoints</div>
          <div class="card-sub">Remote Codely agents available for chat.</div>
        </div>
        <button class="btn" ?disabled=${props.loading} @click=${props.onRefresh}>
          ${props.loading ? "Loading…" : "Refresh"}
        </button>
      </div>
      ${props.error ? html`<div class="callout danger" style="margin-top: 8px;">${props.error}</div>` : nothing}
      <div style="margin-top: 12px;">
        ${
          props.endpoints.length === 0
            ? html`
                <div class="muted">No endpoints registered. Sync from a control-plane above.</div>
              `
            : props.endpoints.map((ep) => renderEndpoint(ep, props.onDelete))
        }
      </div>
    </section>
  `;
}
