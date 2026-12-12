/**
 * Per-device sync state — anno-reader's equivalent of Chronus's `sync_state`
 * table. Lives next to config.json in the app's local data directory (never
 * inside the data directory, which is what gets synced).
 *
 *   device       this machine's namespace in the repo (records/<device>/…)
 *   pushedAt     watermark: local records with u <= this have been pushed
 *   tree         remote path → sha, as of the last sync (incremental pull)
 *   bookShas     local book path → blob sha (skip re-hashing megabytes)
 *   aiConfig     hash + u of the ai-config we last pushed or applied
 *   tombstones   table → id → deleted-at; see tombstones.ts
 */

import type { SyncFs } from "./fs";
import type { Tombstone, Tombstones } from "./tombstones";
import { emptyTombstones } from "./tombstones";
import { randomHex } from "./crypto";

export interface SyncState {
  version: 1;
  device: string;
  pushedAt: number;
  syncedAt: number | null;
  error: { at: number; message: string } | null;
  tree: Record<string, string>;
  bookShas: Record<string, string>;
  aiConfig: { hash: string; u: number } | null;
  tombstones: Tombstones;
}

export const freshState = (): SyncState => ({
  version: 1,
  device: randomHex(),
  pushedAt: 0,
  syncedAt: null,
  error: null,
  tree: {},
  bookShas: {},
  aiConfig: null,
  tombstones: emptyTombstones(),
});

/** Fill anything missing so a state file written by an older build still loads. */
export function normalizeState(raw: Partial<SyncState> | null | undefined): SyncState {
  const base = freshState();
  if (!raw || typeof raw !== "object") return base;
  const device = typeof raw.device === "string" && raw.device ? raw.device : base.device;
  return {
    version: 1,
    device,
    pushedAt: typeof raw.pushedAt === "number" && Number.isFinite(raw.pushedAt) ? raw.pushedAt : 0,
    syncedAt: typeof raw.syncedAt === "number" ? raw.syncedAt : null,
    error: raw.error && typeof raw.error.message === "string" ? raw.error : null,
    tree: raw.tree && typeof raw.tree === "object" ? { ...raw.tree } : {},
    bookShas: raw.bookShas && typeof raw.bookShas === "object" ? { ...raw.bookShas } : {},
    aiConfig:
      raw.aiConfig && typeof raw.aiConfig.hash === "string" && typeof raw.aiConfig.u === "number"
        ? { hash: raw.aiConfig.hash, u: raw.aiConfig.u }
        : null,
    tombstones: normalizeTombstones(raw.tombstones),
  };
}

function normalizeTombstones(raw: unknown): Tombstones {
  const out = emptyTombstones();
  if (!raw || typeof raw !== "object") return out;
  for (const [table, bucket] of Object.entries(raw as Record<string, Record<string, Tombstone | number>>)) {
    if (!(table in out) || !bucket || typeof bucket !== "object") continue;
    for (const [id, v] of Object.entries(bucket)) {
      const t: Tombstone = typeof v === "number" ? { u: v } : { u: typeof v?.u === "number" ? v.u : 0, ...(v?.bookId ? { bookId: v.bookId } : {}), ...(v?.remote ? { remote: true } : {}) };
      if (t.u > 0) out[table as keyof Tombstones][id] = t;
    }
  }
  return out;
}

export async function loadState(fs: SyncFs, path: string): Promise<SyncState> {
  const text = await fs.readText(path);
  if (text === null) return freshState();
  try {
    return normalizeState(JSON.parse(text));
  } catch {
    // Unreadable state: start over rather than refuse to sync. The data
    // directory is the source of truth; a lost watermark only costs a
    // redundant (idempotent) push.
    return freshState();
  }
}

export async function saveState(fs: SyncFs, path: string, state: SyncState): Promise<void> {
  await fs.writeText(path, JSON.stringify(state, null, 2));
}

/** Where the state file lives for the production app. */
export const STATE_FILE = "sync-state.json";
