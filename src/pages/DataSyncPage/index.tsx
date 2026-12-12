/**
 * DataSyncPage component.
 *
 * Settings sub-page for the data directory and GitHub sync: save the token,
 * see sync status, sync now, manage the automatic cadence. It only displays
 * and triggers — the token lives in the OS credential store and the page
 * never sees more than its last four characters.
 */

import { useState, useEffect, useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { open } from "@tauri-apps/plugin-dialog";
import {
  ArrowLeft,
  Folder,
  RefreshCw,
  AlertCircle,
  Loader2,
  KeyRound,
  Link2Off,
} from "lucide-react";
import { Button, ErrorBanner } from "@/components/primitives";
import { Toggle } from "@/components/primitives/Toggle";
import {
  readConfig,
  writeConfig,
  ensureDataSubdirs,
  DEFAULT_CONFIG,
  MIN_INTERVAL_MINUTES,
  MAX_INTERVAL_MINUTES,
} from "@/lib/storage/config";
import { parseRepoSlug } from "@/lib/sync/github";
import { useSyncStore } from "@/stores/useSyncStore";

const TOKEN_HELP_URL = "https://github.com/settings/personal-access-tokens/new";

const inputClass =
  "w-full px-2 py-1.5 text-sm font-sans bg-bg dark:bg-bg-dark border border-border dark:border-border-dark rounded-md outline-none focus:border-accent dark:focus:border-accent-dark text-text dark:text-text-dark disabled:opacity-50 disabled:cursor-not-allowed";

const labelClass =
  "text-xs font-sans text-text-secondary dark:text-text-secondary-dark";

/** Relative time for status lines; absolute time in the tooltip. */
function formatAgo(ts: number | null): string {
  if (ts === null) return "从未";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(ts).toLocaleString();
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline gap-2 text-sm font-sans min-w-0">
      <span className="text-text-muted dark:text-text-muted-dark shrink-0 w-16">
        {label}
      </span>
      <span className="text-text dark:text-text-dark truncate flex-1 min-w-0">
        {children}
      </span>
    </div>
  );
}

export function DataSyncPage() {
  const navigate = useNavigate();

  // Data directory state
  const [dataDir, setDataDir] = useState<string>("");
  const [switching, setSwitching] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Token / repo form
  const [repoInput, setRepoInput] = useState<string>("");
  const [tokenInput, setTokenInput] = useState<string>("");
  const [saving, setSaving] = useState(false);
  const [intervalInput, setIntervalInput] = useState<string>("");

  const repoSlug = useSyncStore((s) => s.repoSlug);
  const autoEnabled = useSyncStore((s) => s.autoEnabled);
  const intervalMinutes = useSyncStore((s) => s.intervalMinutes);
  const configured = useSyncStore((s) => s.configured);
  const hint = useSyncStore((s) => s.hint);
  const device = useSyncStore((s) => s.device);
  const busy = useSyncStore((s) => s.busy);
  const dirty = useSyncStore((s) => s.dirty);
  const lastSyncAt = useSyncStore((s) => s.lastSyncAt);
  const lastReport = useSyncStore((s) => s.lastReport);
  const lastError = useSyncStore((s) => s.lastError);
  const setRepoSlug = useSyncStore((s) => s.setRepoSlug);
  const setAutoEnabled = useSyncStore((s) => s.setAutoEnabled);
  const setIntervalMinutes = useSyncStore((s) => s.setIntervalMinutes);
  const saveToken = useSyncStore((s) => s.saveToken);
  const clearToken = useSyncStore((s) => s.clearToken);
  const runSync = useSyncStore((s) => s.runSync);

  useEffect(() => {
    setRepoInput(repoSlug);
    setIntervalInput(String(intervalMinutes));
  }, [repoSlug, intervalMinutes]);

  // Load current config
  useEffect(() => {
    readConfig().then((config) => {
      if (config) setDataDir(config.dataDir);
    });
  }, []);

  // Switch data directory
  const handleSwitchDir = useCallback(async () => {
    setSwitching(true);
    setError(null);

    try {
      const selected = await open({
        directory: true,
        multiple: false,
        title: "Select Data Directory",
      });

      if (!selected || typeof selected !== "string") {
        setSwitching(false);
        return;
      }

      const config = await readConfig();
      if (config) {
        await writeConfig({ ...config, dataDir: selected });
      } else {
        await writeConfig({ ...DEFAULT_CONFIG, dataDir: selected });
      }
      await ensureDataSubdirs(selected);

      // Reload the page to apply new data dir
      window.location.reload();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to switch directory",
      );
      setSwitching(false);
    }
  }, []);

  // Commit the repo slug when the field is blurred; an invalid value reverts.
  const handleRepoBlur = useCallback(() => {
    const trimmed = repoInput.trim();
    const slug = parseRepoSlug(trimmed);
    if (trimmed === "" || slug) {
      const canonical = slug ? `${slug.owner}/${slug.repo}` : "";
      setRepoSlug(canonical);
      setRepoInput(canonical);
    } else {
      setRepoInput(repoSlug);
      setError("仓库格式应为 owner/repo");
    }
  }, [repoInput, repoSlug, setRepoSlug]);

  const handleSaveToken = useCallback(async () => {
    setError(null);
    setSaving(true);
    try {
      await saveToken(tokenInput);
      setTokenInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "令牌保存失败");
    } finally {
      setSaving(false);
    }
  }, [saveToken, tokenInput]);

  const handleClearToken = useCallback(async () => {
    setError(null);
    try {
      await clearToken();
    } catch (err) {
      setError(err instanceof Error ? err.message : "无法移除令牌");
    }
  }, [clearToken]);

  const handleSync = useCallback(async () => {
    setError(null);
    const report = await runSync("manual");
    if (report === null && useSyncStore.getState().lastError) {
      setError(useSyncStore.getState().lastError?.message ?? "同步失败");
    }
  }, [runSync]);

  // Commit the interval field on blur; invalid input reverts to the
  // persisted value.
  const handleIntervalBlur = useCallback(() => {
    const parsed = Number.parseInt(intervalInput, 10);
    if (
      Number.isInteger(parsed) &&
      parsed >= MIN_INTERVAL_MINUTES &&
      parsed <= MAX_INTERVAL_MINUTES
    ) {
      if (parsed !== intervalMinutes) setIntervalMinutes(parsed);
    } else {
      setIntervalInput(String(intervalMinutes));
    }
  }, [intervalInput, intervalMinutes, setIntervalMinutes]);

  const slugValid = parseRepoSlug(repoInput) !== null;
  const canSave = slugValid && tokenInput.trim().length > 0 && !saving;

  return (
    <div className="flex flex-col h-screen w-screen overflow-hidden bg-bg dark:bg-bg-dark text-text dark:text-text-dark font-serif">
      {/* Header */}
      <header className="shrink-0 bg-surface dark:bg-surface-dark border-b border-border dark:border-border-dark">
        <div className="flex items-center gap-3 px-6 py-4 max-w-[1200px] mx-auto w-full">
          <Button
            variant="icon"
            onClick={() => navigate(-1)}
            aria-label="Go back"
          >
            <ArrowLeft size={18} />
          </Button>
          <h1 className="text-xl font-semibold text-text dark:text-text-dark tracking-tight m-0">
            数据与同步
          </h1>
        </div>
      </header>

      {/* Content */}
      <main className="flex-1 overflow-auto p-6">
        <div className="max-w-[600px] mx-auto flex flex-col gap-8">
          {/* Error banner */}
          {error && <ErrorBanner message={error} />}

          {/* Data Directory Section */}
          <section className="flex flex-col gap-4">
            <h2 className="text-sm font-semibold text-text-secondary dark:text-text-secondary-dark uppercase tracking-wider m-0">
              Data Directory
            </h2>

            <div className="flex items-center gap-3 p-4 bg-surface dark:bg-surface-dark border border-border dark:border-border-dark rounded-md">
              <Folder
                size={20}
                className="shrink-0 text-text-muted dark:text-text-muted-dark"
              />
              <span className="flex-1 text-sm font-sans truncate text-text dark:text-text-dark">
                {dataDir || "Not configured"}
              </span>
              <Button
                variant="secondary"
                size="sm"
                onClick={handleSwitchDir}
                disabled={switching}
              >
                {switching ? "Switching..." : "Switch"}
              </Button>
            </div>

            <p className="text-xs text-text-muted dark:text-text-muted-dark m-0">
              Switching will reload the application with the new data directory.
            </p>
          </section>

          {/* GitHub Sync Section */}
          <section className="flex flex-col gap-4">
            <h2 className="text-sm font-semibold text-text-secondary dark:text-text-secondary-dark uppercase tracking-wider m-0">
              GitHub 同步
            </h2>

            {/* Repository */}
            <div className="p-4 bg-surface dark:bg-surface-dark border border-border dark:border-border-dark rounded-md flex flex-col gap-3">
              <label className="flex flex-col gap-1">
                <span className={labelClass}>数据仓库（私有）</span>
                <input
                  type="text"
                  value={repoInput}
                  onChange={(e) => setRepoInput(e.target.value)}
                  onBlur={handleRepoBlur}
                  placeholder="owner/repo"
                  disabled={configured}
                  className={inputClass}
                />
              </label>
              <p className="text-xs text-text-muted dark:text-text-muted-dark m-0">
                阅读记录、批注和书文件经一个 GitHub 私有仓库在设备间同步。
                每台设备只写自己的文件，按记录合并，不会互相覆盖。
              </p>
            </div>

            {/* Token — setup when not configured */}
            {!configured ? (
              <div className="p-4 bg-surface dark:bg-surface-dark border border-border dark:border-border-dark rounded-md flex flex-col gap-3">
                <label className="flex flex-col gap-1">
                  <span className={labelClass}>访问令牌</span>
                  <input
                    type="password"
                    value={tokenInput}
                    onChange={(e) => setTokenInput(e.target.value)}
                    placeholder="github_pat_…"
                    className={inputClass}
                    autoComplete="off"
                  />
                </label>
                <p className="text-xs text-text-muted dark:text-text-muted-dark m-0">
                  在{" "}
                  <a
                    href={TOKEN_HELP_URL}
                    target="_blank"
                    rel="noreferrer"
                    className="underline text-accent dark:text-accent-dark"
                  >
                    GitHub 创建细粒度令牌
                  </a>
                  ，仓库权限只选上面的数据仓库，Contents 设为 Read and
                  write。令牌存在系统凭据管理器里，不会离开这台设备。
                </p>
                <Button
                  variant="primary"
                  onClick={handleSaveToken}
                  disabled={!canSave}
                  className="w-full flex items-center justify-center"
                >
                  {saving ? (
                    <>
                      <Loader2 size={16} className="animate-spin mr-2" />
                      验证中…
                    </>
                  ) : (
                    <>
                      <KeyRound size={16} className="mr-2" />
                      保存并同步
                    </>
                  )}
                </Button>
              </div>
            ) : (
              <>
                {/* Status card */}
                <div className="p-4 bg-surface dark:bg-surface-dark border border-border dark:border-border-dark rounded-md flex flex-col gap-2">
                  <Row label="仓库">{repoSlug}</Row>
                  <Row label="令牌">{hint}</Row>
                  <Row label="设备">{device}</Row>
                  <Row label="上次同步">{formatAgo(lastSyncAt)}</Row>
                  {dirty && !busy && (
                    <Row label="状态">
                      <span className="text-warning dark:text-warning-dark">
                        有未同步的改动，稍后自动同步
                      </span>
                    </Row>
                  )}
                  {lastReport && (
                    <Row label="上次结果">
                      拉取 {lastReport.pulled} 条 · 推送 {lastReport.pushed} 条
                      {lastReport.books.pulled + lastReport.books.pushed > 0 &&
                        ` · 书 ${lastReport.books.pulled + lastReport.books.pushed} 本`}
                      {" · "}
                      {lastReport.ms} ms
                    </Row>
                  )}
                  {lastError && (
                    <div className="flex items-start gap-2 text-xs text-error dark:text-error-dark pt-1">
                      <AlertCircle size={14} className="shrink-0 mt-0.5" />
                      <span>
                        {formatAgo(lastError.at)}：{lastError.message}
                      </span>
                    </div>
                  )}

                  <Button
                    variant="primary"
                    onClick={handleSync}
                    disabled={busy}
                    className="w-full flex items-center justify-center mt-2"
                  >
                    {busy ? (
                      <>
                        <Loader2 size={16} className="animate-spin mr-2" />
                        同步中…
                      </>
                    ) : (
                      <>
                        <RefreshCw size={16} className="mr-2" />
                        立即同步
                      </>
                    )}
                  </Button>
                </div>

                {/* Auto sync settings */}
                <div className="p-4 bg-surface dark:bg-surface-dark border border-border dark:border-border-dark rounded-md flex flex-col gap-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm font-sans text-text dark:text-text-dark">
                        自动同步
                      </span>
                      <span className="text-xs text-text-muted dark:text-text-muted-dark">
                        启动后、改动后几秒、按固定间隔，以及退出前各同步一次
                      </span>
                    </div>
                    <Toggle
                      checked={autoEnabled}
                      onChange={setAutoEnabled}
                      label="启用自动同步"
                    />
                  </div>

                  <label className="flex items-center gap-2">
                    <span className={labelClass}>间隔（分钟）</span>
                    <input
                      type="text"
                      value={intervalInput}
                      onChange={(e) => setIntervalInput(e.target.value)}
                      onBlur={handleIntervalBlur}
                      disabled={!autoEnabled}
                      className="w-20 px-2 py-1 text-sm font-sans bg-bg dark:bg-bg-dark border border-border dark:border-border-dark rounded-md outline-none focus:border-accent dark:focus:border-accent-dark text-text dark:text-text-dark disabled:opacity-50 disabled:cursor-not-allowed"
                    />
                  </label>

                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={handleClearToken}
                    className="flex items-center gap-2 self-start"
                  >
                    <Link2Off size={14} />
                    解除令牌
                  </Button>
                </div>
              </>
            )}
          </section>
        </div>
      </main>
    </div>
  );
}
