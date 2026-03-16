// Defaults for agent metadata when upstream does not supply them.
// Default to Codely CLI, which uses its own default model.
export const DEFAULT_PROVIDER = "codely";
export const DEFAULT_MODEL = ""; // Let Codely decide its default model
// Conservative fallback used when model metadata is unavailable.
export const DEFAULT_CONTEXT_TOKENS = 200_000;
