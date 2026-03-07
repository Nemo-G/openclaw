import type { GatewayBrowserClient } from "../gateway.ts";

export type AcpEndpointEntry = {
  endpointId: string;
  baseUrl: string;
  label?: string;
  tags?: string[];
  createdAt?: string;
  updatedAt?: string;
};

export type AcpEndpointsState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  endpointsLoading: boolean;
  endpointsError: string | null;
  endpointsList: AcpEndpointEntry[];
  endpointsSyncing: boolean;
  endpointsSyncError: string | null;
  endpointsSyncResult: { added: number; updated: number; removed: number; total: number } | null;
  lastError: string | null;
};

export async function loadEndpoints(state: AcpEndpointsState) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.endpointsLoading) {
    return;
  }
  state.endpointsLoading = true;
  state.endpointsError = null;
  try {
    const res = await state.client.request<{ items?: AcpEndpointEntry[] }>(
      "acp.endpoints.list",
      {},
    );
    state.endpointsList = Array.isArray(res.items) ? res.items : [];
  } catch (err) {
    state.endpointsError = err instanceof Error ? err.message : String(err);
  } finally {
    state.endpointsLoading = false;
  }
}

export async function syncEndpoints(state: AcpEndpointsState, controlPlaneUrl: string) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.endpointsSyncing) {
    return;
  }
  state.endpointsSyncing = true;
  state.endpointsSyncError = null;
  state.endpointsSyncResult = null;
  try {
    const res = await state.client.request<{
      ok: boolean;
      added: number;
      updated: number;
      removed: number;
      total: number;
    }>("acp.endpoints.sync", { controlPlaneUrl, removeStale: true });
    state.endpointsSyncResult = {
      added: res.added,
      updated: res.updated,
      removed: res.removed,
      total: res.total,
    };
    await loadEndpoints(state);
  } catch (err) {
    state.endpointsSyncError = err instanceof Error ? err.message : String(err);
  } finally {
    state.endpointsSyncing = false;
  }
}

export async function deleteEndpoint(state: AcpEndpointsState, endpointId: string) {
  if (!state.client || !state.connected) {
    return;
  }
  try {
    await state.client.request("acp.endpoints.delete", { endpointId });
    await loadEndpoints(state);
  } catch (err) {
    state.endpointsError = err instanceof Error ? err.message : String(err);
  }
}
