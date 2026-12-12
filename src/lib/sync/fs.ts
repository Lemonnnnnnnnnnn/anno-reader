/**
 * Filesystem seam for the sync engine.
 *
 * The engine only needs a handful of operations. Production uses the Tauri
 * fs plugin; tests inject an in-memory implementation so the whole sync
 * flow — pull, merge, push, book reconciliation — runs without a webview.
 */

// Namespace import on purpose: tests mock this plugin with only the
// functions they exercise, and a named import of anything else throws at
// module load. Looking functions up at call time keeps those tests working.
import * as pluginFs from "@tauri-apps/plugin-fs";

export interface SyncFs {
  readText(path: string): Promise<string | null>;
  writeText(path: string, content: string): Promise<void>;
  readBytes(path: string): Promise<Uint8Array | null>;
  exists(path: string): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  /** Entry names directly under `path`; empty when it does not exist. */
  listDir(path: string): Promise<string[]>;
  /** Delete a file or a directory tree. Missing paths are fine. */
  removePath(path: string): Promise<void>;
}

export const tauriFs: SyncFs = {
  async readText(path) {
    return (await pluginFs.exists(path)) ? pluginFs.readTextFile(path) : null;
  },
  writeText: (path, content) => pluginFs.writeTextFile(path, content),
  async readBytes(path) {
    return (await pluginFs.exists(path)) ? pluginFs.readFile(path) : null;
  },
  exists: (path) => pluginFs.exists(path),
  async mkdir(path) {
    await pluginFs.mkdir(path, { recursive: true });
  },
  async listDir(path) {
    if (!(await pluginFs.exists(path))) return [];
    const entries = await pluginFs.readDir(path);
    return entries.filter((e) => e.isDirectory).map((e) => e.name);
  },
  async removePath(path) {
    if (await pluginFs.exists(path)) await pluginFs.remove(path, { recursive: true });
  },
};

export class MemoryFs implements SyncFs {
  readonly files = new Map<string, string | Uint8Array>();
  readonly dirs = new Set<string>();

  async readText(path: string): Promise<string | null> {
    const v = this.files.get(path);
    if (v === undefined) return null;
    return typeof v === "string" ? v : new TextDecoder().decode(v);
  }
  async writeText(path: string, content: string): Promise<void> {
    await this.mkdir(parentOf(path));
    this.files.set(path, content);
  }
  async readBytes(path: string): Promise<Uint8Array | null> {
    const v = this.files.get(path);
    if (v === undefined) return null;
    return typeof v === "string" ? new TextEncoder().encode(v) : v;
  }
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
  async mkdir(path: string): Promise<void> {
    const absolute = path.startsWith("/");
    const parts = path.split("/").filter(Boolean);
    let cur = absolute ? "" : ".";
    for (const p of parts) {
      cur = cur === "" ? `/${p}` : `${cur}/${p}`;
      this.dirs.add(cur);
    }
  }
  async listDir(path: string): Promise<string[]> {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    const out = new Set<string>();
    for (const p of this.dirs) {
      if (p.startsWith(prefix)) {
        const rest = p.slice(prefix.length);
        if (rest && !rest.includes("/")) out.add(rest);
      }
    }
    return [...out];
  }
  async removePath(path: string): Promise<void> {
    const prefix = path.endsWith("/") ? path : `${path}/`;
    for (const p of [...this.files.keys()]) if (p === path || p.startsWith(prefix)) this.files.delete(p);
    for (const d of [...this.dirs]) if (d === path || d.startsWith(prefix)) this.dirs.delete(d);
  }
}

function parentOf(path: string): string {
  const i = path.lastIndexOf("/");
  return i > 0 ? path.slice(0, i) : "/";
}
