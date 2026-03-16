import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TargetsStore } from "./targets-store.js";

describe("TargetsStore", () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "targets-store-test-"));
    storePath = path.join(tmpDir, "targets.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("initializes an empty store when the file does not exist", async () => {
    const store = new TargetsStore(storePath);
    await store.init();
    expect(store.list()).toEqual([]);
  });

  it("creates and retrieves a target", async () => {
    const store = new TargetsStore(storePath);
    await store.init();

    store.set({
      targetId: "codely-local",
      backendId: "codely-acp",
      agentId: "codely",
      cwd: "/tmp/workspace",
      concurrency: { maxActiveRuns: 2 },
    });

    expect(store.get("codely-local")).toEqual({
      targetId: "codely-local",
      backendId: "codely-acp",
      agentId: "codely",
      cwd: "/tmp/workspace",
      concurrency: { maxActiveRuns: 2 },
    });
  });

  it("persists and reloads targets", async () => {
    const storeA = new TargetsStore(storePath);
    await storeA.init();
    storeA.set({
      targetId: "remote-codely",
      backendId: "codely-acp-ws",
      agentId: "codely",
      cwd: "/srv/project",
      remoteEndpointId: "endpoint-1",
      env: { OPENCLAW_PROFILE: "acceptance" },
    });

    const storeB = new TargetsStore(storePath);
    await storeB.init();
    expect(storeB.list()).toEqual([
      {
        targetId: "remote-codely",
        backendId: "codely-acp-ws",
        agentId: "codely",
        cwd: "/srv/project",
        remoteEndpointId: "endpoint-1",
        env: { OPENCLAW_PROFILE: "acceptance" },
      },
    ]);
  });

  it("deletes a target", async () => {
    const store = new TargetsStore(storePath);
    await store.init();
    store.set({
      targetId: "delete-me",
      backendId: "codely-cli",
      agentId: "codely",
      cwd: "/tmp/delete",
    });

    expect(store.delete("delete-me")).toBe(true);
    expect(store.delete("delete-me")).toBe(false);
    expect(store.get("delete-me")).toBeNull();
  });
});
