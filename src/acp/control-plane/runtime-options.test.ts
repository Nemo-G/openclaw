import { describe, expect, it } from "vitest";
import type { SessionAcpMeta } from "../../config/sessions/types.js";
import {
  validateRuntimeOptionPatch,
  normalizeRuntimeOptions,
  mergeRuntimeOptions,
  resolveRuntimeOptionsFromMeta,
} from "./runtime-options.js";

describe("validateRuntimeOptionPatch — remoteEndpointId", () => {
  it("accepts a valid remoteEndpointId", () => {
    const result = validateRuntimeOptionPatch({ remoteEndpointId: "ep-123" });
    expect(result.remoteEndpointId).toBe("ep-123");
  });

  it("accepts clearing remoteEndpointId with undefined", () => {
    const result = validateRuntimeOptionPatch({ remoteEndpointId: undefined });
    expect(result.remoteEndpointId).toBeUndefined();
  });

  it("rejects empty remoteEndpointId", () => {
    expect(() => validateRuntimeOptionPatch({ remoteEndpointId: "  " })).toThrow(
      /must not be empty/i,
    );
  });

  it("rejects remoteEndpointId with control characters", () => {
    expect(() => validateRuntimeOptionPatch({ remoteEndpointId: "ep\x00bad" })).toThrow(
      /control characters/i,
    );
  });

  it("rejects remoteEndpointId exceeding max length", () => {
    const long = "x".repeat(201);
    expect(() => validateRuntimeOptionPatch({ remoteEndpointId: long })).toThrow(/at most 200/i);
  });

  it("allows remoteEndpointId at max length", () => {
    const atMax = "x".repeat(200);
    const result = validateRuntimeOptionPatch({ remoteEndpointId: atMax });
    expect(result.remoteEndpointId).toBe(atMax);
  });

  it("still rejects unknown keys", () => {
    expect(() =>
      validateRuntimeOptionPatch({ notARealKey: "foo" } as Record<string, unknown>),
    ).toThrow(/Unknown runtime option/i);
  });
});

describe("normalizeRuntimeOptions — remoteEndpointId", () => {
  it("preserves remoteEndpointId", () => {
    const result = normalizeRuntimeOptions({ remoteEndpointId: "ep-abc" });
    expect(result.remoteEndpointId).toBe("ep-abc");
  });

  it("strips whitespace-only remoteEndpointId", () => {
    const result = normalizeRuntimeOptions({ remoteEndpointId: "  " });
    expect(result.remoteEndpointId).toBeUndefined();
  });

  it("trims remoteEndpointId", () => {
    const result = normalizeRuntimeOptions({ remoteEndpointId: " ep-1 " });
    expect(result.remoteEndpointId).toBe("ep-1");
  });
});

describe("mergeRuntimeOptions — remoteEndpointId", () => {
  it("merges remoteEndpointId from patch", () => {
    const result = mergeRuntimeOptions({
      current: { model: "gpt-4o" },
      patch: { remoteEndpointId: "ep-new" },
    });
    expect(result.remoteEndpointId).toBe("ep-new");
    expect(result.model).toBe("gpt-4o");
  });

  it("patch overrides existing remoteEndpointId", () => {
    const result = mergeRuntimeOptions({
      current: { remoteEndpointId: "old-ep" },
      patch: { remoteEndpointId: "new-ep" },
    });
    expect(result.remoteEndpointId).toBe("new-ep");
  });
});

describe("resolveRuntimeOptionsFromMeta — remoteEndpointId", () => {
  it("preserves remoteEndpointId from meta runtimeOptions", () => {
    const meta: SessionAcpMeta = {
      backend: "codely-acp-ws",
      agent: "main",
      runtimeSessionName: "s1",
      mode: "persistent",
      runtimeOptions: { remoteEndpointId: "ep-meta" },
      state: "idle",
      lastActivityAt: Date.now(),
    };
    const result = resolveRuntimeOptionsFromMeta(meta);
    expect(result.remoteEndpointId).toBe("ep-meta");
  });
});
