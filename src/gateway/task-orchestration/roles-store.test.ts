import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RolesStore } from "./roles-store.js";

describe("RolesStore", () => {
  let tmpDir: string;
  let storePath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roles-store-test-"));
    storePath = path.join(tmpDir, "roles.json");
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("initializes an empty store when the file does not exist", async () => {
    const store = new RolesStore(storePath);
    await store.init();
    expect(store.list()).toEqual([]);
  });

  it("creates and retrieves a role", async () => {
    const store = new RolesStore(storePath);
    await store.init();
    store.set({
      roleId: "planner",
      title: "Planner",
      preamble: "Break the work into steps first.",
      labels: ["plan"],
    });

    expect(store.get("planner")).toEqual({
      roleId: "planner",
      title: "Planner",
      preamble: "Break the work into steps first.",
      labels: ["plan"],
    });
  });

  it("persists and reloads roles", async () => {
    const storeA = new RolesStore(storePath);
    await storeA.init();
    storeA.set({
      roleId: "reviewer",
      title: "Reviewer",
      preamble: "Review the proposed changes and risks.",
    });

    const storeB = new RolesStore(storePath);
    await storeB.init();
    expect(storeB.list()).toEqual([
      {
        roleId: "reviewer",
        title: "Reviewer",
        preamble: "Review the proposed changes and risks.",
      },
    ]);
  });

  it("deletes a role", async () => {
    const store = new RolesStore(storePath);
    await store.init();
    store.set({
      roleId: "coder",
      title: "Coder",
      preamble: "Implement the requested change.",
    });

    expect(store.delete("coder")).toBe(true);
    expect(store.delete("coder")).toBe(false);
    expect(store.get("coder")).toBeNull();
  });
});
