import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { OpenClawPluginServiceContext } from "openclaw/plugin-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { getAcpRuntimeBackend } from "../../../src/acp/runtime/registry.js";
import {
  createCodelyControlPlaneService,
  createCodelyControlPlaneState,
  resolveCodelyEndpointStorePath,
} from "./control-plane-service.js";

function createServiceContext(stateDir: string, backend: string): OpenClawPluginServiceContext {
  return {
    config: {
      acp: {
        enabled: true,
        backend,
      },
    },
    workspaceDir: stateDir,
    stateDir,
    logger: {
      info() {},
      warn() {},
      error() {},
      debug() {},
    },
  };
}

describe("createCodelyControlPlaneService", () => {
  const startedServices: Array<{
    stop: (ctx: OpenClawPluginServiceContext) => Promise<void> | void;
    ctx: OpenClawPluginServiceContext;
  }> = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (startedServices.length > 0) {
      const entry = startedServices.pop();
      await entry?.stop(entry.ctx);
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("initializes the endpoint store and registers codely-acp-ws when selected", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-codely-control-plane-"));
    tempDirs.push(stateDir);
    const state = createCodelyControlPlaneState();
    const service = createCodelyControlPlaneService({ state });
    const ctx = createServiceContext(stateDir, "codely-acp-ws");

    await service.start(ctx);
    if (service.stop) {
      startedServices.push({ stop: service.stop, ctx });
    }

    expect(state.getEndpointStore()).not.toBeNull();
    expect(fs.existsSync(path.dirname(resolveCodelyEndpointStorePath(stateDir)))).toBe(true);

    const backend = getAcpRuntimeBackend("codely-acp-ws");
    expect(backend).toBeTruthy();
    expect(typeof backend?.runtime.doctor).toBe("function");
    await expect(backend!.runtime.doctor!()).resolves.toMatchObject({
      ok: false,
      code: "ACP_BACKEND_UNAVAILABLE",
    });
  });

  it("keeps endpoint management available and registers ws runtime for explicit target routing", async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "openclaw-codely-control-plane-"));
    tempDirs.push(stateDir);
    const state = createCodelyControlPlaneState();
    const service = createCodelyControlPlaneService({ state });
    const ctx = createServiceContext(stateDir, "codely-acp");

    await service.start(ctx);
    if (service.stop) {
      startedServices.push({ stop: service.stop, ctx });
    }

    expect(state.getEndpointStore()).not.toBeNull();
    const backend = getAcpRuntimeBackend("codely-acp-ws");
    expect(backend).toBeTruthy();
    await expect(backend!.runtime.doctor!()).resolves.toMatchObject({
      ok: false,
      code: "ACP_BACKEND_UNAVAILABLE",
    });
  });
});
