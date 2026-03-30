import { AcpRuntimeError } from "./errors.js";
import type { AcpRuntime } from "./types.js";

export type AcpRuntimeBackend = {
  id: string;
  runtime: AcpRuntime;
  healthy?: () => boolean;
};

// Use process-level storage to guarantee a true singleton across bundler
// code-split chunks. Symbol.for + globalThis breaks when tsdown duplicates
// this module into multiple output chunks.
const PROCESS_BACKENDS_KEY = "__openclaw_acp_runtime_backends__";

function getBackendsMap(): Map<string, AcpRuntimeBackend> {
  const p = process as unknown as Record<string, unknown>;
  if (!p[PROCESS_BACKENDS_KEY]) {
    p[PROCESS_BACKENDS_KEY] = new Map<string, AcpRuntimeBackend>();
  }
  return p[PROCESS_BACKENDS_KEY] as Map<string, AcpRuntimeBackend>;
}

function normalizeBackendId(id: string | undefined): string {
  return id?.trim().toLowerCase() || "";
}

function isBackendHealthy(backend: AcpRuntimeBackend): boolean {
  if (!backend.healthy) {
    return true;
  }
  try {
    return backend.healthy();
  } catch {
    return false;
  }
}

export function registerAcpRuntimeBackend(backend: AcpRuntimeBackend): void {
  const id = normalizeBackendId(backend.id);
  if (!id) {
    throw new Error("ACP runtime backend id is required");
  }
  if (!backend.runtime) {
    throw new Error(`ACP runtime backend "${id}" is missing runtime implementation`);
  }
  getBackendsMap().set(id, {
    ...backend,
    id,
  });
}

export function unregisterAcpRuntimeBackend(id: string): void {
  const normalized = normalizeBackendId(id);
  if (!normalized) {
    return;
  }
  getBackendsMap().delete(normalized);
}

export function getAcpRuntimeBackend(id?: string): AcpRuntimeBackend | null {
  const backends = getBackendsMap();
  const normalized = normalizeBackendId(id);
  if (normalized) {
    return backends.get(normalized) ?? null;
  }
  if (backends.size === 0) {
    return null;
  }
  for (const backend of backends.values()) {
    if (isBackendHealthy(backend)) {
      return backend;
    }
  }
  return backends.values().next().value ?? null;
}

export function requireAcpRuntimeBackend(id?: string): AcpRuntimeBackend {
  const normalized = normalizeBackendId(id);
  const backend = getAcpRuntimeBackend(normalized || undefined);
  if (!backend) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_MISSING",
      "ACP runtime backend is not configured. Install and enable the acpx runtime plugin.",
    );
  }
  if (!isBackendHealthy(backend)) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_UNAVAILABLE",
      "ACP runtime backend is currently unavailable. Try again in a moment.",
    );
  }
  if (normalized && backend.id !== normalized) {
    throw new AcpRuntimeError(
      "ACP_BACKEND_MISSING",
      `ACP runtime backend "${normalized}" is not registered.`,
    );
  }
  return backend;
}

export const __testing = {
  resetAcpRuntimeBackendsForTests() {
    getBackendsMap().clear();
  },
  getBackendsMapForTests() {
    return getBackendsMap();
  },
};
