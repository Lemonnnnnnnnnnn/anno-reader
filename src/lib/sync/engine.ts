/**
 * One sync: pull, then push. The anno-reader counterpart of Chronus's
 * `server/sync/engine.ts`.
 *
 * Pull — list the repo tree, download only record files whose blob sha
 * changed since last time, merge their lines into the local JSON files.
 * Push — local records newer than the `pushedAt` watermark (plus any
 * deletions since then) are merged into this device's own monthly files
 * under records/<device>/ and written back. Each device only ever writes
 * its own files, so pushes cannot collide; the one exception is a stale sha
 * (another window of this same app), which is a 409 → re-list → retry once.
 *
 * Books (entries/{id}/book.*) ride along as immutable blobs under books/:
 * reconciled by git blob sha, so each book crosses the network exactly once.
 */

import { blobSha } from "./crypto";
import type { SyncFs } from "./fs";
import { GitHubError, type GitHubClient } from "./github";
import type { LocalStore } from "./local";
import {
  BOOKS_PREFIX,
  RECORDS_PREFIX,
  SYNC_TABLES,
  lineKey,
  mergeFile,
  parseLines,
  recordsPath,
  sortByU,
  type RecordLine,
} from "./records";
import { gcTombstones } from "./tombstones";
import type { SyncState } from "./state";

export class SyncNotConfiguredError extends Error {
  constructor() {
    super("还没有配置同步");
    this.name = "SyncNotConfiguredError";
  }
}

export interface SyncDeps {
  gh: GitHubClient;
  local: LocalStore;
  fs: SyncFs;
  /** Mutated in place; persisted via saveState when a meaningful step lands. */
  state: SyncState;
  saveState: () => Promise<void>;
  /** Current time; tests pin it. */
  now?: () => number;
}

export interface SyncReport {
  /** Record lines written into local files. */
  pulled: number;
  /** Record lines written to the repo. */
  pushed: number;
  /** Record files downloaded. */
  files: number;
  books: { pulled: number; pushed: number };
  /** Tables whose local files changed — callers reload their stores for these. */
  touched: string[];
  ms: number;
}

/** Live local lines plus tombstones that are newer than `since` (everything when `since` is 0). */
export async function pendingLines(local: LocalStore, state: SyncState, since: number): Promise<RecordLine[]> {
  const out: RecordLine[] = [];
  for (const table of SYNC_TABLES) {
    for (const line of await local.scan(table)) {
      if (since === 0 || line.u > since) out.push(line);
    }
    for (const [id, tomb] of Object.entries(state.tombstones[table])) {
      // A tombstone learned from the remote is already there; pushing it
      // again would only duplicate it in our own namespace.
      if (tomb.remote) continue;
      if (since === 0 || tomb.u > since) {
        out.push({ t: table, id, u: tomb.u, d: 1, c: tomb.bookId ? { bookId: tomb.bookId } : {} });
      }
    }
  }
  return out;
}

export async function runSync(deps: SyncDeps): Promise<SyncReport> {
  const now = deps.now ?? Date.now;
  const started = now();
  try {
    const report = await sync(deps, started, now);
    deps.state.error = null;
    await deps.saveState();
    return report;
  } catch (err) {
    deps.state.error = { at: now(), message: err instanceof Error ? err.message : String(err) };
    await deps.saveState().catch(() => {});
    throw err;
  }
}

async function sync(deps: SyncDeps, started: number, now: () => number): Promise<SyncReport> {
  const { gh, local, fs, state } = deps;
  const device = state.device;
  const branch = (await gh.repo()).defaultBranch;
  const treeInfo = await gh.tree(branch);
  if (treeInfo.truncated) {
    console.warn("[sync] GitHub truncated the tree listing; some remote files may be missed this round");
  }
  const tree = treeInfo.files;
  const known = state.tree;
  const next: Record<string, string> = { ...known };

  // ---- pull records ----
  const pulled: RecordLine[] = [];
  let files = 0;
  for (const [path, sha] of tree) {
    if (!path.startsWith(RECORDS_PREFIX) || known[path] === sha) continue;
    const text = await gh.getText(path);
    if (text === null) continue; // vanished between listing and read: next time
    pulled.push(...parseLines(text));
    next[path] = sha;
    files++;
  }
  const { applied, touched } = await local.apply(sortByU(pulled));
  const fromRemote = new Set(applied.map(lineKey));

  // ---- pull books ----
  const books = { pulled: 0, pushed: 0 };
  for (const [path, sha] of tree) {
    if (!path.startsWith(BOOKS_PREFIX) || known[path] === sha) continue;
    const localPath = local.localPathForRemoteBook(path);
    if (!localPath) continue;
    if (await fs.exists(localPath)) {
      // Already here; only make sure we do not re-upload it below.
      const localSha = await hashBook(fs, localPath);
      if (localSha) state.bookShas[localPath] ??= localSha;
    } else if (await gh.getBinaryToFile(path, localPath)) {
      books.pulled++;
      state.bookShas[localPath] = sha;
    }
    next[path] = sha;
  }

  // ---- push records ----
  // Boundary is "now": whatever is written after this moment waits for the
  // next sync. Read the clock first, then the files — a duplicate is fine, a
  // missed record is not.
  const mark = now();
  const pending = (await pendingLines(local, state, state.pushedAt)).filter((line) => !fromRemote.has(lineKey(line)));
  const byFile = new Map<string, RecordLine[]>();
  for (const line of pending) {
    const file = recordsPath(device, line);
    const list = byFile.get(file);
    if (list) list.push(line);
    else byFile.set(file, [line]);
  }

  let pushed = 0;
  const message = `sync ${device} ${new Date(mark).toISOString()}`;
  for (const [path, lines] of byFile) {
    for (let attempt = 0; ; attempt++) {
      const sha = tree.get(path) ?? null;
      const content = mergeFile((await gh.getText(path)) ?? "", lines);
      try {
        next[path] = await gh.putText(path, content, sha, message);
        pushed += lines.length;
        break;
      } catch (err) {
        if (isConflict(err) && attempt === 0) {
          await refreshTree(gh, branch, tree, next);
          continue;
        }
        throw err;
      }
    }
  }

  await local.onPushed(pending);

  // ---- push books ----
  for (const book of await local.listBooks()) {
    const sha = state.bookShas[book.localPath] ?? (await hashBook(fs, book.localPath));
    if (sha === null) continue;
    state.bookShas[book.localPath] = sha;
    if (tree.get(book.remotePath) === sha) {
      next[book.remotePath] = sha;
      continue;
    }
    for (let attempt = 0; ; attempt++) {
      try {
        next[book.remotePath] = await gh.putFile(book.remotePath, book.localPath, tree.get(book.remotePath) ?? null, message);
        books.pushed++;
        break;
      } catch (err) {
        if (isConflict(err) && attempt === 0) {
          await refreshTree(gh, branch, tree, next);
          continue;
        }
        throw err;
      }
    }
  }

  // Watermark moves to this sync's start: everything older is on the remote.
  state.pushedAt = mark;
  state.tree = next;
  state.syncedAt = now();
  gcTombstones(state.tombstones, now());
  await deps.saveState();

  return {
    pulled: applied.length,
    pushed,
    files,
    books,
    touched: [...touched],
    ms: now() - started,
  };
}

async function hashBook(fs: SyncFs, localPath: string): Promise<string | null> {
  const bytes = await fs.readBytes(localPath);
  return bytes ? blobSha(bytes) : null;
}

function isConflict(err: unknown): boolean {
  return err instanceof GitHubError && err.status === 409;
}

async function refreshTree(gh: GitHubClient, branch: string, tree: Map<string, string>, next: Record<string, string>): Promise<void> {
  const t = await gh.tree(branch);
  tree.clear();
  for (const [p, s] of t.files) {
    tree.set(p, s);
    next[p] = s;
  }
}
