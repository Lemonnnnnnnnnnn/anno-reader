# LIB MODULES

Domain-specific modules for EPUB processing. Each module has barrel export (`index.ts`).

## MODULE MAP

| Module | Files | Purpose |
|--------|-------|---------|
| `epub/` | 3 | EPUB parsing (wraps epubix) |
| `pdf/` | 7 | PDF support: pdf.js loading → ParsedEpub mapping (pages as chapters), outline→TOC, cover, text helpers |
| `import/` | 8 | File selection + validation + orchestration; `importBook()` dispatches EPUB/PDF by extension |
| `annotations/` | 3 | Notes + highlights create/restore/persist |
| `progress/` | 4 | Reading position tracking + auto-save |
| `metadata/` | 4 | Title/author extraction + cover (4-level fallback) |
| `css/` | 5 | Extract/inject/isolate EPUB styles |
| `images/` | 4 | Resolve paths + convert to base64 |
| `fonts/` | 4 | Extract + inject fonts (custom, epubix doesn't do this) |
| `selection.ts` | 1 | Text selection detection (injected iframe script) |
| `ai/` | 8 | AI translation: providers, prompts, context, caching |
| `sync/` | 9 | GitHub REST sync: record model, engine (pull→push), local adapter, tombstones, scheduler (see GITHUB SYNC below) |

## CONVENTIONS

- Each module exports via `index.ts` barrel (except `selection.ts`)
- Types in `types.ts` per module
- Persistence in `persistence.ts` per module
- Tauri APIs imported from `@tauri-apps/plugin-*`

## WHERE TO LOOK

| Task | File | Notes |
|------|------|-------|
| Parse EPUB | `epub/parser.ts` | Main parsing logic |
| Load PDF | `pdf/loader.ts` | `loadPdf()` → ParsedEpub shape (pages as chapters) |
| PDF outline → TOC | `pdf/outline.ts` | Named/explicit dest → page href |
| Import dispatch | `import/importBook.ts` | `importBook()` routes by extension |
| Open file dialog | `import/dialog.ts` | Tauri dialog plugin (EPUB+PDF filter) |
| Validate EPUB | `import/errors.ts` | Error codes + messages |
| Create note | `annotations/index.ts` | `createNote()` |
| Create highlight | `annotations/index.ts` | `createHighlight()` |
| Save progress | `progress/persistence.ts` | JSON file write |
| Track scroll | `progress/tracker.ts` | Scroll position capture |
| Extract cover | `metadata/cover.ts` | 4-level fallback strategy |
| Inject CSS | `css/inject.ts` | Into iframe srcdoc |
| Resolve images | `images/resolve.ts` | Relative → base64 |
| Inject fonts | `fonts/inject.ts` | Into iframe srcdoc |
| Selection script | `selection.ts` | `SELECTION_DETECTOR_SCRIPT` |
| AI translation | `ai/translation.ts` | Core orchestrator |
| AI providers | `ai/providers/` | OpenAI-compatible backends |
| AI prompts | `ai/prompts.ts` | Template rendering |
| AI context | `ai/context.ts` | Surrounding text extraction |
| Run one sync | `sync/engine.ts` | `runSync(deps)` — pull changed record files, push pending lines + books |
| Record format | `sync/records.ts` | `RecordLine {t,id,u,d,c}`, parse/encode/mergeFile |
| Local files ↔ records | `sync/local.ts` | `createLocalStore(fs, dataDir, state)` — scan/apply per table |
| Deletion tracking | `sync/deletions.ts` | `trackWrite()` hooks in every persistence `save*`; tombstones |
| When to sync | `sync/scheduler.ts` + `hooks/useSync.ts` | startup / interval / 8s after a write / on window close |
| GitHub HTTP | `sync/github.ts` → `src-tauri/src/github.rs` | Token stays in OS credential store; webview never sees it |

## GITHUB SYNC

Replaced the old `git` CLI sync (deleted: `src-tauri/src/git.rs`, `lib/git/`, `useGitSyncStore`). Modelled on Chronus's `server/sync/`.

- **Repo layout**: `records/<device>/<YYYY-MM>.jsonl` (one JSON line per record), `books/<bookId>/book.{epub,pdf,web.json}` (immutable blobs, reconciled by git blob sha). Each device writes only its own namespace → no push collisions.
- **Tables** (`sync/records.ts`): notes, highlights, summaries (per-book arrays), progress (per-book object), bookshelf (entries), conversations (chat), ai_config (whole file, **api keys stripped**). Key = `id`, newest `u` wins; equal `u` keeps local.
- **Watermark**: `state.pushedAt`; records with `u > pushedAt` are pending. First sync (`pushedAt === 0`) pushes everything — that is the seed/migration, there is no separate import step.
- **Deletions are records** (`d=1`). Live files hold only live items, so every persistence `save*` calls `trackWrite(path, ids)` which diffs against the previous id set and records a tombstone (`sync/tombstones.ts`). Tombstones from the remote are marked `remote` and never re-pushed; kept 30 days locally.
- **Device state** (`sync/state.ts`) lives in `appLocalDataDir/sync-state.json` — never inside the data directory.
- **Token**: fine-grained PAT in the OS credential store via `keyring` crate (`src-tauri/src/secrets.rs`), validated against the repo on save via `github_repo`. A **public** repo is allowed after an explicit confirm dialog (`PublicRepoError` → `ask()` on the settings page): books and notes become world-readable and copyright scans may flag the repo — user's call.
- **Triggers** (`hooks/useSync.ts`, mounted once in App): 10s after launch, every N min (default 15), 8s after any local write (`notifySync()` from `trackWrite`), and a flush on window close (Rust intercepts `CloseRequested`, emits `sync://flush-requested`, frontend syncs then invokes `shutdown_ack`; Rust exits anyway after 5s).
- **Tests**: `sync/__tests__/engine.test.ts` runs two in-memory devices against one `FakeGitHub` — read it before touching merge semantics.

### Sync anti-patterns

- **DO NOT** write to `records/<other-device>/…` — only your own `state.device` namespace.
- **DO NOT** add a synced JSON file without wiring `trackWrite()` into its save function; deletions would silently stop propagating.
- **DO NOT** debounce in `lib/sync/notify.ts` — the scheduler owns the single debounce.
- **DO NOT** read the token in the webview; HTTP goes through the Rust commands in `src-tauri/src/github.rs`.
- Progress autosave uses `trackWrite(..., { notify: false })` — it must not trigger a sync on every scroll.

## ANTI-PATTERNS

- **DO NOT** use epubix `getCoverImageData()` for EPUB 3 — use direct OPF parsing
- **DO NOT** assume `n.properties` exists on epubix manifest items — it's always undefined
- **DO NOT** import from `@tauri-apps/api` directly — use plugin packages
- **DO NOT** call AI providers directly — go through `TranslationService.translate()` for caching and retry
- **DO NOT** hardcode prompt variables — use `PromptService.renderPrompt()` with template interpolation

## KEY TYPES

```typescript
// From stores/useBookStore.ts (shared across modules)
BookMetadata { id, title, author, coverUrl, filePath, lastOpened, format? }
ReadingProgress { bookId, chapterHref, chapterIndex, percentage, scrollOffset }
Note { id, bookId, chapterHref, cfiRange, text, content, createdAt }
Highlight { id, bookId, chapterHref, cfiRange, text, color, createdAt }

// From pdf/types.ts — PDF pages map onto chapter hrefs
pageHref(n) = "page-{n}" | pageNumberFromHref(href)

// From selection.ts
SelectionMessage { type, text, rect, startOffset, endOffset }

// From import/errors.ts
ImportErrorCode — enum of error codes
EpubImportError — error class with userMessage
```

## CROSS-MODULE FLOWS

```
Import: import/dialog → import/importBook → (epub/parser | pdf/loader) → bookshelf + stores
Render (EPUB): epub/parser → css/extract → images/resolve → fonts/extract → css/inject → iframe srcdoc
Render (PDF): pdf/loader → PdfViewer (canvas + pdf.js TextLayer) → ReaderOverlays
Annotate: selection (iframe script | PdfViewer selection hook) → annotations/index → stores → annotations/persistence
Progress: progress/tracker → stores → progress/persistence (PDF pages = chapters)
Translate: selection → ai/context → ai/prompts → ai/providers → ai/cache
```
