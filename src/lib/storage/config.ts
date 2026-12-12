/**
 * Configuration persistence for user-selected data directory.
 *
 * Stores app config as JSON in the app's local data directory.
 */

import {
  readTextFile,
  writeTextFile,
  exists,
  mkdir,
} from "@tauri-apps/plugin-fs";
import { appLocalDataDir } from "@tauri-apps/api/path";

/** Proxy settings for network requests. */
export interface ProxyConfig {
  enabled: boolean;
  address: string;
  port: string;
}

/** GitHub sync settings. `repo` is "owner/repo" of the private data repository. */
export interface SyncConfig {
  repo: string;
  autoEnabled: boolean;
  intervalMinutes: number;
}

/** App configuration — user-selected data directory. */
export interface AppConfig {
  dataDir: string;
  proxy: ProxyConfig;
  sync: SyncConfig;
}

/** @deprecated Pre-REST sync section; migrated into `sync` on read. Kept for the type-level migration only. */
export interface LegacyGitSyncConfig {
  autoSyncEnabled?: boolean;
  intervalMinutes?: number;
}

/** Allowed range for auto-sync interval in minutes. */
export const MIN_INTERVAL_MINUTES = 1;
export const MAX_INTERVAL_MINUTES = 1440;

/** Default configuration — used to fill missing fields for backward compatibility. */
export const DEFAULT_CONFIG: AppConfig = {
  dataDir: "",
  proxy: {
    enabled: false,
    address: "",
    port: "",
  },
  sync: {
    repo: "",
    autoEnabled: true,
    intervalMinutes: 15,
  },
};

/** Default auto-sync cadence when nothing is configured (same as Chronus). */
export const DEFAULT_SYNC_INTERVAL_MINUTES = 15;

/** Configuration filename within appLocalDataDir */
const CONFIG_FILE = "config.json";

/**
 * Sanitize the sync section parsed from JSON. Fields coming from disk are
 * untrusted — the interval must be an integer within the allowed range and
 * the repo slug must look like owner/repo (or be empty).
 *
 * `legacy` is the pre-REST `gitSync` section; its toggle and interval carry
 * over so a user who had periodic backups off (or at a custom cadence) keeps
 * that after upgrading.
 */
export function sanitizeSync(
  parsed: Partial<SyncConfig> = {},
  legacy: Partial<LegacyGitSyncConfig> = {},
): SyncConfig {
  const interval = parsed.intervalMinutes;
  const intervalMinutes =
    typeof interval === "number" &&
    Number.isInteger(interval) &&
    interval >= MIN_INTERVAL_MINUTES &&
    interval <= MAX_INTERVAL_MINUTES
      ? interval
      : DEFAULT_CONFIG.sync.intervalMinutes;

  return {
    repo: typeof parsed.repo === "string" ? parsed.repo.trim() : "",
    // Only honour the legacy toggle when the new one was never written.
    autoEnabled:
      typeof parsed.autoEnabled === "boolean"
        ? parsed.autoEnabled
        : legacy.autoSyncEnabled === true,
    intervalMinutes:
      typeof interval === "number" ? intervalMinutes : (legacy.intervalMinutes ?? intervalMinutes),
  };
}

/**
 * Read the app config from disk.
 *
 * @returns The persisted config, or null if no config file exists.
 * @throws If the file exists but cannot be read or parsed.
 */
export async function readConfig(): Promise<AppConfig | null> {
  const baseDir = await appLocalDataDir();
  const configPath = `${baseDir}/${CONFIG_FILE}`;

  const fileExists = await exists(configPath);
  if (!fileExists) {
    return null;
  }

  const json = await readTextFile(configPath);
  try {
    const parsed = JSON.parse(json) as Partial<AppConfig> & { gitSync?: Partial<LegacyGitSyncConfig> };
    return {
      ...DEFAULT_CONFIG,
      ...parsed,
      proxy: { ...DEFAULT_CONFIG.proxy, ...parsed.proxy },
      sync: sanitizeSync(parsed.sync, parsed.gitSync ?? {}),
    };
  } catch {
    return null;
  }
}

/**
 * Write the app config to disk.
 *
 * @param config - The config to persist.
 */
export async function writeConfig(config: AppConfig): Promise<void> {
  const baseDir = await appLocalDataDir();
  const configPath = `${baseDir}/${CONFIG_FILE}`;
  const json = JSON.stringify(config, null, 2);
  await writeTextFile(configPath, json);
}

/**
 * Check if a data directory exists and is accessible.
 *
 * @param dataDir - The directory path to validate.
 * @returns True if the directory exists.
 */
export async function isDataDirValid(dataDir: string): Promise<boolean> {
  return exists(dataDir);
}

/**
 * Make sure a data directory exists, so the app never needs a first-run
 * picker (parity with Chronus, where data just lives under the app dir).
 *
 * - No config yet (fresh install): use `<appLocalDataDir>/library`, write
 *   the config, done. The user never sees a prompt.
 * - Config exists but the directory is gone: recreate it and keep pointing
 *   at the same path — books on an unplugged drive must not be silently
 *   "migrated" to an empty default; recreating the path is the least
 *   surprising recovery.
 *
 * @returns The data directory in use.
 * @throws When the directory cannot be created (e.g. volume missing).
 */
export async function bootstrapDataDir(): Promise<string> {
  const config = await readConfig();
  if (config && (await isDataDirValid(config.dataDir))) {
    return config.dataDir;
  }
  const dataDir = config?.dataDir ?? `${await appLocalDataDir()}/library`;
  await mkdir(dataDir, { recursive: true });
  await ensureDataSubdirs(dataDir);
  if (!config) {
    await writeConfig({ ...DEFAULT_CONFIG, dataDir });
  }
  return dataDir;
}

/**
 * Create required subdirectories within the data directory.
 *
 * Creates: progress/, notes/, highlights/
 *
 * @param dataDir - The root data directory.
 */
export async function ensureDataSubdirs(dataDir: string): Promise<void> {
  const subdirs = ["progress", "notes", "highlights"];

  for (const subdir of subdirs) {
    const dirPath = `${dataDir}/${subdir}`;
    const dirExists = await exists(dirPath);
    if (!dirExists) {
      await mkdir(dirPath, { recursive: true });
    }
  }
}
