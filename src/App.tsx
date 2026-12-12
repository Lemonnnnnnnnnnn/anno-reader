import "./App.css";
import { useEffect, useState } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { Toaster } from "sonner";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { useBookStore } from "./stores/useBookStore";
import { BookshelfPage } from "./pages/BookshelfPage";
import { ReaderPage } from "./pages/ReaderPage";
import { SettingsPage } from "./pages/SettingsPage";
import { AIConfigPage } from "./pages/AIConfigPage";
import { DataSyncPage } from "./pages/DataSyncPage";
import { ProxyPage } from "./pages/ProxyPage";
import { AboutPage } from "./pages/AboutPage";
import { PersonalizationPage } from "./pages/PersonalizationPage";
import { useAIConfigStore } from "./stores/useAIConfigStore";
import { useProxyConfigStore } from "./stores/useProxyConfigStore";
import { useSyncStore } from "./stores/useSyncStore";
import { useSync } from "./hooks/useSync";
import { bootstrapDataDir } from "./lib/storage/config";

function App() {
  const loadAIConfig = useAIConfigStore((s) => s.loadConfig);
  const loadProxyConfig = useProxyConfigStore((s) => s.loadConfig);
  const loadSyncConfig = useSyncStore((s) => s.loadConfig);
  const theme = useBookStore((s) => s.ui.theme);

  // GitHub sync (startup / interval / after local writes / on close) —
  // mounted here so the timers live across all routes.
  useSync();

  // Bootstraps the data directory: fresh installs get `<appLocalDataDir>/library`
  // with no prompt; an existing config keeps its own path (recreated if missing).
  const [configReady, setConfigReady] = useState<boolean | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function checkConfig() {
      try {
        await bootstrapDataDir();
        if (!cancelled) setConfigReady(true);
      } catch (err) {
        if (!cancelled) {
          console.error("Failed to bootstrap data directory:", err);
          setBootError(err instanceof Error ? err.message : String(err));
          setConfigReady(false);
        }
      }
    }

    checkConfig();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    loadAIConfig();
    loadProxyConfig();
    loadSyncConfig();
  }, [loadAIConfig, loadProxyConfig, loadSyncConfig]);

  // Loading state while checking config
  if (configReady === null) {
    return (
      <div className="flex items-center justify-center h-screen w-screen bg-bg dark:bg-bg-dark">
        <div className="w-8 h-8 border-2 border-border dark:border-border-dark border-t-accent dark:border-t-accent-dark rounded-full animate-spin" />
      </div>
    );
  }

  // Data directory could not be created (e.g. the configured volume is
  // unplugged) — say so instead of an empty shell.
  if (bootError) {
    return (
      <div className="flex items-center justify-center h-screen w-screen bg-bg dark:bg-bg-dark text-text dark:text-text-dark font-serif">
        <div className="flex flex-col items-center gap-3 max-w-[420px] p-8 text-center">
          <h1 className="text-lg font-semibold m-0">数据目录不可用</h1>
          <p className="text-sm text-text-secondary dark:text-text-secondary-dark m-0 break-all">
            {bootError}
          </p>
          <p className="text-xs text-text-muted dark:text-text-muted-dark m-0">
            如果数据目录在移动硬盘或网络盘上，请先接好它再重启应用。
          </p>
        </div>
      </div>
    );
  }

  return (
    <ErrorBoundary>
      <Toaster position="top-right" theme={theme} richColors />
      <BrowserRouter>
        <Routes>
          <Route path="/bookshelf" element={<BookshelfPage />} />
          <Route path="/reader" element={<ReaderPage />} />
          <Route path="/settings" element={<SettingsPage />} />
          <Route path="/ai-config" element={<AIConfigPage />} />
          <Route path="/data-sync" element={<DataSyncPage />} />
          <Route path="/proxy" element={<ProxyPage />} />
          <Route path="/about" element={<AboutPage />} />
          <Route path="/personalization" element={<PersonalizationPage />} />
          <Route path="/" element={<Navigate to="/bookshelf" replace />} />
          <Route path="*" element={<Navigate to="/bookshelf" replace />} />
        </Routes>
      </BrowserRouter>
    </ErrorBoundary>
  );
}

export default App;
