import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RolesStore } from "../task-orchestration/roles-store.js";
import { createRolesHandlers } from "./roles.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function makeRespond() {
  return vi.fn() as unknown as GatewayRequestHandlerOptions["respond"];
}

async function callHandler(
  handlers: ReturnType<typeof createRolesHandlers>,
  method: string,
  params: Record<string, unknown>,
) {
  const respond = makeRespond();
  await handlers[method]({
    params,
    respond,
    req: {} as GatewayRequestHandlerOptions["req"],
    client: null,
    isWebchatConnect: () => false,
    context: {} as GatewayRequestHandlerOptions["context"],
  });
  return respond;
}

describe("createRolesHandlers", () => {
  let tmpDir: string;
  let store: RolesStore;
  let handlers: ReturnType<typeof createRolesHandlers>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "roles-handlers-test-"));
    store = new RolesStore(path.join(tmpDir, "roles.json"));
    await store.init();
    handlers = createRolesHandlers({ store });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates and retrieves roles", async () => {
    const createRespond = await callHandler(handlers, "roles.create", {
      roleId: "reviewer",
      title: "Reviewer",
      preamble: "Review carefully.",
    });
    expect(createRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        role: expect.objectContaining({ roleId: "reviewer" }),
      }),
    );

    const listRespond = await callHandler(handlers, "roles.list", {});
    expect(listRespond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        items: [expect.objectContaining({ roleId: "reviewer" })],
      }),
    );
  });

  it("rejects invalid role payloads", async () => {
    const respond = await callHandler(handlers, "roles.create", {
      roleId: "reviewer",
      title: "Reviewer",
    });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });
});
