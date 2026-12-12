/**
 * Change notifications from the persistence layer to the sync service.
 *
 * Mirrors Chronus's `sync.notify()`: any write to a synced file tells the
 * service, which syncs a few seconds later (it owns the debounce), so edits
 * reach other devices without waiting for the periodic timer. This module is
 * a plain relay on purpose — dependency-free, so the persistence modules can
 * import it without pulling in stores or the engine, and with no timer of
 * its own, so there is exactly one debounce in the chain.
 */

export type SyncListener = (reason: "local-change") => void;

let listener: SyncListener | null = null;

export function setSyncListener(fn: SyncListener | null): void {
  listener = fn;
}

export function notifySync(): void {
  listener?.("local-change");
}
