/**
 * Trigger wiring of the sync hook: startup, interval, local-write debounce,
 * the auto toggle, and the close-requested flush. Runs against the REAL
 * zustand store with runSync swapped for a mock, so assertions observe
 * actual sync attempts and state changes re-render like in the app. Fake
 * timers make the cadence deterministic.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSync } from "../useSync";
import { useSyncStore } from "@/stores/useSyncStore";
import { notifySync } from "@/lib/sync/notify";
import { STARTUP_DELAY_MS } from "@/lib/sync/scheduler";

const { runSync, invoke, listeners } = vi.hoisted(() => ({
  runSync: vi.fn(async (_trigger: string) => null),
  invoke: vi.fn(async () => undefined),
  listeners: new Map<string, () => void>(),
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, handler: () => void) => {
    listeners.set(name, handler);
    return () => listeners.delete(name);
  }),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

function Harness() {
  useSync();
  return null;
}

describe("useSync", () => {
  let root: Root;
  let container: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    runSync.mockClear();
    invoke.mockClear();
    listeners.clear();
    useSyncStore.setState({
      isLoaded: true,
      configured: true,
      autoEnabled: true,
      intervalMinutes: 15,
      dirty: false,
      runSync,
    });
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    vi.useRealTimers();
  });

  const mount = async () => {
    container = document.createElement("div");
    await act(async () => {
      root = createRoot(container);
      root.render(<Harness />);
    });
    // Let the async listen() resolve.
    await act(async () => {});
  };

  it("syncs once after startup, then on the interval", async () => {
    await mount();
    expect(runSync).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(STARTUP_DELAY_MS));
    expect(runSync).toHaveBeenCalledTimes(1);
    expect(runSync).toHaveBeenCalledWith("auto");
    await act(async () => vi.advanceTimersByTime(15 * 60_000));
    expect(runSync).toHaveBeenCalledTimes(2);
  });

  it("syncs 8s after a local write and marks the store dirty", async () => {
    await mount();
    await act(async () => vi.advanceTimersByTime(STARTUP_DELAY_MS));
    runSync.mockClear();
    await act(async () => {
      notifySync();
      vi.advanceTimersByTime(7_999);
    });
    expect(runSync).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1));
    expect(runSync).toHaveBeenCalledTimes(1);
    expect(useSyncStore.getState().dirty).toBe(true);
  });

  it("does nothing automatic when no token is configured", async () => {
    useSyncStore.setState({ configured: false });
    await mount();
    await act(async () => vi.advanceTimersByTime(60 * 60_000));
    await act(async () => notifySync());
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(runSync).not.toHaveBeenCalled();
  });

  it("turning auto off stops the timers; turning it back on restarts them", async () => {
    await mount();
    await act(async () => vi.advanceTimersByTime(STARTUP_DELAY_MS));
    expect(runSync).toHaveBeenCalledTimes(1);
    await act(async () => useSyncStore.setState({ autoEnabled: false }));
    runSync.mockClear();
    await act(async () => vi.advanceTimersByTime(60 * 60_000));
    expect(runSync).not.toHaveBeenCalled();
    await act(async () => useSyncStore.setState({ autoEnabled: true }));
    await act(async () => vi.advanceTimersByTime(STARTUP_DELAY_MS));
    expect(runSync).toHaveBeenCalledTimes(1);
  });

  it("flushes on close request and then acks shutdown", async () => {
    await mount();
    const close = listeners.get("sync://flush-requested");
    expect(close).toBeDefined();
    runSync.mockResolvedValueOnce({ pulled: 0 } as never);
    await act(async () => {
      close!();
    });
    expect(runSync).toHaveBeenCalledWith("flush");
    expect(invoke).toHaveBeenCalledWith("shutdown_ack");
  });

  it("acks shutdown immediately when auto is off", async () => {
    useSyncStore.setState({ autoEnabled: false });
    await mount();
    await act(async () => {
      listeners.get("sync://flush-requested")!();
    });
    expect(runSync).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith("shutdown_ack");
  });
});
