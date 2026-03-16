import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi, beforeEach } from "vitest";

const hoisted = vi.hoisted(() => ({
  spawn: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: (...args: unknown[]) => hoisted.spawn(...args),
  };
});

vi.mock("@agentclientprotocol/sdk", () => ({
  PROTOCOL_VERSION: 1,
  ndJsonStream: () => ({}),
  ClientSideConnection: class {
    async initialize() {}
    async newSession() {
      return { sessionId: "session-1" };
    }
    async prompt() {
      return { stopReason: "end_turn" };
    }
    async cancel() {}
    async closeSession() {}
  },
}));

const { CodelyAcpRuntime } = await import("./runtime.js");

describe("CodelyAcpRuntime", () => {
  beforeEach(() => {
    hoisted.spawn.mockReset();
    hoisted.spawn.mockImplementation(() => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough;
        stdout: PassThrough;
        killed: boolean;
        kill: () => boolean;
      };
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };
      return child;
    });
  });

  it("passes target env through to the spawned codely ACP process", async () => {
    const runtime = new CodelyAcpRuntime({
      command: "codely",
      cwd: "/tmp/workspace",
      yolo: true,
    });

    await runtime.ensureSession({
      sessionKey: "env-test",
      agent: "codely",
      mode: "persistent",
      env: { OPENCLAW_TARGET_ENV: "from-target" },
    });

    expect(hoisted.spawn).toHaveBeenCalledWith(
      "codely",
      expect.any(Array),
      expect.objectContaining({
        env: expect.objectContaining({
          OPENCLAW_TARGET_ENV: "from-target",
        }),
      }),
    );
  });
});
