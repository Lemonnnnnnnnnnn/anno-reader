import "./App.css";
import { useEffect, useState, useCallback } from "react";
import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { Toaster } from "sonner";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { DataDirSetup } from "./components/DataDirSetup";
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
import { readConfig, isDataDirValid } from "./lib/storage/config";

function App() {
  const loadAIConfig = useAIConfigStore((s) => s.loadConfig);
  const loadProxyConfig = useProxyConfigStore((s) => s.loadConfig);
  const loadSyncConfig = useSyncStore((s) => s.loadConfig);
  const theme = useBookStore((s) => s.ui.theme);

  // GitHub sync (startup / interval / after local writes / on close) —
  // mounted here so the timers live across all routes.
  useSync();

  // Global config check — show DataDirSetup if no valid config
  const [configReady, setConfigReady] = useState<boolean | null>(null);

  useEffect(() => {
    let cancelled = false;

    async function checkConfig() {
      try {
        const config = await readConfig();
        if (cancelled) return;

        if (!config) {
          setConfigReady(false);
          return;
        }

        const valid = await isDataDirValid(config.dataDir);
        if (cancelled) return;

        setConfigReady(valid);
      } catch {
        if (!cancelled) setConfigReady(false);
      }
    }

    checkConfig();
    return () => { cancelled = true; };
  }, []);

  const handleConfigComplete = useCallback(async () => {
    try {
      const config = await readConfig();
      if (config && (await isDataDirValid(config.dataDir))) {
        setConfigReady(true);
      } else {
        setConfigReady(false);
      }
    } catch {
      setConfigReady(false);
    }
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

  // No valid config — show DataDirSetup
  if (!configReady) {
    return <DataDirSetup onComplete={handleConfigComplete} />;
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
