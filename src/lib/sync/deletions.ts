/**
 * Deletion tracking for the JSON data files.
 *
 * The persistence layer writes whole arrays (notes.json = every note of one
 * book), so the one place that reliably sees an item disappear is the write
 * itself: compare the ids about to be written with the ids written last
 * time. Every vanished id becomes a tombstone. This covers every code path
 * — the delete button, highlight merges that replace overlapping ranges,
 * book removal — without each caller having to remember to record it.
 *
 * The id set of each file is cached in memory after the first write; the
 * first time a file is written in a session its current contents are read
 * once to seed the cache.
 */

import type { SyncFs } from "./fs";
import { tauriFs } from "./fs";
import { notifySync } from "./notify";
import { recordDeletion } from "./tombstones";
import type { SyncTable } from "./records";

const lastIds = new Map<string, Set<string>>();

/** Which sync table a data file holds, by its file name. */
export function tableForPath(path: string): SyncTable | null {
  return TABLE_BY_FILE[fileOf(path)] ?? null;
}

const fileOf = (path: string): string => path.slice(path.lastIndexOf("/") + 1);

/** entries/{bookId}/… → bookId, so a tombstone knows which file it belongs to. */
export function bookIdForPath(path: string): string | undefined {
  return /\/entries\/([^/]+)\//.exec(path)?.[1];
}

const TABLE_BY_FILE: Record<string, SyncTable> = {
  "notes.json": "notes",
  "highlights.json": "highlights",
  "summaries.json": "summaries",
  "conversations.json": "conversations",
  "bookshelf.json": "bookshelf",
  "progress.json": "progress",
};


/** Pull the ids out of a data file's JSON, whatever shape it is. */
export function idsInFile(table: SyncTable, text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (table === "bookshelf") {
    const entries = (parsed as { entries?: unknown } | null)?.entries;
    return Array.isArray(entries) ? idsInArray(entries) : [];
  }
  if (table === "progress") {
    const id = (parsed as { bookId?: unknown } | null)?.bookId;
    return typeof id === "string" ? [id] : [];
  }
  return Array.isArray(parsed) ? idsInArray(parsed) : [];
}

function idsInArray(items: unknown[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id === "string") out.push(id);
  }
  return out;
}

/**
 * Record the ids a data file is about to contain. Tombstones every id that
 * was there before and is gone now, then (unless silenced) nudges the sync
 * service. `notify: false` is for files that change too often to be worth a
 * sync each time (reading progress autosaves on scroll); they ride the
 * periodic timer instead.
 */
export async function trackWrite(
  filePath: string,
  ids: string[],
  opts: { fs?: SyncFs; notify?: boolean } = {},
): Promise<void> {
  const table = tableForPath(filePath);
  if (!table) return;
  const fs = opts.fs ?? tauriFs;

  let prev = lastIds.get(filePath);
  if (!prev) {
    const text = await fs.readText(filePath).catch(() => null);
    prev = new Set(text === null ? [] : idsInFile(table, text));
  }

  const current = new Set(ids);
  const bookId = bookIdForPath(filePath);
  for (const id of prev) {
    if (!current.has(id)) recordDeletion(table, id, Date.now(), bookId);
  }
  lastIds.set(filePath, current);

  if (opts.notify !== false) notifySync();
}

/**
 * Tombstone every item inside one book's directory (annotations, progress)
 * before the directory is removed wholesale — deleting a book on one device
 * must delete its notes on the others too, and there is no write through
 * which to observe that.
 */
export async function tombstoneEntryDir(entryDir: string, fs: SyncFs = tauriFs): Promise<void> {
  const files: [SyncTable, string][] = [
    ["notes", `${entryDir}/annotations/notes.json`],
    ["highlights", `${entryDir}/annotations/highlights.json`],
    ["summaries", `${entryDir}/annotations/summaries.json`],
    ["progress", `${entryDir}/progress.json`],
  ];
  for (const [table, file] of files) {
    lastIds.delete(file);
    const text = await fs.readText(file).catch(() => null);
    if (text === null) continue;
    for (const id of idsInFile(table, text)) recordDeletion(table, id, Date.now(), entryDir.slice(entryDir.lastIndexOf("/") + 1));
  }
}

/** Tests: forget every cached id set. */
export function resetTracker(): void {
  lastIds.clear();
}
