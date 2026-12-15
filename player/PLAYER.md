# Ali Player — Architecture & Thesis

> **Local-First Web Audio Player**  
> Live path: `/player/index.html` (`alidark.com/player/`)

## 1. Thesis & Product Philosophy

Ali Player exists so you can listen to and organize a local music folder straight from your browser—no cloud uploads, no accounts, no database lock-in.

- **Your files, your folders, your order**: The File System Access API operates directly on the user's real directory tree on disk.
- **Calm, stable UI**: The resting dark/light aesthetic and dense browser layout should stay uncluttered and predictable. Any new metadata, versioning, or controls must live cleanly inside existing chrome (e.g., `#tracks-pane` header, context menus, or `#about-modal`) rather than adding noisy widgets to the resting sidebar or transport bar.
- **Voice & copy**: User-facing copy in `#about-modal` uses Ali's casual, lowercase voice (matching [cls.alidark.com](https://cls.alidark.com)).

---

## 2. File Layout

- [`index.html`](./index.html) — App shell, explorer/tracks panes, transport bar, queue drawer, context menu, and `#about-modal`. Loads `jsmediatags` and pre-warms `audio-decode` (`window.audioDecode`) for lossless/ALAC fallback decoding.
- [`app.js`](./app.js) — Single-file vanilla JS state store (`State`), DOM bindings (`DOM`), IndexedDB persistence, directory traversal, optimistic drag/drop + rename, metadata parsing & online verification, Web Audio waveform rendering, and playback queue.
- [`style.css`](./style.css) — CSS variable theme (`prefers-color-scheme: dark` default + light mode overrides matching the root site), 3-column desktop shell (`1000px+`), and `< 1000px` vertically stacked sliding deck (`deck-active-library` / `deck-active-tracks` / `deck-active-queue`).
- [`manifest.webmanifest`](./manifest.webmanifest), [`sw.js`](./sw.js), & `icon-*.png` — Installable desktop PWA manifest (`window-controls-overlay`), offline-shell service worker, and app icons.
- [`../favicon.svg`](../favicon.svg) — Shared site favicon.
- [`AGENTS.md`](./AGENTS.md) & [`CHANGELOG.md`](./CHANGELOG.md) — Agent operating instructions and session changelog.

---

## 3. Core Invariants (Do Not Break)

### Sidebar & Folder Title Hierarchy
- **Parent / container folders keep their disk name**: Any folder containing child folders with tracks (or containing zero direct audio files) **must** display `node.name`. Never overwrite genre/artist parent folders (e.g., `grunge`, `pop`, `nirvana`) with metadata from one nested album (`getFolderDisplayParts` enforces this guard).
- **Leaf album folders use album metadata**: Only folders whose children are direct tracks adopt album metadata titles (`getFolderDisplayParts`), displaying the resolved album title directly (`authoritativeAlbum` when active or local `album`) in both the sidebar and `#tracks-pane-title` without prepending artist names.
- **Sidebar covers (`50px`) & visibility toggle**: Sidebar folder/album rows render 50×50px cover thumbnails (`.tree-thumbnail` / `.tree-thumbnail-placeholder`), toggled on or off via `#btn-toggle-sidebar-covers` and persisted in `localStorage` (`baseplayer_show_sidebar_covers`).
- **Closest-parent artwork fallback**: When a child folder has no local cover, embedded track art, or discovered remote artwork, `getEffectiveNodeArt()` and `getArtworkForTrack()` fall back dynamically to the closest ancestor folder with its own direct artwork (`getClosestParentArt()` / `getDirectNodeArt()`), never copying parent art into child metadata or borrowing sibling album covers.

### Tracks Pane Header & Now Playing View
- `#tracks-pane` header shows:
  1. 100px album cover floated left (`#tracks-header-cover`) when available.
  2. Large album title (`#tracks-pane-title`); if user embedded album tags differ from the authoritative title, show user tag inline/underneath via `.tracks-header-user-meta`.
  3. Disk folder name underneath in small 50%-transparent monospace (`#tracks-pane-folder`).
  4. `Artist | Year` line (`#tracks-pane-artist`) plus track count (`#current-folder-label`).
- Transport/Now Playing displays the full track path (`#np-path` via `formatDisplayTrackPath`) wrapped across multiple lines with no truncation.

### Optimistic Filesystem Mutations & Disk Sync
- **Instant UI, queued disk writes**: Drag-and-drop moves (tracks or folders onto folders, `[root tracks]`, or sidebar whitespace), track renames, and structural/parent folder renames mutate `State.tree`, `State.files`, `State.meta`, and queue paths immediately in memory and re-render right away.
- **Leaf album renames stay in-app**: Right-clicking a leaf album folder and choosing **Rename** (`F2`) updates the local album metadata in IndexedDB (`renameAlbumFolderInApp`) without altering the real folder name on disk (`Crimes Of Passion VinylRip FLAC` stays untouched in Finder). If scanned/remote metadata was active, its artist and year are copied into local metadata first so the sidebar row and album header match your renamed title cleanly.
- Actual File System Access operations are serialized through a single FIFO promise chain (`enqueueDiskSync`) and warn on `beforeunload` while `pendingDiskOps > 0`.
- **Use native move/rename when possible**: `moveFileOnDisk` and `moveDirectoryOnDisk` prefer Chromium's native `handle.move(...)` (including recursively inside `moveDirectoryContentsRecursive`) instead of copy-then-delete, falling back to stream copy only when native `.move` is unavailable.
- Do not call full-tree re-scans while typing or immediately after every move; refresh moved handles selectively (`refreshSubtreeHandlesFromDisk`) so nested moves keep valid handles.
- **Automatic live disk watching**: `startDiskLibraryWatcher` attaches a recursive `FileSystemObserver` (when supported) backed by `focus`/`visibilitychange` and lightweight periodic checks (`syncLibraryFromDisk`) to reflect external additions, deletions, moves/renames, modified tracks, and local cover changes without reloading—suppressing internal writes (`suppressExternalDiskSync`, `isIgnoredObserverFileName`) and skipping DOM updates whenever nothing changed.

### Storage, Disk Persistence (`baseplayer_meta.json`) & Swap File Hygiene
- **Disk source of truth + IndexedDB speed cache**: Metadata saves to `baseplayer_meta.json` inside the root music folder (so edits, tags, and waveforms survive clearing browser cache or switching machines), paired with `BasePlayerDB` v2 (`handles` + `meta_cache`) for fast loads. On startup, `loadLibrary` merges `loadFolderMetaFile` and `loadLocalMetaCache` using file modification timestamps (`baseplayer_disk_meta_mtime_*`).
- **Write to disk ONLY when updated (no 2s `.crswap` churn & no huge JSON string limits)**: `saveFolderMetaFile` serializes writes, checks a rolling per-entry hash (`computeFolderMetaHash`) against `lastSavedFolderMetaHash` to skip unchanged writes completely, strips embedded `data:` base64 blobs from `baseplayer_meta.json` (`sanitizeMetaEntryForPersistence` with `allowDataArt: false`), and streams chunks of 100 entries so large libraries never hit JS `Invalid string length`. It NEVER fires on the 1.2s IndexedDB timer—only on user edits/renames/moves, end of scan/rescan (`flushDiskMetaSaves`), or a 15-second quiet playback idle / tab hide (`visibilitychange`/`pagehide`).
- **Transient artwork URLs**: `blob:` URLs are stripped by `sanitizeMetaEntryForPersistence` before saving; local folder images (`cover.jpg`, etc.) and embedded art re-resolve per session without dirtying disk JSON.
- **Online cover caching**: `cacheArtworkInAlbumFolder` still writes `cover.jpg` inside leaf album folders *only* when an album lacks local artwork and artwork is found online.
- **Startup swap cleanup**: `walkDirectory` cleans stale `.crswap*`, `.__baseplayer_tmp_*`, and sync-conflict numbered `baseplayer_meta*.json` entries safely when permission allows (`isStaleSwapOrTempEntry`), never deleting user audio or image files.

### Metadata Architecture Summary (Layers & Precedence)

Metadata persists cleanly to `baseplayer_meta.json` on disk (only when updated) alongside browser IndexedDB (`BasePlayerDB` → `meta_cache`) for fast startup, while audio files themselves are never altered (only missing `cover.jpg` files are saved to leaf folders when artwork is found online). Each track in `State.meta[path]` has three clear layers:

1. **Embedded File Tags (`title`, `artist`, `album`, `albumArtist`, `year`)** — read directly from ID3 / MP4 / FLAC Vorbis headers via `parseLocalTrackTags`.
2. **User Local Edits (`editedAlbum`, `editedArtist`, `editedAlbumArtist`, `editedYear`, `manual_meta`)** — saved via **Edit Metadata** or leaf album **Rename** (`renameAlbumFolderInApp`). Persisted across reloads and re-applied over raw file tags (`applyEditedMetaToTrack`) so toggling to remote metadata and back never loses your edits.
3. **Remote Authoritative Metadata (`authoritativeAlbum`, `authoritativeArtist`, `authoritativeYear`, `meta_scrubbed`, `art_scrubbed`)** — retrieved via iTunes Search + Tracklist Lookup (with MusicBrainz fallback) inside `scrubOpenSourceInfo` when `!use_local_meta_only`.

**How actions switch between layers:**
- **Rename (`F2`) on a leaf album folder**: updates album metadata in-app (`editedAlbum` + `album`) without altering the folder name on disk; if remote metadata was active, its artist and year are copied into local fields first.
- **Edit Metadata**: updates local `edited*` + active fields across all contained tracks and sets `use_local_meta_only = true` so background enrichment won't overwrite your edits.
- **Rescan for Meta**: clears `use_local_meta_only` and stale remote tags, re-reads file tags, re-applies `edited*`, and runs a fresh verified remote lookup (`forceRefresh = true`).
- **Use Local Meta Data** *(shown only while remote metadata is active)*: clears active remote fields, sets `use_local_meta_only = true`, and restores your `edited*` metadata (or raw file tags if never edited).

### Metadata Extraction & Authoritative Lookup
- **Local tags first**: `parseLocalTrackTags` reads embedded ID3 (`readID3Tags`), FLAC Vorbis (`readFlacVorbisTags`), MP4/M4A/WAV/RIFF tags, plus durations and waveform peaks. Local artist/album tags stay primary unless a remote match passes strict validation.
- **Clean-first online enrichment**: `generateSearchQueries` strips ripper/format/source noise (`stripRipTags`, including `bandcamp`/`soundcloud`, `truncateBeforeFirstDash`, `splitArtistAlbumName`) before querying iTunes Search API and MusicBrainz.
- **Strict verification & anti-false-positive guards**:
  - `areArtistsCompatible` performs case-insensitive normalized matching requiring all significant multi-word artist tokens to match (preventing partial-word collisions like `"Self Tape"` → `"Self Abuse"`).
  - `scoreCandidateMatches` skips MusicBrainz `Bootleg`/`Unofficial` entries and penalizes `UNOFFICIAL_RELEASE_REGEX` terms (`bootleg`, `sessions`, `outtakes`, `tribute`, `karaoke`, etc.).
  - `verifyItunesCandidatesWithTracklist` verifies sample folder track titles via iTunes lookup even for single candidates, rejecting mismatched album titles unless confirmed by ≥ 2 matching tracks (≥ 1 for single-track folders) and rejecting candidates with zero matching tracks.
  - `repairUnvalidatedScrubbedMeta` cleans previously cached incompatible `authoritative*` tags on startup, and `getFolderDisplayParts` refuses incompatible remote artist overrides.
- **Folder Metadata & Artwork Controls**: Right-click folder context menu offers **Edit Metadata** (`openEditMetaModal`, updating local `album`/`artist`/`albumArtist`/`year` plus persistent `edited*` fields across all contained tracks in IndexedDB), **Upload Folder Image** (`uploadParentFolderImage`, shown on parent folders with child folders), **Rescan for Meta** (`rescanFolderMetadata`, re-running remote lookup while preserving `edited*`), and, whenever remote metadata is active on that folder, **Use Local Meta Data** (`useLocalFolderMetadata`) to switch cleanly back to local/edited metadata until rescanned. You can also drag and drop images directly from your OS or straight from a web browser tab (`resolveExternalImageDropToFile` -> `saveFolderCoverImage`) onto any folder or album row in the sidebar: non-square photos are automatically center-cropped to 1:1 (`ensureSquareImageFile`), and existing cover images are renamed to `old.<ext>` on disk and replaced with the new `cover.<ext>`.

---

## 4. `app.js` Module Map

1. **Constants, `State` & `DOM` bindings** (including `APP_VERSION`)
2. **IndexedDB Directory & Metadata Persistence** (`getDB`, `saveDirectoryHandle`, `getSavedDirectoryHandle`, `loadLocalMetaCache`, `saveLocalIndexedDBCache`, `queueMetaSave`, `queueMetaDelete`, `flushMetaSaves`)
3. **Legacy Folder Metadata Migration & Swap File Cleanup** (`loadFolderMetaFile`, `isStaleSwapOrTempEntry`)
4. **Audio Format & Decoder Utilities** (`decodeAudioFallback`, `audioBufferToWav`)
5. **Initialization & Global Listeners** (`DOMContentLoaded`, `initOverlayHeaderOffsets`, `initNarrowDeckNavigation`, `setActiveDeckView`, `checkLastOpenedFolder`)
6. **File System & Indexing** (`handleOpenFolder`, `loadLibrary`, `walkDirectory`, `resolveFolderLocalArt`)
7. **Metadata Extraction & Open Source Scrubbing** (`parseLocalTrackTags`, `rescanFolderMetadata`, `generateSearchQueries`, `scoreCandidateMatches`, `verifyItunesCandidatesWithTracklist`, `scrubOpenSourceInfo`, `cacheArtworkInAlbumFolder`)
8. **Path, Escaping & Display Helpers** (`getFolderDisplayParts`, `updateTracksPaneHeader`, `formatDisplayTrackPath`)
9. **Drag & Drop + File System Move/Rename** (`enqueueDiskSync`, `moveFileOnDisk`, `moveDirectoryOnDisk`, `moveOrRenameTrack`, `moveOrRenameFolder`, `startInlineFolderRename`, `startInlineTrackRename`)
10. **UI Rendering — Explorer, Tracks Table, Audio Playback, Queue, Context Menu**
