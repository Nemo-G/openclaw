import { describe, expect, it, vi } from "vitest";
import { loadEndpoints, syncEndpoints, deleteEndpoint } from "./acp-endpoints.ts";
import type { AcpEndpointsState } from "./acp-endpoints.ts";

function createState(): { state: AcpEndpointsState; request: ReturnType<typeof vi.fn> } {
  const request = vi.fn();
  const state: AcpEndpointsState = {
    client: { request } as unknown as AcpEndpointsState["client"],
    connected: true,
    endpointsLoading: false,
    endpointsError: null,
    endpointsList: [],
    endpointsSyncing: false,
    endpointsSyncError: null,
    endpointsSyncResult: null,
    lastError: null,
  };
  return { state, request };
}

describe("loadEndpoints", () => {
  it("loads endpoint list from gateway", async () => {
    const { state, request } = createState();
    const items = [
      { endpointId: "ep-1", baseUrl: "http://host1:4040", label: "Host 1" },
      { endpointId: "ep-2", baseUrl: "http://host2:4040", label: "Host 2" },
    ];
    request.mockResolvedValue({ items });

    await loadEndpoints(state);

    expect(request).toHaveBeenCalledWith("acp.endpoints.list", {});
    expect(state.endpointsList).toEqual(items);
    expect(state.endpointsError).toBeNull();
    expect(state.endpointsLoading).toBe(false);
  });

  it("captures errors", async () => {
    const { state, request } = createState();
    request.mockRejectedValue(new Error("unavailable"));

    await loadEndpoints(state);

    expect(state.endpointsList).toEqual([]);
    expect(state.endpointsError).toContain("unavailable");
    expect(state.endpointsLoading).toBe(false);
  });

  it("skips when not connected", async () => {
    const { state, request } = createState();
    state.connected = false;

    await loadEndpoints(state);

    expect(request).not.toHaveBeenCalled();
  });

  it("skips when already loading", async () => {
    const { state, request } = createState();
    state.endpointsLoading = true;

    await loadEndpoints(state);

    expect(request).not.toHaveBeenCalled();
  });

  it("handles missing items array gracefully", async () => {
    const { state, request } = createState();
    request.mockResolvedValue({});

    await loadEndpoints(state);

    expect(state.endpointsList).toEqual([]);
  });
});

describe("syncEndpoints", () => {
  it("syncs from control-plane and refreshes list", async () => {
    const { state, request } = createState();
    request
      .mockResolvedValueOnce({ ok: true, added: 3, updated: 1, removed: 0, total: 4 })
      .mockResolvedValueOnce({
        items: [
          { endpointId: "ep-1", baseUrl: "http://h1" },
          { endpointId: "ep-2", baseUrl: "http://h2" },
        ],
      });

    await syncEndpoints(state, "http://10.86.98.137:4040");

    expect(request).toHaveBeenCalledWith("acp.endpoints.sync", {
      controlPlaneUrl: "http://10.86.98.137:4040",
      removeStale: true,
    });
    expect(state.endpointsSyncResult).toEqual({ added: 3, updated: 1, removed: 0, total: 4 });
    expect(state.endpointsSyncing).toBe(false);
    expect(state.endpointsSyncError).toBeNull();
    expect(state.endpointsList).toHaveLength(2);
  });

  it("captures sync errors", async () => {
    const { state, request } = createState();
    request.mockRejectedValue(new Error("network failure"));

    await syncEndpoints(state, "http://bad-host");

    expect(state.endpointsSyncError).toContain("network failure");
    expect(state.endpointsSyncResult).toBeNull();
    expect(state.endpointsSyncing).toBe(false);
  });

  it("skips when not connected", async () => {
    const { state, request } = createState();
    state.connected = false;

    await syncEndpoints(state, "http://host");

    expect(request).not.toHaveBeenCalled();
  });

  it("skips when already syncing", async () => {
    const { state, request } = createState();
    state.endpointsSyncing = true;

    await syncEndpoints(state, "http://host");

    expect(request).not.toHaveBeenCalled();
  });
});

describe("deleteEndpoint", () => {
  it("deletes endpoint and refreshes list", async () => {
    const { state, request } = createState();
    request.mockResolvedValueOnce({ ok: true, deleted: true }).mockResolvedValueOnce({ items: [] });

    await deleteEndpoint(state, "ep-1");

    expect(request).toHaveBeenCalledWith("acp.endpoints.delete", { endpointId: "ep-1" });
    expect(state.endpointsList).toEqual([]);
  });

  it("captures delete errors", async () => {
    const { state, request } = createState();
    request.mockRejectedValue(new Error("not found"));

    await deleteEndpoint(state, "ep-999");

    expect(state.endpointsError).toContain("not found");
  });

  it("skips when not connected", async () => {
    const { state, request } = createState();
    state.connected = false;

    await deleteEndpoint(state, "ep-1");

    expect(request).not.toHaveBeenCalled();
  });
});
