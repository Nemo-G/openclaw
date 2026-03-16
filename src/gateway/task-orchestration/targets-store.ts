import fs from "node:fs";
import path from "node:path";
import { cloneTarget, type Target, type TargetsStoreData } from "./types.js";

function emptyStoreData(): TargetsStoreData {
  return {
    version: 1,
    targets: {},
  };
}

export class TargetsStore {
  private readonly filePath: string;
  private readonly targets = new Map<string, Target>();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async init(): Promise<void> {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(this.filePath)) {
      return;
    }
    const raw = fs.readFileSync(this.filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<TargetsStoreData>;
    for (const [targetId, target] of Object.entries(parsed.targets ?? {})) {
      if (target && typeof target === "object" && typeof target.targetId === "string") {
        this.targets.set(targetId, cloneTarget(target));
      }
    }
  }

  list(): Target[] {
    return Array.from(this.targets.values()).map((target) => cloneTarget(target));
  }

  get(targetId: string): Target | null {
    const target = this.targets.get(targetId);
    return target ? cloneTarget(target) : null;
  }

  set(target: Target): Target {
    const next = cloneTarget(target);
    this.targets.set(target.targetId, next);
    this.persist();
    return cloneTarget(next);
  }

  delete(targetId: string): boolean {
    const deleted = this.targets.delete(targetId);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  private persist(): void {
    const data: TargetsStoreData = emptyStoreData();
    for (const [targetId, target] of this.targets) {
      data.targets[targetId] = cloneTarget(target);
    }
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${this.filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, this.filePath);
  }
}
