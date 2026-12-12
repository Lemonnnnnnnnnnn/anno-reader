/**
 * Wires the sync store to the scheduler. Mounted once in App so the timers
 * live across all routes.
 *
 * Runs automatically only when a token is configured and auto sync is on.
 * Besides the startup/interval triggers it relays two events:
 *   - local writes (via lib/sync/notify) → debounced sync
 *   - window close (Rust emits sync://flush-requested and holds the close)
 *     → one last sync, then shutdown_ack so the app can exit
 */

import { useEffect } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { useSyncStore } from "@/stores/useSyncStore";
import { setSyncListener } from "@/lib/sync/notify";
import { createScheduler } from "@/lib/sync/scheduler";

export function useSync(): void {
  const isLoaded = useSyncStore((s) => s.isLoaded);
  const configured = useSyncStore((s) => s.configured);
  const autoEnabled = useSyncStore((s) => s.autoEnabled);
  const intervalMinutes = useSyncStore((s) => s.intervalMinutes);
  const runSync = useSyncStore((s) => s.runSync);

  useEffect(() => {
    const active = isLoaded && configured && autoEnabled;
    const scheduler = createScheduler(() => void runSync("auto"));

    if (active) {
      scheduler.start(intervalMinutes * 60_000);
      setSyncListener(() => {
        useSyncStore.setState({ dirty: true });
        scheduler.notify();
      });
    } else {
      setSyncListener(() => {
        useSyncStore.setState({ dirty: true });
      });
    }

    let unlisten: (() => void) | null = null;
    let disposed = false;
    listen("sync://flush-requested", () => {
      const finish = () => invoke("shutdown_ack").catch(() => {});
      if (!active) {
        void finish();
        return;
      }
      // runSync joins a sync already in flight; the Rust side exits on its
      // own after its deadline if this never answers.
      void runSync("flush").then(finish, finish);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch((err) => console.error("[sync] cannot listen for close:", err));

    return () => {
      disposed = true;
      scheduler.stop();
      setSyncListener(null);
      unlisten?.();
    };
  }, [isLoaded, configured, autoEnabled, intervalMinutes, runSync]);
}
