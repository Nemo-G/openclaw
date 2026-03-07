import { describe, it, expect } from "vitest";
import type { GatewayAgentRow } from "../types.ts";
import { resolveAgentBarData, resolveCurrentAgentId } from "./chat-agent-bar.ts";

describe("resolveCurrentAgentId", () => {
  it("extracts agent id from standard session key", () => {
    expect(resolveCurrentAgentId("agent:main:main", "main")).toBe("main");
    expect(resolveCurrentAgentId("agent:ops:main", "main")).toBe("ops");
    expect(resolveCurrentAgentId("agent:agent-cli:main", "main")).toBe("agent-cli");
  });

  it("extracts agent id from complex session keys", () => {
    expect(resolveCurrentAgentId("agent:ops:telegram:direct:123", "main")).toBe("ops");
    expect(resolveCurrentAgentId("agent:main:subagent:abc", "main")).toBe("main");
  });

  it("falls back to defaultId for non-agent session keys", () => {
    expect(resolveCurrentAgentId("main", "fallback")).toBe("fallback");
    expect(resolveCurrentAgentId("", "default")).toBe("default");
    expect(resolveCurrentAgentId("something:else", "default")).toBe("default");
  });
});

describe("resolveAgentBarData", () => {
  const agents: GatewayAgentRow[] = [
    { id: "main", name: "Main Agent", identity: { name: "Main", emoji: "🤖" } },
    { id: "ops", name: "Ops Agent", identity: { name: "Ops" } },
    { id: "dev", identity: { name: "Dev" } },
  ];

  it("returns agent bar data with correct names and defaults", () => {
    const result = resolveAgentBarData(agents, "main", "agent:main:main", null, null);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({
      id: "main",
      name: "Main",
      emoji: "🤖",
      isDefault: true,
    });
    expect(result[1]).toMatchObject({
      id: "ops",
      name: "Ops",
      isDefault: false,
    });
    expect(result[2]).toMatchObject({
      id: "dev",
      name: "Dev",
      isDefault: false,
    });
  });

  it("sets streaming true for the active session", () => {
    const result = resolveAgentBarData(agents, "main", "agent:ops:main", null, "agent:ops:main");
    expect(result[0].streaming).toBe(false);
    expect(result[1].streaming).toBe(true);
    expect(result[2].streaming).toBe(false);
  });

  it("resolves lastActivityAt from sessions data", () => {
    const sessions = [
      { key: "agent:main:main", updatedAt: 1000 },
      { key: "agent:ops:main", updatedAt: 2000 },
    ];
    const result = resolveAgentBarData(agents, "main", "agent:main:main", sessions, null);
    expect(result[0].lastActivityAt).toBe(1000);
    expect(result[1].lastActivityAt).toBe(2000);
    expect(result[2].lastActivityAt).toBeNull();
  });

  it("uses agent id as fallback name when no identity name", () => {
    const noIdentityAgents: GatewayAgentRow[] = [
      { id: "agent-x" },
      { id: "agent-y", name: "Y Agent" },
    ];
    const result = resolveAgentBarData(
      noIdentityAgents,
      "agent-x",
      "agent:agent-x:main",
      null,
      null,
    );
    expect(result[0].name).toBe("agent-x");
    expect(result[1].name).toBe("Y Agent");
  });

  it("handles empty agents list", () => {
    const result = resolveAgentBarData([], "main", "agent:main:main", null, null);
    expect(result).toHaveLength(0);
  });

  it("handles null sessions data", () => {
    const result = resolveAgentBarData(agents, "main", "agent:main:main", null, null);
    for (const agent of result) {
      expect(agent.lastActivityAt).toBeNull();
      expect(agent.streaming).toBe(false);
    }
  });
});
