import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AcpEndpointStore } from "./store.js";

describe("AcpEndpointStore", () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "acp-ep-store-test-"));
    storePath = path.join(tmpDir, "acp-endpoints.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("initializes empty store when file does not exist", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();
    expect(store.list()).toEqual([]);
  });

  it("patches and retrieves an endpoint", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    const result = store.patch({
      endpointId: "ep-1",
      baseUrl: "http://10.0.0.1:3939",
      label: "Worker 1",
      tags: ["gpu"],
    });

    expect(result.endpointId).toBe("ep-1");
    expect(result.baseUrl).toBe("http://10.0.0.1:3939");
    expect(result.label).toBe("Worker 1");
    expect(result.createdAt).toBeTruthy();
    expect(result.updatedAt).toBeTruthy();

    const retrieved = store.getById("ep-1");
    expect(retrieved?.endpointId).toBe("ep-1");
    expect(retrieved?.baseUrl).toBe("http://10.0.0.1:3939");
  });

  it("upserts on patch with same endpointId", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939", label: "v1" });
    const updated = store.patch({
      endpointId: "ep-1",
      baseUrl: "http://10.0.0.2:3939",
      label: "v2",
    });

    expect(updated.baseUrl).toBe("http://10.0.0.2:3939");
    expect(updated.label).toBe("v2");
    expect(store.list()).toHaveLength(1);
  });

  it("deletes an endpoint", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939" });
    expect(store.delete("ep-1")).toBe(true);
    expect(store.list()).toHaveLength(0);
    expect(store.delete("ep-1")).toBe(false);
  });

  it("persists to disk and reloads", async () => {
    const store1 = new AcpEndpointStore(storePath);
    await store1.init();
    store1.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939", label: "Worker 1" });
    store1.patch({ endpointId: "ep-2", baseUrl: "http://10.0.0.2:3939", label: "Worker 2" });

    const store2 = new AcpEndpointStore(storePath);
    await store2.init();
    expect(store2.list()).toHaveLength(2);
    expect(store2.getById("ep-1")?.label).toBe("Worker 1");
    expect(store2.getById("ep-2")?.label).toBe("Worker 2");
  });

  it("resolves wsUrl from baseUrl", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939" });
    const wsUrl = store.resolveWsUrl("ep-1");
    expect(wsUrl).toBe("ws://10.0.0.1:3939/ws");
  });

  it("resolves explicit wsUrl when provided", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    store.patch({
      endpointId: "ep-1",
      baseUrl: "http://10.0.0.1:3939",
      wsUrl: "ws://custom:9999/custom-ws",
    });
    expect(store.resolveWsUrl("ep-1")).toBe("ws://custom:9999/custom-ws");
  });

  it("resolves wsUrl with custom wsPath", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();

    store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939", wsPath: "/acp" });
    expect(store.resolveWsUrl("ep-1")).toBe("ws://10.0.0.1:3939/acp");
  });

  it("returns undefined for unknown endpoint wsUrl", async () => {
    const store = new AcpEndpointStore(storePath);
    await store.init();
    expect(store.resolveWsUrl("nonexistent")).toBeUndefined();
  });

  describe("syncFrom", () => {
    it("adds new endpoints from external source", async () => {
      const store = new AcpEndpointStore(storePath);
      await store.init();

      const result = store.syncFrom([
        { id: "ep-1", name: "Worker 1", baseUrl: "http://10.0.0.1:3939/", tags: ["gpu"] },
        { id: "ep-2", name: "Worker 2", baseUrl: "http://10.0.0.2:3939/", tags: [] },
      ]);

      expect(result.added).toBe(2);
      expect(result.updated).toBe(0);
      expect(result.removed).toBe(0);
      expect(store.list()).toHaveLength(2);
      // trailing slash should be stripped
      expect(store.getById("ep-1")?.baseUrl).toBe("http://10.0.0.1:3939");
    });

    it("updates existing and adds new", async () => {
      const store = new AcpEndpointStore(storePath);
      await store.init();
      store.patch({ endpointId: "ep-1", baseUrl: "http://10.0.0.1:3939", label: "old" });

      const result = store.syncFrom([
        { id: "ep-1", name: "Updated", baseUrl: "http://10.0.0.1:3939" },
        { id: "ep-3", name: "New", baseUrl: "http://10.0.0.3:3939" },
      ]);

      expect(result.added).toBe(1);
      expect(result.updated).toBe(1);
      expect(store.getById("ep-1")?.label).toBe("Updated");
      expect(store.list()).toHaveLength(2);
    });

    it("removes stale endpoints when removeStale is true", async () => {
      const store = new AcpEndpointStore(storePath);
      await store.init();
      store.patch({ endpointId: "ep-old", baseUrl: "http://10.0.0.99:3939" });

      const result = store.syncFrom(
        [{ id: "ep-new", name: "New", baseUrl: "http://10.0.0.1:3939" }],
        { removeStale: true },
      );

      expect(result.removed).toBe(1);
      expect(store.getById("ep-old")).toBeUndefined();
      expect(store.list()).toHaveLength(1);
    });

    it("stores and uses controlPlaneUrl for proxy WS resolution", async () => {
      const store = new AcpEndpointStore(storePath);
      await store.init();

      store.syncFrom([{ id: "ep-1", name: "Worker", baseUrl: "http://10.0.0.1:3939" }], {
        controlPlaneUrl: "http://10.86.98.137:4040",
      });

      expect(store.controlPlaneUrl).toBe("http://10.86.98.137:4040");
      const wsUrl = store.resolveWsUrl("ep-1");
      expect(wsUrl).toBe("ws://10.86.98.137:4040/__codely__/control-plane/ws/ep-1");
    });

    it("persists and reloads controlPlaneUrl", async () => {
      const store1 = new AcpEndpointStore(storePath);
      await store1.init();
      store1.syncFrom([{ id: "ep-1", name: "Worker", baseUrl: "http://10.0.0.1:3939" }], {
        controlPlaneUrl: "http://10.86.98.137:4040/",
      });

      const store2 = new AcpEndpointStore(storePath);
      await store2.init();
      expect(store2.controlPlaneUrl).toBe("http://10.86.98.137:4040");
      expect(store2.resolveWsUrl("ep-1")).toBe(
        "ws://10.86.98.137:4040/__codely__/control-plane/ws/ep-1",
      );
    });
  });
});
