import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AcpEndpointStore } from "../acp-endpoints/store.js";
import { createAcpEndpointHandlers } from "./acp-endpoints.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function makeRespond() {
  return vi.fn() as unknown as GatewayRequestHandlerOptions["respond"];
}

function callHandler(
  handlers: ReturnType<typeof createAcpEndpointHandlers>,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = makeRespond();
  const result = handlers[method]({
    params,
    respond,
    req: {} as GatewayRequestHandlerOptions["req"],
    client: null,
    isWebchatConnect: () => false,
    context: {} as GatewayRequestHandlerOptions["context"],
  });
  return { respond, result };
}

describe("createAcpEndpointHandlers", () => {
  let store: {
    list: ReturnType<typeof vi.fn>;
    patch: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
    syncFrom: ReturnType<typeof vi.fn>;
  };
  let handlers: ReturnType<typeof createAcpEndpointHandlers>;

  beforeEach(() => {
    store = {
      list: vi.fn(() => [{ endpointId: "ep1", baseUrl: "http://x" }]),
      patch: vi.fn((e) => e),
      delete: vi.fn(() => true),
      syncFrom: vi.fn(() => ({ added: 1, updated: 0, removed: 0 })),
    };
    handlers = createAcpEndpointHandlers({
      getEndpointStore: () => store as unknown as AcpEndpointStore,
    });
  });

  it("lists endpoints", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.list", {});
    expect(respond).toHaveBeenCalledWith(true, {
      items: [{ endpointId: "ep1", baseUrl: "http://x" }],
    });
  });

  it("returns error when store is null on list", () => {
    handlers = createAcpEndpointHandlers({ getEndpointStore: () => null });
    const { respond } = callHandler(handlers, "acp.endpoints.list", {});
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "UNAVAILABLE" }),
    );
  });

  it("patches an endpoint", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.patch", {
      endpointId: "ep2",
      baseUrl: "http://new/",
      label: "Test",
    });
    expect(store.patch).toHaveBeenCalledWith({
      endpointId: "ep2",
      baseUrl: "http://new",
      wsPath: undefined,
      wsUrl: undefined,
      label: "Test",
      tags: undefined,
    });
    expect(respond).toHaveBeenCalledWith(true, expect.objectContaining({ ok: true }));
  });

  it("rejects patch with missing endpointId", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.patch", {
      baseUrl: "http://x",
    });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(store.patch).not.toHaveBeenCalled();
  });

  it("rejects patch with missing baseUrl", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.patch", {
      endpointId: "ep1",
    });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("deletes an endpoint", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.delete", {
      endpointId: "ep1",
    });
    expect(store.delete).toHaveBeenCalledWith("ep1");
    expect(respond).toHaveBeenCalledWith(true, { ok: true, deleted: true });
  });

  it("rejects delete with missing endpointId", () => {
    const { respond } = callHandler(handlers, "acp.endpoints.delete", {});
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(store.delete).not.toHaveBeenCalled();
  });

  it("rejects sync with missing controlPlaneUrl", async () => {
    const { respond, result } = callHandler(handlers, "acp.endpoints.sync", {});
    await result;
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("rejects sync with empty controlPlaneUrl", async () => {
    const { respond, result } = callHandler(handlers, "acp.endpoints.sync", {
      controlPlaneUrl: "   ",
    });
    await result;
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("sync fetches and calls syncFrom", async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        endpoints: [{ id: "ep1", baseUrl: "http://remote" }],
      }),
    });
    vi.stubGlobal("fetch", mockFetch);

    store.list.mockReturnValue([{ endpointId: "ep1" }]);
    const { respond, result } = callHandler(handlers, "acp.endpoints.sync", {
      controlPlaneUrl: "http://ctrl:4040/",
    });
    await result;

    expect(mockFetch).toHaveBeenCalledWith("http://ctrl:4040/__codely__/control-plane/registry");
    expect(store.syncFrom).toHaveBeenCalledWith([{ id: "ep1", baseUrl: "http://remote" }], {
      removeStale: false,
      controlPlaneUrl: "http://ctrl:4040",
    });
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({ ok: true, added: 1, total: 1 }),
    );
    vi.unstubAllGlobals();
  });

  it("sync handles fetch failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("network down")));
    const { respond, result } = callHandler(handlers, "acp.endpoints.sync", {
      controlPlaneUrl: "http://ctrl:4040",
    });
    await result;
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "UNAVAILABLE" }),
    );
    vi.unstubAllGlobals();
  });

  it("sync handles non-ok HTTP response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const { respond, result } = callHandler(handlers, "acp.endpoints.sync", {
      controlPlaneUrl: "http://ctrl:4040",
    });
    await result;
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "UNAVAILABLE", message: expect.stringContaining("500") }),
    );
    vi.unstubAllGlobals();
  });
});
