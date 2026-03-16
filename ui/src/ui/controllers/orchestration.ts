import type { GatewayBrowserClient } from "../gateway.ts";
import type { ChatOrchestrationBinding, OrchestrationCatalogResult } from "../types.ts";

export type OrchestrationState = {
  client: GatewayBrowserClient | null;
  connected: boolean;
  sessionKey: string;
  orchestrationCatalogLoading: boolean;
  orchestrationCatalogError: string | null;
  orchestrationCatalog: OrchestrationCatalogResult | null;
  chatOrchestration: ChatOrchestrationBinding | null;
};

export async function loadOrchestrationCatalog(state: OrchestrationState) {
  if (!state.client || !state.connected) {
    return;
  }
  if (state.orchestrationCatalogLoading) {
    return;
  }
  state.orchestrationCatalogLoading = true;
  state.orchestrationCatalogError = null;
  try {
    const res = await state.client.request<OrchestrationCatalogResult>("orchestration.catalog", {});
    state.orchestrationCatalog = res ?? null;
  } catch (err) {
    state.orchestrationCatalogError = String(err);
  } finally {
    state.orchestrationCatalogLoading = false;
  }
}

export async function setChatOrchestrationBinding(
  state: OrchestrationState,
  binding: ChatOrchestrationBinding | null,
) {
  if (!state.client || !state.connected) {
    return;
  }
  state.orchestrationCatalogError = null;
  try {
    const res = await state.client.request<{
      ok: true;
      sessionKey: string;
      orchestration?: ChatOrchestrationBinding;
    }>("chat.orchestration.set", {
      sessionKey: state.sessionKey,
      roleId: binding?.roleId ?? null,
      plannerTargetId: binding?.plannerTargetId ?? null,
      plannerMode: binding?.plannerMode ?? null,
    });
    state.chatOrchestration = res.orchestration ?? null;
  } catch (err) {
    state.orchestrationCatalogError = String(err);
  }
}
