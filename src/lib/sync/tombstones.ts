/**
 * Deletion tombstones.
 *
 * Data files here hold live items only (notes.json is an array of notes),
 * so "a note was deleted" leaves no trace on disk for sync to notice. Every
 * deletion therefore also records (table, id, deleted-at) here, and the
 * engine pushes it as a d=1 line and consults it while pulling, so an older
 * live line from another device can never resurrect what the user removed.
 *
 * A tombstone remembers which book the item was in (so the engine can find
 * the file to remove it from on the way back) and whether it came from the
 * remote (those are already on the other devices and must not be pushed on).
 */

import type { SyncTable } from "./records";
import { SYNC_TABLES } from "./records";

export interface Tombstone {
  /** deleted-at, ms. */
  u: number;
  /** Book the item belonged to, for the per-book tables. */
  bookId?: string;
  /** Learned from the remote rather than deleted here — never push it. */
  remote?: boolean;
}

export type Tombstones = Record<SyncTable, Record<string, Tombstone>>;

export const emptyTombstones = (): Tombstones => {
  const t = {} as Tombstones;
  for (const table of SYNC_TABLES) t[table] = {};
  return t;
};

export interface TombstoneInfo {
  bookId?: string;
  remote?: boolean;
}

/**
 * Record a deletion if it is newer than what is already known. A local
 * deletion (no `remote`) of something previously learned from the remote
 * clears that flag: it now has to be pushed. Returns whether anything changed.
 */
export function addTombstone(
  t: Tombstones,
  table: SyncTable,
  id: string,
  u: number,
  info: TombstoneInfo = {},
): boolean {
  const bucket = t[table];
  const prev = bucket[id];
  if (prev && prev.u > u) return false;
  const next: Tombstone = { u, ...(info.bookId ? { bookId: info.bookId } : prev?.bookId ? { bookId: prev.bookId } : {}), ...(info.remote ? { remote: true } : {}) };
  if (prev && prev.u === u && prev.remote === next.remote && prev.bookId === next.bookId) return false;
  bucket[id] = next;
  return true;
}

/**
 * How long a tombstone is kept after its deletion. It must outlive any
 * window in which another device could still push a stale live copy of the
 * item (a device that edited it offline just before the delete and has not
 * synced since). The remote files keep tombstones for good; this only bounds
 * the local set.
 */
export const TOMBSTONE_RETENTION_MS = 30 * 24 * 3_600_000;

/** Drop tombstones older than `now - retention`. */
export function gcTombstones(t: Tombstones, now: number): number {
  const cutoff = now - TOMBSTONE_RETENTION_MS;
  let dropped = 0;
  for (const table of SYNC_TABLES) {
    for (const [id, tomb] of Object.entries(t[table])) {
      if (tomb.u < cutoff) {
        delete t[table][id];
        dropped++;
      }
    }
  }
  return dropped;
}

export const countTombstones = (t: Tombstones): number =>
  SYNC_TABLES.reduce((n, table) => n + Object.keys(t[table]).length, 0);

// ---- live instance used by the persistence layer ----
//
// The sync service hydrates this from sync-state at startup; afterwards the
// persistence modules call recordDeletion() and the change is written
// through immediately (deletions are rare, and losing one to a crash would
// resurrect the item on the next pull).

let live: Tombstones = emptyTombstones();
let writeThrough: (() => Promise<void>) | null = null;

/**
 * Adopt the persisted tombstones as the live set. Anything recorded before
 * hydration (a delete in the first seconds after launch) is merged in so it
 * is not lost — newer `u` wins.
 */
export function hydrateTombstones(t: Tombstones, save: () => Promise<void>): void {
  for (const table of SYNC_TABLES) {
    for (const [id, tomb] of Object.entries(live[table])) addTombstone(t, table, id, tomb.u, tomb);
  }
  live = t;
  writeThrough = save;
}

export function liveTombstones(): Tombstones {
  return live;
}

/** Tests only: forget the live set so cases do not leak into each other. */
export function resetLiveTombstones(): void {
  live = emptyTombstones();
  writeThrough = null;
}

export function recordDeletion(table: SyncTable, id: string, u: number = Date.now(), bookId?: string): void {
  if (!addTombstone(live, table, id, u, { bookId })) return;
  writeThrough?.().catch((err) => console.error("[sync] failed to persist tombstone:", err));
}
