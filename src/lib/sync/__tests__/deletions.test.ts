// @vitest-environment node
import { describe, it, expect, beforeEach, vi } from "vitest";
import { MemoryFs } from "../fs";
import { bookIdForPath, idsInFile, resetTracker, tableForPath, tombstoneEntryDir, trackWrite } from "../deletions";
import { recordDeletion } from "../tombstones";
import { notifySync, setSyncListener } from "../notify";
import { liveTombstones, emptyTombstones, hydrateTombstones, resetLiveTombstones } from "../tombstones";

const notesPath = (id = "b1") => `/data/entries/${id}/annotations/notes.json`;

describe("deletions", () => {
  let fs: MemoryFs;
  const listener = vi.fn();

  beforeEach(() => {
    fs = new MemoryFs();
    resetTracker();
    resetLiveTombstones();
    hydrateTombstones(emptyTombstones(), async () => {});
    listener.mockClear();
    setSyncListener(listener);
  });

  it("maps data files to tables and book ids", () => {
    expect(tableForPath("/x/entries/b1/annotations/notes.json")).toBe("notes");
    expect(tableForPath("/x/bookshelf.json")).toBe("bookshelf");
    expect(tableForPath("/x/entries/b1/progress.json")).toBe("progress");
    expect(tableForPath("/x/chat/conversations.json")).toBe("conversations");
    expect(tableForPath("/x/ai/ai-config.json")).toBeNull();
    expect(bookIdForPath("/x/entries/b1/annotations/notes.json")).toBe("b1");
    expect(bookIdForPath("/x/bookshelf.json")).toBeUndefined();
  });

  it("extracts ids from each file shape", () => {
    expect(idsInFile("notes", JSON.stringify([{ id: "a" }, { id: "b" }, { nope: 1 }]))).toEqual(["a", "b"]);
    expect(idsInFile("bookshelf", JSON.stringify({ entries: [{ id: "a" }] }))).toEqual(["a"]);
    expect(idsInFile("progress", JSON.stringify({ bookId: "a" }))).toEqual(["a"]);
    expect(idsInFile("notes", "not json")).toEqual([]);
  });

  it("tombstones ids that vanish between two writes of the same file", async () => {
    await trackWrite(notesPath(), ["n1", "n2"], { fs, notify: false });
    await trackWrite(notesPath(), ["n2", "n3"], { fs, notify: false });
    expect(liveTombstones().notes).toEqual({ n1: expect.objectContaining({ u: expect.any(Number) }) });
    expect(liveTombstones().notes.n1.bookId).toBe("b1");
    // Writing the same set again records nothing new.
    await trackWrite(notesPath(), ["n2", "n3"], { fs, notify: false });
    expect(Object.keys(liveTombstones().notes)).toEqual(["n1"]);
  });

  it("seeds the previous id set from disk the first time a file is written in a session", async () => {
    await fs.writeText(notesPath(), JSON.stringify([{ id: "old1" }, { id: "old2" }]));
    await trackWrite(notesPath(), ["old2"], { fs, notify: false });
    expect(Object.keys(liveTombstones().notes)).toEqual(["old1"]);
  });

  it("an empty write after a delete tombstones everything that was there", async () => {
    await fs.writeText(notesPath(), JSON.stringify([{ id: "a" }, { id: "b" }]));
    await trackWrite(notesPath(), [], { fs, notify: false });
    expect(Object.keys(liveTombstones().notes).sort()).toEqual(["a", "b"]);
  });

  it("ignores files that are not synced", async () => {
    await trackWrite("/x/ai/ai-config.json", ["a"], { fs });
    expect(Object.values(liveTombstones()).every((b) => Object.keys(b).length === 0)).toBe(true);
    expect(listener).not.toHaveBeenCalled();
  });

  it("relays a write to the sync service immediately unless told not to", async () => {
    await trackWrite(notesPath(), ["n1"], { fs });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith("local-change");
    listener.mockClear();
    await trackWrite(notesPath(), ["n1"], { fs, notify: false });
    expect(listener).not.toHaveBeenCalled();
  });

  it("tombstones every item of a book directory before it is removed", async () => {
    await fs.writeText("/data/entries/b1/annotations/notes.json", JSON.stringify([{ id: "n1" }]));
    await fs.writeText("/data/entries/b1/annotations/highlights.json", JSON.stringify([{ id: "h1" }]));
    await fs.writeText("/data/entries/b1/annotations/summaries.json", JSON.stringify([{ id: "s1" }]));
    await fs.writeText("/data/entries/b1/progress.json", JSON.stringify({ bookId: "b1" }));
    await tombstoneEntryDir("/data/entries/b1", fs);
    const t = liveTombstones();
    expect(Object.keys(t.notes)).toEqual(["n1"]);
    expect(Object.keys(t.highlights)).toEqual(["h1"]);
    expect(Object.keys(t.summaries)).toEqual(["s1"]);
    expect(Object.keys(t.progress)).toEqual(["b1"]);
    expect(t.notes.n1.bookId).toBe("b1");
  });

  it("hydration keeps deletions recorded before the state was loaded", async () => {
    resetLiveTombstones();
    recordDeletion("notes", "early", 5, "b1");
    const persisted = emptyTombstones();
    persisted.notes.early = { u: 3 };
    persisted.notes.other = { u: 9 };
    hydrateTombstones(persisted, async () => {});
    expect(liveTombstones().notes).toEqual({ early: { u: 5, bookId: "b1" }, other: { u: 9 } });
    expect(liveTombstones()).toBe(persisted);
  });

  it("a tombstone learned from the remote is not pushed until deleted here too", async () => {
    const { addTombstone } = await import("../tombstones");
    const t = emptyTombstones();
    addTombstone(t, "notes", "n1", 100, { remote: true });
    expect(addTombstone(t, "notes", "n1", 90)).toBe(false); // older local delete loses
    expect(t.notes.n1.remote).toBe(true);
    expect(addTombstone(t, "notes", "n1", 110, { bookId: "b" })).toBe(true);
    expect(t.notes.n1).toEqual({ u: 110, bookId: "b" });
  });
});
