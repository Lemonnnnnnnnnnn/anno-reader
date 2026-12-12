/**
 * Local data adapter — turns the data directory's JSON files into record
 * lines and writes remote lines back into them.
 *
 * Layout (relative to the data directory):
 *   bookshelf.json                         { entries: BookEntry[] }
 *   entries/{id}/metadata.json             mirror of the bookshelf entry (not synced)
 *   entries/{id}/book.{epub,pdf,web.json}  the book itself (synced as a blob, see engine)
 *   entries/{id}/progress.json             ProgressData
 *   entries/{id}/annotations/notes.json        NoteData[]
 *   entries/{id}/annotations/highlights.json   HighlightData[]
 *   entries/{id}/annotations/summaries.json    SummaryData[]
 *   chat/conversations.json                ChatConversation[]
 *   ai/ai-config.json                      AIConfig (api keys never leave the device)
 *
 * Merge rule everywhere: same id, the newer `u` wins; equal `u` keeps local
 * (no point flipping identical states). A local tombstone that is at least
 * as new as an incoming live line beats it — the user deleted it here, and
 * the deletion is on its way to the other devices.
 */

import { sha256 } from "./crypto";
import type { SyncFs } from "./fs";
import type { RecordLine, SyncTable } from "./records";
import { addTombstone } from "./tombstones";
import type { SyncState } from "./state";

export interface LocalBook {
  id: string;
  localPath: string;
  remotePath: string;
}

export interface ApplyResult {
  /** Lines that changed something on disk. */
  applied: RecordLine[];
  touched: Set<SyncTable>;
}

export interface LocalStore {
  readonly dataDir: string;
  /** Every live local line of a table (no watermark). */
  scan(table: SyncTable): Promise<RecordLine[]>;
  /** Write remote lines into the local files. */
  apply(lines: RecordLine[]): Promise<ApplyResult>;
  /** Called with the lines that made it to the repo, so bookkeeping that is
   *  keyed on "what we pushed" (the ai-config hash) can advance. */
  onPushed(lines: RecordLine[]): Promise<void>;
  listBooks(): Promise<LocalBook[]>;
  /** Where a remote book blob belongs locally; null for a path we would never write. */
  localPathForRemoteBook(remotePath: string): string | null;
}

/** Filenames a book can have inside entries/{id}/ — anything else from the remote is refused. */
export const BOOK_FILENAMES = ["book.epub", "book.pdf", "book.web.json"] as const;

const join = (...parts: string[]): string => parts.join("/");

const iso = (v: unknown): number => {
  const n = typeof v === "string" ? Date.parse(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
};

const readJson = async <T>(fs: SyncFs, path: string): Promise<T | null> => {
  const text = await fs.readText(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

const writeJson = async (fs: SyncFs, path: string, value: unknown): Promise<void> => {
  await fs.mkdir(path.slice(0, path.lastIndexOf("/")));
  await fs.writeText(path, JSON.stringify(value, null, 2));
};

// ---- ai config: strip / restore api keys ----

type Json = Record<string, unknown>;

const stripKeys = (config: Json): Json => {
  const providers = Array.isArray(config.providers) ? config.providers : [];
  return {
    ...config,
    providers: providers.map((p) => {
      if (!p || typeof p !== "object") return p;
      const { apiKey: _omit, ...rest } = p as Json & { apiKey?: string };
      void _omit;
      return rest;
    }),
  };
};

const restoreKeys = (remote: Json, local: Json | null): Json => {
  const localKeys = new Map<string, string>();
  for (const p of (local?.providers as Json[] | undefined) ?? []) {
    if (p && typeof p.id === "string" && typeof p.apiKey === "string") localKeys.set(p.id, p.apiKey);
  }
  const providers = Array.isArray(remote.providers) ? remote.providers : [];
  return {
    ...remote,
    providers: providers.map((p: Json) => {
      const key = p && typeof p.id === "string" ? localKeys.get(p.id) : undefined;
      return key ? { ...p, apiKey: key } : p;
    }),
  };
};

export function createLocalStore(fs: SyncFs, dataDir: string, state: SyncState): LocalStore {
  const entryDir = (id: string) => join(dataDir, "entries", id);
  const annFile = (table: "notes" | "highlights" | "summaries", id: string) =>
    join(entryDir(id), "annotations", `${table}.json`);
  const progressFile = (id: string) => join(entryDir(id), "progress.json");
  const bookshelfFile = join(dataDir, "bookshelf.json");
  const conversationsFile = join(dataDir, "chat", "conversations.json");
  const aiConfigFile = join(dataDir, "ai", "ai-config.json");

  const entryIds = async (): Promise<string[]> => fs.listDir(join(dataDir, "entries"));

  // ---- array-backed tables (notes / highlights / summaries / conversations) ----

  interface ArraySpec {
    perBook: boolean;
    fileOf: (bookId: string | undefined) => string;
    ts: (item: Json) => number;
  }
  const ARRAY: Record<"notes" | "highlights" | "summaries" | "conversations", ArraySpec> = {
    notes: { perBook: true, fileOf: (id) => annFile("notes", id ?? ""), ts: (o) => iso(o.updatedAt) || iso(o.createdAt) },
    highlights: { perBook: true, fileOf: (id) => annFile("highlights", id ?? ""), ts: (o) => iso(o.updatedAt) || iso(o.createdAt) },
    summaries: { perBook: true, fileOf: (id) => annFile("summaries", id ?? ""), ts: (o) => iso(o.updatedAt) || iso(o.createdAt) },
    conversations: { perBook: false, fileOf: () => conversationsFile, ts: (o) => iso(o.updatedAt) || iso(o.createdAt) },
  };

  const scanArray = async (table: keyof typeof ARRAY): Promise<RecordLine[]> => {
    const spec = ARRAY[table];
    const out: RecordLine[] = [];
    const files = spec.perBook ? (await entryIds()).map((id) => spec.fileOf(id)) : [spec.fileOf(undefined)];
    for (const file of files) {
      const items = await readJson<Json[]>(fs, file);
      if (!Array.isArray(items)) continue;
      for (const item of items) {
        if (!item || typeof item.id !== "string") continue;
        out.push({ t: table, id: item.id, u: spec.ts(item), d: 0, c: item });
      }
    }
    return out;
  };

  /** The per-book file that currently holds `id`, for tombstones that do not say which book. */
  const findFileWithId = async (table: keyof typeof ARRAY, id: string): Promise<string | null> => {
    for (const bookId of await entryIds()) {
      const file = ARRAY[table].fileOf(bookId);
      const items = await readJson<Json[]>(fs, file);
      if (Array.isArray(items) && items.some((it) => it && it.id === id)) return file;
    }
    return null;
  };

  const applyArray = async (
    table: keyof typeof ARRAY,
    lines: RecordLine[],
    result: ApplyResult,
  ): Promise<void> => {
    const spec = ARRAY[table];
    const byFile = new Map<string, RecordLine[]>();
    for (const line of lines) {
      if (line.t !== table) continue;
      let bookId = spec.perBook ? (line.c.bookId as string | undefined) : undefined;
      if (spec.perBook && (typeof bookId !== "string" || !bookId)) {
        // A tombstone normally carries its bookId; one from an older build
        // does not, so look the item up the slow way.
        if (line.d !== 1) continue;
        const found = await findFileWithId(table, line.id);
        if (!found) {
          addTombstone(state.tombstones, table, line.id, line.u, { remote: true });
          continue;
        }
        bookId = found.split("/").slice(-3, -2)[0];
        line.c = { ...line.c, bookId };
      }
      const file = spec.fileOf(bookId);
      const list = byFile.get(file);
      if (list) list.push(line);
      else byFile.set(file, [line]);
    }
    for (const [file, fileLines] of byFile) {
      const items = (await readJson<Json[]>(fs, file)) ?? [];
      let changed = false;
      for (const line of fileLines) {
        const index = items.findIndex((it) => it && it.id === line.id);
        if (line.d === 1) {
          const bookId = spec.perBook ? (line.c.bookId as string | undefined) : undefined;
          addTombstone(state.tombstones, table, line.id, line.u, { remote: true, ...(bookId ? { bookId } : {}) });
          if (index >= 0) {
            items.splice(index, 1);
            changed = true;
            result.applied.push(line);
          }
          continue;
        }
        const tomb = state.tombstones[table][line.id];
        if (tomb !== undefined && tomb.u >= line.u) continue;
        if (index >= 0) {
          const localU = spec.ts(items[index]);
          if (localU >= line.u) continue;
          items[index] = line.c;
        } else {
          items.push(line.c);
        }
        changed = true;
        result.applied.push(line);
      }
      if (changed) {
        await writeJson(fs, file, items);
        result.touched.add(table);
      }
    }
  };

  // ---- progress (one object per book) ----

  const scanProgress = async (): Promise<RecordLine[]> => {
    const out: RecordLine[] = [];
    for (const id of await entryIds()) {
      const p = await readJson<Json>(fs, progressFile(id));
      if (!p || typeof p.bookId !== "string") continue;
      out.push({ t: "progress", id: p.bookId, u: iso(p.lastUpdated), d: 0, c: p });
    }
    return out;
  };

  const applyProgress = async (lines: RecordLine[], result: ApplyResult): Promise<void> => {
    for (const line of lines) {
      if (line.t !== "progress") continue;
      const file = progressFile(line.id);
      if (line.d === 1) {
        addTombstone(state.tombstones, "progress", line.id, line.u, { remote: true, bookId: line.id });
        if (await fs.exists(file)) {
          await fs.removePath(file);
          result.touched.add("progress");
          result.applied.push(line);
        }
        continue;
      }
      // Progress for a book this device does not have would just create an
      // orphan entries/{id}/progress.json; skip it.
      if (!(await fs.exists(entryDir(line.id)))) continue;
      const local = await readJson<Json>(fs, file);
      if (local && iso(local.lastUpdated) >= line.u) continue;
      const tomb = state.tombstones.progress[line.id];
      if (tomb !== undefined && tomb.u >= line.u) continue;
      await writeJson(fs, file, line.c);
      result.applied.push(line);
      result.touched.add("progress");
    }
  };

  // ---- bookshelf ----

  const entryU = (e: Json): number => Math.max(iso(e.updatedAt), iso(e.lastOpened), iso(e.addedAt));

  const scanBookshelf = async (): Promise<RecordLine[]> => {
    const data = await readJson<{ entries?: Json[] }>(fs, bookshelfFile);
    const out: RecordLine[] = [];
    for (const e of data?.entries ?? []) {
      if (!e || typeof e.id !== "string") continue;
      out.push({ t: "bookshelf", id: e.id, u: entryU(e), d: 0, c: e });
    }
    return out;
  };

  const applyBookshelf = async (lines: RecordLine[], result: ApplyResult): Promise<void> => {
    const data = (await readJson<{ entries: Json[] }>(fs, bookshelfFile)) ?? { entries: [] };
    const entries = Array.isArray(data.entries) ? data.entries : [];
    let changed = false;
    for (const line of lines) {
      if (line.t !== "bookshelf") continue;
      const index = entries.findIndex((e) => e && e.id === line.id);
      if (line.d === 1) {
        addTombstone(state.tombstones, "bookshelf", line.id, line.u);
        if (index >= 0) {
          entries.splice(index, 1);
          changed = true;
        }
        if (await fs.exists(entryDir(line.id))) {
          await fs.removePath(entryDir(line.id));
        }
        result.applied.push(line);
        continue;
      }
      const tomb = state.tombstones.bookshelf[line.id];
      if (tomb !== undefined && tomb.u >= line.u) continue;
      if (index >= 0) {
        if (entryU(entries[index]) >= line.u) continue;
        entries[index] = line.c;
      } else {
        entries.push(line.c);
      }
      changed = true;
      result.applied.push(line);
      // Keep the per-entry mirror that bookshelf/persistence.ts maintains.
      await fs.mkdir(entryDir(line.id));
      await writeJson(fs, join(entryDir(line.id), "metadata.json"), line.c);
    }
    if (changed) {
      await writeJson(fs, bookshelfFile, { entries });
      result.touched.add("bookshelf");
    }
  };

  // ---- ai config (one object, api keys stripped on the way out) ----

  const stripConfig = (config: Json | null): Json => (config ? stripKeys(config) : ({} as Json));

  const scanAiConfig = async (): Promise<RecordLine[]> => {
    const config = await readJson<Json>(fs, aiConfigFile);
    // No config yet (fresh install, AI page never opened): nothing to share.
    if (!config) return [];
    const stripped = stripConfig(config);
    const hash = await sha256(JSON.stringify(stripped));
    if (state.aiConfig && state.aiConfig.hash === hash) return [];
    return [{ t: "ai_config", id: "main", u: Date.now(), d: 0, c: stripped }];
  };

  const applyAiConfig = async (lines: RecordLine[], result: ApplyResult): Promise<void> => {
    for (const line of lines) {
      if (line.t !== "ai_config" || line.d === 1) continue;
      if (state.aiConfig && line.u <= state.aiConfig.u) continue;
      const local = await readJson<Json>(fs, aiConfigFile);
      // Unsynced local edits win this round; they will be pushed with a newer u.
      if (state.aiConfig) {
        const localHash = await sha256(JSON.stringify(stripConfig(local)));
        if (localHash !== state.aiConfig.hash) continue;
      }
      const merged = restoreKeys(line.c, local);
      await writeJson(fs, aiConfigFile, merged);
      state.aiConfig = { u: line.u, hash: await sha256(JSON.stringify(stripKeys(line.c))) };
      result.applied.push(line);
      result.touched.add("ai_config");
    }
  };

  return {
    dataDir,
    async scan(table) {
      switch (table) {
        case "notes":
        case "highlights":
        case "summaries":
        case "conversations":
          return scanArray(table);
        case "progress":
          return scanProgress();
        case "bookshelf":
          return scanBookshelf();
        case "ai_config":
          return scanAiConfig();
      }
    },
    async onPushed(lines) {
      for (const line of lines) {
        if (line.t !== "ai_config" || line.d === 1) continue;
        // Without this the hash comparison would keep flagging the same
        // config as "changed" and every sync would re-upload it.
        state.aiConfig = { u: line.u, hash: await sha256(JSON.stringify(stripKeys(line.c))) };
      }
    },
    async apply(lines) {
      const result: ApplyResult = { applied: [], touched: new Set() };
      // Books first so annotations/progress for a newly arrived book have a
      // directory to land in.
      await applyBookshelf(lines, result);
      await applyProgress(lines, result);
      await applyArray("notes", lines, result);
      await applyArray("highlights", lines, result);
      await applyArray("summaries", lines, result);
      await applyArray("conversations", lines, result);
      await applyAiConfig(lines, result);
      return result;
    },
    async listBooks() {
      const out: LocalBook[] = [];
      for (const id of await entryIds()) {
        for (const name of BOOK_FILENAMES) {
          const localPath = join(entryDir(id), name);
          if (await fs.exists(localPath)) {
            out.push({ id, localPath, remotePath: `books/${id}/${name}` });
          }
        }
      }
      return out;
    },
    localPathForRemoteBook(remotePath) {
      const m = /^books\/([A-Za-z0-9_-]+)\/(book\.epub|book\.pdf|book\.web\.json)$/.exec(remotePath);
      if (!m) return null;
      return join(entryDir(m[1]), m[2]);
    },
  };
}
