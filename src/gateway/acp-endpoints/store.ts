import fs from "node:fs";
import path from "node:path";

export type AcpEndpointEntry = {
  endpointId: string;
  baseUrl: string;
  wsPath?: string;
  wsUrl?: string;
  label?: string;
  tags?: string[];
  auth?: { methodId: string } | { kind: "none" };
  createdAt?: string;
  updatedAt?: string;
};

export type AcpEndpointStoreData = {
  endpoints: AcpEndpointEntry[];
  controlPlaneUrl?: string;
};

function resolveWsUrl(entry: AcpEndpointEntry): string {
  if (entry.wsUrl) {
    return entry.wsUrl;
  }
  const base = entry.baseUrl.replace(/\/+$/, "");
  const wsPath = entry.wsPath || "/ws";
  const httpUrl = new URL(wsPath, base);
  httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return httpUrl.toString();
}

function resolveProxyWsUrl(controlPlaneUrl: string, endpointId: string): string {
  const base = controlPlaneUrl.replace(/\/+$/, "");
  const httpUrl = new URL(`/__codely__/control-plane/ws/${encodeURIComponent(endpointId)}`, base);
  httpUrl.protocol = httpUrl.protocol === "https:" ? "wss:" : "ws:";
  return httpUrl.toString();
}

export class AcpEndpointStore {
  private filePath: string;
  private endpoints: Map<string, AcpEndpointEntry> = new Map();
  private _controlPlaneUrl: string | undefined;

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const data = JSON.parse(raw) as AcpEndpointStoreData;
      this._controlPlaneUrl = data.controlPlaneUrl;
      for (const ep of data.endpoints ?? []) {
        if (ep.endpointId) {
          this.endpoints.set(ep.endpointId, ep);
        }
      }
    }
  }

  get controlPlaneUrl(): string | undefined {
    return this._controlPlaneUrl;
  }

  list(): AcpEndpointEntry[] {
    return Array.from(this.endpoints.values());
  }

  getById(endpointId: string): AcpEndpointEntry | undefined {
    return this.endpoints.get(endpointId);
  }

  resolveWsUrl(endpointId: string): string | undefined {
    const entry = this.endpoints.get(endpointId);
    if (!entry) {
      return undefined;
    }
    if (entry.wsUrl) {
      return entry.wsUrl;
    }
    // Prefer control-plane proxy when available (handles auth relay)
    if (this._controlPlaneUrl) {
      return resolveProxyWsUrl(this._controlPlaneUrl, endpointId);
    }
    return resolveWsUrl(entry);
  }

  patch(entry: AcpEndpointEntry): AcpEndpointEntry {
    const existing = this.endpoints.get(entry.endpointId);
    const now = new Date().toISOString();
    const merged: AcpEndpointEntry = {
      ...existing,
      ...entry,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.endpoints.set(entry.endpointId, merged);
    this.persist();
    return merged;
  }

  delete(endpointId: string): boolean {
    const existed = this.endpoints.delete(endpointId);
    if (existed) {
      this.persist();
    }
    return existed;
  }

  /**
   * Bulk-sync from a list of external endpoints (e.g. Codely registry).
   * Returns counts of added, updated, and removed entries.
   */
  syncFrom(
    entries: Array<{ id: string; name?: string; baseUrl: string; tags?: string[] }>,
    opts?: { removeStale?: boolean; controlPlaneUrl?: string },
  ): { added: number; updated: number; removed: number } {
    if (opts?.controlPlaneUrl) {
      this._controlPlaneUrl = opts.controlPlaneUrl.replace(/\/+$/, "");
    }
    let added = 0;
    let updated = 0;
    let removed = 0;
    const incomingIds = new Set<string>();

    for (const ext of entries) {
      incomingIds.add(ext.id);
      const existing = this.endpoints.get(ext.id);
      const now = new Date().toISOString();
      const entry: AcpEndpointEntry = {
        endpointId: ext.id,
        baseUrl: ext.baseUrl.replace(/\/+$/, ""),
        label: ext.name,
        tags: ext.tags,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      if (!existing) {
        added++;
      } else {
        updated++;
      }
      this.endpoints.set(ext.id, entry);
    }

    if (opts?.removeStale) {
      for (const id of this.endpoints.keys()) {
        if (!incomingIds.has(id)) {
          this.endpoints.delete(id);
          removed++;
        }
      }
    }

    this.persist();
    return { added, updated, removed };
  }

  private persist(): void {
    const data: AcpEndpointStoreData = {
      endpoints: Array.from(this.endpoints.values()),
      controlPlaneUrl: this._controlPlaneUrl,
    };
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}
