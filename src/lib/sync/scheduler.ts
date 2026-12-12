/**
 * When to sync — the trigger timing of Chronus's `SyncService`, without the
 * service itself:
 *
 *   a while after launch           one sync
 *   every N minutes                one sync
 *   a local write                  one sync, DEBOUNCE_MS after the user stops
 *   (window closing is handled by the hook: flush, then ack)
 *
 * Plain timers on purpose: the hook that owns this is unit-tested with
 * fake timers, and re-renders must never spawn duplicate intervals — start()
 * always replaces whatever was running.
 */

export const STARTUP_DELAY_MS = 10_000;

export interface Scheduler {
  start(intervalMs: number): void;
  stop(): void;
  /** A local change happened; sync shortly unless another one follows. */
  notify(): void;
  isRunning(): boolean;
}

export function createScheduler(run: () => void, opts: { startupMs?: number; debounceMs?: number } = {}): Scheduler {
  const startupMs = opts.startupMs ?? STARTUP_DELAY_MS;
  const debounceMs = opts.debounceMs ?? 8_000;
  let startup: ReturnType<typeof setTimeout> | null = null;
  let interval: ReturnType<typeof setInterval> | null = null;
  let debounce: ReturnType<typeof setTimeout> | null = null;

  const clearDebounce = () => {
    if (debounce) clearTimeout(debounce);
    debounce = null;
  };

  return {
    start(intervalMs) {
      this.stop();
      startup = setTimeout(() => run(), startupMs);
      interval = setInterval(() => run(), intervalMs);
    },
    stop() {
      if (startup) clearTimeout(startup);
      if (interval) clearInterval(interval);
      startup = null;
      interval = null;
      clearDebounce();
    },
    notify() {
      if (!interval) return;
      clearDebounce();
      debounce = setTimeout(() => {
        debounce = null;
        run();
      }, debounceMs);
    },
    isRunning() {
      return interval !== null;
    },
  };
}
