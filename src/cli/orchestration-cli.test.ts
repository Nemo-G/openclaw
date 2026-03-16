import { Command } from "commander";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const callGateway = vi.fn();
const withProgress = vi.fn(async (_opts: unknown, fn: () => Promise<unknown>) => await fn());
const runtime = {
  log: vi.fn(),
  error: vi.fn(),
  exit: vi.fn(),
};

vi.mock("../gateway/call.js", () => ({
  callGateway,
}));

vi.mock("./progress.js", () => ({
  withProgress,
}));

vi.mock("../runtime.js", () => ({
  defaultRuntime: runtime,
}));

let registerOrchestrationCli: typeof import("./orchestration-cli.js").registerOrchestrationCli;

beforeAll(async () => {
  ({ registerOrchestrationCli } = await import("./orchestration-cli.js"));
});

async function runOrchestrationCommand(argv: string[]) {
  const program = new Command();
  registerOrchestrationCli(program);
  await program.parseAsync(["orchestration", ...argv], { from: "user" });
}

describe("orchestration cli", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("sets up a target from the current cwd and binds the session", async () => {
    const cwdSpy = vi.spyOn(process, "cwd").mockReturnValue("/workspace/qwen-code");
    callGateway
      .mockResolvedValueOnce({
        roles: [
          {
            roleId: "planner",
            title: "Planner",
            preamble: "Plan carefully.",
          },
        ],
        targets: [],
        supportedBackends: ["codely-cli"],
        plannerOutputSchemaVersion: "openclaw.task-plan.v1",
        schedulerPolicy: {
          graphType: "dag",
          nodeFields: ["nodeId", "roleId", "targetId", "task"],
          targetConcurrency: "target.concurrency.maxActiveRuns",
          workerSessionReuse: "per-node-ephemeral",
          executionContext: "role.preamble + target.backendId + target.cwd",
        },
        defaultPlannerRoleId: "planner",
      })
      .mockResolvedValueOnce({
        ok: true,
        target: {
          targetId: "codely-source",
          backendId: "codely-cli",
          agentId: "codely",
          cwd: "/workspace/qwen-code",
          concurrency: { maxActiveRuns: 1 },
        },
      })
      .mockResolvedValueOnce({ ok: true, backend: "codely-cli" })
      .mockResolvedValueOnce({ sessionKey: "main" })
      .mockResolvedValueOnce({
        sessionKey: "main",
        orchestration: {
          roleId: "planner",
          plannerTargetId: "codely-source",
          plannerMode: "plan-only",
        },
      });

    await runOrchestrationCommand([
      "setup",
      "codely-source",
      "--backend",
      "codely-cli",
      "--agent",
      "codely",
      "--bind",
      "--probe",
    ]);

    expect(callGateway).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        method: "orchestration.catalog",
        params: {},
      }),
    );
    expect(callGateway).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        method: "targets.create",
        params: expect.objectContaining({
          targetId: "codely-source",
          backendId: "codely-cli",
          agentId: "codely",
          cwd: "/workspace/qwen-code",
          concurrency: { maxActiveRuns: 1 },
        }),
      }),
    );
    expect(callGateway).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({
        method: "targets.probe",
        params: { targetId: "codely-source" },
      }),
    );
    expect(callGateway).toHaveBeenNthCalledWith(
      4,
      expect.objectContaining({
        method: "chat.history",
        params: { sessionKey: "main" },
      }),
    );
    expect(callGateway).toHaveBeenNthCalledWith(
      5,
      expect.objectContaining({
        method: "chat.orchestration.set",
        params: {
          sessionKey: "main",
          roleId: "planner",
          plannerTargetId: "codely-source",
          plannerMode: "plan-only",
        },
      }),
    );
    expect(runtime.log).toHaveBeenCalledWith("Setup complete.");
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Target codely-source"));
    expect(runtime.log).toHaveBeenCalledWith(expect.stringContaining("Planner binding:"));

    cwdSpy.mockRestore();
  });
});
