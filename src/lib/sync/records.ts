/**
 * Record model for GitHub sync — the anno-reader counterpart of Chronus's
 * `server/sync/records.ts`.
 *
 * Every syncable thing in the data directory becomes one line of JSON:
 *   {"t":"notes","id":"…","u":1796000000000,"d":0,"c":{…the item itself…}}
 *
 * Each device writes only its own files under records/<device>/, split by
 * month, so pushes never collide. Pulling takes the union of everyone's
 * lines; for the same (t, id) the newest `u` wins. Deletion is a line too
 * (d = 1), which is how a delete propagates to other devices — and how the
 * old "deleted note comes back on next pull" bug goes away for good.
 */

export type SyncTable =
  | "notes"
  | "highlights"
  | "summaries"
  | "progress"
  | "bookshelf"
  | "conversations"
  | "ai_config";

export const SYNC_TABLES: readonly SyncTable[] = [
  "notes",
  "highlights",
  "summaries",
  "progress",
  "bookshelf",
  "conversations",
  "ai_config",
];

export interface RecordLine {
  t: SyncTable;
  id: string;
  /** updated_at in ms. Whoever is newer wins. */
  u: number;
  d: 0 | 1;
  /** The item itself (every column except id / u / d). */
  c: Record<string, unknown>;
}

export const RECORDS_PREFIX = "records/";
export const BOOKS_PREFIX = "books/";

export const lineKey = (line: { t: string; id: string }): string => `${line.t}\u0000${line.id}`;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isTable = (v: unknown): v is SyncTable =>
  typeof v === "string" && (SYNC_TABLES as readonly string[]).includes(v);

/** A bad line is skipped rather than failing the whole sync. */
export function parseLines(text: string): RecordLine[] {
  const out: RecordLine[] = [];
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    let v: unknown;
    try {
      v = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!isRecord(v) || !isTable(v.t) || typeof v.u !== "number" || !Number.isFinite(v.u)) continue;
    if (typeof v.id !== "string" || !v.id) continue;
    out.push({ t: v.t, id: v.id, u: v.u, d: v.d === 1 ? 1 : 0, c: isRecord(v.c) ? v.c : {} });
  }
  return out;
}

export function encodeLines(lines: RecordLine[]): string {
  return lines.length ? lines.map((l) => JSON.stringify(l)).join("\n") + "\n" : "";
}

/** Month file a line belongs to, by the line's own timestamp. */
export function monthOf(line: RecordLine, now: Date = new Date(line.u)): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

export function recordsPath(device: string, line: RecordLine): string {
  return `${RECORDS_PREFIX}${device}/${monthOf(line)}.jsonl`;
}

/**
 * Merge the lines we are about to push into what the remote file already
 * holds: same (t, id) keeps the newer one, everything else is kept as is,
 * new lines are appended. Within one file there is never a duplicate key.
 */
export function mergeFile(existing: string, lines: RecordLine[]): string {
  const merged = new Map<string, RecordLine>();
  for (const line of parseLines(existing)) merged.set(lineKey(line), line);
  for (const line of lines) {
    const key = lineKey(line);
    const prev = merged.get(key);
    if (!prev || line.u >= prev.u) merged.set(key, line);
  }
  return encodeLines([...merged.values()]);
}

/** Stable ordering for application: oldest first so the newest state lands last. */
export function sortByU(lines: RecordLine[]): RecordLine[] {
  return [...lines].sort((a, b) => a.u - b.u);
}
