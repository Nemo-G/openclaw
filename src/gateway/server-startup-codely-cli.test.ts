import { writeFileSync, chmodSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { __testing as registryTesting } from "../acp/runtime/registry.js";
import { getAcpRuntimeBackend } from "../acp/runtime/registry.js";
import {
  CodelyCliRuntime,
  startBuiltinCodelyCliBackend,
  stopBuiltinCodelyCliBackend,
} from "./server-startup-codely-cli.js";

beforeEach(() => {
  registryTesting.resetAcpRuntimeBackendsForTests();
});
afterEach(() => {
  stopBuiltinCodelyCliBackend();
  registryTesting.resetAcpRuntimeBackendsForTests();
});

describe("CodelyCliRuntime", () => {
  it("registers the codely-cli backend even when another default ACP backend is selected", async () => {
    startBuiltinCodelyCliBackend({
      cfg: { acp: { enabled: true, backend: "codely-acp" } } as never,
      log: { info: () => {}, warn: () => {} },
    });

    const backend = getAcpRuntimeBackend("codely-cli");
    expect(backend).toBeTruthy();
    expect(backend?.id).toBe("codely-cli");
  });

  it("ensureSession creates a session handle", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const handle = await runtime.ensureSession({
      sessionKey: "test-key",
      agent: "main",
      mode: "persistent",
    });
    expect(handle.sessionKey).toBe("test-key");
    expect(handle.backend).toBe("codely-cli");
  });

  it("ensureSession reuses existing session", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const h1 = await runtime.ensureSession({
      sessionKey: "reuse",
      agent: "main",
      mode: "persistent",
    });
    const h2 = await runtime.ensureSession({
      sessionKey: "reuse",
      agent: "main",
      mode: "persistent",
    });
    expect(h1.sessionKey).toBe(h2.sessionKey);
    expect(h1.backend).toBe(h2.backend);
  });

  it("ensureSession throws when sessionKey is empty", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    await expect(
      runtime.ensureSession({ sessionKey: "", agent: "main", mode: "persistent" }),
    ).rejects.toThrow(/session key is required/i);
  });

  it("runTurn streams stdout as text_delta events (plain fallback)", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const handle = await runtime.ensureSession({
      sessionKey: "stream-test",
      agent: "main",
      mode: "persistent",
      cwd: "/tmp",
    });

    const events: Array<{ type: string; text?: string }> = [];
    for await (const event of runtime.runTurn({
      handle,
      text: "hello world",
      mode: "prompt",
      requestId: "r1",
    })) {
      events.push(event);
    }

    expect(events.length).toBeGreaterThanOrEqual(2);
    const textEvents = events.filter((e) => e.type === "text_delta");
    expect(textEvents.length).toBeGreaterThan(0);
    const doneEvents = events.filter((e) => e.type === "done");
    expect(doneEvents.length).toBe(1);
  });

  it("runTurn parses stream-json output correctly", async () => {
    const scriptPath = join(tmpdir(), `codely-test-stream-json-${Date.now()}.sh`);
    const lines = [
      JSON.stringify({ type: "init", session_id: "s1" }),
      JSON.stringify({ type: "message", role: "user", content: "hi", delta: false }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: "Hello",
        reasoning_content: "",
        delta: true,
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: " there",
        reasoning_content: "",
        delta: true,
      }),
      JSON.stringify({
        type: "message",
        role: "assistant",
        content: "",
        reasoning_content: "thinking",
        delta: true,
      }),
      JSON.stringify({ type: "result", session_id: "s1" }),
    ];
    writeFileSync(scriptPath, `#!/bin/sh\n${lines.map((l) => `echo '${l}'`).join("\n")}\n`);
    chmodSync(scriptPath, 0o755);

    try {
      const runtime = new CodelyCliRuntime({ command: scriptPath });
      const handle = await runtime.ensureSession({
        sessionKey: "json-test",
        agent: "main",
        mode: "persistent",
        cwd: "/tmp",
      });

      const events: Array<{ type: string; text?: string; stream?: string }> = [];
      for await (const event of runtime.runTurn({
        handle,
        text: "hi",
        mode: "prompt",
        requestId: "rj",
      })) {
        events.push(event);
      }

      const textDeltas = events.filter((e) => e.type === "text_delta");
      const outputDeltas = textDeltas.filter((e) => e.stream === "output");
      const thoughtDeltas = textDeltas.filter((e) => e.stream === "thought");
      expect(outputDeltas.map((e) => e.text)).toEqual(["Hello", " there"]);
      expect(thoughtDeltas.map((e) => e.text)).toEqual(["thinking"]);
      const doneEvents = events.filter((e) => e.type === "done");
      expect(doneEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      try {
        unlinkSync(scriptPath);
      } catch {
        /* ignore */
      }
    }
  });

  it("passes target env through to the spawned codely process", async () => {
    const scriptPath = join(tmpdir(), `codely-test-env-${Date.now()}.sh`);
    writeFileSync(
      scriptPath,
      [
        "#!/bin/sh",
        'printf \'%s\\n\' "{\\"type\\":\\"message\\",\\"role\\":\\"assistant\\",\\"content\\":\\"$OPENCLAW_TARGET_ENV\\",\\"delta\\":true}"',
        'printf \'%s\\n\' "{\\"type\\":\\"result\\",\\"session_id\\":\\"env-session\\"}"',
      ].join("\n"),
    );
    chmodSync(scriptPath, 0o755);

    try {
      const runtime = new CodelyCliRuntime({ command: scriptPath });
      const handle = await runtime.ensureSession({
        sessionKey: "env-test",
        agent: "main",
        mode: "persistent",
        env: { OPENCLAW_TARGET_ENV: "from-target" },
      });

      const events: Array<{ type: string; text?: string; stream?: string }> = [];
      for await (const event of runtime.runTurn({
        handle,
        text: "env",
        mode: "prompt",
        requestId: "env-run",
      })) {
        events.push(event);
      }

      expect(
        events.some(
          (event) =>
            event.type === "text_delta" &&
            event.stream === "output" &&
            event.text === "from-target",
        ),
      ).toBe(true);
    } finally {
      try {
        unlinkSync(scriptPath);
      } catch {
        /* ignore */
      }
    }
  });

  it("runTurn yields error for unknown command", async () => {
    const runtime = new CodelyCliRuntime({ command: "__nonexistent_command_12345__" });
    const handle = await runtime.ensureSession({
      sessionKey: "err-test",
      agent: "main",
      mode: "persistent",
      cwd: "/tmp",
    });

    const events: Array<{ type: string; message?: string }> = [];
    for await (const event of runtime.runTurn({
      handle,
      text: "hi",
      mode: "prompt",
      requestId: "r2",
    })) {
      events.push(event);
    }

    const errEvents = events.filter((e) => e.type === "error");
    expect(errEvents.length).toBe(1);
    expect(errEvents[0].message).toContain("spawn error");
  });

  it("runTurn throws when session does not exist", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const fakeHandle = {
      sessionKey: "nonexistent",
      backend: "codely-cli",
      runtimeSessionName: "x",
    };

    const events: Array<{ type: string }> = [];
    try {
      for await (const event of runtime.runTurn({
        handle: fakeHandle,
        text: "hi",
        mode: "prompt",
        requestId: "r3",
      })) {
        events.push(event);
      }
      throw new Error("expected runTurn to throw");
    } catch (err) {
      expect((err as Error).message).toContain("No codely-cli session");
    }
  });

  it("probeAvailability sets healthy to true for a valid command", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    expect(runtime.isHealthy()).toBe(false);
    await runtime.probeAvailability();
    expect(runtime.isHealthy()).toBe(true);
  });

  it("probeAvailability sets healthy to false for an invalid command", async () => {
    const runtime = new CodelyCliRuntime({ command: "__nonexistent_12345__" });
    await runtime.probeAvailability();
    expect(runtime.isHealthy()).toBe(false);
  });

  it("close removes the session", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const handle = await runtime.ensureSession({
      sessionKey: "close-test",
      agent: "main",
      mode: "persistent",
    });
    await runtime.close({ handle, reason: "test" });
    const status = await runtime.getStatus({ handle });
    expect(status.summary).toContain("no active");
  });

  it("doctor returns ok when command is available", async () => {
    const runtime = new CodelyCliRuntime({ command: "echo" });
    const report = await runtime.doctor();
    expect(report.ok).toBe(true);
  });

  it("doctor returns not ok when command is unavailable", async () => {
    const runtime = new CodelyCliRuntime({ command: "__nonexistent_12345__" });
    const report = await runtime.doctor();
    expect(report.ok).toBe(false);
    expect(report.code).toBe("ACP_BACKEND_UNAVAILABLE");
  });
});

describe("startBuiltinCodelyCliBackend", () => {
  it("registers the backend when config says codely-cli", () => {
    const cfg = { acp: { enabled: true, backend: "codely-cli" } } as ReturnType<
      typeof import("../config/config.js").loadConfig
    >;
    const logs: string[] = [];
    const log = {
      info: (msg: string) => logs.push(msg),
      warn: (msg: string) => logs.push(msg),
    };

    startBuiltinCodelyCliBackend({ cfg, log });
    const backend = getAcpRuntimeBackend("codely-cli");
    expect(backend).not.toBeNull();
    expect(backend!.id).toBe("codely-cli");
    expect(logs.some((l) => l.includes("codely-cli builtin backend registered"))).toBe(true);
  });

  it("registers when ACP is enabled even if another backend is the default", () => {
    const cfg = { acp: { enabled: true, backend: "acpx" } } as ReturnType<
      typeof import("../config/config.js").loadConfig
    >;
    const logs: string[] = [];
    const log = {
      info: (msg: string) => logs.push(msg),
      warn: (msg: string) => logs.push(msg),
    };

    startBuiltinCodelyCliBackend({ cfg, log });
    const backend = getAcpRuntimeBackend("codely-cli");
    expect(backend).not.toBeNull();
    expect(backend?.id).toBe("codely-cli");
  });
});
