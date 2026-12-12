/**
 * Sync store — settings, token status and the single entry point that runs
 * a sync. The counterpart of Chronus's `SyncService` (triggers) plus the
 * status the settings page renders.
 *
 * Runtime state lives here so manual and automatic syncs share one lock:
 * two syncs at once would race on the watermark. `runSync` while busy joins
 * the running sync instead of starting a second.
 */

import { create } from "zustand";
import { toast } from "sonner";
import { appLocalDataDir } from "@tauri-apps/api/path";
import { readConfig, writeConfig } from "@/lib/storage/config";
import { useProxyConfigStore } from "@/stores/useProxyConfigStore";
import { useBookshelfStore } from "@/stores/useBookshelfStore";
import { useAIConfigStore } from "@/stores/useAIConfigStore";
import { createGitHub, clearGitHubToken, githubTokenHint, hasGitHubToken, setGitHubToken, validTokenShape, parseRepoSlug, GitHubError, type NetOptions } from "@/lib/sync/github";
import { runSync as engineRunSync, pendingLines, type SyncReport } from "@/lib/sync/engine";
import { createLocalStore } from "@/lib/sync/local";
import { tauriFs, type SyncFs } from "@/lib/sync/fs";
import { loadState, saveState, STATE_FILE, type SyncState } from "@/lib/sync/state";
import { hydrateTombstones } from "@/lib/sync/tombstones";

export type SyncTrigger = "manual" | "auto" | "flush";

export interface SyncDepsForTest {
  fs?: SyncFs;
  statePath?: string;
}

export interface SyncStore {
  // Persisted settings (config.json → sync)
  repoSlug: string;
  autoEnabled: boolean;
  intervalMinutes: number;
  isLoaded: boolean;

  // Runtime
  configured: boolean;
  hint: string | null;
  device: string | null;
  busy: boolean;
  /** Local writes happened since the last successful sync. */
  dirty: boolean;
  lastSyncAt: number | null;
  lastSyncTrigger: SyncTrigger | null;
  lastAutoSyncAt: number | null;
  lastReport: SyncReport | null;
  lastError: { at: number; message: string } | null;
  /** Bumped whenever a sync pulled records or books down (drives UI reloads). */
  lastPullAt: number | null;
  touchedTables: string[];

  setRepoSlug: (repo: string) => void;
  setAutoEnabled: (enabled: boolean) => void;
  setIntervalMinutes: (minutes: number) => void;

  loadConfig: () => Promise<void>;
  /** Validate the token against the repo (must be private), store it, sync once. */
  saveToken: (token: string, allowPublic?: boolean) => Promise<void>;
  clearToken: () => Promise<void>;
  runSync: (trigger: SyncTrigger) => Promise<SyncReport | null>;
}

/** Default cadence when nothing is configured. */
const DEFAULT_INTERVAL = 15;

function persistAfterSet(get: () => SyncStore) {
  (async () => {
    const config = await readConfig();
    if (!config) return;
    await writeConfig({
      ...config,
      sync: {
        repo: get().repoSlug,
        autoEnabled: get().autoEnabled,
        intervalMinutes: get().intervalMinutes,
      },
    });
  })().catch((err) => console.error("[sync] failed to persist settings:", err));
}

/**
 * Thrown when the repo answers but reports itself public. The page offers a
 * confirm-to-continue: public means books and notes are world-readable and
 * copyright scans may flag the repo, but it is the user's call.
 */
export class PublicRepoError extends GitHubError {
  constructor(name: string) {
    super(0, `${name} 是公开仓库：书文件和阅读记录会公开可见，版权内容还可能被 GitHub 下架`);
    this.name = "PublicRepoError";
  }
}

function describe(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  return "同步失败";
}

// ---- the engine's production wiring (module-level so every run shares it) ----

interface Hydrated {
  dataDir: string;
  state: SyncState;
  statePath: string;
}

let hydrated: Hydrated | null = null;

async function ensureHydrated(dataDir: string): Promise<Hydrated> {
  if (hydrated && hydrated.dataDir === dataDir) return hydrated;
  const statePath = `${await appLocalDataDir()}/${STATE_FILE}`;
  const state = await loadState(tauriFs, statePath);
  hydrateTombstones(state.tombstones, () => saveState(tauriFs, statePath, state));
  hydrated = { dataDir, state, statePath };
  return hydrated;
}

function netOptions(): NetOptions {
  const { enabled, address, port } = useProxyConfigStore.getState();
  return enabled && address && port ? { proxy: `http://${address}:${port}` } : {};
}

let running: Promise<SyncReport | null> | null = null;

export const useSyncStore = create<SyncStore>((set, get) => ({
  repoSlug: "",
  autoEnabled: true,
  intervalMinutes: DEFAULT_INTERVAL,
  isLoaded: false,

  configured: false,
  hint: null,
  device: null,
  busy: false,
  dirty: false,
  lastSyncAt: null,
  lastSyncTrigger: null,
  lastAutoSyncAt: null,
  lastReport: null,
  lastError: null,
  lastPullAt: null,
  touchedTables: [],

  setRepoSlug: (repo) => {
    set({ repoSlug: repo.trim() });
    persistAfterSet(get);
  },

  setAutoEnabled: (enabled) => {
    set({ autoEnabled: enabled });
    persistAfterSet(get);
  },

  setIntervalMinutes: (minutes) => {
    set({ intervalMinutes: minutes });
    persistAfterSet(get);
  },

  loadConfig: async () => {
    try {
      const config = await readConfig();
      set({
        repoSlug: config?.sync.repo ?? "",
        autoEnabled: config?.sync.autoEnabled ?? true,
        intervalMinutes: config?.sync.intervalMinutes ?? DEFAULT_INTERVAL,
        isLoaded: true,
      });
    } catch (err) {
      console.error("[sync] failed to load settings:", err);
      set({ isLoaded: true });
    }
    try {
      const configured = await hasGitHubToken();
      const hint = configured ? await githubTokenHint() : null;
      if (configured && get().repoSlug) {
        const config = await readConfig();
        if (config?.dataDir) {
          const { state } = await ensureHydrated(config.dataDir);
          set({ device: state.device, lastSyncAt: state.syncedAt, lastError: state.error });
        }
      }
      set({ configured, hint });
    } catch (err) {
      // Keyring unavailable (some Linux sessions): report it as "not configured"
      // with the reason attached rather than crashing the settings page.
      console.error("[sync] token lookup failed:", err);
      set({ configured: false, hint: null, lastError: { at: Date.now(), message: describe(err) } });
    }
  },

  saveToken: async (token, allowPublic = false) => {
    const trimmed = token.trim();
    if (!validTokenShape(trimmed)) {
      throw new GitHubError(0, "令牌的格式不对：它应该是一串字母、数字、下划线和短横线");
    }
    const slug = parseRepoSlug(get().repoSlug);
    if (!slug) {
      throw new GitHubError(0, "请先填写数据仓库（owner/repo）");
    }
    // The HTTP layer reads the token from the credential store, so it has to
    // be in there to be validated. If it cannot read the repo the token is
    // removed again and never reported as configured.
    await setGitHubToken(trimmed);
    try {
      const repo = await createGitHub({ owner: slug.owner, repo: slug.repo, net: netOptions() }).repo();
      if (!repo.isPrivate && !allowPublic) {
        throw new PublicRepoError(repo.name);
      }
    } catch (err) {
      // The public-repo case keeps the token: the user is mid-decision and
      // confirming should not require re-pasting it.
      if (!(err instanceof PublicRepoError)) {
        await clearGitHubToken().catch(() => {});
      }
      throw err;
    }
    set({ configured: true, hint: `····${trimmed.slice(-4)}`, lastError: null });
    await get().runSync("manual");
  },

  clearToken: async () => {
    await clearGitHubToken();
    set({ configured: false, hint: null });
  },

  runSync: (trigger) => {
    // The lock is taken synchronously, before any await, so two triggers in
    // the same tick (startup timer + a write notification) join one sync.
    if (running) return running;
    const promise = performSync(trigger);
    running = promise;
    return promise;
  },
}));

async function performSync(trigger: SyncTrigger): Promise<SyncReport | null> {
  const { configured, repoSlug } = useSyncStore.getState();
  const slug = parseRepoSlug(repoSlug);
  if (!configured || !slug) return null;
  const config = await readConfig();
  const dataDir = config?.dataDir;
  if (!dataDir) return null;

  const set = useSyncStore.setState;
  set({ busy: true });
  try {
    const { state, statePath } = await ensureHydrated(dataDir);
    const fs = tauriFs;
    const report = await engineRunSync({
      gh: createGitHub({ owner: slug.owner, repo: slug.repo, net: netOptions() }),
      local: createLocalStore(fs, dataDir, state),
      fs,
      state,
      saveState: () => saveState(fs, statePath, state),
    });
    set({
      busy: false,
      dirty: false,
      device: state.device,
      lastSyncAt: state.syncedAt,
      lastSyncTrigger: trigger,
      lastAutoSyncAt: trigger === "auto" ? Date.now() : useSyncStore.getState().lastAutoSyncAt,
      lastReport: report,
      lastError: null,
      lastPullAt: report.pulled > 0 || report.books.pulled > 0 ? Date.now() : useSyncStore.getState().lastPullAt,
      touchedTables: report.touched,
    });
    // Stores that cache synced files in memory pick up what landed.
    if (report.touched.includes("bookshelf")) void useBookshelfStore.getState().loadBooks();
    if (report.touched.includes("ai_config")) void useAIConfigStore.getState().loadConfig();
    return report;
  } catch (err) {
    console.error("[sync] failed:", err);
    set({
      busy: false,
      lastSyncTrigger: trigger,
      lastAutoSyncAt: trigger === "auto" ? Date.now() : useSyncStore.getState().lastAutoSyncAt,
      lastError: { at: Date.now(), message: describe(err) },
    });
    if (trigger === "auto") {
      toast.error("自动同步失败", { description: describe(err), duration: 8000 });
    }
    return null;
  } finally {
    running = null;
  }
}


// ---- test seams ----

/** Pending count for display/tests — scans the files, so not called on every render. */
export async function countPending(dataDir: string, fs: SyncFs = tauriFs, state?: SyncState): Promise<number> {
  const s = state ?? (await ensureHydrated(dataDir)).state;
  return (await pendingLines(createLocalStore(fs, dataDir, s), s, s.pushedAt)).length;
}
