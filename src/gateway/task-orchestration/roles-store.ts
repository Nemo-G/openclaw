import fs from "node:fs";
import path from "node:path";
import { cloneRole, type Role, type RolesStoreData } from "./types.js";

function emptyStoreData(): RolesStoreData {
  return {
    version: 1,
    roles: {},
  };
}

export class RolesStore {
  private readonly filePath: string;
  private readonly roles = new Map<string, Role>();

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
    const parsed = JSON.parse(raw) as Partial<RolesStoreData>;
    for (const [roleId, role] of Object.entries(parsed.roles ?? {})) {
      if (role && typeof role === "object" && typeof role.roleId === "string") {
        this.roles.set(roleId, cloneRole(role));
      }
    }
  }

  list(): Role[] {
    return Array.from(this.roles.values()).map((role) => cloneRole(role));
  }

  get(roleId: string): Role | null {
    const role = this.roles.get(roleId);
    return role ? cloneRole(role) : null;
  }

  set(role: Role): Role {
    const next = cloneRole(role);
    this.roles.set(role.roleId, next);
    this.persist();
    return cloneRole(next);
  }

  delete(roleId: string): boolean {
    const deleted = this.roles.delete(roleId);
    if (deleted) {
      this.persist();
    }
    return deleted;
  }

  private persist(): void {
    const data: RolesStoreData = emptyStoreData();
    for (const [roleId, role] of this.roles) {
      data.roles[roleId] = cloneRole(role);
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
