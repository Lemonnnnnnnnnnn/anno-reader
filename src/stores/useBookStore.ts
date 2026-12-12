import { create } from "zustand";

// --- Interfaces ---

export interface BookMetadata {
  id: string;
  title: string;
  author: string;
  coverUrl: string | null;
  filePath: string;
  lastOpened: number;
  /** Source format. Absent means EPUB (backward compatible with old data). */
  format?: BookFormat;
  sourceUrl?: string;
  capturedAt?: number;
  /** Archived entries remain readable and keep all associated data. */
  archived?: boolean;
}

/** Supported book source formats. */
export type BookFormat = "epub" | "pdf" | "web";

/** Infer the book format from a file path (defaults to EPUB). */
export function formatFromFilePath(filePath: string): BookFormat {
  if (filePath.toLowerCase().endsWith(".web.json")) return "web";
  return filePath.toLowerCase().endsWith(".pdf") ? "pdf" : "epub";
}

export interface ReadingProgress {
  bookId: string;
  chapterHref: string;
  chapterIndex: number;
  percentage: number;
  scrollOffset: number;
}

export interface Note {
  id: string;
  bookId: string;
  chapterHref: string;
  cfiRange: string;
  text: string;
  content: string;
  starred?: boolean;
  createdAt: number;
  /**
   * Epoch ms of the last edit. Absent on notes loaded from files written by
   * older builds — those fall back to createdAt. This is what sync merges
   * notes by, so an edit must stamp it and a re-save must NOT: stamping the
   * whole file on every save made every note look "edited now" (all 654 of
   * one book's notes shared a single millisecond in the backup repo).
   */
  updatedAt?: number;
}

export interface Highlight {
  id: string;
  bookId: string;
  chapterHref: string;
  cfiRange: string;
  text: string;
  color: string;
  createdAt: number;
  /** Epoch ms of the last colour change; absent on never-edited highlights. */
  updatedAt?: number;
}

export interface ChapterSummary {
  id: string;
  bookId: string;
  chapterHref: string;
  chapterIndex: number;
  chapterTitle: string | null;
  content: string;
  createdAt: number;
  updatedAt: number;
}

export interface UIState {
  currentChapter: string | null;
  currentChapterIndex: number;
  scrollPosition: number;
  pendingScrollCfi: string | null;
  pendingScrollAnchor: string | null;
  pendingScrollY: number | null;
  theme: "light" | "dark";
  fontSize: number;
  /** PDF zoom multiplier (1 = fit width). Persisted with reading progress. */
  pdfZoom: number;
  /** Pending PDF link navigation (internal GoTo target + return point). */
  pdfNavigation: PdfNavigation | null;
}

/** A pending internal PDF link jump (e.g. citation → bibliography). */
export interface PdfNavigation {
  /** 1-based target page number. */
  targetPage: number;
  /** Target Y on the target page (viewport px from page top). */
  targetY: number;
  /** Page the user jumped FROM (for the back button). */
  sourcePage: number;
  /** Scroll offset of the source page (for the back button). */
  sourceScrollY: number;
}

// --- Store ---

export interface BookStore {
  // State
  currentBook: BookMetadata | null;
  readingProgress: ReadingProgress | null;
  notes: Note[];
  highlights: Highlight[];
  summaries: ChapterSummary[];
  ui: UIState;

  // Book actions
  setBook: (book: BookMetadata | null) => void;
  updateBookMetadata: (updates: Partial<BookMetadata>) => void;

  // Progress actions
  setReadingProgress: (progress: ReadingProgress) => void;

  // Note actions
  addNote: (note: Note) => void;
  removeNote: (noteId: string) => void;
  updateNote: (noteId: string, content: string) => void;

  // Highlight actions
  addHighlight: (highlight: Highlight) => void;
  removeHighlight: (highlightId: string) => void;
  updateHighlight: (highlightId: string, updates: Partial<Pick<Highlight, "color">>) => void;

  // Summary actions
  addSummary: (summary: ChapterSummary) => void;
  removeSummary: (summaryId: string) => void;
  updateSummary: (summaryId: string, content: string) => void;
  setSummaries: (summaries: ChapterSummary[]) => void;

  // UI actions
  setCurrentChapter: (chapter: string, index: number) => void;
  setScrollPosition: (position: number) => void;
  setPendingScrollCfi: (cfi: string | null) => void;
  setPendingScrollAnchor: (anchor: string | null) => void;
  setPendingScrollY: (scrollY: number | null) => void;
  setTheme: (theme: "light" | "dark") => void;
  setFontSize: (size: number) => void;
  setPdfZoom: (zoom: number) => void;
  setPdfNavigation: (nav: PdfNavigation | null) => void;
}

const DEFAULT_UI_STATE: UIState = {
  currentChapter: null,
  currentChapterIndex: 0,
  scrollPosition: 0,
  pendingScrollCfi: null,
  pendingScrollAnchor: null,
  pendingScrollY: null,
  theme: "light",
  fontSize: 18,
  pdfZoom: 1,
  pdfNavigation: null,
};

export const useBookStore = create<BookStore>((set) => ({
  // Initial state
  currentBook: null,
  readingProgress: null,
  notes: [],
  highlights: [],
  summaries: [],
  ui: DEFAULT_UI_STATE,

  // Book actions
  setBook: (book) => set({ currentBook: book }),

  updateBookMetadata: (updates) =>
    set((state) => ({
      currentBook: state.currentBook
        ? { ...state.currentBook, ...updates }
        : null,
    })),

  // Progress actions
  setReadingProgress: (progress) => set({ readingProgress: progress }),

  // Note actions
  addNote: (note) =>
    set((state) => ({ notes: [...state.notes, note] })),

  removeNote: (noteId) =>
    set((state) => ({ notes: state.notes.filter((n) => n.id !== noteId) })),

  updateNote: (noteId, content) =>
    set((state) => ({
      notes: state.notes.map((n) =>
        n.id === noteId ? { ...n, content, updatedAt: Date.now() } : n
      ),
    })),

  // Highlight actions
  addHighlight: (highlight) =>
    set((state) => ({ highlights: [...state.highlights, highlight] })),

  removeHighlight: (highlightId) =>
    set((state) => ({
      highlights: state.highlights.filter((h) => h.id !== highlightId),
    })),

  updateHighlight: (highlightId, updates) =>
    set((state) => ({
      highlights: state.highlights.map((h) =>
        // Stamping updatedAt is what lets sync see a colour change at all.
        h.id === highlightId ? { ...h, ...updates, updatedAt: Date.now() } : h
      ),
    })),

  // Summary actions
  addSummary: (summary) =>
    set((state) => ({ summaries: [...state.summaries, summary] })),

  removeSummary: (summaryId) =>
    set((state) => ({
      summaries: state.summaries.filter((s) => s.id !== summaryId),
    })),

  updateSummary: (summaryId, content) =>
    set((state) => ({
      summaries: state.summaries.map((s) =>
        s.id === summaryId ? { ...s, content, updatedAt: Date.now() } : s
      ),
    })),

  setSummaries: (summaries) => set({ summaries }),

  // UI actions
  setCurrentChapter: (chapter, index) =>
    set((state) => ({
      ui: { ...state.ui, currentChapter: chapter, currentChapterIndex: index },
    })),

  setScrollPosition: (position) =>
    set((state) => ({
      ui: { ...state.ui, scrollPosition: position },
    })),

  setPendingScrollCfi: (cfi) =>
    set((state) => ({
      ui: { ...state.ui, pendingScrollCfi: cfi },
    })),

  setPendingScrollAnchor: (anchor) =>
    set((state) => ({
      ui: { ...state.ui, pendingScrollAnchor: anchor },
    })),

  setPendingScrollY: (scrollY) =>
    set((state) => ({
      ui: { ...state.ui, pendingScrollY: scrollY },
    })),

  setTheme: (theme) =>
    set((state) => ({ ui: { ...state.ui, theme } })),

  setFontSize: (fontSize) =>
    set((state) => ({ ui: { ...state.ui, fontSize } })),

  setPdfZoom: (pdfZoom) =>
    set((state) => ({ ui: { ...state.ui, pdfZoom } })),

  setPdfNavigation: (pdfNavigation) =>
    set((state) => ({ ui: { ...state.ui, pdfNavigation } })),
}));
