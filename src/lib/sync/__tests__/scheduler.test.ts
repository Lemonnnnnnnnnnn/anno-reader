// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

// The real module reads `window`; in node we only ever need invoke().
const invoke = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invoke(...args) }));

import { createScheduler, STARTUP_DELAY_MS } from "../scheduler";
import { parseRepoSlug, validTokenShape, GitHubError, createGitHub } from "../github";
import { loadState, saveState, STATE_FILE } from "../state";
import { MemoryFs } from "../fs";

describe("scheduler", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("syncs once shortly after start, then on the interval", () => {
    const run = vi.fn();
    const s = createScheduler(run);
    s.start(15 * 60_000);
    expect(s.isRunning()).toBe(true);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(STARTUP_DELAY_MS);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15 * 60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("coalesces a burst of local writes into one debounced sync", () => {
    const run = vi.fn();
    const s = createScheduler(run);
    s.start(60_000);
    vi.advanceTimersByTime(STARTUP_DELAY_MS); // past the startup sync
    run.mockClear();
    s.notify();
    vi.advanceTimersByTime(5_000);
    s.notify();
    vi.advanceTimersByTime(7_999);
    expect(run).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("does not notify when stopped, and start() replaces a running scheduler", () => {
    const run = vi.fn();
    const s = createScheduler(run);
    s.notify();
    vi.advanceTimersByTime(10_000);
    expect(run).not.toHaveBeenCalled();
    s.start(60_000);
    s.start(60_000);
    vi.advanceTimersByTime(STARTUP_DELAY_MS);
    expect(run).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    // Only one interval is live — not two.
    expect(run).toHaveBeenCalledTimes(2);
    s.stop();
    expect(s.isRunning()).toBe(false);
    vi.advanceTimersByTime(60_000);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("stop() cancels a pending debounced sync", () => {
    const run = vi.fn();
    const s = createScheduler(run);
    s.start(60_000);
    s.notify();
    s.stop();
    vi.advanceTimersByTime(20_000);
    expect(run).not.toHaveBeenCalled();
  });
});

describe("github helpers", () => {
  it("parses the ways a user might type a repo", () => {
    expect(parseRepoSlug("owner/repo")).toEqual({ owner: "owner", repo: "repo" });
    expect(parseRepoSlug("  https://github.com/owner/repo.git/  ")).toEqual({ owner: "owner", repo: "repo" });
    expect(parseRepoSlug("https://www.github.com/o/r")).toEqual({ owner: "o", repo: "r" });
    expect(parseRepoSlug("Lemonnnnnnnnnnn/anno-reader-backup")).toEqual({ owner: "Lemonnnnnnnnnnn", repo: "anno-reader-backup" });
    expect(parseRepoSlug("justowner")).toBeNull();
    expect(parseRepoSlug("a/b/c")).toBeNull();
    expect(parseRepoSlug("a/b?x=1")).toBeNull();
    expect(parseRepoSlug("")).toBeNull();
  });

  it("checks the token shape before hitting the network", () => {
    expect(validTokenShape("github_pat_11ABCDEFG0abcdefghijklmnopqrstuvwxyz1234567890")).toBe(true);
    expect(validTokenShape("ghp_abcdefghijklmnopqrstuvwxyz0123456789")).toBe(true);
    expect(validTokenShape("short")).toBe(false);
    expect(validTokenShape("has space in it and is long enough")).toBe(false);
  });

  it("normalises the structured error the Rust side rejects with", async () => {
    invoke.mockRejectedValueOnce({ status: 409, message: "sha mismatch" });
    const gh = createGitHub({ owner: "o", repo: "r" });
    await expect(gh.getText("x")).rejects.toMatchObject({ name: "GitHubError", status: 409, message: "sha mismatch" });
    expect(invoke).toHaveBeenCalledWith("github_get_text", expect.objectContaining({ owner: "o", repo: "r", path: "x" }));
  });

  it("lists the tree as a Map, reads missing files as null, and gives book calls a longer timeout", async () => {
    invoke.mockImplementation(async (cmd: string, args: Record<string, unknown>) => {
      if (cmd === "github_tree") return { files: { "records/a/2026-06.jsonl": "sha1" }, truncated: false };
      if (cmd === "github_get_text") return null;
      if (cmd === "github_get_binary_to_file") {
        expect(args.opts).toEqual({ timeoutSecs: 180 });
        return 1234;
      }
      throw new Error("unexpected " + cmd);
    });
    const gh = createGitHub({ owner: "o", repo: "r" });
    const tree = await gh.tree("main");
    expect(tree.files.get("records/a/2026-06.jsonl")).toBe("sha1");
    expect(await gh.getText("nope")).toBeNull();
    expect(await gh.getBinaryToFile("books/x/book.epub", "/d/book.epub")).toBe(true);
    expect(gh.name).toBe("o/r");
  });

  it("GitHubError carries status 0 for offline", () => {
    const e = new GitHubError(0, "offline");
    expect(e).toBeInstanceOf(Error);
    expect(e.status).toBe(0);
  });
});

describe("state", () => {
  it("round-trips through disk and survives a corrupt file", async () => {
    const fs = new MemoryFs();
    expect(await loadState(fs, "/s/" + STATE_FILE)).toMatchObject({ pushedAt: 0, syncedAt: null });
    const s = await loadState(fs, "/s/" + STATE_FILE);
    s.pushedAt = 42;
    s.device = "abcd1234";
    await saveState(fs, "/s/" + STATE_FILE, s);
    expect(await loadState(fs, "/s/" + STATE_FILE)).toMatchObject({ pushedAt: 42, device: "abcd1234" });
    await fs.writeText("/s/" + STATE_FILE, "{not json");
    const fresh = await loadState(fs, "/s/" + STATE_FILE);
    expect(fresh.pushedAt).toBe(0);
    expect(fresh.device).not.toBe("abcd1234");
  });
});
