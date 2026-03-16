import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TasksStore } from "./tasks-store.js";

describe("TasksStore", () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tasks-store-test-"));
    storePath = path.join(tmpDir, "tasks.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates, updates, and reloads tasks", async () => {
    const store = new TasksStore(storePath);
    await store.init();
    const created = store.create({
      id: "task-1",
      title: "Implement feature",
      status: "queued",
      nodes: {
        plan: {
          nodeId: "plan",
          roleId: "planner",
          targetId: "codely-local",
          task: "Plan the work.",
          status: "queued",
        },
      },
      edges: [],
      createdAt: 1,
      updatedAt: 1,
    });

    expect(created.id).toBe("task-1");
    const updatedNode = store.updateNode("task-1", "plan", {
      status: "running",
      sessionKey: "agent:codely:acp:task:1",
    });
    expect(updatedNode?.node.status).toBe("running");
    expect(updatedNode?.node.sessionKey).toBe("agent:codely:acp:task:1");

    const updatedTask = store.updateStatus("task-1", "running");
    expect(updatedTask?.status).toBe("running");

    const reloaded = new TasksStore(storePath);
    await reloaded.init();
    expect(reloaded.get("task-1")?.status).toBe("running");
    expect(reloaded.get("task-1")?.nodes.plan.status).toBe("running");
  });

  it("deletes tasks", async () => {
    const store = new TasksStore(storePath);
    await store.init();
    store.create({
      id: "task-delete",
      title: "Delete me",
      status: "queued",
      nodes: {},
      edges: [],
      createdAt: 1,
      updatedAt: 1,
    });

    expect(store.delete("task-delete")).toBe(true);
    expect(store.delete("task-delete")).toBe(false);
    expect(store.get("task-delete")).toBeNull();
  });
});
