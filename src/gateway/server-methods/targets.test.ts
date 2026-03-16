import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AcpSessionManager } from "../../acp/control-plane/manager.js";
import { TargetsStore } from "../task-orchestration/targets-store.js";
import { createTargetsHandlers } from "./targets.js";
import type { GatewayRequestHandlerOptions } from "./types.js";

function makeRespond() {
  return vi.fn() as unknown as GatewayRequestHandlerOptions["respond"];
}

function callHandler(
  handlers: ReturnType<typeof createTargetsHandlers>,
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

describe("createTargetsHandlers", () => {
  let tmpDir: string;
  let store: TargetsStore;
  let manager: AcpSessionManager;
  let initializeSession: ReturnType<typeof vi.fn>;
  let closeSession: ReturnType<typeof vi.fn>;
  let handlers: ReturnType<typeof createTargetsHandlers>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "targets-handlers-test-"));
    store = new TargetsStore(path.join(tmpDir, "targets.json"));
    await store.init();
    initializeSession = vi.fn(async () => ({
      runtime: {} as never,
      handle: {
        sessionKey: "probe-session",
        backend: "codely-acp-ws",
        runtimeSessionName: "runtime-probe",
      },
      meta: {
        backend: "codely-acp-ws",
        agent: "codely",
        runtimeSessionName: "runtime-probe",
        mode: "persistent",
        state: "idle",
        lastActivityAt: Date.now(),
      },
    }));
    closeSession = vi.fn(async () => ({
      runtimeClosed: true,
      metaCleared: true,
    }));
    manager = {
      initializeSession,
      closeSession,
    } as unknown as AcpSessionManager;
    handlers = createTargetsHandlers({
      store,
      acpManager: manager,
      cfg: () => ({ acp: { enabled: true, backend: "codely-acp-ws" } }),
    });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates and lists targets", () => {
    const create = callHandler(handlers, "targets.create", {
      targetId: "remote-codely",
      backendId: "codely-acp-ws",
      agentId: "codely",
      cwd: "/srv/project",
      remoteEndpointId: "endpoint-1",
    });
    expect(create.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        target: expect.objectContaining({
          targetId: "remote-codely",
          remoteEndpointId: "endpoint-1",
        }),
      }),
    );

    const list = callHandler(handlers, "targets.list", {});
    expect(list.respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        items: [
          expect.objectContaining({
            targetId: "remote-codely",
          }),
        ],
      }),
    );
  });

  it("rejects invalid create payloads", () => {
    const { respond } = callHandler(handlers, "targets.create", {
      targetId: "broken",
      backendId: "codely-acp",
    });
    expect(respond).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
  });

  it("probes a target by initializing and closing a session", async () => {
    store.set({
      targetId: "probe-target",
      backendId: "codely-acp-ws",
      agentId: "codely",
      cwd: "/srv/project",
      remoteEndpointId: "endpoint-1",
      env: { OPENCLAW_TARGET_ENV: "acceptance" },
    });

    const { respond, result } = callHandler(handlers, "targets.probe", {
      targetId: "probe-target",
    });
    await result;

    expect(initializeSession).toHaveBeenCalledWith(
      expect.objectContaining({
        backendId: "codely-acp-ws",
        env: { OPENCLAW_TARGET_ENV: "acceptance" },
        runtimeOptions: {
          cwd: "/srv/project",
          remoteEndpointId: "endpoint-1",
        },
      }),
    );
    expect(closeSession).toHaveBeenCalled();
    expect(respond).toHaveBeenCalledWith(
      true,
      expect.objectContaining({
        ok: true,
        backend: "codely-acp-ws",
      }),
    );
  });
});
