---
trigger: model_decision
description: Rules for editing Ali Player in player/ (index.html, app.js, style.css) — read player/PLAYER.md, bump APP_VERSION once per session, and update player/CHANGELOG.md.
---

When working on Ali Player (`player/index.html`, `player/app.js`, `player/style.css`):

1. Read `player/AGENTS.md` and `player/PLAYER.md` before modifying player code or UI.
2. On the first edit of a new chat session, bump `APP_VERSION` once (in `player/app.js`, `#about-modal-version` in `player/index.html`, `player/CHANGELOG.md`, and `player/changelog.html`), summarizing any unlogged changes from the previous session alongside current edits.
3. Keep metadata persisted to `baseplayer_meta.json` on disk (paired with IndexedDB `meta_cache`) strictly update-only (diff-checked and written only on edits, scan completion, moves, or quiet idle — never every 2s) and preserve parent folder names (only leaf album folders use album metadata titles).
