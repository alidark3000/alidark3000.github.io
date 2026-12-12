# Ali Player • Instructions for AI Agents

## Before Editing `player/`

1. **Read [`PLAYER.md`](./PLAYER.md)** before changing player behavior, metadata matching, storage/caching, drag-and-drop/filesystem logic, or header/sidebar layout.
2. **Preserve resting UI & voice**: Keep the main sidebar/player resting appearance untouched unless explicitly requested. User-facing copy in `#about-modal` stays lowercase in Ali's voice (`cls.alidark.com`).
3. **Storage guardrail**: Keep metadata persisted to `baseplayer_meta.json` (plus IndexedDB `meta_cache`) **strictly update-only**: never trigger disk writes on short 1–2s scan/playback timers (`metaSaveTimer` is IndexedDB-only); flush `saveFolderMetaFile` only on explicit edits/renames/moves, end of scan, or quiet idle with a JSON diff check so `.crswap` files never thrash.

## Session Versioning & Changelog Protocol

Maintain an accurate version number across sessions:

1. **Once at the start of each session / first code edit in a chat**:
   - Bump `APP_VERSION` in `player/app.js` (patch bump `v1.0.0` → `v1.0.1`, or minor bump when significant new features warrant it).
   - Sync the fallback text inside `#about-modal-version` in `player/index.html`.
   - Sync the `Current Version:` line in `player/CHANGELOG.md` and `player/changelog.html`, and add a new dated heading (`## vX.Y.Z (YYYY-MM-DD)`) summarizing changes from the previous session (check `git log` / `git diff` if needed) plus the work being done now.
2. **Subsequent edits in the same chat session**: Merge additional tweaks into the current session's `CHANGELOG.md` and `changelog.html` entries in sync rather than bumping the version repeatedly mid-session.
3. **Update `PLAYER.md`**: Keep the architecture thesis and invariants in sync whenever core workflows or design rules change.
4. **Verify syntax**: Run the JavaScriptCore syntax check (`osascript -l JavaScript`) on `player/app.js` after JS edits unless instructed otherwise.
