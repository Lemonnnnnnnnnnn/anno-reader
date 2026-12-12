// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useBookStore } from "@/stores/useBookStore";
import { createNote, updateNote, setNoteStarred, restoreNotes } from "@/lib/annotations";
import { loadNotesFromFile } from "@/lib/annotations/persistence";

import { resetTracker } from "@/lib/sync/deletions";
import { emptyTombstones, hydrateTombstones, resetLiveTombstones } from "@/lib/sync/tombstones";
import type { NoteData } from "../types";

/**
 * The note's persisted updatedAt is what sync merges by. It used to be
 * stamped with "now" on every file save, so editing one note made ALL notes
 * look newer than any real edit on another device (and 654 notes of one
 * book shared a single millisecond in the backup repo). These tests pin the
 * honest behaviour: each note keeps its own edit time.
 */

vi.mock("@tauri-apps/plugin-fs", () => ({
  readTextFile: vi.fn(),
  writeTextFile: vi.fn(),
  exists: vi.fn(),
  mkdir: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("@/lib/storage/config", () => ({
  readConfig: vi.fn().mockResolvedValue({ dataDir: "/mock/data" }),
}));

import { readTextFile, writeTextFile, exists } from "@tauri-apps/plugin-fs";

const NOTES_PATH = "/mock/data/entries/b1/annotations/notes.json";

const persisted = (over: Partial<NoteData> & { id: string; createdAt: string }): NoteData => ({
  bookId: "b1",
  chapterHref: "c1",
  cfiRange: "r",
  text: "t",
  content: "content",
  ...over,
});

describe("note updatedAt survives save/load", () => {
  let written: string | null = null;
  let clock: number;

  beforeEach(() => {
    vi.mocked(exists).mockResolvedValue(false);
    vi.mocked(readTextFile).mockResolvedValue("[]");
    vi.mocked(writeTextFile).mockImplementation(async (_p: string, json: string) => {
      written = json;
    });
    written = null;
    resetLiveTombstones();
    hydrateTombstones(emptyTombstones(), async () => {});
    resetTracker();
    useBookStore.setState({ notes: [], highlights: [], summaries: [] });
    // generateNoteId() consumes Date.now() too, so a controllable clock beats
    // counted mockReturnValueOnce chains.
    clock = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
  });

  afterEach(() => {
    vi.mocked(Date.now).mockRestore?.();
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("createNote stamps updatedAt equal to createdAt", async () => {
    const note = await createNote("b1", "c1", "r", "t", "hello");
    expect(note.updatedAt).toBe(note.createdAt);
  });

  it("editing one note does not touch the other notes' updatedAt", async () => {
    const a = await createNote("b1", "c1", "r", "t", "A");
    clock = 1_000_500;
    const b = await createNote("b1", "c1", "r", "t", "B");
    clock = 5_000_000;
    await updateNote(a.id, "A edited", "b1");

    const notes = JSON.parse(written ?? "[]") as NoteData[];
    expect(notes.find((n) => n.id === a.id)!.updatedAt).toBe(new Date(5_000_000).toISOString());
    // B was never edited: its updatedAt stays at creation, NOT the edit's now.
    expect(notes.find((n) => n.id === b.id)!.updatedAt).toBe(new Date(1_000_500).toISOString());
  });

  it("starring one note does not touch the other notes' updatedAt", async () => {
    const a = await createNote("b1", "c1", "r", "t", "A");
    clock = 1_000_500;
    const b = await createNote("b1", "c1", "r", "t", "B");
    clock = 5_000_000;
    await setNoteStarred(a.id, true, "b1");

    const notes = JSON.parse(written ?? "[]") as NoteData[];
    expect(notes.find((n) => n.id === a.id)!.updatedAt).toBe(new Date(5_000_000).toISOString());
    expect(notes.find((n) => n.id === b.id)!.updatedAt).toBe(new Date(1_000_500).toISOString());
    expect(notes.find((n) => n.id === a.id)!.starred).toBe(true);
  });

  it("re-saving an unchanged file keeps every note's persisted updatedAt", async () => {
    const t0 = "2026-05-31T13:45:09.658Z";
    const seeded: NoteData[] = [
      persisted({ id: "n1", createdAt: t0, updatedAt: "2026-06-20T08:00:00.000Z", content: "one" }),
      persisted({ id: "n2", createdAt: t0, updatedAt: "2026-07-01T09:00:00.000Z", content: "two" }),
    ];
    vi.mocked(exists).mockResolvedValue(true);
    vi.mocked(readTextFile).mockResolvedValue(JSON.stringify(seeded));
    await restoreNotes("b1");

    // A later edit of n1 stamps only n1; n2 keeps its file timestamp.
    clock = 6_000_000;
    await updateNote("n1", "one (edited)", "b1");
    const notes = JSON.parse(written ?? "[]") as NoteData[];
    expect(notes.find((n) => n.id === "n1")!.updatedAt).toBe(new Date(6_000_000).toISOString());
    expect(notes.find((n) => n.id === "n2")!.updatedAt).toBe("2026-07-01T09:00:00.000Z");
    // Loading preserved the honest history: n2's store-level updatedAt comes from the file.
    expect(useBookStore.getState().notes.find((n) => n.id === "n2")!.updatedAt).toBe(
      new Date("2026-07-01T09:00:00.000Z").getTime(),
    );
  });

  it("notes from old files without updatedAt fall back to createdAt", async () => {
    const t0 = "2026-05-31T13:45:09.658Z";
    vi.mocked(exists).mockResolvedValue(true);
    vi.mocked(readTextFile).mockResolvedValue(JSON.stringify([persisted({ id: "n1", createdAt: t0 })]));
    // The persistence layer passes the field through untouched; the
    // fallback happens in the store conversion.
    const loaded = await loadNotesFromFile("b1");
    expect(loaded[0].updatedAt).toBeUndefined();
    await restoreNotes("b1");

    // Adding a NEW note saves the whole file: the untouched old note must
    // carry its createdAt (honest history), not the moment of this save —
    // while the new note is stamped with real times.
    // The store note itself carries no updatedAt (the fallback lives in the
    // persist conversion) — what matters is what lands in the file.
    expect(useBookStore.getState().notes.find((n) => n.id === "n1")!.updatedAt).toBeUndefined();
    clock = 6_000_000;
    await createNote("b1", "c1", "r", "t", "fresh");
    const notes = JSON.parse(written ?? "[]") as NoteData[];
    expect(notes.find((n) => n.id === "n1")!.updatedAt).toBe(t0);
    expect(notes.find((n) => n.content === "fresh")!.createdAt).toBe(new Date(6_000_000).toISOString());
  });
});
