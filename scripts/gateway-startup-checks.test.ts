import * as fs from "node:fs";
import * as path from "node:path";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  validateGatewayConfig,
  patchConfigForDev,
  checkControlUiAssets,
  checkWorkspaceTemplates,
  readConfig,
} from "./gateway-startup-checks.ts";

describe("validateGatewayConfig", () => {
  it("returns valid for a correctly configured dev config", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: {
          mode: "none",
          rateLimit: { maxAttempts: 999999, lockoutMs: 1000 },
        },
        controlUi: {
          dangerouslyDisableDeviceAuth: true,
          allowInsecureAuth: true,
        },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("reports missing gateway section", () => {
    const result = validateGatewayConfig({});
    expect(result.valid).toBe(false);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].path).toBe("gateway");
  });

  it("reports wrong gateway.mode", () => {
    const config = {
      gateway: {
        mode: "remote",
        auth: { mode: "none", rateLimit: { maxAttempts: 999999 } },
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.mode")).toBe(true);
  });

  it("reports missing auth section", () => {
    const config = {
      gateway: {
        mode: "local",
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.auth")).toBe(true);
  });

  it("reports auth.mode not 'none'", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "password", rateLimit: { maxAttempts: 999999 } },
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.auth.mode")).toBe(true);
  });

  it("reports low rateLimit.maxAttempts", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "none", rateLimit: { maxAttempts: 5 } },
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.auth.rateLimit.maxAttempts")).toBe(true);
  });

  it("reports missing rateLimit entirely", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "none" },
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.auth.rateLimit.maxAttempts")).toBe(true);
  });

  it("reports missing controlUi section", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "none", rateLimit: { maxAttempts: 999999 } },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.controlUi")).toBe(true);
  });

  it("reports dangerouslyDisableDeviceAuth not true", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "none", rateLimit: { maxAttempts: 999999 } },
        controlUi: { dangerouslyDisableDeviceAuth: false, allowInsecureAuth: true },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    const issue = result.issues.find(
      (i) => i.path === "gateway.controlUi.dangerouslyDisableDeviceAuth",
    );
    expect(issue).toBeDefined();
    expect(issue!.message).toContain("device identity required");
  });

  it("reports allowInsecureAuth not true", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "none", rateLimit: { maxAttempts: 999999 } },
        controlUi: { dangerouslyDisableDeviceAuth: true, allowInsecureAuth: false },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.path === "gateway.controlUi.allowInsecureAuth")).toBe(true);
  });

  it("reports multiple issues at once", () => {
    const config = {
      gateway: {
        mode: "remote",
        auth: { mode: "password" },
      },
    };
    const result = validateGatewayConfig(config);
    expect(result.valid).toBe(false);
    expect(result.issues.length).toBeGreaterThanOrEqual(3);
  });
});

describe("patchConfigForDev", () => {
  it("patches empty config with all required dev settings", () => {
    const patched = patchConfigForDev({});
    const result = validateGatewayConfig(patched);
    expect(result.valid).toBe(true);
    expect(result.issues).toHaveLength(0);
  });

  it("patches partially configured config", () => {
    const config = {
      gateway: { mode: "remote" },
      acp: { enabled: true },
    };
    const patched = patchConfigForDev(config);
    const result = validateGatewayConfig(patched);
    expect(result.valid).toBe(true);
    expect((patched.acp as Record<string, unknown>).enabled).toBe(true);
  });

  it("does not mutate the original config", () => {
    const original = { gateway: { mode: "remote" } };
    const originalJson = JSON.stringify(original);
    patchConfigForDev(original);
    expect(JSON.stringify(original)).toBe(originalJson);
  });

  it("preserves existing non-gateway fields", () => {
    const config = {
      agents: { list: [{ id: "main" }] },
      acp: { enabled: true, backend: "codely-cli" },
    };
    const patched = patchConfigForDev(config);
    expect((patched.agents as Record<string, unknown>).list).toEqual([{ id: "main" }]);
    expect((patched.acp as Record<string, unknown>).backend).toBe("codely-cli");
  });

  it("preserves existing auth rateLimit values when sufficient", () => {
    const config = {
      gateway: {
        mode: "local",
        auth: { mode: "password", rateLimit: { maxAttempts: 50 } },
      },
    };
    const patched = patchConfigForDev(config);
    const auth = (patched.gateway as Record<string, unknown>).auth as Record<string, unknown>;
    expect(auth.mode).toBe("none");
    const rl = auth.rateLimit as Record<string, unknown>;
    expect(rl.maxAttempts).toBe(999999);
  });
});

describe("checkControlUiAssets", () => {
  const tmpDir = path.join("/tmp", `openclaw-test-${Date.now()}`);

  beforeEach(() => {
    fs.mkdirSync(path.join(tmpDir, "control-ui"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns found=true when index.html exists", () => {
    fs.writeFileSync(path.join(tmpDir, "control-ui", "index.html"), "<html></html>");
    const result = checkControlUiAssets(tmpDir);
    expect(result.found).toBe(true);
    expect(result.indexHtmlPath).toContain("control-ui/index.html");
  });

  it("returns found=false when index.html is missing", () => {
    const result = checkControlUiAssets(tmpDir);
    expect(result.found).toBe(false);
  });

  it("returns found=false for non-existent dir", () => {
    const result = checkControlUiAssets("/tmp/nonexistent-dir-xyz-123");
    expect(result.found).toBe(false);
  });
});

describe("checkWorkspaceTemplates", () => {
  const tmpDir = path.join("/tmp", `openclaw-tpl-test-${Date.now()}`);
  const tplDir = path.join(tmpDir, "docs", "reference", "templates");

  beforeEach(() => {
    fs.mkdirSync(tplDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns found=true when all required templates exist", () => {
    for (const name of ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md"]) {
      fs.writeFileSync(path.join(tplDir, name), `# ${name}`);
    }
    const result = checkWorkspaceTemplates(tmpDir);
    expect(result.found).toBe(true);
    expect(result.missing).toHaveLength(0);
  });

  it("returns found=false with missing list when some templates are absent", () => {
    fs.writeFileSync(path.join(tplDir, "AGENTS.md"), "# AGENTS");
    fs.writeFileSync(path.join(tplDir, "SOUL.md"), "# SOUL");
    const result = checkWorkspaceTemplates(tmpDir);
    expect(result.found).toBe(false);
    expect(result.missing).toContain("TOOLS.md");
    expect(result.missing).toContain("IDENTITY.md");
    expect(result.missing).toContain("USER.md");
    expect(result.missing).not.toContain("AGENTS.md");
  });

  it("returns found=false when template dir does not exist", () => {
    const result = checkWorkspaceTemplates("/tmp/nonexistent-tpl-dir-xyz");
    expect(result.found).toBe(false);
    expect(result.missing).toHaveLength(5);
  });
});

describe("readConfig", () => {
  const tmpFile = path.join("/tmp", `openclaw-test-config-${Date.now()}.json`);

  afterEach(() => {
    try {
      fs.unlinkSync(tmpFile);
    } catch {
      // ignore
    }
  });

  it("reads and parses valid JSON config", () => {
    const config = { gateway: { mode: "local" }, agents: { list: [] } };
    fs.writeFileSync(tmpFile, JSON.stringify(config));
    const result = readConfig(tmpFile);
    expect(result).toEqual(config);
  });

  it("returns null for non-existent file", () => {
    const result = readConfig("/tmp/nonexistent-config-abc-456.json");
    expect(result).toBeNull();
  });

  it("returns null for invalid JSON", () => {
    fs.writeFileSync(tmpFile, "not valid json {{{");
    const result = readConfig(tmpFile);
    expect(result).toBeNull();
  });
});
