/**
 * Gateway startup validation utilities.
 * Validates config, checks HTTP UI, and verifies WebSocket handshake.
 * Used by start-gateway.sh and tested independently.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type ConfigIssue = {
  path: string;
  expected: unknown;
  actual: unknown;
  message: string;
};

export type ConfigValidationResult = {
  valid: boolean;
  issues: ConfigIssue[];
};

/**
 * Validates that the OpenClaw config has the required settings for
 * a dev-mode gateway with no auth barriers.
 */
export function validateGatewayConfig(config: Record<string, unknown>): ConfigValidationResult {
  const issues: ConfigIssue[] = [];

  const gateway = config.gateway as Record<string, unknown> | undefined;

  if (!gateway) {
    issues.push({
      path: "gateway",
      expected: "object",
      actual: undefined,
      message: "gateway section missing",
    });
    return { valid: false, issues };
  }

  // gateway.mode
  if (gateway.mode !== "local") {
    issues.push({
      path: "gateway.mode",
      expected: "local",
      actual: gateway.mode,
      message: "gateway.mode should be 'local' for dev",
    });
  }

  // gateway.auth
  const auth = gateway.auth as Record<string, unknown> | undefined;
  if (!auth) {
    issues.push({
      path: "gateway.auth",
      expected: "object",
      actual: undefined,
      message: "gateway.auth section missing; set mode to 'none' to disable auth",
    });
  } else {
    if (auth.mode !== "none") {
      issues.push({
        path: "gateway.auth.mode",
        expected: "none",
        actual: auth.mode,
        message: "auth.mode should be 'none' to avoid auth errors in dev",
      });
    }
    const rateLimit = auth.rateLimit as Record<string, unknown> | undefined;
    if (!rateLimit || (rateLimit.maxAttempts as number) < 1000) {
      issues.push({
        path: "gateway.auth.rateLimit.maxAttempts",
        expected: ">=1000",
        actual: rateLimit?.maxAttempts,
        message: "rateLimit.maxAttempts too low; set to 999999 to avoid lockouts",
      });
    }
  }

  // gateway.controlUi
  const controlUi = gateway.controlUi as Record<string, unknown> | undefined;
  if (!controlUi) {
    issues.push({
      path: "gateway.controlUi",
      expected: "object",
      actual: undefined,
      message: "gateway.controlUi missing; set dangerouslyDisableDeviceAuth and allowInsecureAuth",
    });
  } else {
    if (controlUi.dangerouslyDisableDeviceAuth !== true) {
      issues.push({
        path: "gateway.controlUi.dangerouslyDisableDeviceAuth",
        expected: true,
        actual: controlUi.dangerouslyDisableDeviceAuth,
        message: "dangerouslyDisableDeviceAuth must be true to avoid 'device identity required'",
      });
    }
    if (controlUi.allowInsecureAuth !== true) {
      issues.push({
        path: "gateway.controlUi.allowInsecureAuth",
        expected: true,
        actual: controlUi.allowInsecureAuth,
        message: "allowInsecureAuth should be true for local dev",
      });
    }
  }

  return { valid: issues.length === 0, issues };
}

/**
 * Applies fixes to the config to resolve all validation issues.
 * Returns the patched config (does not mutate original).
 */
export function patchConfigForDev(config: Record<string, unknown>): Record<string, unknown> {
  const patched = JSON.parse(JSON.stringify(config)) as Record<string, unknown>;

  if (!patched.gateway || typeof patched.gateway !== "object") {
    patched.gateway = {};
  }
  const gw = patched.gateway as Record<string, unknown>;
  gw.mode = "local";

  if (!gw.auth || typeof gw.auth !== "object") {
    gw.auth = {};
  }
  const auth = gw.auth as Record<string, unknown>;
  auth.mode = "none";
  if (!auth.rateLimit || typeof auth.rateLimit !== "object") {
    auth.rateLimit = {};
  }
  const rl = auth.rateLimit as Record<string, unknown>;
  rl.maxAttempts = 999999;
  rl.lockoutMs = 1000;

  if (!gw.controlUi || typeof gw.controlUi !== "object") {
    gw.controlUi = {};
  }
  const cui = gw.controlUi as Record<string, unknown>;
  cui.dangerouslyDisableDeviceAuth = true;
  cui.allowInsecureAuth = true;

  return patched;
}

/**
 * Checks if the Control UI assets exist at the expected path.
 */
export function checkControlUiAssets(distDir: string): {
  found: boolean;
  indexHtmlPath: string;
} {
  const indexHtmlPath = path.join(distDir, "control-ui", "index.html");
  return {
    found: fs.existsSync(indexHtmlPath),
    indexHtmlPath,
  };
}

/**
 * Checks if workspace templates exist at the expected path.
 * Templates (AGENTS.md, SOUL.md, etc.) are required for agent workspace bootstrap.
 */
export function checkWorkspaceTemplates(rootDir: string): {
  found: boolean;
  templateDir: string;
  missing: string[];
} {
  const templateDir = path.join(rootDir, "docs", "reference", "templates");
  const requiredTemplates = ["AGENTS.md", "SOUL.md", "TOOLS.md", "IDENTITY.md", "USER.md"];
  const missing: string[] = [];

  if (!fs.existsSync(templateDir)) {
    return { found: false, templateDir, missing: requiredTemplates };
  }

  for (const tpl of requiredTemplates) {
    if (!fs.existsSync(path.join(templateDir, tpl))) {
      missing.push(tpl);
    }
  }

  return { found: missing.length === 0, templateDir, missing };
}

/**
 * Reads and parses the OpenClaw config file.
 * Returns null if file doesn't exist or is invalid JSON.
 */
export function readConfig(configPath: string): Record<string, unknown> | null {
  try {
    const raw = fs.readFileSync(configPath, "utf-8");
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return null;
  }
}
