// @vitest-environment node
import { describe, it, expect, beforeEach } from "vitest";
import { FakeGitHub } from "./fakeGitHub";
import { blobSha } from "../crypto";
import { MemoryFs } from "../fs";
import { createLocalStore } from "../local";
import { pendingLines, runSync } from "../engine";
import { parseLines } from "../records";
import { freshState, normalizeState, type SyncState } from "../state";
import { hydrateTombstones, recordDeletion, resetLiveTombstones } from "../tombstones";

/**
 * Two "devices" = two data directories sharing one repo. Device A is seeded
 * with a realistic bookshelf: two books (one with a book file on disk), two
 * notes, a highlight, progress, a chat conversation and an AI config with a
 * key that must never leave the device.
 */

const iso = (ms: number) => new Date(ms).toISOString();
const T0 = new Date(2026, 5, 10, 12, 0, 0).getTime();
const MIN = 60_000;

let clock = T0;
const now = () => clock;

interface Device {
  dir: string;
  state: SyncState;
  disk: MemoryFs;
  saves: { count: number };
  run: () => ReturnType<typeof runSync>;
}

function makeDevice(gh: FakeGitHub, dir: string): Device {
  const state = freshState();
  const disk = new MemoryFs();
  const local = createLocalStore(disk, dir, state);
  const saves = { count: 0 };
  const deps = { gh, local, fs: disk, state, saveState: async () => void saves.count++, now };
  return { dir, state, disk, saves, run: () => runSync(deps) };
}

/** Tell the fake repo which device's disk each book path belongs to. */
function routeDisks(gh: FakeGitHub, ...devices: Device[]) {
  gh.resolveDisk = (p) => devices.find((d) => p.startsWith(d.dir + "/"))?.disk ?? devices[0].disk;
}

/** Point recordDeletion() at this device's state, as the service does at startup. */
function activate(device: Device) {
  resetLiveTombstones();
  hydrateTombstones(device.state.tombstones, async () => {});
}

async function seedA(d: Device) {
  const base = d.dir;
  await d.disk.writeText(
    `${base}/bookshelf.json`,
    JSON.stringify({
      entries: [
        { type: "book", id: "book1", title: "One", author: "A", coverUrl: null, filePath: "entries/book1/book.epub", addedAt: T0 - 1e8, lastOpened: T0 - 1e6 },
        { type: "book", id: "book2", title: "Two", author: "B", coverUrl: null, filePath: "entries/book2/book.web.json", addedAt: T0 - 1e8, lastOpened: T0 - 2e6 },
      ],
    }),
  );
  await d.disk.writeText(`${base}/entries/book1/annotations/notes.json`, JSON.stringify([
    { id: "n1", bookId: "book1", chapterHref: "c1", cfiRange: "r", text: "t", content: "first", createdAt: iso(T0 - 1e7), updatedAt: iso(T0 - 1e7) },
    { id: "n2", bookId: "book1", chapterHref: "c1", cfiRange: "r", text: "t", content: "second", createdAt: iso(T0 - 1e7), updatedAt: iso(T0 - 1e7) },
  ]));
  await d.disk.writeText(`${base}/entries/book1/annotations/highlights.json`, JSON.stringify([
    { id: "h1", bookId: "book1", chapterHref: "c1", cfiRange: "r", text: "t", color: "yellow", createdAt: iso(T0 - 1e7) },
  ]));
  await d.disk.writeText(`${base}/entries/book1/progress.json`, JSON.stringify({
    bookId: "book1", filePath: "entries/book1/book.epub", chapterHref: "c1", chapterIndex: 0, scrollOffset: 0, percentage: 12, lastUpdated: iso(T0 - 1e5),
  }));
  await d.disk.writeText(`${base}/chat/conversations.json`, JSON.stringify([
    { id: "cv1", title: "chat", bookId: "book1", messages: [{ id: "m1", role: "user", content: "hi", createdAt: T0 - 1e6 }], createdAt: T0 - 1e6, updatedAt: T0 - 5e5 },
  ]));
  await d.disk.writeText(`${base}/ai/ai-config.json`, JSON.stringify({
    providers: [{ id: "p1", name: "OpenAI", type: "openai", baseUrl: "https://api", apiKey: "sk-secret", model: "gpt" }],
    selectedProviderId: "p1",
    contextConfig: { modules: [] },
    roles: [],
    selectedRoleId: null,
    summaryPreferences: { language: "auto", detail: "brief" },
  }));
  await d.disk.writeText(`${base}/entries/book1/book.epub`, "EPUB-BYTES-1");
}

const notesOf = async (d: Device) =>
  JSON.parse((await d.disk.readText(`${d.dir}/entries/book1/annotations/notes.json`)) ?? "[]") as { id: string; content: string; updatedAt?: string }[];

async function editNote(d: Device, id: string, content: string, at: number) {
  const notes = await notesOf(d);
  const n = notes.find((x) => x.id === id);
  if (!n) throw new Error(`no note ${id}`);
  n.content = content;
  n.updatedAt = iso(at);
  await d.disk.writeText(`${d.dir}/entries/book1/annotations/notes.json`, JSON.stringify(notes));
}

const SEED_KEYS = ["ai_config/main", "bookshelf/book1", "bookshelf/book2", "conversations/cv1", "highlights/h1", "notes/n1", "notes/n2", "progress/book1"];

describe("engine", () => {
  let gh: FakeGitHub;
  let A: Device;

  beforeEach(async () => {
    clock = T0;
    resetLiveTombstones();
    gh = new FakeGitHub();
    A = makeDevice(gh, "/a");
    routeDisks(gh, A);
    await seedA(A);
  });

  it("first sync seeds everything into the device's own namespace and uploads the book once", async () => {
    const report = await A.run();

    const paths = [...gh.files.keys()].sort();
    expect(paths.filter((p) => p.startsWith("records/")).every((p) => p.startsWith(`records/${A.state.device}/`))).toBe(true);
    expect(paths).toContain(`records/${A.state.device}/2026-06.jsonl`);
    expect(paths).toContain("books/book1/book.epub");
    expect(paths).not.toContain("books/book2/book.web.json"); // no file on disk for book2
    expect(report.books).toEqual({ pushed: 1, pulled: 0 });
    expect(report.pulled).toBe(0);
    expect(report.pushed).toBe(SEED_KEYS.length);

    const all = [...gh.files.values()]
      .filter((f) => typeof f.content === "string")
      .flatMap((f) => parseLines(f.content as string));
    expect(all.map((l) => `${l.t}/${l.id}`).sort()).toEqual(SEED_KEYS);
    expect(A.state.pushedAt).toBe(T0);
    expect(A.state.syncedAt).toBe(T0);
    expect(A.state.error).toBeNull();
    expect(A.saves.count).toBeGreaterThan(0);
    expect(A.state.tree["books/book1/book.epub"]).toBe(gh.files.get("books/book1/book.epub")!.sha);
  });

  it("never puts api keys in the repo", async () => {
    await A.run();
    const remoteText = [...gh.files.values()].map((f) => (typeof f.content === "string" ? f.content : "")).join("\n");
    expect(remoteText).not.toContain("sk-secret");
    const ai = [...gh.files.values()]
      .filter((f) => typeof f.content === "string")
      .flatMap((f) => parseLines(f.content as string))
      .find((l) => l.t === "ai_config");
    expect(ai!.c.providers[0]).not.toHaveProperty("apiKey");
    expect(ai!.c.providers[0]).toMatchObject({ id: "p1", model: "gpt" });
  });

  it("a second sync with no changes touches nothing", async () => {
    await A.run();
    const puts = gh.commits.length;
    const report = await A.run();
    expect(report.pushed).toBe(0);
    expect(report.pulled).toBe(0);
    expect(report.books).toEqual({ pulled: 0, pushed: 0 });
    expect(gh.commits.length).toBe(puts);
  });

  it("a second device pulls everything, including the book and the config — keeping its own api key", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    // B already has its own key for p1 and nothing else.
    await B.disk.writeText("/b/ai/ai-config.json", JSON.stringify({ providers: [{ id: "p1", apiKey: "sk-B-local" }] }));

    const report = await B.run();
    expect(report.pulled).toBe(SEED_KEYS.length);
    expect(report.books.pulled).toBe(1);
    expect(report.touched.sort()).toEqual(["ai_config", "bookshelf", "conversations", "highlights", "notes", "progress"]);

    const shelf = JSON.parse((await B.disk.readText("/b/bookshelf.json"))!);
    expect(shelf.entries.map((e: { id: string }) => e.id).sort()).toEqual(["book1", "book2"]);
    expect(new TextDecoder().decode(await B.disk.readBytes("/b/entries/book1/book.epub"))).toBe("EPUB-BYTES-1");
    expect(await B.disk.exists("/b/entries/book1/metadata.json")).toBe(true);
    expect(await notesOf(B)).toHaveLength(2);
    const config = JSON.parse((await B.disk.readText("/b/ai/ai-config.json"))!);
    expect(config.providers[0]).toMatchObject({ id: "p1", model: "gpt", apiKey: "sk-B-local" });
    expect(config.selectedProviderId).toBe("p1");

    // Everything came from the remote, so B has nothing of its own to push,
    // and the book is recognised by sha rather than re-uploaded.
    expect(report.pushed).toBe(0);
    expect([...gh.files.keys()].filter((p) => p.startsWith(`records/${B.state.device}/`))).toEqual([]);
    expect(gh.commits.filter((c) => c.path === "books/book1/book.epub")).toHaveLength(1);
    expect(B.state.aiConfig?.hash).toBe(A.state.aiConfig?.hash);
  });

  it("a deletion on A propagates to B and does not come back", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    await B.run();
    expect(await notesOf(B)).toHaveLength(2);

    // A deletes n1: the file is rewritten without it and a tombstone is recorded.
    activate(A);
    clock = T0 + 1 * MIN;
    const notes = await notesOf(A);
    await A.disk.writeText(`/a/entries/book1/annotations/notes.json`, JSON.stringify(notes.filter((n) => n.id !== "n1")));
    recordDeletion("notes", "n1", clock);
    const r1 = await A.run();
    expect(r1.pushed).toBe(1);

    clock = T0 + 2 * MIN;
    const r2 = await B.run();
    expect(r2.pulled).toBe(1);
    expect((await notesOf(B)).map((n) => n.id)).toEqual(["n2"]);
    expect(B.state.tombstones.notes.n1).toMatchObject({ u: T0 + MIN, remote: true, bookId: "book1" });
    expect(r2.pushed).toBe(0);
    expect((await B.run()).pushed).toBe(0);
    expect((await A.run()).pulled).toBe(0);
    expect((await notesOf(A)).map((n) => n.id)).toEqual(["n2"]);
  });

  it("older state on B cannot resurrect what A deleted", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    await B.run();

    // B edits n1 offline with a timestamp, then A deletes it later.
    clock = T0 + 1 * MIN;
    await editNote(B, "n1", "edited on B", clock);
    clock = T0 + 2 * MIN;
    activate(A);
    const notes = await notesOf(A);
    await A.disk.writeText(`/a/entries/book1/annotations/notes.json`, JSON.stringify(notes.filter((n) => n.id !== "n1")));
    recordDeletion("notes", "n1", clock);
    await A.run();

    // B syncs: its edit is pending but A's newer tombstone arrives first in the same round.
    clock = T0 + 3 * MIN;
    const r = await B.run();
    expect((await notesOf(B)).map((n) => n.id)).toEqual(["n2"]);
    expect(r.pushed).toBe(0);
    expect((await A.run()).pulled).toBe(0);
    expect((await notesOf(A)).map((n) => n.id)).toEqual(["n2"]);
  });

  it("the newer edit of the same note wins on both sides", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    await B.run();

    clock = T0 + 10 * MIN;
    await editNote(A, "n2", "A wins", clock);
    await A.run();
    clock = T0 + 5 * MIN; // B's clock is behind: its edit is older
    await editNote(B, "n2", "B loses", clock);
    const rb = await B.run();

    expect((await notesOf(B)).find((n) => n.id === "n2")!.content).toBe("A wins");
    expect((await notesOf(A)).find((n) => n.id === "n2")!.content).toBe("A wins");
    // B's older line was rejected on B and never pushed.
    expect(rb.pushed).toBe(0);
    expect((await A.run()).pulled).toBe(0);
  });

  it("a 409 on push re-lists the tree and retries once", async () => {
    let interfered = false;
    const otherSha = await blobSha(new TextEncoder().encode("other"));
    const gh2 = new FakeGitHub({
      beforeRequest: (method, path) => {
        if (method === "PUT" && !interfered) {
          interfered = true;
          // Another window of this app wrote our file first.
          gh2.files.set(path, { sha: otherSha, content: "" });
        }
      },
    });
    const dev = makeDevice(gh2, "/a");
    routeDisks(gh2, dev);
    await seedA(dev);
    const report = await dev.run();
    expect(interfered).toBe(true);
    expect(report.pushed).toBe(SEED_KEYS.length);
    expect(gh2.commits.every((c) => c.path.startsWith("records/") || c.path.startsWith("books/"))).toBe(true);
    expect(dev.state.error).toBeNull();
  });

  it("a read-only token fails the sync, records the error, and keeps the watermark", async () => {
    gh.writable = false;
    await expect(A.run()).rejects.toMatchObject({ status: 403 });
    expect(A.state.error?.message).toMatch(/read-only/);
    expect(A.state.pushedAt).toBe(0);
    expect(A.state.syncedAt).toBeNull();
  });

  it("only records newer than the watermark are pending", async () => {
    await A.run();
    expect(await pendingLines(createLocalStore(A.disk, A.dir, A.state), A.state, A.state.pushedAt)).toHaveLength(0);
    clock = T0 + MIN;
    await editNote(A, "n1", "later", clock);
    const pending = await pendingLines(createLocalStore(A.disk, A.dir, A.state), A.state, A.state.pushedAt);
    expect(pending.map((l) => l.id)).toEqual(["n1"]);
  });

  it("removing a book on A removes it (and its files) on B", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    await B.run();
    expect(await B.disk.exists("/b/entries/book1/book.epub")).toBe(true);

    clock = T0 + MIN;
    activate(A);
    const shelf = JSON.parse((await A.disk.readText("/a/bookshelf.json"))!);
    shelf.entries = shelf.entries.filter((e: { id: string }) => e.id !== "book1");
    await A.disk.writeText("/a/bookshelf.json", JSON.stringify(shelf));
    for (const [t, id] of [["bookshelf", "book1"], ["notes", "n1"], ["notes", "n2"], ["highlights", "h1"], ["progress", "book1"]] as const) {
      recordDeletion(t, id, clock);
    }
    await A.disk.removePath("/a/entries/book1");
    await A.run();

    await B.run();
    expect(JSON.parse((await B.disk.readText("/b/bookshelf.json"))!).entries.map((e: { id: string }) => e.id)).toEqual(["book2"]);
    expect(await B.disk.exists("/b/entries/book1")).toBe(false);
  });

  it("tombstones are kept for a retention window, then garbage-collected", async () => {
    activate(A);
    const { TOMBSTONE_RETENTION_MS } = await import("../tombstones");
    recordDeletion("notes", "recent", T0 - 1000);
    recordDeletion("notes", "ancient", T0 - TOMBSTONE_RETENTION_MS - 1000);
    expect(await pendingLines(createLocalStore(A.disk, A.dir, A.state), A.state, 0)).toHaveLength(SEED_KEYS.length + 2);
    await A.run();
    expect(A.state.tombstones.notes.recent).toBeDefined();
    expect(A.state.tombstones.notes.ancient).toBeUndefined();
  });

  it("ai config with unsynced local edits is not overwritten by an older remote", async () => {
    await A.run();
    const B = makeDevice(gh, "/b");
    routeDisks(gh, A, B);
    // B has its own provider key from the start (as a real second device would).
    await B.disk.writeText("/b/ai/ai-config.json", JSON.stringify({ providers: [{ id: "p1", apiKey: "sk-B-local" }] }));
    await B.run();

    // A changes its model and syncs.
    clock = T0 + MIN;
    const aCfg = JSON.parse((await A.disk.readText("/a/ai/ai-config.json"))!);
    aCfg.providers[0].model = "gpt-new";
    await A.disk.writeText("/a/ai/ai-config.json", JSON.stringify(aCfg));
    await A.run();

    // B edits its own config (newer than its last sync) but has not pushed yet.
    clock = T0 + 2 * MIN;
    const bCfg = JSON.parse((await B.disk.readText("/b/ai/ai-config.json"))!);
    bCfg.selectedRoleId = "role-b";
    await B.disk.writeText("/b/ai/ai-config.json", JSON.stringify(bCfg));

    // B syncs: remote (u=T0+1m) is older than B's local change, so B keeps its edit and pushes it.
    await B.run();
    const after = JSON.parse((await B.disk.readText("/b/ai/ai-config.json"))!);
    expect(after.selectedRoleId).toBe("role-b");
    expect(after.providers[0].model).toBe("gpt");
    expect(after.providers[0].apiKey).toBe("sk-B-local");
  });

  it("normalises a state file from an older build", () => {
    const s = normalizeState({ device: "abc", pushedAt: "x", tombstones: { notes: { a: 1 } } } as unknown as Partial<SyncState>);
    expect(s.device).toBe("abc");
    expect(s.pushedAt).toBe(0);
    expect(s.tombstones.notes).toEqual({ a: { u: 1 } });
    expect(s.tombstones.highlights).toEqual({});
    expect(normalizeState(null).device).toMatch(/^[0-9a-f]{8}$/);
  });
});
