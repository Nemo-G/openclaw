import path from "node:path";
import type { OpenClawPluginConfigSchema } from "openclaw/plugin-sdk";

export const CODELY_BACKEND_ID = "codely-acp";
const CODELY_DEFAULT_COMMAND = "codely";

export type CodelyPluginConfig = {
  command?: string;
  cwd?: string;
  model?: string;
  yolo?: boolean;
};

export type ResolvedCodelyPluginConfig = {
  command: string;
  cwd: string;
  model?: string;
  yolo: boolean;
};

type ParseResult =
  | { ok: true; value: CodelyPluginConfig | undefined }
  | { ok: false; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseCodelyPluginConfig(value: unknown): ParseResult {
  if (value === undefined) {
    return { ok: true, value: undefined };
  }
  if (!isRecord(value)) {
    return { ok: false, message: "expected config object" };
  }
  const allowedKeys = new Set(["command", "cwd", "model", "yolo"]);
  for (const key of Object.keys(value)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, message: `unknown config key: ${key}` };
    }
  }

  const command = value.command;
  if (command !== undefined && (typeof command !== "string" || command.trim() === "")) {
    return { ok: false, message: "command must be a non-empty string" };
  }

  const cwd = value.cwd;
  if (cwd !== undefined && (typeof cwd !== "string" || cwd.trim() === "")) {
    return { ok: false, message: "cwd must be a non-empty string" };
  }

  const model = value.model;
  if (model !== undefined && typeof model !== "string") {
    return { ok: false, message: "model must be a string" };
  }

  const yolo = value.yolo;
  if (yolo !== undefined && typeof yolo !== "boolean") {
    return { ok: false, message: "yolo must be a boolean" };
  }

  return {
    ok: true,
    value: {
      command: typeof command === "string" ? command.trim() : undefined,
      cwd: typeof cwd === "string" ? cwd.trim() : undefined,
      model: typeof model === "string" && model.trim() ? model.trim() : undefined,
      yolo: typeof yolo === "boolean" ? yolo : undefined,
    },
  };
}

export function createCodelyPluginConfigSchema(): OpenClawPluginConfigSchema {
  return {
    safeParse(
      value: unknown,
    ):
      | { success: true; data?: unknown }
      | {
          success: false;
          error: { issues: Array<{ path: Array<string | number>; message: string }> };
        } {
      const parsed = parseCodelyPluginConfig(value);
      if (parsed.ok) {
        return { success: true, data: parsed.value };
      }
      return {
        success: false,
        error: { issues: [{ path: [], message: parsed.message }] },
      };
    },
    jsonSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        command: { type: "string" },
        cwd: { type: "string" },
        model: { type: "string" },
        yolo: { type: "boolean" },
      },
    },
  };
}

export function resolveCodelyPluginConfig(params: {
  rawConfig: unknown;
  workspaceDir?: string;
}): ResolvedCodelyPluginConfig {
  const parsed = parseCodelyPluginConfig(params.rawConfig);
  if (!parsed.ok) {
    throw new Error(parsed.message);
  }
  const normalized = parsed.value ?? {};
  const fallbackCwd = params.workspaceDir?.trim() || process.cwd();
  return {
    command: normalized.command || CODELY_DEFAULT_COMMAND,
    cwd: path.resolve(normalized.cwd?.trim() || fallbackCwd),
    model: normalized.model,
    // Default yolo to true so codely doesn't block on interactive permission prompts.
    yolo: normalized.yolo ?? true,
  };
}
