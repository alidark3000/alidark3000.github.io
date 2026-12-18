// Ali Player - Core Logic
const APP_VERSION = 'v1.0.4';

const AUDIO_EXTS = ['.mp3', '.m4a', '.m4v', '.alac', '.flac', '.wav', '.ogg', '.aac', '.opus', '.caf'];
const IMAGE_EXTS = ['.jpg', '.jpeg', '.png', '.webp'];

const State = {
    dirHandle: null,
    libraryPath: '',
    files: new Map(), // relativePath -> FileHandle
    meta: {}, // relativePath -> Metadata object
    tree: { name: 'root', path: '', children: {}, files: [], images: [], artUrl: null },
    currentTracks: [], // List of paths currently shown in tracks view
    currentFolderPath: null,
    queue: [],
    queueIndex: -1,
    audioContext: null,
    decodedCache: new Map(), // path -> ObjectURL
    contextMenuTarget: null, // { type: 'track'|'folder'|'queue', data: ... }
    activeDeckView: 'tracks', // 'library' | 'tracks' | 'queue' (used below 1000px)
    dragPayload: null // { type: 'track'|'folder', path: string }
};

let diskSyncChain = Promise.resolve();
let pendingDiskOps = 0;

const MAX_UNDO_STEPS = 40;
let undoStack = [];
let redoStack = [];
let isApplyingUndoRedo = false;

function pushUndoAction({ label, undo, redo }) {
    if (isApplyingUndoRedo || typeof undo !== 'function' || typeof redo !== 'function') return;
    undoStack.push({ label: label || 'action', undo, redo });
    if (undoStack.length > MAX_UNDO_STEPS) {
        undoStack.shift();
    }
    redoStack = [];
}

async function performUndo() {
    if (isApplyingUndoRedo) return;
    if (undoStack.length === 0) {
        showNotification('Nothing to undo.');
        return;
    }
    const entry = undoStack.pop();
    isApplyingUndoRedo = true;
    try {
        await entry.undo();
        redoStack.push(entry);
        showNotification(`Undid: ${entry.label}`);
    } catch (err) {
        console.error('Undo failed:', err);
        showNotification(`Could not undo (${entry.label}): ${err.message || err}`, true);
    } finally {
        isApplyingUndoRedo = false;
    }
}

async function performRedo() {
    if (isApplyingUndoRedo) return;
    if (redoStack.length === 0) {
        showNotification('Nothing to redo.');
        return;
    }
    const entry = redoStack.pop();
    isApplyingUndoRedo = true;
    try {
        await entry.redo();
        undoStack.push(entry);
        showNotification(`Redid: ${entry.label}`);
    } catch (err) {
        console.error('Redo failed:', err);
        showNotification(`Could not redo (${entry.label}): ${err.message || err}`, true);
    } finally {
        isApplyingUndoRedo = false;
    }
}

function cloneMetaEntry(entry) {
    return entry ? JSON.parse(JSON.stringify(entry)) : null;
}

function snapshotMetaMap(paths) {
    const snap = {};
    for (const path of paths) {
        snap[path] = cloneMetaEntry(State.meta[path]);
    }
    return snap;
}

async function restoreMetaSnapshot(snapshot) {
    const paths = Object.keys(snapshot || {});
    if (paths.length === 0) return;

    for (const path of paths) {
        const entry = snapshot[path];
        if (!entry) {
            delete State.meta[path];
            queueMetaDelete(path);
        } else {
            State.meta[path] = cloneMetaEntry(entry);
            queueMetaSave(path);
        }
    }

    await flushMetaSaves({ disk: true });
    if (DOM.treeRoot && !DOM.treeRoot.querySelector('.inline-rename-input')) {
        renderTreePreservingState();
    } else {
        updateAllTreeThumbnails();
        updateAllTreeLabels();
        renderTracks(State.currentTracks);
    }

    if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
        const curPath = State.queue[State.queueIndex];
        if (paths.includes(curPath)) {
            const curMeta = State.meta[curPath];
            const curArt = getArtworkForTrack(curPath);
            if (curMeta) {
                DOM.npTitle.textContent = curMeta.title || curMeta.name;
                DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
                DOM.npArt.src = curArt || NO_ART_SVG;
                updateMediaSession(curMeta, curArt || '');
            }
        }
    }
    syncNowPlayingDisplays();
    renderQueue();
}

function resolveFilteredQueueIndex(sourceQueue, sourceIndex, filteredQueue) {
    if (sourceIndex < 0 || sourceIndex >= sourceQueue.length) return -1;
    const targetPath = sourceQueue[sourceIndex];
    let occurrence = 0;
    for (let i = 0; i <= sourceIndex; i++) {
        if (sourceQueue[i] === targetPath) occurrence++;
    }
    let seen = 0;
    for (let i = 0; i < filteredQueue.length; i++) {
        if (filteredQueue[i] === targetPath) {
            seen++;
            if (seen === occurrence) return i;
        }
    }
    return filteredQueue.indexOf(targetPath);
}

async function applyQueueSnapshot(targetQueue, targetIndex) {
    const validQueue = (targetQueue || []).filter(p => State.files.has(p));
    const newIndex = resolveFilteredQueueIndex(targetQueue || [], targetIndex, validQueue);
    const prevPlayingPath = (State.queueIndex >= 0 && State.queueIndex < State.queue.length) ? State.queue[State.queueIndex] : null;
    const nextPlayingPath = (newIndex >= 0 && newIndex < validQueue.length) ? validQueue[newIndex] : null;

    if (nextPlayingPath && nextPlayingPath !== prevPlayingPath) {
        await playTrackQueue(validQueue, newIndex, { skipUndo: true });
        return;
    }

    State.queue = validQueue;
    State.queueIndex = newIndex;

    if (!nextPlayingPath) {
        DOM.audio.pause();
        DOM.audio.removeAttribute('src');
        DOM.audio.load();
        DOM.npTitle.textContent = 'No Track Selected';
        if (DOM.npPath) DOM.npPath.textContent = '';
        DOM.npArtist.textContent = '';
        DOM.npMeta.textContent = '';
        DOM.npArt.src = NO_ART_SVG;
        DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
        DOM.btnPlayPause.disabled = true;
        DOM.btnPrev.disabled = true;
        DOM.btnNext.disabled = true;
        DOM.seekSlider.disabled = true;
        DOM.seekSlider.value = 0;
        DOM.timeCurrent.textContent = '0:00';
        DOM.timeTotal.textContent = '0:00';
        if (DOM.waveformCanvas) {
            const ctx = DOM.waveformCanvas.getContext('2d');
            ctx.clearRect(0, 0, DOM.waveformCanvas.width, DOM.waveformCanvas.height);
        }
    } else {
        DOM.btnPrev.disabled = newIndex <= 0;
        DOM.btnNext.disabled = newIndex >= validQueue.length - 1;
    }

    updateNowPlayingJumpToAlbum();
    syncNowPlayingDisplays();
    animateQueueListFLIP(() => {
        renderQueue();
    });
    renderTracks(State.currentTracks);
}

function recordQueueUndo(label, beforeQueue, beforeIndex, afterQueue, afterIndex) {
    if (isApplyingUndoRedo) return;
    const sameQueue = beforeQueue.length === afterQueue.length && beforeQueue.every((v, i) => v === afterQueue[i]);
    if (sameQueue && beforeIndex === afterIndex) return;

    const bQ = [...beforeQueue];
    const aQ = [...afterQueue];
    pushUndoAction({
        label,
        undo: () => applyQueueSnapshot(bQ, beforeIndex),
        redo: () => applyQueueSnapshot(aQ, afterIndex)
    });
}

let audioDecodeLib = null;
let isDecodingFallback = false;

// DOM Elements
const DOM = {
    appContainer: document.getElementById('app-container'),
    explorerPane: document.getElementById('explorer-pane'),
    tracksPane: document.getElementById('tracks-pane'),
    responsiveNav: document.getElementById('responsive-nav'),
    btnFullscreen: document.getElementById('btn-fullscreen'),
    btnToggleSidebarCovers: document.getElementById('btn-toggle-sidebar-covers'),
    btnOpen: document.getElementById('btn-open-folder'),
    openFolderDropdown: document.getElementById('open-folder-dropdown'),
    menuOpenNewFolder: document.getElementById('menu-open-new-folder'),
    menuUnloadFolder: document.getElementById('menu-unload-folder'),
    libraryFolderName: document.getElementById('library-folder-name'),
    treeContainer: document.getElementById('tree-container'),
    treeRoot: document.getElementById('tree-root'),
    treeEmpty: document.getElementById('explorer-empty-state'),
    reopenCard: document.getElementById('reopen-card'),
    reopenFolderName: document.getElementById('reopen-folder-name'),
    btnReopenFolder: document.getElementById('btn-reopen-folder'),
    
    // Tracks Pane
    tracksHeaderCover: document.getElementById('tracks-header-cover'),
    tracksPaneTitle: document.getElementById('tracks-pane-title'),
    tracksPaneFolder: document.getElementById('tracks-pane-folder'),
    tracksPaneArtist: document.getElementById('tracks-pane-artist'),
    currentFolderLabel: document.getElementById('current-folder-label'),
    tracksTable: document.getElementById('tracks-table'),
    tracksTbody: document.getElementById('tracks-tbody'),
    tracksEmpty: document.getElementById('tracks-empty-state'),
    tracksIntroPane: document.getElementById('tracks-intro-pane'),
    btnTracksOpenLibrary: document.getElementById('btn-tracks-open-library'),
    tracksEmptyHint: document.getElementById('tracks-empty-hint'),
    btnPlayAll: document.getElementById('btn-play-all'),
    btnShuffleAll: document.getElementById('btn-shuffle-all'),
    btnShuffleAlbums: document.getElementById('btn-shuffle-albums'),
    
    // Queue Drawer
    queueDrawer: document.getElementById('queue-drawer'),
    btnShuffleQueue: document.getElementById('btn-shuffle-queue'),
    btnClearQueue: document.getElementById('btn-clear-queue'),
    queueNowPlaying: document.getElementById('queue-now-playing'),
    queueList: document.getElementById('queue-list'),
    
    // Context Menu
    contextMenu: document.getElementById('context-menu'),
    cmItemShuffleAlbums: document.getElementById('cm-item-shuffle-albums'),
    cmDividerRename: document.getElementById('cm-divider-rename'),
    cmItemRename: document.getElementById('cm-item-rename'),
    cmItemEditMeta: document.getElementById('cm-item-edit-meta'),
    cmItemUploadFolderImage: document.getElementById('cm-item-upload-folder-image'),
    cmItemRescanMeta: document.getElementById('cm-item-rescan-meta'),
    cmItemUseLocalMeta: document.getElementById('cm-item-use-local-meta'),
    cmItemCopyPath: document.getElementById('cm-item-copy-path'),
    cmDividerRemove: document.getElementById('cm-divider-remove'),
    cmItemRemove: document.getElementById('cm-item-remove'),
    folderImageInput: document.getElementById('folder-image-input'),
    
    // Player
    playerPane: document.getElementById('player-pane'),
    audio: document.getElementById('audio-player'),
    btnPlayPause: document.getElementById('btn-play-pause'),
    btnPrev: document.getElementById('btn-prev'),
    btnNext: document.getElementById('btn-next'),
    npTitle: document.getElementById('np-title'),
    btnJumpToAlbum: document.getElementById('btn-jump-to-album'),
    npPath: document.getElementById('np-path'),
    npArtist: document.getElementById('np-artist'),
    npMeta: document.getElementById('np-meta'),
    npArt: document.getElementById('np-art'),
    queueNpShowcase: document.getElementById('queue-np-showcase'),
    queueNpArt: document.getElementById('queue-np-art'),
    queueNpDetails: document.getElementById('queue-np-details'),
    queueNpTitle: document.getElementById('queue-np-title'),
    btnQueueMetaInfo: document.getElementById('btn-queue-meta-info'),
    btnQueueJumpToAlbum: document.getElementById('btn-queue-jump-to-album'),
    queueNpMetaPanel: document.getElementById('queue-np-meta-panel'),
    queueNpPath: document.getElementById('queue-np-path'),
    queueNpArtist: document.getElementById('queue-np-artist'),
    queueNpMeta: document.getElementById('queue-np-meta'),
    
    // Scrubber
    timeCurrent: document.getElementById('time-current'),
    timeTotal: document.getElementById('time-total'),
    seekSlider: document.getElementById('seek-slider'),
    waveformCanvas: document.getElementById('waveform-canvas'),
    scrubberProgress: document.getElementById('scrubber-progress'),
    volumeSlider: document.getElementById('volume-slider'),
    
    notifications: document.getElementById('notifications-container'),

    // About Modal
    btnAboutModal: document.getElementById('btn-about-modal'),
    aboutModal: document.getElementById('about-modal'),
    aboutModalVersion: document.getElementById('about-modal-version'),
    btnCloseAbout: document.getElementById('btn-close-about'),

    // Edit Metadata Modal
    editMetaModal: document.getElementById('edit-meta-modal'),
    editMetaSubtitle: document.getElementById('edit-meta-subtitle'),
    editMetaForm: document.getElementById('edit-meta-form'),
    editMetaAlbum: document.getElementById('edit-meta-album'),
    editMetaArtist: document.getElementById('edit-meta-artist'),
    editMetaAlbumArtist: document.getElementById('edit-meta-album-artist'),
    editMetaYear: document.getElementById('edit-meta-year'),
    btnCloseEditMeta: document.getElementById('btn-close-edit-meta'),
    btnCancelEditMeta: document.getElementById('btn-cancel-edit-meta')
};

// ==========================================
// IndexedDB Directory & Metadata Persistence
// ==========================================
const DB_NAME = 'BasePlayerDB';
const DB_STORE_HANDLES = 'handles';
const DB_STORE_META = 'meta_cache';
const NO_ART_SVG = `data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><rect width='100' height='100' fill='%2388888820'/><text x='50' y='50' fill='%23888888' font-family='sans-serif' font-size='13' text-anchor='middle' dominant-baseline='middle'>No Art</text></svg>`;
const brokenArtworkUrls = new Set();

function isPlaceholderArtworkSrc(src) {
    return !src || src === NO_ART_SVG || src.includes('data:image/svg+xml');
}

function isValidArtworkUrl(url) {
    return Boolean(url && typeof url === 'string' && !isPlaceholderArtworkSrc(url) && !brokenArtworkUrls.has(url));
}

function getDB() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 2);
        req.onupgradeneeded = (e) => {
            const db = req.result;
            if (!db.objectStoreNames.contains(DB_STORE_HANDLES)) {
                db.createObjectStore(DB_STORE_HANDLES);
            }
            if (!db.objectStoreNames.contains(DB_STORE_META)) {
                db.createObjectStore(DB_STORE_META);
            }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function saveDirectoryHandle(handle) {
    try {
        const db = await getDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(DB_STORE_HANDLES, 'readwrite');
            tx.objectStore(DB_STORE_HANDLES).put(handle, 'lastDirHandle');
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
        localStorage.setItem('baseplayer_last_dir_name', handle.name);
    } catch (e) {
        console.warn('Could not save directory handle to IndexedDB', e);
    }
}

async function clearSavedDirectoryHandle() {
    try {
        const db = await getDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(DB_STORE_HANDLES, 'readwrite');
            tx.objectStore(DB_STORE_HANDLES).delete('lastDirHandle');
            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) {
        console.warn('Could not clear directory handle from IndexedDB', e);
    }
    localStorage.removeItem('baseplayer_last_dir_name');
}

async function getSavedDirectoryHandle() {
    try {
        const db = await getDB();
        return new Promise((resolve) => {
            const tx = db.transaction(DB_STORE_HANDLES, 'readonly');
            const req = tx.objectStore(DB_STORE_HANDLES).get('lastDirHandle');
            req.onsuccess = () => resolve(req.result || null);
            req.onerror = () => resolve(null);
        });
    } catch (e) {
        return null;
    }
}

// ==========================================
// Folder Disk Metadata Persistence (`baseplayer_meta.json`) + IndexedDB Cache
// ==========================================
// Metadata persists cleanly to `baseplayer_meta.json` inside the music folder root (so it
// moves cleanly across machines/browsers), paired with IndexedDB (`meta_cache`) for fast loads.
// Disk writes are serialized and ONLY executed when persisted fields actually change (at user
// actions, scan completion, or quiet playback idle) — never every 2s — avoiding `.crswap` thrash.
const META_FILE_NAME = 'baseplayer_meta.json';
const LEGACY_META_NAMES = ['baseplayer_meta.json', '.baseplayer_meta.json', 'library_meta.json'];

function sanitizeMetaEntryForPersistence(entry, options = {}) {
    const { allowDataArt = true } = options;
    if (!entry || typeof entry !== 'object') return null;
    const clean = { ...entry };
    if (clean.artworkUrl) {
        if (clean.artworkUrl.startsWith('blob:')) {
            delete clean.artworkUrl;
        } else if (!allowDataArt && clean.artworkUrl.startsWith('data:')) {
            // Do not duplicate multi-megabyte embedded base64 cover strings into baseplayer_meta.json;
            // IndexedDB stores them per-track and embedded tags / folder cover.jpg stay on disk.
            delete clean.artworkUrl;
        }
    }
    return clean;
}

// Lightweight fingerprint over sorted disk-safe metadata entries without creating a monolithic JSON string.
function computeFolderMetaHash(sourceMap = State.meta) {
    const keys = Object.keys(sourceMap || {}).sort();
    let h1 = 0x811c9dc5;
    let h2 = 0x9e3779b9;
    const mixStr = (str) => {
        for (let i = 0; i < str.length; i++) {
            const c = str.charCodeAt(i);
            h1 ^= c;
            h1 = Math.imul(h1, 0x01000193);
            h2 ^= c + i;
            h2 = Math.imul(h2, 0x85ebca6b);
        }
    };
    for (const k of keys) {
        const clean = sanitizeMetaEntryForPersistence(sourceMap[k], { allowDataArt: false });
        if (!clean) continue;
        mixStr(k);
        mixStr('\u0001');
        mixStr(JSON.stringify(clean));
        mixStr('\u0002');
    }
    return `${keys.length}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}`;
}

// Load cached metadata (durations, waveforms, tags, artwork) from the user's selected folder
async function loadFolderMetaFile(dirHandle) {
    if (!dirHandle) return null;

    const tryRead = async (name) => {
        try {
            const metaHandle = await dirHandle.getFileHandle(name);
            const file = await metaHandle.getFile();
            // Guard against corrupt oversized JSON caches exceeding JS string limits
            if (file.size > 256 * 1024 * 1024) {
                console.warn(`[BasePlayer] Skipping oversized metadata file (${name}, ${formatBytes(file.size)})`);
                return null;
            }
            const text = await file.text();
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object') {
                const cleaned = {};
                for (const k of Object.keys(parsed)) {
                    const entry = sanitizeMetaEntryForPersistence(parsed[k], { allowDataArt: false });
                    if (entry) cleaned[k] = entry;
                }
                console.log(`[BasePlayer] Loaded metadata file (${name}) (${Object.keys(cleaned).length} tracks ready)`);
                return { parsed: cleaned, mtime: file.lastModified || 0, name };
            }
        } catch (err) {
            console.warn(`[BasePlayer] Could not parse metadata file (${name}):`, err);
        }
        return null;
    };

    const primary = await tryRead(META_FILE_NAME);
    if (primary) return primary;

    for (const name of LEGACY_META_NAMES) {
        if (name === META_FILE_NAME) continue;
        const legacy = await tryRead(name);
        if (legacy) return legacy;
    }
    return null;
}

function isStaleSwapOrTempEntry(entry) {
    if (!entry || !entry.name) return false;
    const name = entry.name;
    // 1. Interrupted Ali Player temp swap files/directories
    if (name.startsWith('.__baseplayer_tmp_')) return true;
    // 2. Chromium File System Access API swap files (including sync-conflict numbered copies)
    if (entry.kind === 'file' && /\.crswap(\s+\d+|\s*\(\d+\))?$/i.test(name)) return true;
    // 3. Duplicate numbered metadata files left by iCloud / sync conflicts
    if (entry.kind === 'file' && name !== META_FILE_NAME && name !== '.baseplayer_meta.json' && /^(\.)?baseplayer_meta(\s+\d+|\s*\(\d+\))?\.json$/i.test(name)) {
        return true;
    }
    return false;
}

// Persistence state: 1.2s debounced IndexedDB cache + update-only serialized disk JSON writes
let metaSaveTimer = null;
let diskMetaSaveTimer = null;
let isSavingMeta = false;
let hasPendingMetaSave = false;
let isWritingFolderMeta = false;
let hasPendingFolderMetaWrite = false;
let folderMetaDiskDirty = false;
let lastSavedFolderMetaHash = '';
const dirtyMetaPaths = new Set();
const deletedMetaPaths = new Set();

function scheduleDiskMetaSave(delayMs = 15000) {
    folderMetaDiskDirty = true;
    if (diskMetaSaveTimer) clearTimeout(diskMetaSaveTimer);
    diskMetaSaveTimer = setTimeout(() => {
        diskMetaSaveTimer = null;
        if (folderMetaDiskDirty) {
            saveFolderMetaFile();
        }
    }, delayMs);
}

function queueMetaSave(path, options = {}) {
    const { syncDisk = true, diskDelayMs = 0 } = options;
    if (path) {
        dirtyMetaPaths.add(path);
        deletedMetaPaths.delete(path);
    }
    if (syncDisk) {
        folderMetaDiskDirty = true;
        if (diskDelayMs > 0) {
            scheduleDiskMetaSave(diskDelayMs);
        }
    }
    if (metaSaveTimer) clearTimeout(metaSaveTimer);
    metaSaveTimer = setTimeout(saveLocalIndexedDBCache, 1200);
}

function queueMetaDelete(pathOrPaths, options = {}) {
    const { syncDisk = true } = options;
    const list = Array.isArray(pathOrPaths) ? pathOrPaths : [pathOrPaths];
    for (const p of list) {
        if (!p) continue;
        dirtyMetaPaths.delete(p);
        deletedMetaPaths.add(p);
    }
    if (syncDisk) {
        folderMetaDiskDirty = true;
    }
    if (metaSaveTimer) clearTimeout(metaSaveTimer);
    metaSaveTimer = setTimeout(saveLocalIndexedDBCache, 1200);
}

async function saveFolderMetaFile(force = false) {
    if (!State.dirHandle) return;
    if (diskMetaSaveTimer) {
        clearTimeout(diskMetaSaveTimer);
        diskMetaSaveTimer = null;
    }
    if (isWritingFolderMeta) {
        hasPendingFolderMetaWrite = true;
        return;
    }

    const nextHash = computeFolderMetaHash(State.meta);
    if (!force && nextHash === lastSavedFolderMetaHash) {
        folderMetaDiskDirty = false;
        return;
    }

    isWritingFolderMeta = true;
    suppressExternalDiskSync(2000);
    try {
        const perm = await State.dirHandle.queryPermission({ mode: 'readwrite' });
        if (perm !== 'granted') return;

        const metaHandle = await State.dirHandle.getFileHandle(META_FILE_NAME, { create: true });
        const writable = await metaHandle.createWritable();

        // Stream in chunked batches so large libraries never hit JS max string length
        const keys = Object.keys(State.meta).sort();
        const CHUNK_SIZE = 100;
        let parts = ['{'];
        let wroteEntry = false;
        for (const k of keys) {
            const clean = sanitizeMetaEntryForPersistence(State.meta[k], { allowDataArt: false });
            if (!clean) continue;
            parts.push(`${wroteEntry ? ',' : ''}${JSON.stringify(k)}:${JSON.stringify(clean)}`);
            wroteEntry = true;
            if (parts.length >= CHUNK_SIZE) {
                await writable.write(parts.join(''));
                parts = [];
            }
        }
        parts.push('}');
        await writable.write(parts.join(''));
        await writable.close();

        lastSavedFolderMetaHash = nextHash;
        folderMetaDiskDirty = false;

        try {
            const writtenFile = await metaHandle.getFile();
            localStorage.setItem(`baseplayer_disk_meta_mtime_${State.dirHandle.name}`, String(writtenFile.lastModified || Date.now()));
        } catch (err) {}
    } catch (e) {
        console.warn('Could not write metadata file to disk:', e);
    } finally {
        isWritingFolderMeta = false;
        suppressExternalDiskSync(1500);
        if (hasPendingFolderMetaWrite) {
            hasPendingFolderMetaWrite = false;
            await saveFolderMetaFile();
        }
    }
}

async function flushDiskMetaSaves(force = false) {
    if (diskMetaSaveTimer) {
        clearTimeout(diskMetaSaveTimer);
        diskMetaSaveTimer = null;
    }
    if (force || folderMetaDiskDirty) {
        await saveFolderMetaFile(force);
    }
}

async function saveMetaFile() {
    await saveLocalIndexedDBCache();
    if (folderMetaDiskDirty) {
        await saveFolderMetaFile();
    }
}

async function flushMetaSaves(options = {}) {
    const { disk = false, forceDisk = false } = options;
    if (metaSaveTimer) {
        clearTimeout(metaSaveTimer);
        metaSaveTimer = null;
    }
    await saveLocalIndexedDBCache();
    if (disk || forceDisk) {
        await flushDiskMetaSaves(forceDisk);
    }
}

// Fast IndexedDB cache reader: returns map of relPath -> clean metadata entry
async function loadLocalMetaCache(dirName) {
    try {
        const db = await getDB();
        return new Promise((resolve) => {
            const tx = db.transaction(DB_STORE_META, 'readonly');
            const store = tx.objectStore(DB_STORE_META);
            const req = store.openCursor();
            const prefix = `${dirName}::`;
            const entries = {};
            let loadedCount = 0;
            req.onsuccess = (e) => {
                const cursor = e.target.result;
                if (cursor) {
                    if (typeof cursor.key === 'string' && cursor.key.startsWith(prefix)) {
                        const relPath = cursor.key.slice(prefix.length);
                        const entry = sanitizeMetaEntryForPersistence(cursor.value);
                        if (entry) {
                            entries[relPath] = entry;
                            loadedCount++;
                        }
                    }
                    cursor.continue();
                } else {
                    if (loadedCount > 0) {
                        console.log(`[BasePlayer] Restored ${loadedCount} entries from browser cache for "${dirName}"`);
                    }
                    resolve(entries);
                }
            };
            req.onerror = () => resolve({});
        });
    } catch (e) {
        console.warn('Could not read cache from IndexedDB:', e);
        return {};
    }
}

async function saveLocalIndexedDBCache(forceFull = false) {
    if (!State.dirHandle) return;
    if (metaSaveTimer) {
        clearTimeout(metaSaveTimer);
        metaSaveTimer = null;
    }

    if (isSavingMeta) {
        hasPendingMetaSave = true;
        return;
    }

    isSavingMeta = true;
    const pathsToWrite = forceFull || dirtyMetaPaths.size === 0
        ? Object.keys(State.meta)
        : Array.from(dirtyMetaPaths);
    const pathsToDelete = Array.from(deletedMetaPaths);
    dirtyMetaPaths.clear();
    deletedMetaPaths.clear();

    try {
        const db = await getDB();
        await new Promise((resolve, reject) => {
            const tx = db.transaction(DB_STORE_META, 'readwrite');
            const store = tx.objectStore(DB_STORE_META);
            const dirName = State.dirHandle.name;

            for (const delPath of pathsToDelete) {
                store.delete(`${dirName}::${delPath}`);
            }

            for (const p of pathsToWrite) {
                const m = State.meta[p];
                if (!m) continue;
                const cleanItem = { ...m };
                if (cleanItem.artworkUrl && cleanItem.artworkUrl.startsWith('blob:')) {
                    delete cleanItem.artworkUrl;
                }
                store.put(cleanItem, `${dirName}::${p}`);
            }

            tx.oncomplete = () => resolve();
            tx.onerror = () => reject(tx.error);
        });
    } catch (e) {
        console.warn('Failed to sync browser metadata cache:', e);
    } finally {
        isSavingMeta = false;
        if (hasPendingMetaSave) {
            hasPendingMetaSave = false;
            queueMetaSave();
        }
    }
}

// ==========================================
// Audio Format & Decoder Utilities (ALAC, M4A, M4V, etc.)
// ==========================================

// Fallback software decoder for ALAC / lossless M4A files
async function decodeAudioFallback(file, path) {
    if (State.decodedCache.has(path)) {
        const cached = State.decodedCache.get(path);
        if (cached && typeof cached === 'object' && cached.decodedResult) {
            return cached;
        }
        if (typeof cached === 'string') {
            return { url: cached };
        }
    }

    if (!State.audioContext) {
        State.audioContext = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (State.audioContext.state === 'suspended') {
        try { await State.audioContext.resume(); } catch (e) {}
    }
    
    const arrayBuffer = await file.arrayBuffer();
    let decodedResult = null;
    
    // 1. Try native Web Audio API decodeAudioData
    try {
        decodedResult = await State.audioContext.decodeAudioData(arrayBuffer.slice(0));
    } catch (eNative) {
        // Native decodeAudioData failed, attempt pre-loaded decoder
    }
    
    // 2. If native failed, use window.audioDecode pre-loaded with the window
    if (!decodedResult) {
        try {
            const decoder = window.audioDecode || (await import('https://esm.sh/audio-decode')).default;
            if (decoder) {
                decodedResult = await decoder(arrayBuffer);
            }
        } catch (eLib) {
            console.error('Pre-loaded decoder failed for ALAC/M4A:', eLib);
        }
    }
    
    if (!decodedResult) {
        throw new Error('Codec not supported by browser or decoder.');
    }
    
    const wavBlob = audioBufferToWav(decodedResult);
    const url = URL.createObjectURL(wavBlob);
    const cacheEntry = { url, decodedResult };
    State.decodedCache.set(path, cacheEntry);
    return cacheEntry;
}

// Convert AudioBuffer OR { channelData, sampleRate } to standard WAV Blob
function audioBufferToWav(buffer) {
    let channels = [];
    let sampleRate = 44100;
    
    if (buffer.getChannelData) {
        // Standard Web Audio API AudioBuffer
        sampleRate = buffer.sampleRate;
        for (let i = 0; i < buffer.numberOfChannels; i++) {
            channels.push(buffer.getChannelData(i));
        }
    } else if (buffer.channelData) {
        // Decoded object from audio-decode: { channelData: [Float32Array...], sampleRate }
        sampleRate = buffer.sampleRate || 44100;
        channels = buffer.channelData;
    }
    
    const numChannels = channels.length || 1;
    const bitDepth = 16;
    
    let interleaved;
    if (numChannels === 2) {
        const left = channels[0];
        const right = channels[1];
        interleaved = new Float32Array(left.length + right.length);
        for (let src = 0, dst = 0; src < left.length; src++) {
            interleaved[dst++] = left[src];
            interleaved[dst++] = right[src];
        }
    } else {
        interleaved = channels[0] || new Float32Array(0);
    }
    
    const bytesPerSample = bitDepth / 8;
    const blockAlign = numChannels * bytesPerSample;
    const dataSize = interleaved.length * bytesPerSample;
    const headerSize = 44;
    const totalSize = headerSize + dataSize;
    
    const arrayBuffer = new ArrayBuffer(totalSize);
    const view = new DataView(arrayBuffer);
    
    function writeString(view, offset, string) {
        for (let i = 0; i < string.length; i++) {
            view.setUint8(offset + i, string.charCodeAt(i));
        }
    }
    
    writeString(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeString(view, 8, 'WAVE');
    writeString(view, 12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * blockAlign, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bitDepth, true);
    writeString(view, 36, 'data');
    view.setUint32(40, dataSize, true);
    
    // Lightning-fast typed array conversion (under 10ms for full track)
    const pcmView = new Int16Array(arrayBuffer, 44, interleaved.length);
    for (let i = 0; i < interleaved.length; i++) {
        const s = interleaved[i];
        pcmView[i] = s < -1 ? -32768 : s > 1 ? 32767 : (s * 32767) | 0;
    }
    
    return new Blob([view], { type: 'audio/wav' });
}

function initInsetScrollbars() {
    const targets = new Set([
        ...document.querySelectorAll('.scrollable')
    ].filter(Boolean));

    targets.forEach((el) => {
        const track = document.createElement('div');
        track.className = 'inset-scrollbar-track';
        if (el.closest('.modal-backdrop')) {
            track.classList.add('inset-scrollbar-modal');
        }
        const thumb = document.createElement('div');
        thumb.className = 'inset-scrollbar-thumb';
        track.appendChild(thumb);
        document.body.appendChild(track);

        let hideTimer = null;
        let isDragging = false;
        let isHovering = false;
        let dragStartY = 0;
        let dragStartScrollTop = 0;
        let lastTrackHeight = 0;
        let lastThumbHeight = 0;

        const update = () => {
            const rect = el.getBoundingClientRect();
            const maxScroll = el.scrollHeight - el.clientHeight;
            if (rect.width <= 0 || rect.height <= 0 || maxScroll <= 1) {
                track.classList.remove('visible');
                return false;
            }
            const pad = 4;
            const trackHeight = Math.max(0, rect.height - pad * 2);
            const thumbHeight = Math.max(28, Math.round(trackHeight * (el.clientHeight / el.scrollHeight)));
            const usableTrack = Math.max(1, trackHeight - thumbHeight);
            const ratio = Math.min(1, Math.max(0, el.scrollTop / maxScroll));
            const thumbTop = Math.round(usableTrack * ratio);

            lastTrackHeight = trackHeight;
            lastThumbHeight = thumbHeight;

            track.style.left = `${Math.round(rect.right - 9)}px`;
            track.style.top = `${Math.round(rect.top + pad)}px`;
            track.style.height = `${Math.round(trackHeight)}px`;
            thumb.style.height = `${thumbHeight}px`;
            thumb.style.transform = `translateY(${thumbTop}px)`;
            return true;
        };

        const scheduleHide = () => {
            if (hideTimer) clearTimeout(hideTimer);
            if (!isDragging && !isHovering) {
                hideTimer = setTimeout(() => {
                    track.classList.remove('visible');
                }, 750);
            }
        };

        const showOnScroll = () => {
            if (hideTimer) clearTimeout(hideTimer);
            if (update()) {
                track.classList.add('visible');
                scheduleHide();
            }
        };

        el.addEventListener('scroll', showOnScroll, { passive: true });
        let resizeRaf = null;
        window.addEventListener('resize', () => {
            if (!track.classList.contains('visible') || resizeRaf !== null) return;
            resizeRaf = requestAnimationFrame(() => {
                resizeRaf = null;
                if (track.classList.contains('visible')) update();
            });
        }, { passive: true });

        thumb.addEventListener('mouseenter', () => {
            isHovering = true;
            if (hideTimer) clearTimeout(hideTimer);
        });
        thumb.addEventListener('mouseleave', () => {
            isHovering = false;
            scheduleHide();
        });
        thumb.addEventListener('mousedown', (e) => {
            e.preventDefault();
            e.stopPropagation();
            if (!update()) return;
            isDragging = true;
            dragStartY = e.clientY;
            dragStartScrollTop = el.scrollTop;
            track.classList.add('visible', 'dragging');
            if (hideTimer) clearTimeout(hideTimer);

            const onMouseMove = (moveEvt) => {
                const maxScroll = el.scrollHeight - el.clientHeight;
                const usableTrack = Math.max(1, lastTrackHeight - lastThumbHeight);
                const dy = moveEvt.clientY - dragStartY;
                el.scrollTop = dragStartScrollTop + (dy / usableTrack) * maxScroll;
            };
            const onMouseUp = () => {
                isDragging = false;
                track.classList.remove('dragging');
                window.removeEventListener('mousemove', onMouseMove);
                window.removeEventListener('mouseup', onMouseUp);
                scheduleHide();
            };
            window.addEventListener('mousemove', onMouseMove);
            window.addEventListener('mouseup', onMouseUp);
        });
    });
}

function initOverlayHeaderOffsets() {
    const mappings = [
        ['#explorer-pane > .app-brand-header', '#explorer-pane', '#tree-container', '--explorer-header-h'],
        ['#tracks-pane > .pane-header', '#tracks-pane', '#tracks-container', '--tracks-header-h'],
        ['#queue-np-showcase', '#queue-drawer', '.queue-content', '--queue-header-h']
    ];

    const targets = mappings
        .map(([headerSel, hostSel, scrollerSel, cssVar]) => ({
            header: document.querySelector(headerSel),
            host: document.querySelector(hostSel),
            scroller: document.querySelector(scrollerSel),
            cssVar
        }))
        .filter(item => item.header && item.host);

    const syncScrollBorder = ({ header, scroller }) => {
        if (!scroller) return;
        header.classList.toggle('has-scrolled-under', scroller.scrollTop > 2);
    };

    const syncAll = () => {
        targets.forEach((item) => {
            const h = Math.ceil(item.header.getBoundingClientRect().height);
            item.host.style.setProperty(item.cssVar, `${h}px`);
            syncScrollBorder(item);
        });
    };

    syncAll();

    targets.forEach((item) => {
        if (item.scroller) {
            item.scroller.addEventListener('scroll', () => syncScrollBorder(item), { passive: true });
        }
    });

    if (typeof ResizeObserver === 'function') {
        const ro = new ResizeObserver((entries) => {
            for (const entry of entries) {
                const match = targets.find(t => t.header === entry.target);
                if (match) {
                    const h = Math.ceil(match.header.getBoundingClientRect().height);
                    match.host.style.setProperty(match.cssVar, `${h}px`);
                }
            }
        });
        targets.forEach(({ header }) => ro.observe(header));
    }

    window.addEventListener('resize', syncAll, { passive: true });
}

// ==========================================
// Initialization
// ==========================================
document.addEventListener('DOMContentLoaded', async () => {
    DOM.btnOpen.addEventListener('click', (e) => {
        e.stopPropagation();
        toggleOpenFolderDropdown();
    });
    if (DOM.menuOpenNewFolder) {
        DOM.menuOpenNewFolder.addEventListener('click', () => {
            closeOpenFolderDropdown();
            handleOpenFolder();
        });
    }
    if (DOM.menuUnloadFolder) {
        DOM.menuUnloadFolder.addEventListener('click', async () => {
            closeOpenFolderDropdown();
            await unloadLibraryFolder();
        });
    }
    if (DOM.btnTracksOpenLibrary) {
        DOM.btnTracksOpenLibrary.addEventListener('click', handleOpenFolder);
    }
    updateFolderDropdownState();
    initInsetScrollbars();
    initOverlayHeaderOffsets();

    const applySidebarCoversVisibility = (show) => {
        if (DOM.explorerPane) {
            DOM.explorerPane.classList.toggle('hide-sidebar-covers', !show);
        }
        if (DOM.btnToggleSidebarCovers) {
            DOM.btnToggleSidebarCovers.classList.toggle('active', show);
            DOM.btnToggleSidebarCovers.setAttribute('aria-pressed', show ? 'true' : 'false');
            DOM.btnToggleSidebarCovers.title = show ? 'Hide sidebar covers' : 'Show sidebar covers';
        }
    };
    const savedShowCovers = localStorage.getItem('baseplayer_show_sidebar_covers');
    applySidebarCoversVisibility(savedShowCovers !== 'false');
    if (DOM.btnToggleSidebarCovers) {
        DOM.btnToggleSidebarCovers.addEventListener('click', () => {
            const currentlyHidden = DOM.explorerPane && DOM.explorerPane.classList.contains('hide-sidebar-covers');
            const nextShow = !!currentlyHidden;
            applySidebarCoversVisibility(nextShow);
            localStorage.setItem('baseplayer_show_sidebar_covers', nextShow ? 'true' : 'false');
        });
    }

    const getFullscreenElement = () => document.fullscreenElement || document.webkitFullscreenElement || null;
    const isFullscreenSupported = () => Boolean(
        document.fullscreenEnabled ||
        document.webkitFullscreenEnabled ||
        document.documentElement.requestFullscreen ||
        document.documentElement.webkitRequestFullscreen
    );
    const syncFullscreenButton = () => {
        if (!DOM.btnFullscreen) return;
        const isFs = Boolean(getFullscreenElement());
        DOM.btnFullscreen.classList.toggle('active', isFs);
        DOM.btnFullscreen.setAttribute('aria-pressed', isFs ? 'true' : 'false');
        DOM.btnFullscreen.title = isFs ? 'Exit fullscreen' : 'Enter fullscreen';
        const icon = DOM.btnFullscreen.querySelector('i');
        if (icon) {
            icon.className = isFs ? 'fa-solid fa-compress' : 'fa-solid fa-expand';
        }
    };
    if (DOM.btnFullscreen) {
        if (!isFullscreenSupported()) {
            DOM.btnFullscreen.classList.add('hidden');
        } else {
            syncFullscreenButton();
            DOM.btnFullscreen.addEventListener('click', async () => {
                try {
                    if (getFullscreenElement()) {
                        if (document.exitFullscreen) {
                            await document.exitFullscreen();
                        } else if (document.webkitExitFullscreen) {
                            document.webkitExitFullscreen();
                        }
                    } else {
                        const target = document.documentElement;
                        if (target.requestFullscreen) {
                            await target.requestFullscreen({ navigationUI: 'hide' });
                        } else if (target.webkitRequestFullscreen) {
                            target.webkitRequestFullscreen();
                        }
                    }
                } catch (err) {
                    console.warn('Could not toggle fullscreen:', err);
                    showNotification('Could not toggle fullscreen mode.', true);
                }
            });
            document.addEventListener('fullscreenchange', syncFullscreenButton);
            document.addEventListener('webkitfullscreenchange', syncFullscreenButton);
        }
    }
    
    // Player Events
    DOM.btnPlayPause.addEventListener('click', togglePlay);
    DOM.btnPrev.addEventListener('click', playPrev);
    DOM.btnNext.addEventListener('click', playNext);
    if (DOM.btnJumpToAlbum) {
        DOM.btnJumpToAlbum.addEventListener('click', (e) => {
            e.stopPropagation();
            jumpToPlayingTrackAlbum();
        });
    }
    if (DOM.btnQueueJumpToAlbum) {
        DOM.btnQueueJumpToAlbum.addEventListener('click', (e) => {
            e.stopPropagation();
            jumpToPlayingTrackAlbum();
        });
    }
    DOM.audio.addEventListener('timeupdate', updateProgress);
    DOM.audio.addEventListener('loadedmetadata', handleAudioLoadedMetadata);
    DOM.audio.addEventListener('ended', handleTrackEnded);
    DOM.audio.addEventListener('error', handleAudioError);
    DOM.seekSlider.addEventListener('input', seekAudio);
    DOM.volumeSlider.addEventListener('input', (e) => { DOM.audio.volume = e.target.value; });
    const handleNpArtError = (failedSrc) => {
        if (!isPlaceholderArtworkSrc(failedSrc)) {
            brokenArtworkUrls.add(failedSrc);
        }
        const currentPath = State.queueIndex !== -1 ? State.queue[State.queueIndex] : null;
        if (currentPath) {
            if (State.meta[currentPath] && State.meta[currentPath].artworkUrl && (State.meta[currentPath].artworkUrl === failedSrc || State.meta[currentPath].artworkUrl.startsWith('blob:'))) {
                delete State.meta[currentPath].artworkUrl;
            }
            const dirPath = currentPath.includes('/') ? currentPath.substring(0, currentPath.lastIndexOf('/')) : '';
            const folderNode = findNodeByPath(State.tree, dirPath);
            if (folderNode) {
                if (folderNode.artUrl === failedSrc) {
                    folderNode.artUrl = null;
                }
                for (const f of (folderNode.files || [])) {
                    if (State.meta[f] && State.meta[f].artworkUrl === failedSrc) {
                        delete State.meta[f].artworkUrl;
                    }
                }
            }
            const recoveredArt = getArtworkForTrack(currentPath);
            if (isValidArtworkUrl(recoveredArt) && recoveredArt !== failedSrc) {
                DOM.npArt.src = recoveredArt;
                syncNowPlayingDisplays();
                return;
            }
        }
        DOM.npArt.src = NO_ART_SVG;
        syncNowPlayingDisplays();
    };
    if (DOM.npArt) {
        DOM.npArt.addEventListener('error', () => {
            if (isPlaceholderArtworkSrc(DOM.npArt.src)) return;
            handleNpArtError(DOM.npArt.src);
        });
    }
    if (DOM.queueNpArt) {
        DOM.queueNpArt.addEventListener('error', () => {
            if (isPlaceholderArtworkSrc(DOM.queueNpArt.src)) return;
            handleNpArtError(DOM.queueNpArt.src);
        });
    }
    
    DOM.btnPlayAll.addEventListener('click', () => {
        if (State.currentTracks.length > 0) {
            playTrackQueue(State.currentTracks, 0);
        }
    });
    if (DOM.btnShuffleAll) {
        DOM.btnShuffleAll.addEventListener('click', shuffleCurrentTracks);
    }
    if (DOM.btnShuffleAlbums) {
        DOM.btnShuffleAlbums.addEventListener('click', shuffleCurrentAlbums);
    }

    // Queue Drawer Events
    if (DOM.btnShuffleQueue) DOM.btnShuffleQueue.addEventListener('click', shuffleQueue);
    if (DOM.btnClearQueue) DOM.btnClearQueue.addEventListener('click', clearQueue);
    if (DOM.btnQueueMetaInfo && DOM.queueNpMetaPanel) {
        DOM.btnQueueMetaInfo.addEventListener('click', () => {
            const expanded = DOM.queueNpMetaPanel.classList.toggle('expanded');
            DOM.btnQueueMetaInfo.classList.toggle('active', expanded);
            DOM.btnQueueMetaInfo.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        });
    }
    renderQueue();

    if (typeof ResizeObserver !== 'undefined' && DOM.waveformCanvas && DOM.waveformCanvas.parentElement) {
        const waveformResizeObserver = new ResizeObserver(() => {
            if (State.queueIndex >= 0 && State.queue[State.queueIndex]) {
                const peaks = (State.meta[State.queue[State.queueIndex]] || {}).waveform;
                if (peaks) drawWaveform(peaks);
            }
        });
        waveformResizeObserver.observe(DOM.waveformCanvas.parentElement);
    }

    // Global Context Menu & Expanded Queue Album Dismissal
    document.addEventListener('click', (e) => {
        if (!DOM.contextMenu.contains(e.target)) {
            hideContextMenu();
        }
        if (DOM.openFolderDropdown && !e.target.closest('.brand-folder-menu-wrap')) {
            closeOpenFolderDropdown();
        }
        if (expandedQueueAlbumKeys.size > 0 && !e.target.closest('.queue-album-group')) {
            collapseAllQueueAlbumGroups(null);
        }
    });
    window.addEventListener('keydown', (e) => {
        const activeEl = document.activeElement;
        const activeTag = activeEl ? activeEl.tagName : '';
        const isTyping = activeTag === 'INPUT' || activeTag === 'TEXTAREA' || activeTag === 'SELECT' || (activeEl && activeEl.isContentEditable);

        if ((e.metaKey || e.ctrlKey) && !e.altKey && !isTyping) {
            const keyLower = (e.key || '').toLowerCase();
            if (keyLower === 'z' && !e.shiftKey) {
                e.preventDefault();
                performUndo();
                return;
            }
            if ((keyLower === 'z' && e.shiftKey) || (keyLower === 'y' && !e.shiftKey)) {
                e.preventDefault();
                performRedo();
                return;
            }
        }

        if (e.key === 'Escape') {
            hideContextMenu();
            closeOpenFolderDropdown();
            collapseAllQueueAlbumGroups(null);
            if (DOM.aboutModal && !DOM.aboutModal.classList.contains('hidden')) {
                DOM.aboutModal.classList.add('hidden');
            }
            if (DOM.editMetaModal && !DOM.editMetaModal.classList.contains('hidden')) {
                closeEditMetaModal();
            }
        } else if (e.key === 'F2') {
            if (isTyping) return;
            if (State.currentFolderPath && State.currentFolderPath !== '__all__' && State.currentFolderPath !== '__direct__') {
                const node = findNodeByPath(State.tree, State.currentFolderPath);
                const row = findTreeRowElement(State.currentFolderPath);
                if (node && row) {
                    e.preventDefault();
                    startInlineFolderRename(row, node);
                }
            }
        }
    });

    // Context Menu Action Delegation
    DOM.contextMenu.addEventListener('click', handleContextMenuAction);

    // Parent Folder Image Upload
    if (DOM.folderImageInput) {
        DOM.folderImageInput.addEventListener('change', async (e) => {
            const file = e.target.files && e.target.files[0];
            const targetNode = pendingFolderImageTarget;
            pendingFolderImageTarget = null;
            DOM.folderImageInput.value = '';
            if (file && targetNode) {
                await uploadParentFolderImage(targetNode, file);
            }
        });
    }

    // About / How to Use Modal
    if (DOM.aboutModalVersion) {
        DOM.aboutModalVersion.textContent = APP_VERSION;
    }
    if (DOM.btnAboutModal && DOM.aboutModal) {
        DOM.btnAboutModal.addEventListener('click', () => {
            DOM.aboutModal.classList.remove('hidden');
        });
        if (DOM.btnCloseAbout) {
            DOM.btnCloseAbout.addEventListener('click', () => {
                DOM.aboutModal.classList.add('hidden');
            });
        }
        DOM.aboutModal.addEventListener('click', (e) => {
            if (e.target === DOM.aboutModal) {
                DOM.aboutModal.classList.add('hidden');
            }
        });
    }

    // Edit Metadata Modal
    if (DOM.editMetaModal) {
        if (DOM.btnCloseEditMeta) {
            DOM.btnCloseEditMeta.addEventListener('click', closeEditMetaModal);
        }
        if (DOM.btnCancelEditMeta) {
            DOM.btnCancelEditMeta.addEventListener('click', closeEditMetaModal);
        }
        DOM.editMetaModal.addEventListener('click', (e) => {
            if (e.target === DOM.editMetaModal) {
                closeEditMetaModal();
            }
        });
        if (DOM.editMetaForm) {
            DOM.editMetaForm.addEventListener('submit', saveEditMetaModal);
        }
    }

    // Sidebar Root Drop Target
    initTreeContainerDrop();

    // Warn before closing tab if background file system syncs are still running;
    // flush any quiet-pending metadata updates cleanly when leaving or hiding tab.
    window.addEventListener('beforeunload', (e) => {
        if (pendingDiskOps > 0) {
            e.preventDefault();
            e.returnValue = '';
        }
        if (folderMetaDiskDirty) {
            flushDiskMetaSaves();
        }
    });
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && folderMetaDiskDirty) {
            flushDiskMetaSaves();
        } else if (!document.hidden && State.dirHandle) {
            scheduleDiskLibrarySync({ delayMs: 250, checkImageMtimes: true });
        }
    });
    window.addEventListener('focus', () => {
        if (State.dirHandle) {
            scheduleDiskLibrarySync({ delayMs: 250, checkImageMtimes: true });
        }
    });
    window.addEventListener('pagehide', () => {
        if (folderMetaDiskDirty) {
            flushDiskMetaSaves();
        }
    });

    // Dynamic theme change listener to redraw waveform matching system mode
    if (window.matchMedia) {
        window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
            if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
                const path = State.queue[State.queueIndex];
                const meta = State.meta[path];
                if (meta && meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
                    drawWaveform(meta.waveform);
                }
            }
        });
    }

    // Window resize listener: hide floating scrollbars across breakpoint & recompute waveform canvas dimensions
    let resizeFrameId = null;
    let wasNarrowDeck = window.innerWidth < NARROW_DECK_BREAKPOINT;
    window.addEventListener('resize', () => {
        const isNarrowDeck = window.innerWidth < NARROW_DECK_BREAKPOINT;
        if (isNarrowDeck !== wasNarrowDeck) {
            wasNarrowDeck = isNarrowDeck;
            document.querySelectorAll('.inset-scrollbar-track.visible').forEach(el => el.classList.remove('visible'));
        }
        if (resizeFrameId !== null) return;
        resizeFrameId = requestAnimationFrame(() => {
            resizeFrameId = null;
            if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
                const path = State.queue[State.queueIndex];
                const meta = State.meta[path];
                if (meta && meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
                    drawWaveform(meta.waveform);
                }
            }
        });
    });

    // Narrow-viewport (< 1000px) vertically stacked sliding deck navigation
    initNarrowDeckNavigation();

    // Ensure playback continuity when device is locked or app loses focus
    document.addEventListener('visibilitychange', () => {
        if (document.hidden && !DOM.audio.paused) {
            if ('mediaSession' in navigator) {
                navigator.mediaSession.playbackState = 'playing';
            }
        }
    });

    // Auto-reopen last folder if available, then sync empty library hero visibility cleanly without a 1-frame flash
    await checkLastOpenedFolder();
    syncEmptyLibraryState();
    updateFolderDropdownState();

    if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
        navigator.serviceWorker.register('./sw.js').catch((err) => {
            console.warn('[AliPlayer] Service worker registration failed:', err);
        });
    }
});

const NARROW_DECK_BREAKPOINT = 1000;
const DECK_VIEWS = ['library', 'tracks', 'queue'];

function setActiveDeckView(view) {
    if (!DECK_VIEWS.includes(view)) return;
    State.activeDeckView = view;
    if (!DOM.appContainer) return;

    DOM.appContainer.classList.remove('deck-active-library', 'deck-active-tracks', 'deck-active-queue');
    DOM.appContainer.classList.add(`deck-active-${view}`);
    document.querySelectorAll('.inset-scrollbar-track.visible').forEach(el => el.classList.remove('visible'));

    if (DOM.responsiveNav) {
        DOM.responsiveNav.querySelectorAll('.responsive-nav-btn[data-deck-view]').forEach(btn => {
            const isActive = btn.dataset.deckView === view;
            btn.classList.toggle('active', isActive);
            if (isActive) {
                btn.setAttribute('aria-current', 'page');
            } else {
                btn.removeAttribute('aria-current');
            }
        });
    }

    if (view === 'queue' && State.queueIndex !== -1 && State.queue[State.queueIndex]) {
        const path = State.queue[State.queueIndex];
        const meta = State.meta[path];
        if (meta && meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
            requestAnimationFrame(() => drawWaveform(meta.waveform));
        }
    }
}

function initNarrowDeckNavigation() {
    setActiveDeckView('tracks');

    if (DOM.responsiveNav) {
        DOM.responsiveNav.addEventListener('click', (e) => {
            const btn = e.target.closest('.responsive-nav-btn[data-deck-view]');
            if (btn && btn.dataset.deckView) {
                setActiveDeckView(btn.dataset.deckView);
            }
        });
    }

    const panes = [
        ['library', DOM.explorerPane],
        ['tracks', DOM.tracksPane],
        ['queue', DOM.queueDrawer]
    ];

    panes.forEach(([view, paneEl]) => {
        if (!paneEl) return;
        let suppressActivation = false;
        let suppressClickUntil = 0;

        paneEl.addEventListener('pointerdown', (e) => {
            if (window.innerWidth >= NARROW_DECK_BREAKPOINT) return;
            if (State.activeDeckView === view) {
                suppressActivation = false;
                suppressClickUntil = 0;
                return;
            }
            e.preventDefault();
            e.stopPropagation();
            suppressActivation = true;
            suppressClickUntil = Date.now() + 600;
            setActiveDeckView(view);
        }, { capture: true });

        ['mousedown', 'pointerup', 'mouseup', 'click', 'dblclick', 'contextmenu'].forEach((evtName) => {
            paneEl.addEventListener(evtName, (e) => {
                if ((window.innerWidth < NARROW_DECK_BREAKPOINT && State.activeDeckView !== view) || (suppressActivation && Date.now() < suppressClickUntil)) {
                    e.preventDefault();
                    e.stopPropagation();
                    if (e.type === 'click') {
                        suppressActivation = false;
                        suppressClickUntil = 0;
                    }
                }
            }, { capture: true });
        });

        paneEl.addEventListener('dragover', () => {
            if (window.innerWidth >= NARROW_DECK_BREAKPOINT) return;
            if (State.activeDeckView !== view) {
                setActiveDeckView(view);
            }
        });
    });

    if (DOM.appContainer) {
        let touchStartX = 0;
        let touchStartY = 0;
        let touchStartTime = 0;
        let touchIgnored = false;

        DOM.appContainer.addEventListener('touchstart', (e) => {
            if (window.innerWidth >= NARROW_DECK_BREAKPOINT || !e.touches || e.touches.length !== 1) {
                touchIgnored = true;
                return;
            }
            const target = e.target;
            if (target && target.closest('input[type="range"], #waveform-container')) {
                touchIgnored = true;
                return;
            }
            touchIgnored = false;
            touchStartX = e.touches[0].clientX;
            touchStartY = e.touches[0].clientY;
            touchStartTime = Date.now();
        }, { passive: true });

        DOM.appContainer.addEventListener('touchend', (e) => {
            if (touchIgnored || window.innerWidth >= NARROW_DECK_BREAKPOINT) return;
            if (!e.changedTouches || e.changedTouches.length !== 1) return;
            const dt = Date.now() - touchStartTime;
            if (dt > 500) return;

            const dx = e.changedTouches[0].clientX - touchStartX;
            const dy = e.changedTouches[0].clientY - touchStartY;
            if (Math.abs(dx) < 48 || Math.abs(dx) <= Math.abs(dy) * 1.4) return;

            const curIdx = DECK_VIEWS.indexOf(State.activeDeckView);
            if (curIdx === -1) return;
            const nextIdx = dx < 0
                ? Math.min(DECK_VIEWS.length - 1, curIdx + 1)
                : Math.max(0, curIdx - 1);
            if (nextIdx !== curIdx) {
                setActiveDeckView(DECK_VIEWS[nextIdx]);
            }
        }, { passive: true });
    }
}

let pendingGestureResumeCleanup = null;

let librarySessionId = 0;

function updateFolderDropdownState() {
    if (DOM.menuUnloadFolder) {
        DOM.menuUnloadFolder.disabled = !State.dirHandle;
    }
    if (DOM.btnOpen) {
        DOM.btnOpen.title = State.dirHandle ? 'Library folder options' : 'Open Folder';
    }
}

function closeOpenFolderDropdown() {
    if (DOM.openFolderDropdown) {
        DOM.openFolderDropdown.classList.add('hidden');
    }
    if (DOM.btnOpen) {
        DOM.btnOpen.setAttribute('aria-expanded', 'false');
    }
}

function toggleOpenFolderDropdown() {
    if (!State.dirHandle || !DOM.openFolderDropdown) {
        closeOpenFolderDropdown();
        handleOpenFolder();
        return;
    }
    updateFolderDropdownState();
    const isHidden = DOM.openFolderDropdown.classList.toggle('hidden');
    if (DOM.btnOpen) {
        DOM.btnOpen.setAttribute('aria-expanded', isHidden ? 'false' : 'true');
    }
}

function syncEmptyLibraryState() {
    const hasLibrary = !!State.dirHandle;
    if (DOM.tracksIntroPane) {
        DOM.tracksIntroPane.classList.toggle('hidden', hasLibrary);
    } else if (DOM.btnTracksOpenLibrary) {
        DOM.btnTracksOpenLibrary.classList.toggle('hidden', hasLibrary);
    }
    if (DOM.tracksEmptyHint) {
        DOM.tracksEmptyHint.classList.toggle('hidden', !hasLibrary);
    }
}

function revokeTreeArtUrls(node) {
    if (!node) return;
    if (node.artUrl && typeof node.artUrl === 'string' && node.artUrl.startsWith('blob:')) {
        try { URL.revokeObjectURL(node.artUrl); } catch (e) {}
    }
    node.artUrl = null;
    for (const k in (node.children || {})) {
        revokeTreeArtUrls(node.children[k]);
    }
}

async function unloadLibraryFolder() {
    clearPendingGestureResume();
    stopDiskLibraryWatcher();
    librarySessionId++;
    waveformPrewarmToken++;
    if (waveformPrewarmTimer) {
        clearTimeout(waveformPrewarmTimer);
        waveformPrewarmTimer = null;
    }

    try {
        await flushMetaSaves({ disk: Boolean(State.dirHandle && folderMetaDiskDirty) });
    } catch (e) {}

    if (DOM.reopenCard) DOM.reopenCard.classList.add('hidden');
    revokeTreeArtUrls(State.tree);
    for (const cached of State.decodedCache.values()) {
        const cachedUrl = (cached && typeof cached === 'object') ? cached.url : cached;
        if (cachedUrl && typeof cachedUrl === 'string' && cachedUrl.startsWith('blob:')) {
            try { URL.revokeObjectURL(cachedUrl); } catch (e) {}
        }
    }
    State.decodedCache.clear();

    State.dirHandle = null;
    State.libraryPath = '';
    State.files.clear();
    State.tree = { name: '', path: '', children: {}, files: [], images: [], artUrl: null };
    State.meta = {};
    State.currentTracks = [];
    State.currentFolderPath = null;
    undoStack = [];
    redoStack = [];
    dirtyMetaPaths.clear();
    deletedMetaPaths.clear();
    folderMetaDiskDirty = false;
    lastSavedFolderMetaHash = '';
    if (diskMetaSaveTimer) {
        clearTimeout(diskMetaSaveTimer);
        diskMetaSaveTimer = null;
    }

    await clearSavedDirectoryHandle();

    if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = '';
    if (DOM.treeRoot) DOM.treeRoot.innerHTML = '';
    if (DOM.treeEmpty) DOM.treeEmpty.style.display = 'flex';
    if (DOM.currentFolderLabel) DOM.currentFolderLabel.textContent = '';
    if (DOM.btnPlayAll) DOM.btnPlayAll.disabled = true;
    if (DOM.btnShuffleAll) DOM.btnShuffleAll.disabled = true;
    if (DOM.btnShuffleAlbums) DOM.btnShuffleAlbums.disabled = true;

    updateTracksPaneHeader('');
    updateFolderDropdownState();
    await applyQueueSnapshot([], -1);
    renderTracks([]);
    showNotification('Library folder unloaded.');
}

function clearPendingGestureResume() {
    if (pendingGestureResumeCleanup) {
        pendingGestureResumeCleanup();
        pendingGestureResumeCleanup = null;
    }
}

async function openLibraryHandle(handle, statusText = 'Loading library...') {
    clearPendingGestureResume();
    if (DOM.reopenCard) DOM.reopenCard.classList.add('hidden');
    State.dirHandle = handle;
    State.libraryPath = handle.name;
    if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = handle.name;
    DOM.treeEmpty.style.display = 'none';
    DOM.treeRoot.innerHTML = `<div class="tree-item"><i class="fa-solid fa-spinner fa-spin"></i> ${escapeHtml(statusText)}</div>`;
    try {
        await loadLibrary(handle);
    } catch (err) {
        State.dirHandle = null;
        State.libraryPath = '';
        if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = '';
        DOM.treeRoot.innerHTML = '';
        DOM.treeEmpty.style.display = 'flex';
        updateFolderDropdownState();
        syncEmptyLibraryState();
        throw err;
    }
}

async function checkLastOpenedFolder() {
    const handle = await getSavedDirectoryHandle();
    const savedName = localStorage.getItem('baseplayer_last_dir_name') || (handle ? handle.name : '');
    if (!handle) return;

    const tryAutoGrantAndLoad = async () => {
        let status = await handle.queryPermission({ mode: 'readwrite' });
        if (status !== 'granted') {
            status = await handle.queryPermission({ mode: 'read' });
        }
        if (status !== 'granted') {
            // Try requesting silently in case browser context grants without user gesture
            try {
                status = await handle.requestPermission({ mode: 'readwrite' });
                if (status !== 'granted') {
                    status = await handle.requestPermission({ mode: 'read' });
                }
            } catch (e) {
                // Expected when browser requires a user gesture to re-grant permission
            }
        }
        return status === 'granted';
    };

    try {
        if (await tryAutoGrantAndLoad()) {
            await openLibraryHandle(handle, 'Restoring previous library...');
            return;
        }
    } catch (e) {
        console.warn('Error querying handle permission', e);
    }

    if (savedName && DOM.reopenCard) {
        DOM.reopenFolderName.textContent = savedName;
        DOM.reopenCard.classList.remove('hidden');

        let resuming = false;
        const triggerReopen = async (e) => {
            if (resuming) return;
            if (e && e.target) {
                if (e.target.closest('#btn-open-folder') || e.target.closest('#open-folder-dropdown') || e.target.closest('#tracks-intro-pane') || e.target.closest('#btn-tracks-open-library') || e.target.closest('#btn-about-modal') || e.target.closest('#about-modal') || e.target.closest('#btn-fullscreen')) {
                    return;
                }
            }
            resuming = true;
            clearPendingGestureResume();
            try {
                let status = await handle.requestPermission({ mode: 'readwrite' });
                if (status !== 'granted') {
                    status = await handle.requestPermission({ mode: 'read' });
                }
                if (status === 'granted') {
                    await openLibraryHandle(handle, 'Resuming library...');
                } else {
                    resuming = false;
                    showNotification('Permission not granted to access folder.', true);
                }
            } catch (err) {
                resuming = false;
                console.error(err);
                showNotification('Could not reopen folder: ' + err.message, true);
            }
        };

        DOM.btnReopenFolder.onclick = triggerReopen;

        // Resume automatically on first user gesture anywhere in the app if browser gated auto-grant
        const onFirstGesture = (e) => triggerReopen(e);
        document.addEventListener('pointerdown', onFirstGesture, { capture: true });
        document.addEventListener('keydown', onFirstGesture, { capture: true });
        pendingGestureResumeCleanup = () => {
            document.removeEventListener('pointerdown', onFirstGesture, { capture: true });
            document.removeEventListener('keydown', onFirstGesture, { capture: true });
        };
    }
}

function showNotification(msg, isError = false) {
    // Keep max 2 visible notifications to avoid cascading toast floods
    while (DOM.notifications.children.length >= 2) {
        DOM.notifications.firstElementChild.remove();
    }
    const div = document.createElement('div');
    div.className = `notification ${isError ? 'error' : ''}`;
    div.innerHTML = `<i class="fa-solid ${isError ? 'fa-circle-exclamation' : 'fa-info-circle'}"></i> <span>${msg}</span>`;
    DOM.notifications.appendChild(div);
    setTimeout(() => div.remove(), 4000);
}

function formatTime(seconds) {
    if (isNaN(seconds) || seconds < 0) return '0:00';
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60).toString().padStart(2, '0');
    return `${m}:${s}`;
}

function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024, sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

// ==========================================
// File System & Indexing
// ==========================================
let isOpeningFolderPicker = false;

async function handleOpenFolder() {
    if (isOpeningFolderPicker) return;
    isOpeningFolderPicker = true;
    try {
        const dirHandle = await window.showDirectoryPicker({ mode: 'readwrite' });
        clearPendingGestureResume();
        if (DOM.reopenCard) DOM.reopenCard.classList.add('hidden');
        State.dirHandle = dirHandle;
        State.libraryPath = dirHandle.name;
        if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = dirHandle.name;
        
        DOM.treeEmpty.style.display = 'none';
        DOM.treeRoot.innerHTML = '<div class="tree-item"><i class="fa-solid fa-spinner fa-spin"></i> Indexing library...</div>';
        
        await saveDirectoryHandle(dirHandle);
        await loadLibrary(dirHandle);
    } catch (err) {
        if (err && err.name !== 'AbortError') {
            State.dirHandle = null;
            State.libraryPath = '';
            if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = '';
            if (DOM.treeRoot) DOM.treeRoot.innerHTML = '';
            if (DOM.treeEmpty) DOM.treeEmpty.style.display = 'flex';
            updateFolderDropdownState();
            syncEmptyLibraryState();
            console.error(err);
            showNotification('Failed to open folder: ' + err.message, true);
        }
    } finally {
        isOpeningFolderPicker = false;
    }
}

async function loadLibrary(dirHandle) {
    stopDiskLibraryWatcher();
    const sessionId = ++librarySessionId;
    void sessionId;
    undoStack = [];
    redoStack = [];
    State.files.clear();
    State.tree = { name: dirHandle.name, path: '', children: {}, files: [], images: [], artUrl: null, handle: dirHandle };
    State.meta = {};
    updateFolderDropdownState();
    syncEmptyLibraryState();
    dirtyMetaPaths.clear();
    deletedMetaPaths.clear();
    folderMetaDiskDirty = false;
    lastSavedFolderMetaHash = '';
    if (diskMetaSaveTimer) {
        clearTimeout(diskMetaSaveTimer);
        diskMetaSaveTimer = null;
    }
    if (DOM.libraryFolderName) DOM.libraryFolderName.textContent = dirHandle.name;
    
    // 1. Load metadata from both disk (`baseplayer_meta.json`) and browser IndexedDB cache.
    // Disk wins if IndexedDB is empty or the file on disk is newer (e.g. synced from another device);
    // otherwise IndexedDB restores cleanly without rewriting disk unless real diffs exist.
    const [diskResult, idbEntries] = await Promise.all([
        loadFolderMetaFile(dirHandle),
        loadLocalMetaCache(dirHandle.name)
    ]);
    const diskEntries = (diskResult && diskResult.parsed) ? diskResult.parsed : {};
    const hasDisk = Object.keys(diskEntries).length > 0;
    const hasIdb = Object.keys(idbEntries).length > 0;
    const mtimeStorageKey = `baseplayer_disk_meta_mtime_${dirHandle.name}`;
    const lastKnownDiskMtime = Number(localStorage.getItem(mtimeStorageKey) || '0');

    if (hasDisk) {
        lastSavedFolderMetaHash = computeFolderMetaHash(diskEntries);
    }

    if (hasDisk && (!hasIdb || diskResult.mtime > lastKnownDiskMtime)) {
        Object.assign(State.meta, idbEntries, diskEntries);
        // Preserve per-track data: embedded art and waveforms from IndexedDB when disk omitted or predated them
        for (const k of Object.keys(diskEntries)) {
            const extra = {};
            if (!State.meta[k].artworkUrl && idbEntries[k]?.artworkUrl?.startsWith('data:')) {
                extra.artworkUrl = idbEntries[k].artworkUrl;
            }
            if ((!State.meta[k].waveform || !State.meta[k].waveform.length) && Array.isArray(idbEntries[k]?.waveform) && idbEntries[k].waveform.length > 0) {
                extra.waveform = idbEntries[k].waveform;
            }
            if (Object.keys(extra).length > 0) {
                State.meta[k] = { ...State.meta[k], ...extra };
            }
        }
        await saveLocalIndexedDBCache(true);
        if (diskResult.mtime) {
            localStorage.setItem(mtimeStorageKey, String(diskResult.mtime));
        }
    } else if (hasIdb) {
        Object.assign(State.meta, diskEntries, idbEntries);
        if (computeFolderMetaHash(State.meta) !== lastSavedFolderMetaHash) {
            folderMetaDiskDirty = true;
        }
    } else if (hasDisk) {
        Object.assign(State.meta, diskEntries);
        await saveLocalIndexedDBCache(true);
    }

    let canWrite = false;
    try {
        canWrite = (await dirHandle.queryPermission({ mode: 'readwrite' })) === 'granted';
    } catch (e) {}
    const cleanupStats = { canWrite, cleanedCount: 0 };
    
    await walkDirectory(dirHandle, State.tree, '', cleanupStats);
    repairUnvalidatedScrubbedMeta();
    await resolveFolderLocalArt(State.tree);

    if (cleanupStats.cleanedCount > 0) {
        console.log(`[BasePlayer] Cleaned ${cleanupStats.cleanedCount} old swap/temp item(s) on open`);
    }
    
    renderTree();
    autoSelectInitialFolder();
    processMetadataQueue();
    startDiskLibraryWatcher(dirHandle);
}

async function walkDirectory(dirHandle, treeNode, currentPath, cleanupStats = null, targetFiles = State.files, targetMeta = State.meta, folderMap = null) {
    const entries = [];
    for await (const entry of dirHandle.values()) {
        entries.push(entry);
    }

    for (const entry of entries) {
        const entryPath = currentPath ? `${currentPath}/${entry.name}` : entry.name;

        // Clean stale swap/temp files & duplicate sync-conflict metadata across the tree on open
        if (isStaleSwapOrTempEntry(entry)) {
            if (cleanupStats && cleanupStats.canWrite) {
                try {
                    await dirHandle.removeEntry(entry.name, { recursive: entry.kind === 'directory' });
                    cleanupStats.cleanedCount++;
                } catch (e) {
                    // Ignore remove failures (e.g. locked or read-only entry)
                }
            }
            continue;
        }

        // Skip metadata cache files from appearing in tracks or tree
        if (entry.name === META_FILE_NAME || entry.name === '.baseplayer_meta.json' || entry.name === 'library_meta.json') {
            continue;
        }
        
        if (entry.kind === 'file') {
            const dotIdx = entry.name.lastIndexOf('.');
            const ext = dotIdx !== -1 ? entry.name.toLowerCase().substring(dotIdx) : '';
            if (AUDIO_EXTS.includes(ext)) {
                targetFiles.set(entryPath, entry);
                treeNode.files.push(entryPath);
                
                if (targetMeta && !targetMeta[entryPath]) {
                    targetMeta[entryPath] = { path: entryPath, name: entry.name, ext, size: 0, enriched: false };
                }
            } else if (IMAGE_EXTS.includes(ext)) {
                treeNode.images.push(entry);
            }
        } else if (entry.kind === 'directory') {
            const childNode = { name: entry.name, path: entryPath, children: {}, files: [], images: [], artUrl: null, handle: entry };
            treeNode.children[entry.name] = childNode;
            if (folderMap) folderMap.set(entryPath, childNode);
            await walkDirectory(entry, childNode, entryPath, cleanupStats, targetFiles, targetMeta, folderMap);
        }
    }
}

function pickPreferredLocalImage(images, ignoreOld = false) {
    if (!Array.isArray(images) || images.length === 0) return null;
    const nonOld = images.filter(img => !/^old(?:[_\s.\-(]|$)/i.test(img.name));
    if (ignoreOld && nonOld.length === 0) return null;
    const pool = nonOld.length > 0 ? nonOld : images;
    const exactCoverRegex = /^cover\.(jpg|jpeg|png|webp)$/i;
    const priorityRegex = /(cover|folder|front|album|artwork|art)/i;
    return pool.find(img => exactCoverRegex.test(img.name))
        || pool.find(img => priorityRegex.test(img.name))
        || pool[0];
}

async function resolveSingleFolderLocalArt(node) {
    if (!node) return;
    if (node.images && node.images.length > 0) {
        const bestImage = pickPreferredLocalImage(node.images);
        if (bestImage) {
            try {
                const imgFile = await bestImage.getFile();
                node.artUrl = URL.createObjectURL(imgFile);
            } catch (e) {
                console.warn('Could not read image file', e);
            }
        }
    }
}

// Find local album cover image in folder (prefer explicit cover.*, then standard art names, ignoring old.*)
async function resolveFolderLocalArt(node) {
    await resolveSingleFolderLocalArt(node);
    for (const key in (node.children || {})) {
        await resolveFolderLocalArt(node.children[key]);
    }
}

// ==========================================
// Metadata Extraction & Open Source Scrubbing
// ==========================================
// Metadata Architecture Summary (Three Layers + Update-Only Disk Persistence):
//   1. Disk / Embedded File Tags (`title`, `artist`, `album`, `albumArtist`, `year`):
//      Parsed read-only from ID3/MP4/FLAC headers (`parseLocalTrackTags`).
//   2. User Local Edits (`editedAlbum`, `editedArtist`, `editedAlbumArtist`, `editedYear`):
//      Set via "Edit Metadata" (`saveEditMetaModal`) or in-app leaf album "Rename"
//      (`renameAlbumFolderInApp`). Re-applied over raw file tags on "Rescan for Meta" or
//      "Use Local Meta Data" so user edits are never lost when toggling modes.
//   3. Remote Authoritative Enrichment (`authoritativeAlbum`, `authoritativeArtist`,
//      `authoritativeYear`, plus `cover.jpg` saved to disk only if folder art is missing):
//      Fetched via iTunes Search/Lookup (+ MusicBrainz fallback) with strict case-insensitive
//      artist matching (`areArtistsCompatible`) and tracklist verification. Ignored when
//      `use_local_meta_only` is true; toggled via "Rescan for Meta" / "Use Local Meta Data".
//   Persistence:
//   - Browser IndexedDB (`meta_cache`) keeps fast working copies; `baseplayer_meta.json` is
//     written to the music root folder ONLY when persisted fields actually change (on edits,
//     rescan/scan completion, moves, or 15s quiet playback idle / tab hide) — never every 2s.
//   Display Rules:
//   - Parent folders with subfolders always keep disk folder names (`node.name`).
//   - Leaf album folders display the resolved album title directly in both sidebar and header.
async function parseLocalTrackTags(path, handle, meta, force = false) {
    if (!meta || !handle) return false;
    let changed = false;

    if (!meta.size || force) {
        try {
            const file = await handle.getFile();
            lastKnownTrackSignatures.set(path, `${file.size}:${file.lastModified}`);
            if (meta.size !== file.size) {
                meta.size = file.size;
                changed = true;
            }
        } catch (e) {}
    }

    const extLower = (meta.ext || path.substring(path.lastIndexOf('.')) || '').toLowerCase();
    if (!meta.audio_info_parsed) {
        try {
            const file = await handle.getFile();
            if (!meta.size || meta.size !== file.size) {
                meta.size = file.size;
                changed = true;
            }
            const tech = await readAudioTechInfo(file, extLower);
            if (applyAudioTechInfoToMeta(meta, tech)) {
                changed = true;
            }
            meta.audio_info_parsed = true;
            changed = true;
        } catch (e) {}
    }

    const needsTagParse = force || !meta.id3_parsed || (extLower === '.flac' && !meta.flac_parsed && isPlaceholderMeta(meta.album, 'Unknown Album')) || (!meta.year && !meta.year_checked);
    if (needsTagParse) {
        try {
            const file = await handle.getFile();
            let tags = null;
            if (extLower === '.flac') {
                tags = await readFlacVorbisTags(file);
                meta.flac_parsed = true;
            }
            if (!tags || (!tags.title && !tags.album) || !tags.year) {
                const id3 = await readID3Tags(file);
                if (id3) {
                    tags = {
                        title: (tags && tags.title) || id3.title,
                        artist: (tags && tags.artist) || id3.artist,
                        album: (tags && tags.album) || id3.album,
                        albumArtist: (tags && tags.albumArtist) || id3.albumArtist,
                        year: (tags && tags.year) || extractYear(id3.year),
                        picture: id3.picture
                    };
                }
            }
            if (tags) {
                if (force) {
                    meta.title = tags.title || meta.name.replace(meta.ext, '');
                    meta.artist = tags.artist || tags.albumArtist || 'Unknown Artist';
                    meta.album = tags.album || 'Unknown Album';
                    if (tags.year) meta.year = extractYear(tags.year);
                    else delete meta.year;
                } else {
                    if (!meta.title || meta.title === meta.name.replace(meta.ext, '')) {
                        meta.title = tags.title || meta.name.replace(meta.ext, '');
                    }
                    if (isPlaceholderMeta(meta.artist, 'Unknown Artist')) {
                        meta.artist = tags.artist || tags.albumArtist || 'Unknown Artist';
                    }
                    if (isPlaceholderMeta(meta.album, 'Unknown Album')) {
                        meta.album = tags.album || 'Unknown Album';
                    }
                    if (!meta.year && tags.year) {
                        meta.year = extractYear(tags.year);
                    }
                }
                if (tags.albumArtist && (force || !meta.albumArtist)) {
                    meta.albumArtist = tags.albumArtist;
                }

                if (tags.picture && (force || !isValidArtworkUrl(meta.artworkUrl))) {
                    try {
                        const { data, format } = tags.picture;
                        let base64String = "";
                        for (let i = 0; i < data.length; i++) {
                            base64String += String.fromCharCode(data[i]);
                        }
                        meta.artworkUrl = `data:${format};base64,${window.btoa(base64String)}`;
                        if (State.queueIndex !== -1 && State.queue[State.queueIndex] && isPlaceholderArtworkSrc(DOM.npArt?.src)) {
                            const curPath = State.queue[State.queueIndex];
                            const curDir = curPath.includes('/') ? curPath.substring(0, curPath.lastIndexOf('/')) : '';
                            const itemDir = path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '';
                            if (curDir === itemDir) {
                                const resolved = getArtworkForTrack(curPath);
                                if (isValidArtworkUrl(resolved)) {
                                    DOM.npArt.src = resolved;
                                    syncNowPlayingDisplays();
                                    renderQueue();
                                }
                            }
                        }
                    } catch (errPic) {
                        console.warn("Failed to decode ID3/MP4 picture", errPic);
                    }
                }
            } else if (force || !meta.id3_parsed) {
                meta.title = force ? meta.name.replace(meta.ext, '') : (meta.title || meta.name.replace(meta.ext, ''));
                meta.artist = force ? 'Unknown Artist' : (meta.artist || 'Unknown Artist');
                meta.album = force ? 'Unknown Album' : (meta.album || 'Unknown Album');
            }
        } catch (e) {
            meta.title = meta.title || meta.name.replace(meta.ext, '');
            meta.artist = meta.artist || 'Unknown Artist';
            meta.album = meta.album || 'Unknown Album';
        }
        meta.id3_parsed = true;
        meta.year_checked = true;
        changed = true;
    }

    if (!isValidArtworkUrl(meta.artworkUrl)) {
        const folderNode = findNodeByPath(State.tree, getParentPath(path));
        const folderArt = folderNode ? getDirectNodeArt(folderNode) : null;
        if (isValidArtworkUrl(folderArt)) {
            meta.artworkUrl = folderArt;
        }
    }

    return changed;
}

async function processMetadataQueue() {
    const sessionId = librarySessionId;
    for (const [path, handle] of State.files.entries()) {
        if (sessionId !== librarySessionId) return;
        const meta = State.meta[path];
        if (!meta) continue;
        const changed = await parseLocalTrackTags(path, handle, meta, false);
        if (sessionId !== librarySessionId) return;
        if (changed) {
            queueMetaSave(path);
        }
    }
    if (sessionId !== librarySessionId) return;
    
    await flushMetaSaves();
    if (DOM.treeRoot && !DOM.treeRoot.querySelector('.inline-rename-input')) {
        renderTreePreservingState();
    } else {
        updateAllTreeLabels();
    }

    // 4. Batch resolve and cache artwork for all albums/folders missing art
    await resolveMissingFolderArtwork(State.tree);
    await flushDiskMetaSaves();
    
    if (DOM.treeRoot && !DOM.treeRoot.querySelector('.inline-rename-input')) {
        renderTreePreservingState();
    } else {
        updateAllTreeThumbnails();
        updateAllTreeLabels();
        if (State.currentTracks.length > 0) {
            renderTracks(State.currentTracks);
        }
    }
    if (State.queueIndex !== -1) {
        const currentPlayingPath = State.queue[State.queueIndex];
        if (currentPlayingPath) {
            const currentArt = getArtworkForTrack(currentPlayingPath);
            if (currentArt && (DOM.npArt.src === NO_ART_SVG || DOM.npArt.src.includes('data:image/svg+xml') || !DOM.npArt.src)) {
                DOM.npArt.src = currentArt;
                syncNowPlayingDisplays();
                const currentMeta = State.meta[currentPlayingPath];
                if (currentMeta) updateMediaSession(currentMeta, currentArt);
            }
        }
        renderQueue();
    }
}

function applyEditedMetaToTrack(meta) {
    if (!meta) return;
    if (meta.editedAlbum !== undefined) {
        meta.album = meta.editedAlbum || 'Unknown Album';
    }
    if (meta.editedArtist !== undefined) {
        meta.artist = meta.editedArtist || 'Unknown Artist';
    }
    if (meta.editedAlbumArtist !== undefined) {
        if (meta.editedAlbumArtist) {
            meta.albumArtist = meta.editedAlbumArtist;
        } else {
            delete meta.albumArtist;
        }
    }
    if (meta.editedYear !== undefined) {
        if (meta.editedYear) {
            meta.year = meta.editedYear;
        } else {
            delete meta.year;
        }
    }
    if (meta.editedAlbum !== undefined || meta.editedArtist !== undefined || meta.editedAlbumArtist !== undefined || meta.editedYear !== undefined) {
        meta.manual_meta = true;
    }
}

async function rescanFolderMetadata(folderNode, tracksOverride = null, label = '') {
    const targetNode = folderNode || State.tree;
    const trackPaths = tracksOverride || getAllFiles(targetNode);
    const displayLabel = label || (targetNode === State.tree ? 'Library' : getFolderDisplayTitle(targetNode));
    const beforeSnapshot = snapshotMetaMap(trackPaths);

    showNotification(`Rescanning metadata for "${displayLabel}"...`);

    try {
        // Re-scan local folder images first
        await resolveFolderLocalArt(targetNode);

        // Clear cached remote fields so fresh lookup runs cleanly, while keeping any user-edited local fields
        for (const path of trackPaths) {
            const handle = State.files.get(path);
            const meta = State.meta[path];
            if (!handle || !meta) continue;

            delete meta.use_local_meta_only;
            delete meta.preferExactAlbumTitle;
            delete meta.meta_scrubbed;
            delete meta.meta_scrubbed_v2;
            delete meta.meta_scrubbed_v3;
            delete meta.auth_checked;
            delete meta.auth_checked_v2;
            delete meta.auth_checked_v3;
            delete meta.authoritativeAlbum;
            delete meta.authoritativeArtist;
            delete meta.authoritativeYear;
            delete meta.year_scrubbed;
            delete meta.flac_parsed;
            if (meta.art_scrubbed) {
                delete meta.art_scrubbed;
                if (meta.artworkUrl && !meta.artworkUrl.startsWith('data:')) {
                    delete meta.artworkUrl;
                }
            }
            if (meta.artworkUrl && meta.artworkUrl.startsWith('blob:')) {
                delete meta.artworkUrl;
            }

            await parseLocalTrackTags(path, handle, meta, true);
            applyEditedMetaToTrack(meta);
            if (meta.editedAlbum !== undefined) {
                meta.preferExactAlbumTitle = true;
            }
            queueMetaSave(path);
        }

        await flushMetaSaves();
        updateAllTreeLabels();

        await resolveMissingFolderArtwork(targetNode, true);

        await flushMetaSaves({ disk: true });
        renderTreePreservingState();
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            if (trackPaths.includes(curPath)) {
                const curMeta = State.meta[curPath];
                const curArt = getArtworkForTrack(curPath);
                if (curMeta) {
                    DOM.npTitle.textContent = curMeta.title || curMeta.name;
                    DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
                    DOM.npArt.src = curArt || NO_ART_SVG;
                    updateMediaSession(curMeta, curArt || '');
                }
            }
        }
        syncNowPlayingDisplays();
        renderQueue();
        const afterSnapshot = snapshotMetaMap(trackPaths);
        pushUndoAction({
            label: `rescan "${displayLabel}"`,
            undo: () => restoreMetaSnapshot(beforeSnapshot),
            redo: () => restoreMetaSnapshot(afterSnapshot)
        });
        showNotification(`Metadata updated for "${displayLabel}".`);
    } catch (err) {
        console.error('Metadata rescan failed:', err);
        showNotification('Failed to rescan metadata: ' + err.message, true);
    }
}

function folderUsesRemoteMeta(trackPaths) {
    if (!Array.isArray(trackPaths) || trackPaths.length === 0) return false;
    return trackPaths.some(path => {
        const m = State.meta[path];
        return !!(m && !m.use_local_meta_only && (m.authoritativeAlbum || m.authoritativeArtist || m.authoritativeYear || m.meta_scrubbed || m.art_scrubbed));
    });
}

// Revert a folder back to local metadata (preserving any edits made via "Edit Metadata")
// and pin `use_local_meta_only` until the user clicks "Rescan for Meta".
async function useLocalFolderMetadata(folderNode, tracksOverride = null, label = '') {
    const targetNode = folderNode || State.tree;
    const trackPaths = tracksOverride || getAllFiles(targetNode);
    const displayLabel = label || (targetNode === State.tree ? 'Library' : getFolderDisplayTitle(targetNode));
    const beforeSnapshot = snapshotMetaMap(trackPaths);

    try {
        for (const path of trackPaths) {
            const handle = State.files.get(path);
            const meta = State.meta[path];
            if (!handle || !meta) continue;

            meta.use_local_meta_only = true;
            delete meta.authoritativeAlbum;
            delete meta.authoritativeArtist;
            delete meta.authoritativeYear;
            delete meta.meta_scrubbed;
            delete meta.meta_scrubbed_v2;
            delete meta.meta_scrubbed_v3;
            delete meta.auth_checked;
            delete meta.auth_checked_v2;
            delete meta.auth_checked_v3;
            delete meta.year_scrubbed;
            delete meta.flac_parsed;
            if (meta.art_scrubbed) {
                delete meta.art_scrubbed;
                if (meta.artworkUrl && !meta.artworkUrl.startsWith('data:')) {
                    delete meta.artworkUrl;
                }
            }
            if (meta.artworkUrl && meta.artworkUrl.startsWith('blob:')) {
                delete meta.artworkUrl;
            }

            await parseLocalTrackTags(path, handle, meta, true);
            applyEditedMetaToTrack(meta);
            if (meta.editedAlbum !== undefined) {
                meta.preferExactAlbumTitle = true;
            }
            queueMetaSave(path);
        }

        await resolveFolderLocalArt(targetNode);
        await flushMetaSaves({ disk: true });
        renderTreePreservingState();
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            if (trackPaths.includes(curPath)) {
                const curMeta = State.meta[curPath];
                const curArt = getArtworkForTrack(curPath);
                if (curMeta) {
                    DOM.npTitle.textContent = curMeta.title || curMeta.name;
                    DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
                    DOM.npArt.src = curArt || NO_ART_SVG;
                    updateMediaSession(curMeta, curArt || '');
                }
            }
        }
        syncNowPlayingDisplays();
        renderQueue();
        const afterSnapshot = snapshotMetaMap(trackPaths);
        pushUndoAction({
            label: `use local metadata (${displayLabel})`,
            undo: () => restoreMetaSnapshot(beforeSnapshot),
            redo: () => restoreMetaSnapshot(afterSnapshot)
        });
        showNotification(`Using local meta data for "${displayLabel}".`);
    } catch (err) {
        console.error('Failed to revert to local meta data:', err);
        showNotification('Failed to restore local meta data: ' + err.message, true);
    }
}

let editMetaContext = null;

function summarizeFolderField(trackPaths, getter, fallbackPlaceholder = '') {
    const distinct = new Map();
    for (const path of trackPaths) {
        const m = State.meta[path];
        if (!m) continue;
        const val = (getter(m) || '').trim();
        if (!val || val === 'Unknown Album' || val === 'Unknown Artist') continue;
        const key = val.toLowerCase();
        if (!distinct.has(key)) distinct.set(key, val);
    }
    if (distinct.size === 0) return { value: '', mixed: false, placeholder: fallbackPlaceholder };
    if (distinct.size === 1) return { value: Array.from(distinct.values())[0], mixed: false, placeholder: fallbackPlaceholder };
    return { value: '', mixed: true, placeholder: 'Mixed values — type to apply to all' };
}

function openEditMetaModal(folderNode, tracksOverride = null, label = '') {
    if (!DOM.editMetaModal || !DOM.editMetaAlbum || !DOM.editMetaArtist) return;

    const targetNode = folderNode || State.tree;
    const trackPaths = (tracksOverride || getAllFiles(targetNode)).filter(p => State.meta[p]);
    if (trackPaths.length === 0) return;

    const displayLabel = label || (targetNode === State.tree ? 'Library' : (targetNode.name || getFolderDisplayTitle(targetNode)));
    editMetaContext = { folderNode: targetNode, tracks: trackPaths, label: displayLabel };

    if (DOM.editMetaSubtitle) {
        const folderDisplay = targetNode === State.tree ? 'Library' : (targetNode.name || displayLabel);
        DOM.editMetaSubtitle.textContent = `${folderDisplay} · ${trackPaths.length} ${trackPaths.length === 1 ? 'track' : 'tracks'}`;
    }

    const albumSummary = summarizeFolderField(trackPaths, m => {
        const rawArtist = !isPlaceholderMeta(m.albumArtist, 'Unknown Artist') ? m.albumArtist : m.artist;
        const authArtistOk = isPlaceholderMeta(rawArtist, 'Unknown Artist') ||
            isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist') ||
            areArtistsCompatible(rawArtist, m.authoritativeArtist);
        if (!m.use_local_meta_only && authArtistOk && !isPlaceholderMeta(m.authoritativeAlbum, 'Unknown Album')) {
            return m.authoritativeAlbum;
        }
        return m.album;
    }, 'album title');

    const artistSummary = summarizeFolderField(trackPaths, m => {
        const rawArtist = m.artist;
        const authArtistOk = isPlaceholderMeta(rawArtist, 'Unknown Artist') ||
            isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist') ||
            areArtistsCompatible(rawArtist, m.authoritativeArtist);
        if (!m.use_local_meta_only && authArtistOk && !isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist')) {
            return m.authoritativeArtist;
        }
        return rawArtist;
    }, 'artist name');

    const albumArtistSummary = summarizeFolderField(trackPaths, m => m.albumArtist, 'optional');
    const yearSummary = summarizeFolderField(trackPaths, m => {
        const rawArtist = !isPlaceholderMeta(m.albumArtist, 'Unknown Artist') ? m.albumArtist : m.artist;
        const authArtistOk = isPlaceholderMeta(rawArtist, 'Unknown Artist') ||
            isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist') ||
            areArtistsCompatible(rawArtist, m.authoritativeArtist);
        const yrSource = (!m.use_local_meta_only && authArtistOk && m.authoritativeYear) ? m.authoritativeYear : m.year;
        return extractYear(yrSource) || (yrSource ? String(yrSource) : '');
    }, 'e.g. 2014');

    const fields = [
        [DOM.editMetaAlbum, albumSummary],
        [DOM.editMetaArtist, artistSummary],
        [DOM.editMetaAlbumArtist, albumArtistSummary],
        [DOM.editMetaYear, yearSummary]
    ];

    for (const [input, summary] of fields) {
        if (!input) continue;
        input.value = summary.value;
        input.placeholder = summary.placeholder;
        input.dataset.initialValue = summary.value;
        input.dataset.mixed = summary.mixed ? '1' : '0';
    }

    DOM.editMetaModal.classList.remove('hidden');
    DOM.editMetaAlbum.focus();
    DOM.editMetaAlbum.select();
}

function closeEditMetaModal() {
    if (DOM.editMetaModal) {
        DOM.editMetaModal.classList.add('hidden');
    }
    editMetaContext = null;
}

async function saveEditMetaModal(e) {
    if (e) e.preventDefault();
    if (!editMetaContext) return;

    const { tracks, label } = editMetaContext;
    const readField = (input) => {
        if (!input) return { changed: false, value: '' };
        const value = input.value.trim();
        const wasMixed = input.dataset.mixed === '1';
        const initial = (input.dataset.initialValue || '').trim();
        const changed = wasMixed ? value.length > 0 : value !== initial;
        return { changed, value };
    };

    const albumField = readField(DOM.editMetaAlbum);
    const artistField = readField(DOM.editMetaArtist);
    const albumArtistField = readField(DOM.editMetaAlbumArtist);
    const yearField = readField(DOM.editMetaYear);

    if (!albumField.changed && !artistField.changed && !albumArtistField.changed && !yearField.changed) {
        closeEditMetaModal();
        return;
    }

    const beforeSnapshot = snapshotMetaMap(tracks);
    let updatedCount = 0;
    for (const path of tracks) {
        const meta = State.meta[path];
        if (!meta) continue;

        if (albumField.changed) {
            meta.album = albumField.value || 'Unknown Album';
            meta.editedAlbum = albumField.value;
            delete meta.authoritativeAlbum;
        }
        if (artistField.changed) {
            meta.artist = artistField.value || 'Unknown Artist';
            meta.editedArtist = artistField.value;
            delete meta.authoritativeArtist;
        }
        if (albumArtistField.changed) {
            meta.editedAlbumArtist = albumArtistField.value;
            if (albumArtistField.value) {
                meta.albumArtist = albumArtistField.value;
            } else {
                delete meta.albumArtist;
            }
        }
        if (yearField.changed) {
            const parsedYear = extractYear(yearField.value) || yearField.value;
            meta.editedYear = parsedYear;
            if (parsedYear) {
                meta.year = parsedYear;
            } else {
                delete meta.year;
            }
            delete meta.authoritativeYear;
            meta.year_scrubbed = true;
        }

        // Prevent automated enrichment from overwriting manual edits on future opens
        meta.manual_meta = true;
        meta.use_local_meta_only = true;
        meta.auth_checked = true;
        meta.auth_checked_v2 = true;
        meta.auth_checked_v3 = true;
        delete meta.meta_scrubbed;
        delete meta.meta_scrubbed_v2;
        delete meta.meta_scrubbed_v3;

        queueMetaSave(path);
        updatedCount++;
    }

    closeEditMetaModal();

    if (updatedCount > 0) {
        await flushMetaSaves({ disk: true });
        renderTreePreservingState();
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            if (tracks.includes(curPath)) {
                const curMeta = State.meta[curPath];
                const curArt = getArtworkForTrack(curPath);
                if (curMeta) {
                    DOM.npTitle.textContent = curMeta.title || curMeta.name;
                    DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
                    updateMediaSession(curMeta, curArt || '');
                }
            }
        }
        syncNowPlayingDisplays();
        renderQueue();
        const afterSnapshot = snapshotMetaMap(tracks);
        pushUndoAction({
            label: `edit metadata (${label})`,
            undo: () => restoreMetaSnapshot(beforeSnapshot),
            redo: () => restoreMetaSnapshot(afterSnapshot)
        });
        showNotification(`Updated metadata across ${updatedCount} ${updatedCount === 1 ? 'track' : 'tracks'} in "${label}".`);
    }
}

function readAsciiStr(view, offset, len) {
    let out = '';
    const end = Math.min(view.byteLength, offset + len);
    for (let i = offset; i < end; i++) {
        out += String.fromCharCode(view.getUint8(i));
    }
    return out;
}

function getID3v2SizeFromView(view, fileSize) {
    if (view.byteLength < 10) return 0;
    if (view.getUint8(0) !== 0x49 || view.getUint8(1) !== 0x44 || view.getUint8(2) !== 0x33) return 0;
    const flags = view.getUint8(5);
    const size =
        ((view.getUint8(6) & 0x7f) << 21) |
        ((view.getUint8(7) & 0x7f) << 14) |
        ((view.getUint8(8) & 0x7f) << 7) |
        (view.getUint8(9) & 0x7f);
    const total = 10 + size + ((flags & 0x10) ? 10 : 0);
    return Math.min(fileSize, total);
}

async function parseFlacTechInfo(file) {
    const headBuf = await file.slice(0, Math.min(file.size, 64)).arrayBuffer();
    if (headBuf.byteLength < 8) return null;
    const headView = new DataView(headBuf);
    let flacStart = getID3v2SizeFromView(headView, file.size);

    const magicBuf = flacStart === 0
        ? headBuf
        : await file.slice(flacStart, Math.min(file.size, flacStart + 42)).arrayBuffer();
    if (magicBuf.byteLength < 42) return null;
    const magicView = new DataView(magicBuf);
    if (magicView.getUint32(0, false) !== 0x664C6143) return null; // "fLaC"

    let sampleRate = null;
    let bitDepth = null;
    let duration = 0;
    let audioStartOffset = flacStart + 4;
    let pos = flacStart + 4;

    for (let blockIdx = 0; blockIdx < 128 && pos + 4 <= file.size; blockIdx++) {
        const hdrBuf = await file.slice(pos, pos + 4).arrayBuffer();
        if (hdrBuf.byteLength < 4) break;
        const hdrView = new DataView(hdrBuf);
        const headerByte = hdrView.getUint8(0);
        const isLast = (headerByte & 0x80) !== 0;
        const blockType = headerByte & 0x7f;
        const blockLen = (hdrView.getUint8(1) << 16) | (hdrView.getUint8(2) << 8) | hdrView.getUint8(3);
        const payloadPos = pos + 4;

        if (blockType === 0 && blockLen >= 18 && payloadPos + 18 <= file.size) {
            const infoBuf = await file.slice(payloadPos, payloadPos + 18).arrayBuffer();
            const infoView = new DataView(infoBuf);
            const b10 = infoView.getUint8(10);
            const b11 = infoView.getUint8(11);
            const b12 = infoView.getUint8(12);
            const b13 = infoView.getUint8(13);
            sampleRate = (b10 << 12) | (b11 << 4) | (b12 >> 4);
            bitDepth = (((b12 & 0x01) << 4) | (b13 >> 4)) + 1;
            const totalSamplesHigh = b13 & 0x0f;
            const totalSamplesLow = infoView.getUint32(14, false);
            const totalSamples = totalSamplesHigh * 4294967296 + totalSamplesLow;
            if (sampleRate > 0 && totalSamples > 0) {
                duration = totalSamples / sampleRate;
            }
        }

        pos = payloadPos + blockLen;
        audioStartOffset = pos;
        if (isLast) break;
    }

    const audioDataBytes = Math.max(0, file.size - audioStartOffset);
    const bitrate = (duration > 0 && audioDataBytes > 0)
        ? Math.round((audioDataBytes * 8) / (duration * 1000))
        : null;

    return { bitrate, bitDepth, sampleRate, duration, audioDataBytes };
}

async function parseWavTechInfo(file) {
    if (file.size < 44) return null;
    const headBuf = await file.slice(0, 12).arrayBuffer();
    if (headBuf.byteLength < 12) return null;
    const headView = new DataView(headBuf);
    if (readAsciiStr(headView, 0, 4) !== 'RIFF' || readAsciiStr(headView, 8, 4) !== 'WAVE') return null;

    let sampleRate = null;
    let bitDepth = null;
    let byteRate = 0;
    let channels = 0;
    let audioDataBytes = 0;
    let offset = 12;

    for (let i = 0; i < 64 && offset + 8 <= file.size; i++) {
        const hdrBuf = await file.slice(offset, offset + 8).arrayBuffer();
        if (hdrBuf.byteLength < 8) break;
        const hdrView = new DataView(hdrBuf);
        const chunkId = readAsciiStr(hdrView, 0, 4);
        const chunkSize = hdrView.getUint32(4, true);
        const payloadOffset = offset + 8;

        if (chunkId === 'fmt ' && chunkSize >= 16 && payloadOffset + 16 <= file.size) {
            const readLen = Math.min(chunkSize, 40, file.size - payloadOffset);
            const fmtBuf = await file.slice(payloadOffset, payloadOffset + readLen).arrayBuffer();
            const fmtView = new DataView(fmtBuf);
            const audioFormat = fmtView.getUint16(0, true);
            channels = fmtView.getUint16(2, true);
            sampleRate = fmtView.getUint32(4, true);
            byteRate = fmtView.getUint32(8, true);
            const bitsPerSample = fmtView.getUint16(14, true);
            let validBits = 0;
            if (audioFormat === 0xFFFE && readLen >= 20) {
                validBits = fmtView.getUint16(18, true);
            }
            bitDepth = validBits || bitsPerSample || null;
        } else if (chunkId === 'data') {
            audioDataBytes = Math.min(chunkSize, Math.max(0, file.size - payloadOffset));
        }

        if (sampleRate && audioDataBytes) break;
        offset = payloadOffset + chunkSize + (chunkSize & 1);
    }

    const duration = (audioDataBytes > 0 && byteRate > 0) ? (audioDataBytes / byteRate) : 0;
    const bitrate = byteRate > 0
        ? Math.round((byteRate * 8) / 1000)
        : (sampleRate && channels && bitDepth ? Math.round((sampleRate * channels * bitDepth) / 1000) : null);

    return { bitrate, bitDepth, sampleRate, duration, audioDataBytes };
}

function decodeMp3HeaderAt(view, offset) {
    if (offset + 4 > view.byteLength) return null;
    const b0 = view.getUint8(offset);
    const b1 = view.getUint8(offset + 1);
    if (b0 !== 0xFF || (b1 & 0xE0) !== 0xE0) return null;

    const b2 = view.getUint8(offset + 2);
    const b3 = view.getUint8(offset + 3);
    const versionBits = (b1 >> 3) & 0x03; // 0: 2.5, 1: reserved, 2: 2, 3: 1
    const layerBits = (b1 >> 1) & 0x03;   // 0: reserved, 1: III, 2: II, 3: I
    const bitrateIdx = (b2 >> 4) & 0x0F;
    const sampleRateIdx = (b2 >> 2) & 0x03;
    const padding = (b2 >> 1) & 0x01;
    const channelMode = (b3 >> 6) & 0x03; // 3: mono

    if (versionBits === 1 || layerBits === 0 || bitrateIdx === 0 || bitrateIdx === 15 || sampleRateIdx === 3) {
        return null;
    }

    const srTable = {
        3: [44100, 48000, 32000],
        2: [22050, 24000, 16000],
        0: [11025, 12000, 8000]
    };
    const sampleRate = srTable[versionBits][sampleRateIdx];
    if (!sampleRate) return null;

    let bitrateKbps = 0;
    if (versionBits === 3) {
        if (layerBits === 3) bitrateKbps = [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448, 0][bitrateIdx];
        else if (layerBits === 2) bitrateKbps = [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384, 0][bitrateIdx];
        else bitrateKbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0][bitrateIdx];
    } else {
        if (layerBits === 3) bitrateKbps = [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256, 0][bitrateIdx];
        else bitrateKbps = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0][bitrateIdx];
    }
    if (!bitrateKbps) return null;

    const samplesPerFrame = layerBits === 3 ? 384 : (layerBits === 2 || versionBits === 3 ? 1152 : 576);
    const frameLength = layerBits === 3
        ? Math.floor((12 * bitrateKbps * 1000 / sampleRate + padding) * 4)
        : Math.floor((samplesPerFrame / 8) * bitrateKbps * 1000 / sampleRate + padding);
    if (frameLength < 4) return null;

    return { versionBits, layerBits, sampleRate, bitrateKbps, samplesPerFrame, frameLength, channelMode };
}

async function parseMp3TechInfo(file) {
    const headBuf = await file.slice(0, Math.min(file.size, 16)).arrayBuffer();
    const headView = new DataView(headBuf);
    const id3Size = getID3v2SizeFromView(headView, file.size);

    let tagTail = 0;
    if (file.size >= 128) {
        const tailBuf = await file.slice(file.size - 128, file.size - 125).arrayBuffer();
        if (readAsciiStr(new DataView(tailBuf), 0, 3) === 'TAG') {
            tagTail = 128;
        }
    }

    const scanLen = Math.min(file.size - id3Size, 65536);
    if (scanLen < 4) return null;
    const scanBuf = await file.slice(id3Size, id3Size + scanLen).arrayBuffer();
    const view = new DataView(scanBuf);

    for (let i = 0; i <= view.byteLength - 4; i++) {
        const hdr = decodeMp3HeaderAt(view, i);
        if (!hdr) continue;

        if (i + hdr.frameLength + 4 <= view.byteLength) {
            const nextHdr = decodeMp3HeaderAt(view, i + hdr.frameLength);
            if (!nextHdr) continue;
        }

        const audioDataBytes = Math.max(0, file.size - (id3Size + i) - tagTail);
        let bitrate = hdr.bitrateKbps;
        let duration = 0;

        // Check Xing / Info VBR header
        const sideInfoSize = hdr.versionBits === 3
            ? (hdr.channelMode === 3 ? 17 : 32)
            : (hdr.channelMode === 3 ? 9 : 17);
        const xingOffset = i + 4 + sideInfoSize;
        if (xingOffset + 8 <= view.byteLength) {
            const xingTag = readAsciiStr(view, xingOffset, 4);
            if (xingTag === 'Xing' || xingTag === 'Info') {
                const flags = view.getUint32(xingOffset + 4, false);
                let pos = xingOffset + 8;
                let frames = 0;
                let streamBytes = 0;
                if ((flags & 0x01) && pos + 4 <= view.byteLength) {
                    frames = view.getUint32(pos, false);
                    pos += 4;
                }
                if ((flags & 0x02) && pos + 4 <= view.byteLength) {
                    streamBytes = view.getUint32(pos, false);
                }
                if (frames > 0 && hdr.sampleRate > 0) {
                    duration = (frames * hdr.samplesPerFrame) / hdr.sampleRate;
                    const vbrBytes = streamBytes > 0 ? streamBytes : audioDataBytes;
                    if (duration > 0 && vbrBytes > 0) {
                        bitrate = Math.round((vbrBytes * 8) / (duration * 1000));
                    }
                }
                return { bitrate, bitDepth: null, sampleRate: hdr.sampleRate, duration, audioDataBytes };
            }
        }

        // Check VBRI header
        const vbriOffset = i + 36;
        if (vbriOffset + 18 <= view.byteLength && readAsciiStr(view, vbriOffset, 4) === 'VBRI') {
            const streamBytes = view.getUint32(vbriOffset + 10, false);
            const frames = view.getUint32(vbriOffset + 14, false);
            if (frames > 0 && hdr.sampleRate > 0) {
                duration = (frames * hdr.samplesPerFrame) / hdr.sampleRate;
                const vbrBytes = streamBytes > 0 ? streamBytes : audioDataBytes;
                if (duration > 0 && vbrBytes > 0) {
                    bitrate = Math.round((vbrBytes * 8) / (duration * 1000));
                }
            }
        }

        return { bitrate, bitDepth: null, sampleRate: hdr.sampleRate, duration, audioDataBytes };
    }

    return null;
}

function parseMp4EsdsBitrate(view, start, end) {
    let pos = start + 4; // skip version + flags
    if (pos >= end || view.getUint8(pos) !== 0x03) return 0; // ES_DescrTag
    pos++;
    for (let k = 0; k < 4 && pos < end; k++) {
        const b = view.getUint8(pos++);
        if ((b & 0x80) === 0) break;
    }
    pos += 2; // ES_ID
    if (pos >= end) return 0;
    const flags = view.getUint8(pos++);
    if (flags & 0x80) pos += 2; // dependsOn_ES_ID
    if (flags & 0x40 && pos < end) pos += 1 + view.getUint8(pos); // URLstring
    if (flags & 0x20) pos += 2; // OCR_ES_Id
    if (pos >= end || view.getUint8(pos) !== 0x04) return 0; // DecoderConfigDescrTag
    pos++;
    for (let k = 0; k < 4 && pos < end; k++) {
        const b = view.getUint8(pos++);
        if ((b & 0x80) === 0) break;
    }
    if (pos + 13 > end) return 0;
    const maxBitrate = view.getUint32(pos + 5, false);
    const avgBitrate = view.getUint32(pos + 9, false);
    const bps = avgBitrate > 0 ? avgBitrate : maxBitrate;
    return bps > 0 ? Math.round(bps / 1000) : 0;
}

function walkMp4BoxesInView(view, start, end, onBox) {
    let pos = start;
    while (pos + 8 <= end) {
        let size = view.getUint32(pos, false);
        const type = readAsciiStr(view, pos + 4, 4);
        let hdrSize = 8;
        if (size === 1) {
            if (pos + 16 > end) break;
            const hi = view.getUint32(pos + 8, false);
            const lo = view.getUint32(pos + 12, false);
            size = hi * 4294967296 + lo;
            hdrSize = 16;
        } else if (size === 0) {
            size = end - pos;
        }
        if (size < hdrSize || pos + size > end) break;
        onBox(type, pos + hdrSize, pos + size);
        pos += size;
    }
}

async function parseMp4TechInfo(file) {
    let offset = 0;
    let mdatPayloadSize = 0;
    let moovBuf = null;

    for (let i = 0; i < 64 && offset + 8 <= file.size; i++) {
        const hdrBuf = await file.slice(offset, Math.min(file.size, offset + 16)).arrayBuffer();
        if (hdrBuf.byteLength < 8) break;
        const hdrView = new DataView(hdrBuf);
        let size = hdrView.getUint32(0, false);
        const type = readAsciiStr(hdrView, 4, 4);
        let hdrSize = 8;
        if (size === 1) {
            if (hdrBuf.byteLength < 16) break;
            size = hdrView.getUint32(8, false) * 4294967296 + hdrView.getUint32(12, false);
            hdrSize = 16;
        } else if (size === 0) {
            size = file.size - offset;
        }
        if (size < hdrSize) break;

        if (type === 'mdat') {
            mdatPayloadSize += Math.max(0, size - hdrSize);
        } else if (type === 'moov' && !moovBuf && size <= 16 * 1024 * 1024) {
            moovBuf = await file.slice(offset + hdrSize, Math.min(file.size, offset + size)).arrayBuffer();
        }

        offset += size;
    }

    if (!moovBuf) return null;
    const view = new DataView(moovBuf);
    let duration = 0;
    let bitrate = null;
    let bitDepth = null;
    let sampleRate = null;

    const inspectAudioSampleEntry = (codec, entryPayload, entryEnd) => {
        if (entryPayload + 28 > entryEnd) return;
        const version = view.getUint16(entryPayload + 8, false);
        const sampleSize = view.getUint16(entryPayload + 18, false);
        const entrySampleRate = view.getUint16(entryPayload + 24, false);
        if (!sampleRate && entrySampleRate > 0) sampleRate = entrySampleRate;

        const subStart = entryPayload + (version === 1 ? 44 : (version === 2 ? 64 : 28));
        if (codec === 'alac') {
            const scanAlacSub = (s, e) => {
                walkMp4BoxesInView(view, s, e, (subType, subPayload, subEnd) => {
                    if (subType === 'alac' && subPayload + 28 <= subEnd) {
                        const cfg = subPayload + 4;
                        const bd = view.getUint8(cfg + 5);
                        const avgBps = view.getUint32(cfg + 16, false);
                        const sr = view.getUint32(cfg + 20, false);
                        if (bd > 0) bitDepth = bd;
                        if (avgBps > 0) bitrate = Math.round(avgBps / 1000);
                        if (sr > 0) sampleRate = sr;
                    } else if (subType === 'wave') {
                        scanAlacSub(subPayload, subEnd);
                    }
                });
            };
            scanAlacSub(subStart, entryEnd);
            if (!bitDepth && sampleSize > 0) bitDepth = sampleSize;
        } else if (codec === 'mp4a') {
            const scanMp4aSub = (s, e) => {
                walkMp4BoxesInView(view, s, e, (subType, subPayload, subEnd) => {
                    if (subType === 'esds') {
                        const kbps = parseMp4EsdsBitrate(view, subPayload, subEnd);
                        if (kbps > 0) bitrate = kbps;
                    } else if (subType === 'wave') {
                        scanMp4aSub(subPayload, subEnd);
                    }
                });
            };
            scanMp4aSub(subStart, entryEnd);
        } else if (codec === 'lpcm' || codec === 'ipcm' || codec === 'fpcm' || codec === 'twos' || codec === 'sowt') {
            if (sampleSize > 0) bitDepth = sampleSize;
        }
    };

    const walkMoov = (s, e) => {
        walkMp4BoxesInView(view, s, e, (type, pStart, pEnd) => {
            if (type === 'mvhd' && pStart + 20 <= pEnd) {
                const ver = view.getUint8(pStart);
                if (ver === 0 && pStart + 20 <= pEnd) {
                    const ts = view.getUint32(pStart + 12, false);
                    const dur = view.getUint32(pStart + 16, false);
                    if (ts > 0 && dur > 0) duration = dur / ts;
                } else if (ver === 1 && pStart + 32 <= pEnd) {
                    const ts = view.getUint32(pStart + 20, false);
                    const dur = view.getUint32(pStart + 24, false) * 4294967296 + view.getUint32(pStart + 28, false);
                    if (ts > 0 && dur > 0) duration = dur / ts;
                }
            } else if (type === 'mdhd' && !duration && pStart + 20 <= pEnd) {
                const ver = view.getUint8(pStart);
                if (ver === 0 && pStart + 20 <= pEnd) {
                    const ts = view.getUint32(pStart + 12, false);
                    const dur = view.getUint32(pStart + 16, false);
                    if (ts > 0 && dur > 0) duration = dur / ts;
                } else if (ver === 1 && pStart + 32 <= pEnd) {
                    const ts = view.getUint32(pStart + 20, false);
                    const dur = view.getUint32(pStart + 24, false) * 4294967296 + view.getUint32(pStart + 28, false);
                    if (ts > 0 && dur > 0) duration = dur / ts;
                }
            } else if (type === 'stsd' && pStart + 8 <= pEnd) {
                walkMp4BoxesInView(view, pStart + 8, pEnd, (codec, entryPayload, entryEnd) => {
                    if (codec === 'alac' || codec === 'mp4a' || codec === 'lpcm' || codec === 'ipcm' || codec === 'fpcm' || codec === 'twos' || codec === 'sowt') {
                        inspectAudioSampleEntry(codec, entryPayload, entryEnd);
                    }
                });
            } else if (type === 'trak' || type === 'mdia' || type === 'minf' || type === 'stbl') {
                walkMoov(pStart, pEnd);
            }
        });
    };

    walkMoov(0, view.byteLength);
    const audioDataBytes = mdatPayloadSize > 0 ? mdatPayloadSize : file.size;
    if (!bitrate && duration > 0 && audioDataBytes > 0) {
        bitrate = Math.round((audioDataBytes * 8) / (duration * 1000));
    }

    return { bitrate, bitDepth, sampleRate, duration, audioDataBytes };
}

async function parseOggTechInfo(file) {
    const headBuf = await file.slice(0, Math.min(file.size, 8192)).arrayBuffer();
    if (headBuf.byteLength < 28) return null;
    const headView = new DataView(headBuf);
    if (readAsciiStr(headView, 0, 4) !== 'OggS') return null;

    let isOpus = false;
    let sampleRate = 0;
    let nominalBitrate = null;

    for (let i = 0; i <= headView.byteLength - 8; i++) {
        if (headView.getUint8(i) === 0x01 && readAsciiStr(headView, i + 1, 6) === 'vorbis' && i + 24 <= headView.byteLength) {
            sampleRate = headView.getUint32(i + 12, true);
            const nom = headView.getInt32(i + 20, true);
            if (nom > 0) nominalBitrate = Math.round(nom / 1000);
            break;
        }
        if (readAsciiStr(headView, i, 8) === 'OpusHead' && i + 16 <= headView.byteLength) {
            isOpus = true;
            sampleRate = headView.getUint32(i + 12, true) || 48000;
            break;
        }
    }

    let duration = 0;
    const tailStart = Math.max(0, file.size - 65536);
    const tailBuf = await file.slice(tailStart, file.size).arrayBuffer();
    const tailView = new DataView(tailBuf);
    for (let i = tailView.byteLength - 14; i >= 0; i--) {
        if (readAsciiStr(tailView, i, 4) === 'OggS' && tailView.getUint8(i + 4) === 0) {
            const lo = tailView.getUint32(i + 6, true);
            const hi = tailView.getInt32(i + 10, true);
            const granule = hi * 4294967296 + lo;
            const rate = isOpus ? 48000 : sampleRate;
            if (granule > 0 && rate > 0) {
                duration = granule / rate;
                break;
            }
        }
    }

    const bitrate = (duration > 0 && file.size > 0)
        ? Math.round((file.size * 8) / (duration * 1000))
        : nominalBitrate;

    return { bitrate, bitDepth: null, sampleRate: sampleRate || null, duration, audioDataBytes: file.size };
}

async function parseCafTechInfo(file) {
    if (file.size < 44) return null;
    const headBuf = await file.slice(0, 8).arrayBuffer();
    const headView = new DataView(headBuf);
    if (readAsciiStr(headView, 0, 4) !== 'caff') return null;

    let sampleRate = null;
    let bitDepth = null;
    let bitrate = null;
    let formatId = '';
    let dataSize = 0;
    let offset = 8;

    for (let i = 0; i < 32 && offset + 12 <= file.size; i++) {
        const hdrBuf = await file.slice(offset, offset + 12).arrayBuffer();
        if (hdrBuf.byteLength < 12) break;
        const hdrView = new DataView(hdrBuf);
        const type = readAsciiStr(hdrView, 0, 4);
        const hi = hdrView.getInt32(4, false);
        const lo = hdrView.getUint32(8, false);
        const size = hi * 4294967296 + lo;
        const payload = offset + 12;

        if (type === 'desc' && size >= 32 && payload + 32 <= file.size) {
            const descBuf = await file.slice(payload, payload + 32).arrayBuffer();
            const descView = new DataView(descBuf);
            sampleRate = Math.round(descView.getFloat64(0, false));
            formatId = readAsciiStr(descView, 8, 4);
            const bytesPerPacket = descView.getUint32(16, false);
            const framesPerPacket = descView.getUint32(20, false);
            const bitsPerChannel = descView.getUint32(28, false);
            if (bitsPerChannel > 0) bitDepth = bitsPerChannel;
            if (bytesPerPacket > 0 && framesPerPacket > 0 && sampleRate > 0) {
                bitrate = Math.round(((bytesPerPacket / framesPerPacket) * sampleRate * 8) / 1000);
            }
        } else if (type === 'kuki' && formatId === 'alac' && size >= 24 && payload + 24 <= file.size) {
            const kukiBuf = await file.slice(payload, payload + Math.min(size, 64)).arrayBuffer();
            const kukiView = new DataView(kukiBuf);
            const cfgStart = (size >= 36 && readAsciiStr(kukiView, 4, 4) === 'alac') ? 12 : 0;
            if (cfgStart + 24 <= kukiView.byteLength) {
                const bd = kukiView.getUint8(cfgStart + 5);
                const avgBps = kukiView.getUint32(cfgStart + 16, false);
                const sr = kukiView.getUint32(cfgStart + 20, false);
                if (bd > 0) bitDepth = bd;
                if (avgBps > 0) bitrate = Math.round(avgBps / 1000);
                if (sr > 0) sampleRate = sr;
            }
        } else if (type === 'data') {
            dataSize = size > 4 ? size - 4 : Math.max(0, file.size - payload - 4);
            break;
        }

        if (size < 0) break;
        offset = payload + size;
    }

    return { bitrate, bitDepth, sampleRate, duration: 0, audioDataBytes: dataSize || file.size };
}

async function readAudioTechInfo(file, extLower = '') {
    try {
        const ext = (extLower || (file && file.name ? file.name.substring(file.name.lastIndexOf('.')) : '')).toLowerCase();
        if (ext === '.flac') return await parseFlacTechInfo(file);
        if (ext === '.wav') return await parseWavTechInfo(file);
        if (ext === '.mp3') return await parseMp3TechInfo(file);
        if (ext === '.m4a' || ext === '.m4v' || ext === '.alac') return await parseMp4TechInfo(file);
        if (ext === '.ogg' || ext === '.opus') return await parseOggTechInfo(file);
        if (ext === '.caf') return await parseCafTechInfo(file);
    } catch (e) {}
    return null;
}

function applyAudioTechInfoToMeta(meta, tech) {
    if (!meta || !tech) return false;
    let changed = false;
    if (tech.bitrate && tech.bitrate > 0 && meta.bitrate !== tech.bitrate) {
        meta.bitrate = tech.bitrate;
        changed = true;
    }
    if (tech.bitDepth && tech.bitDepth > 0 && meta.bitDepth !== tech.bitDepth) {
        meta.bitDepth = tech.bitDepth;
        changed = true;
    }
    if (tech.sampleRate && tech.sampleRate > 0 && meta.sampleRate !== tech.sampleRate) {
        meta.sampleRate = tech.sampleRate;
        changed = true;
    }
    if (tech.audioDataBytes && tech.audioDataBytes > 0 && meta.audioDataBytes !== tech.audioDataBytes) {
        meta.audioDataBytes = tech.audioDataBytes;
        changed = true;
    }
    if (tech.duration && tech.duration > 0 && (!meta.duration || isNaN(meta.duration))) {
        meta.duration = tech.duration;
        changed = true;
    }
    if (!meta.bitrate && meta.duration > 0 && (meta.audioDataBytes || meta.size)) {
        const bps = Math.round(((meta.audioDataBytes || meta.size) * 8) / (meta.duration * 1000));
        if (bps > 0) {
            meta.bitrate = bps;
            changed = true;
        }
    }
    return changed;
}

function formatNowPlayingMetaText(meta, fileSize, fallbackExt = '') {
    const rawExt = (meta && meta.ext) ? meta.ext : fallbackExt;
    const formatLabel = rawExt ? rawExt.replace(/^\./, '').toUpperCase() : '';
    const parts = [];
    if (formatLabel) parts.push(formatLabel);
    if (meta && meta.bitrate > 0) parts.push(`${meta.bitrate} kbps`);
    if (meta && meta.bitDepth > 0) parts.push(`${meta.bitDepth}-bit`);
    if (fileSize > 0) parts.push(formatBytes(fileSize));
    return parts.join(' • ');
}

function updateCurrentNowPlayingMetaDisplay() {
    if (!DOM.npMeta || State.queueIndex === -1) return;
    const path = State.queue[State.queueIndex];
    if (!path) return;
    const meta = State.meta[path];
    if (!meta) return;
    const dotIdx = path.lastIndexOf('.');
    const fallbackExt = dotIdx !== -1 ? path.substring(dotIdx) : '';
    DOM.npMeta.textContent = formatNowPlayingMetaText(meta, meta.size || 0, fallbackExt);
    syncNowPlayingDisplays();
}

function readID3Tags(file) {
    return new Promise((resolve, reject) => {
        if (!window.jsmediatags) {
            return resolve(null);
        }
        window.jsmediatags.read(file, {
            onSuccess: function(tag) {
                resolve(tag.tags);
            },
            onError: function(error) {
                resolve(null);
            }
        });
    });
}

async function readFlacVorbisTags(file) {
    try {
        // Read initial chunk covering header + metadata blocks (expand if needed)
        const maxScan = Math.min(file.size, 2 * 1024 * 1024);
        const buf = await file.slice(0, maxScan).arrayBuffer();
        if (buf.byteLength < 8) return null;

        const view = new DataView(buf);
        // Check "fLaC" magic (0x664C6143)
        if (view.getUint32(0, false) !== 0x664C6143) return null;

        const decoder = new TextDecoder('utf-8');
        let offset = 4;
        while (offset + 4 <= buf.byteLength) {
            const header = view.getUint8(offset);
            const isLast = (header & 0x80) !== 0;
            const blockType = header & 0x7f;
            const blockLen = (view.getUint8(offset + 1) << 16) | (view.getUint8(offset + 2) << 8) | view.getUint8(offset + 3);
            offset += 4;

            if (offset + blockLen > buf.byteLength) break;

            if (blockType === 4 && blockLen >= 8) {
                // VORBIS_COMMENT block (little-endian lengths)
                let pos = offset;
                const vendorLen = view.getUint32(pos, true);
                pos += 4 + vendorLen;
                if (pos + 4 <= offset + blockLen) {
                    const count = view.getUint32(pos, true);
                    pos += 4;
                    const result = {};
                    for (let i = 0; i < count && pos + 4 <= offset + blockLen; i++) {
                        const len = view.getUint32(pos, true);
                        pos += 4;
                        if (pos + len > offset + blockLen) break;
                        const entry = decoder.decode(new Uint8Array(buf, pos, len));
                        pos += len;
                        const eqIdx = entry.indexOf('=');
                        if (eqIdx > 0) {
                            const k = entry.slice(0, eqIdx).trim().toUpperCase();
                            const v = entry.slice(eqIdx + 1).trim();
                            if (!v) continue;
                            if (k === 'TITLE' && !result.title) result.title = v;
                            else if (k === 'ARTIST' && !result.artist) result.artist = v;
                            else if (k === 'ALBUM' && !result.album) result.album = v;
                            else if ((k === 'ALBUMARTIST' || k === 'ALBUM ARTIST') && !result.albumArtist) result.albumArtist = v;
                            else if ((k === 'DATE' || k === 'YEAR' || k === 'ORIGINALDATE') && !result.year) result.year = extractYear(v);
                        }
                    }
                    if (result.title || result.artist || result.album || result.albumArtist || result.year) {
                        return result;
                    }
                }
                break;
            }

            offset += blockLen;
            if (isLast) break;
        }
    } catch (e) {}
    return null;
}

function truncateBeforeFirstDash(str) {
    if (!str || typeof str !== 'string') return '';
    const trimmed = str.trim();
    const match = trimmed.match(/\s+[-–—]\s+|[-–—]\s+|\s+[-–—]/);
    if (match && match.index > 0) {
        return trimmed.slice(0, match.index).trim();
    }
    return trimmed;
}

// Clean rip tags and release/source noise: e.g. "bandcamp", "pbthal", "flac", "remastered", "deluxe edition", etc.
function stripRipTags(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .replace(/_/g, ' ')
        .replace(/\b(bandcamp|soundcloud|pbthal+|cd[- ]?rip|vinyl[- ]?rip|lp[- ]?rip|web[- ]?rip|bootleg|promo|flac|alac|wav|mp3|aiff|dsd|sacd|mqa|hd|hq|320kbps|320|180g|vinyl|lp|cd\d*|disc\s*\d+|remaster(ed)?|deluxe(\s+edition)?|anniversary(\s+edition)?|bonus(\s+tracks)?|web|hi-res|lossless|24[.-]?96|24[.-]?192|24bit|16bit|44\.?1khz|48khz|96khz|192khz)\b/gi, '')
        .replace(/[([{|/].*?[)\]}]/g, '') // remove bracketed text e.g. [2014], (Deluxe), [24.96 FLAC]
        .replace(/[-–—.:]+$/, '')
        .replace(/^[-–—.:]+/, '')
        .replace(/\s+/g, ' ')
        .trim();
}

function normalizeMatchString(str) {
    if (!str || typeof str !== 'string') return '';
    return str
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[&+]/g, ' and ')
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

// Case-insensitive strict artist compatibility check: all significant tokens in localArtist
// must match candidateArtist so "Self Tape" never matches "Self Abuse".
function areArtistsCompatible(localArtist, candidateArtist) {
    const normLocal = normalizeMatchString(localArtist).replace(/^the\s+/, '').trim();
    const normCand = normalizeMatchString(candidateArtist).replace(/^the\s+/, '').trim();
    if (!normLocal || !normCand) return false;
    if (normLocal === normCand) return true;

    const localSig = extractSignificantWords(localArtist);
    const localTokens = localSig.length > 0 ? localSig : normLocal.split(/\s+/).filter(Boolean);
    const candSig = extractSignificantWords(candidateArtist);
    const candTokens = candSig.length > 0 ? candSig : normCand.split(/\s+/).filter(Boolean);
    const candTokenSet = new Set(candTokens);

    if (localTokens.length === 0 || candTokens.length === 0) return false;
    if (localTokens.length >= 2) {
        return localTokens.every(t => candTokenSet.has(t));
    }
    // Single-token artist name: require exact token match and reject bloated mismatch names
    return candTokenSet.has(localTokens[0]) && candTokens.length <= 2;
}

function extractSignificantWords(str) {
    if (!str || typeof str !== 'string') return [];
    const stop = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'feat', 'ft', 'disc', 'disk', 'side', 'remaster', 'remastered', 'deluxe', 'edition', 'bonus', 'tracks', 'vinyl', 'flac', 'alac', 'mp3', 'm4a', 'wav', 'aiff', 'dsd', 'sacd', 'mqa', 'pbthal', 'pbthall', 'bandcamp', 'soundcloud', 'unknown', 'artist', 'album']);
    return str
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter(w => w.length >= 3 && !stop.has(w));
}

function repairUnvalidatedScrubbedMeta() {
    let repaired = 0;
    for (const path of Object.keys(State.meta)) {
        const m = State.meta[path];
        if (!m) continue;

        // Clear any previously cached authoritative metadata that violates strict artist/album checks
        if ((m.authoritativeAlbum || m.authoritativeArtist || m.authoritativeYear) && !m.auth_checked_v3) {
            const hasLocalArtist = !isPlaceholderMeta(m.artist, 'Unknown Artist');
            const hasLocalAlbum = !isPlaceholderMeta(m.album, 'Unknown Album');
            const artistInvalid = hasLocalArtist && m.authoritativeArtist && !areArtistsCompatible(m.artist, m.authoritativeArtist);

            let albumNeedsRecheck = false;
            if (hasLocalAlbum && m.authoritativeAlbum) {
                const localAlbWords = extractSignificantWords(truncateBeforeFirstDash(stripRipTags(m.album)));
                const authAlbNorm = normalizeMatchString(m.authoritativeAlbum);
                albumNeedsRecheck = localAlbWords.length > 0 && !localAlbWords.some(w => authAlbNorm.includes(w));
            }

            if (artistInvalid || albumNeedsRecheck) {
                delete m.authoritativeAlbum;
                delete m.authoritativeArtist;
                delete m.authoritativeYear;
                delete m.auth_checked;
                delete m.auth_checked_v2;
                repaired++;
                queueMetaSave(path);
            } else {
                m.auth_checked_v3 = true;
            }
        }

        if (!m.meta_scrubbed || m.meta_scrubbed_v3) continue;

        const leafContext = `${getBaseName(getParentPath(path))} ${getBaseName(path)}`;
        const leafWords = new Set(extractSignificantWords(leafContext));
        const artistWords = extractSignificantWords(m.artist || '');
        const albumWords = extractSignificantWords(m.album || '');
        const sameArtistAndAlbum = m.artist && m.album && m.artist.trim().toLowerCase() === m.album.trim().toLowerCase();
        const matchesArtist = artistWords.length > 0 && artistWords.some(w => leafWords.has(w));
        const matchesAlbum = albumWords.length > 0 && albumWords.some(w => leafWords.has(w));

        if (sameArtistAndAlbum || (!matchesArtist && !matchesAlbum) || (artistWords.length > 0 && !matchesArtist)) {
            m.artist = 'Unknown Artist';
            m.album = 'Unknown Album';
            delete m.meta_scrubbed;
            delete m.meta_scrubbed_v2;
            if (m.art_scrubbed) {
                delete m.artworkUrl;
                delete m.art_scrubbed;
            }
            repaired++;
            queueMetaSave(path);
        } else {
            m.meta_scrubbed_v3 = true;
        }
    }
    if (repaired > 0) {
        console.log(`[AliPlayer] Reset ${repaired} unvalidated scrubbed metadata entry/entries`);
    }
}

function splitArtistAlbumName(name) {
    if (!name || typeof name !== 'string') return null;
    const normalized = name.replace(/_/g, ' ');
    if (!/[-–—]/.test(normalized)) return null;
    const parts = normalized.split(/\s*[-–—]+\s*/).map(p => stripRipTags(p)).filter(Boolean);
    if (parts.length >= 2) {
        return { artistPart: parts[0], albumPart: parts.slice(1).join(' ') };
    }
    return null;
}

function generateSearchQueries(title, artist, album, folderName, sampleTrackTitles = []) {
    const queries = [];
    const validArtist = (artist && artist !== 'Unknown Artist' && artist.trim().length > 0) ? artist.trim() : '';
    const validAlbum = (album && album !== 'Unknown Album' && album.trim().length > 0) ? album.trim() : '';
    const truncatedAlbum = validAlbum ? truncateBeforeFirstDash(validAlbum) : '';
    const cleanStrippedAlbum = validAlbum ? stripRipTags(truncatedAlbum) : '';
    const cleanTitle = stripRipTags((title || '').replace(/^\d+[\s.-]+/, '').replace(/\.[^.]+$/, ''));

    // 0. Highest priority: clean stripped album (without parentheticals/rip tags) + artist (e.g. "In Utero Nirvana")
    if (cleanStrippedAlbum && validArtist) {
        queries.push(`${cleanStrippedAlbum} ${validArtist}`);
    }
    if (truncatedAlbum && truncatedAlbum !== cleanStrippedAlbum && validArtist) {
        queries.push(`${truncatedAlbum} ${validArtist}`);
    }

    // 0b. If track title itself is "Artist - Album/Track" (e.g. "Nirvana - Nevermind")
    const titleSplit = splitArtistAlbumName(cleanTitle);
    if (titleSplit) {
        queries.push(`${titleSplit.artistPart} ${titleSplit.albumPart}`);
    }

    // 1. If folderName or album is like "Artist - Album" or "Album - Tag"
    const namesToTest = [folderName, validAlbum].filter(Boolean);
    for (const name of namesToTest) {
        const normalized = name.replace(/_/g, ' ');
        if (/[-–—]/.test(normalized)) {
            const parts = normalized.split(/\s*[-–—]+\s*/).map(p => p.trim()).filter(Boolean);
            if (parts.length >= 2) {
                const part0Clean = stripRipTags(parts[0]);
                const part1Clean = stripRipTags(parts.slice(1).join(' '));
                
                if (!part1Clean && part0Clean) {
                    if (validArtist) {
                        queries.push(`${part0Clean} ${validArtist}`);
                    } else {
                        queries.push(part0Clean);
                    }
                } else if (part0Clean && part1Clean) {
                    queries.push(`${part0Clean} ${part1Clean}`);
                    if (validArtist) {
                        queries.push(`${part1Clean} ${validArtist}`);
                    }
                }
            }
        }
    }

    // 2. Clean album + artist or folderName fallback
    const cleanAlbum = stripRipTags(validAlbum || folderName || '');
    if (cleanAlbum && validArtist) {
        queries.push(`${cleanAlbum} ${validArtist}`);
    } else if (cleanAlbum && cleanTitle && cleanTitle.toLowerCase() !== cleanAlbum.toLowerCase()) {
        queries.push(`${cleanAlbum} ${cleanTitle}`);
    } else if (cleanAlbum) {
        queries.push(cleanAlbum);
    }

    // 3. Track title + artist (for track-assisted album discovery)
    const trackForQuery = sampleTrackTitles[0] || cleanTitle;
    if (trackForQuery && validArtist) {
        queries.push(`${trackForQuery} ${validArtist}`);
    }

    return Array.from(new Set(queries.filter(q => q && q.length > 1)));
}

const UNOFFICIAL_RELEASE_REGEX = /\b(bootleg|sessions|outtakes|tribute|karaoke|made famous|in the style of|lullaby|instrumental cover)\b/i;

// Score online release candidates (iTunes / MusicBrainz) against local tags and folder clues.
// Enforces case-insensitive strict artist equivalence and requires either strong album word match
// or downstream tracklist verification so unrelated releases (e.g. "Self Tape" -> "Self Abuse") cannot pass.
function scoreCandidateMatches(results, { title, artist, album, folderName }) {
    if (!Array.isArray(results) || results.length === 0) return [];

    const validArtist = (artist && artist !== 'Unknown Artist') ? artist.trim() : '';
    const validAlbumRaw = (album && album !== 'Unknown Album') ? album.trim() : '';
    const validAlbumClean = validAlbumRaw ? stripRipTags(truncateBeforeFirstDash(stripDiscSuffix(validAlbumRaw))) : '';
    const folderSplit = splitArtistAlbumName(folderName || '');
    const cleanFolder = stripRipTags(folderName || '');
    const cleanTitle = stripRipTags((title || '').replace(/^\d+[\s.-]+/, '').replace(/\.[^.]+$/, ''));

    const inferredArtist = validArtist || (folderSplit ? folderSplit.artistPart : '');
    const inferredAlbum = validAlbumClean || (folderSplit ? folderSplit.albumPart : '');
    const normInferredAlbum = normalizeMatchString(inferredAlbum);
    const inferredAlbumTokens = extractSignificantWords(inferredAlbum);

    const contextWords = new Set([
        ...extractSignificantWords(inferredArtist),
        ...inferredAlbumTokens,
        ...extractSignificantWords(cleanFolder),
        ...extractSignificantWords(cleanTitle)
    ]);
    if (contextWords.size === 0) return [];

    const scored = [];
    for (const r of results) {
        // Reject explicit MusicBrainz bootlegs / unofficial release groups
        if (Array.isArray(r.secondaryTypes) && r.secondaryTypes.some(t => /bootleg|unofficial/i.test(t))) {
            continue;
        }

        const rawArtName = r.artistName || '';
        const rawColName = r.collectionName || '';
        const rawTrackName = r.trackName || '';

        const artName = normalizeMatchString(rawArtName);
        const colName = normalizeMatchString(stripDiscSuffix(rawColName));
        const cleanColName = normalizeMatchString(stripRipTags(stripDiscSuffix(rawColName)));
        const trackName = normalizeMatchString(rawTrackName);
        const resultText = `${artName} ${colName} ${trackName}`;
        const resultWords = new Set(extractSignificantWords(resultText));

        let hits = 0;
        for (const w of contextWords) {
            if (resultWords.has(w) || resultText.includes(w)) hits++;
        }
        if (hits === 0) continue;

        let artistMatched = false;
        let artistExact = false;
        if (inferredArtist) {
            artistMatched = areArtistsCompatible(inferredArtist, rawArtName);
            if (!artistMatched) continue;
            artistExact = normalizeMatchString(inferredArtist).replace(/^the\s+/, '') === artName.replace(/^the\s+/, '');
        } else {
            const folderTokens = extractSignificantWords(cleanFolder);
            artistMatched = folderTokens.length === 0 || folderTokens.some(w => artName.includes(w));
        }

        if (artName && colName && artName === colName && !artistMatched) continue;

        let score = hits * 10;
        if (artistMatched) score += artistExact ? 30 : 15;

        let albumStrong = false;
        if (normInferredAlbum) {
            const colTokenSet = new Set(extractSignificantWords(cleanColName));
            const albumTokenHits = inferredAlbumTokens.filter(w => colTokenSet.has(w) || cleanColName.includes(w)).length;

            if (colName === normInferredAlbum || cleanColName === normInferredAlbum) {
                score += 60;
                albumStrong = true;
            } else if (cleanColName.includes(normInferredAlbum) || (normInferredAlbum.length >= 6 && normInferredAlbum.includes(cleanColName) && cleanColName.length >= 4)) {
                score += 35;
                score -= Math.min(25, Math.max(0, cleanColName.length - normInferredAlbum.length));
                albumStrong = true;
            } else if (inferredAlbumTokens.length > 0 && albumTokenHits >= Math.min(2, inferredAlbumTokens.length) && albumTokenHits / inferredAlbumTokens.length >= 0.6) {
                score += albumTokenHits * 15;
                albumStrong = true;
            }
        }

        const normCleanTitle = normalizeMatchString(cleanTitle);
        const trackMatched = !!(normCleanTitle && (colName.includes(normCleanTitle) || trackName.includes(normCleanTitle)));
        if (trackMatched) {
            score += 15;
        }

        // Penalize bootleg/session/tribute titles unless the user's target album explicitly included them
        if (UNOFFICIAL_RELEASE_REGEX.test(rawColName) && !UNOFFICIAL_RELEASE_REGEX.test(inferredAlbum)) {
            score -= 80;
        }

        // Prefer primary studio Album over secondary compilation/remix/live unless requested
        if (Array.isArray(r.secondaryTypes) && r.secondaryTypes.length > 0 && !/\b(live|remix|compilation|greatest|hits)\b/i.test(inferredAlbum)) {
            score -= 15;
        }

        // Require either a strong album match or tracklist proof later (only if artist is confirmed)
        const needsTracklistProof = !!(normInferredAlbum && !albumStrong) || (!normInferredAlbum && !trackMatched);
        if (score >= 25 && (albumStrong || (artistMatched && !needsTracklistProof) || artistMatched)) {
            scored.push({ result: r, score, albumStrong, trackMatched, needsTracklistProof });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored;
}

function pickValidatedMatch(results, ctx, sampleTrackTitles = []) {
    const scored = scoreCandidateMatches(results, ctx);
    for (const item of scored) {
        if (item.albumStrong) return item.result;
        if (!item.needsTracklistProof && item.score >= 40) return item.result;
        // Without a tracklist lookup (Phase 2/3), never override a non-empty local album with an unrelated album title
        if (!ctx.album || ctx.album === 'Unknown Album') {
            if (item.trackMatched && item.score >= 45) return item.result;
        }
    }
    return null;
}

async function verifyItunesCandidatesWithTracklist(scoredCandidates, sampleTrackTitles = []) {
    if (!scoredCandidates || scoredCandidates.length === 0) return null;

    const normalizedSamples = (sampleTrackTitles || [])
        .map(t => normalizeMatchString(t))
        .filter(t => t.length >= 2);

    const topIds = [];
    for (const item of scoredCandidates) {
        const cid = item.result.collectionId;
        if (cid && !topIds.includes(cid)) topIds.push(cid);
        if (topIds.length >= 4) break;
    }

    if (normalizedSamples.length > 0 && topIds.length > 0) {
        try {
            const res = await fetch(`https://itunes.apple.com/lookup?id=${topIds.join(',')}&entity=song`);
            if (res.ok) {
                const data = await res.json();
                const tracksByCol = new Map();
                for (const row of data.results || []) {
                    if (row.wrapperType === 'track' && row.collectionId && row.trackName) {
                        if (!tracksByCol.has(row.collectionId)) tracksByCol.set(row.collectionId, []);
                        tracksByCol.get(row.collectionId).push(normalizeMatchString(row.trackName));
                    }
                }

                let bestItem = null;
                let bestTotal = -Infinity;

                for (const item of scoredCandidates) {
                    const cid = item.result.collectionId;
                    const colTracks = cid ? (tracksByCol.get(cid) || []) : [];
                    let trackMatches = 0;
                    for (const st of normalizedSamples) {
                        if (colTracks.some(ct => ct === st || (ct.length >= 4 && st.length >= 4 && (ct.includes(st) || st.includes(ct))))) {
                            trackMatches++;
                        }
                    }

                    // If we retrieved the release's tracklist for a multi-track folder and zero tracks match, reject it.
                    if (colTracks.length > 0 && normalizedSamples.length >= 2 && trackMatches === 0) {
                        continue;
                    }
                    // If the album name didn't match (e.g. "Pachyderm Studio" vs "In Utero" or "Ante Meridian" vs "State of Mind Tape"),
                    // require at least 2 matching tracks (or 1 for single-track folders) before accepting.
                    if (item.needsTracklistProof && trackMatches < Math.min(2, normalizedSamples.length)) {
                        continue;
                    }

                    const total = item.score + trackMatches * 25;
                    if (total > bestTotal) {
                        bestTotal = total;
                        bestItem = item;
                    }
                }

                if (bestItem) return bestItem.result;
                // Tracklist lookup disproved weak/non-matching candidates cleanly: return null rather than guessing.
                if (tracksByCol.size > 0) return null;
            }
        } catch (e) {}
    }

    // Without tracklist confirmation, never accept a candidate whose album disagrees with local tags
    const strictFallback = scoredCandidates.find(item => item.albumStrong || !item.needsTracklistProof);
    return strictFallback ? strictFallback.result : null;
}

async function scrubOpenSourceInfo(title, artist, album, folderName, sampleTrackTitles = []) {
    const queries = generateSearchQueries(title, artist, album, folderName, sampleTrackTitles);
    const ctx = { title, artist, album, folderName };

    // Phase 1: Official iTunes Album Search across all queries first (prevents noisy query #1 from hitting bootlegs)
    for (const query of queries) {
        try {
            const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=album&limit=10`);
            if (res.ok) {
                const data = await res.json();
                const scored = scoreCandidateMatches(data.results, ctx);
                if (scored.length > 0) {
                    const bestMatch = await verifyItunesCandidatesWithTracklist(scored, sampleTrackTitles);
                    if (bestMatch) {
                        return {
                            artworkUrl: bestMatch.artworkUrl100 ? bestMatch.artworkUrl100.replace('100x100bb', '600x600bb') : null,
                            artist: bestMatch.artistName || '',
                            album: bestMatch.collectionName || '',
                            year: extractYear(bestMatch.releaseDate)
                        };
                    }
                }
            }
        } catch (e) {}
    }

    // Phase 2: iTunes Song Search (matches track titles to their canonical album)
    for (const query of queries) {
        try {
            const res = await fetch(`https://itunes.apple.com/search?term=${encodeURIComponent(query)}&media=music&entity=song&limit=10`);
            if (res.ok) {
                const data = await res.json();
                const bestMatch = pickValidatedMatch(data.results, ctx);
                if (bestMatch) {
                    return {
                        artworkUrl: bestMatch.artworkUrl100 ? bestMatch.artworkUrl100.replace('100x100bb', '600x600bb') : null,
                        artist: bestMatch.artistName || '',
                        album: bestMatch.collectionName || '',
                        year: extractYear(bestMatch.releaseDate)
                    };
                }
            }
        } catch (e) {}
    }

    // Phase 3: MusicBrainz official album release-groups (excluding Bootlegs)
    for (const query of queries) {
        try {
            const validArtist = (artist && artist !== 'Unknown Artist' && artist.trim().length > 0) ? artist.trim() : '';
            let mbQuery = `releasegroup:${encodeURIComponent(query)} AND primarytype:album`;
            if (validArtist) mbQuery += ` AND artist:${encodeURIComponent(validArtist)}`;
            const mbRes = await fetch(`https://musicbrainz.org/ws/2/release-group/?query=${mbQuery}&fmt=json&limit=5`, {
                headers: { 'User-Agent': 'AliPlayer/2.0 ( https://alidark3000.github.io )' }
            });
            if (mbRes.ok) {
                const mbData = await mbRes.json();
                const rgs = mbData['release-groups'] || [];
                const mapped = rgs.map(rg => ({
                    id: rg.id,
                    collectionName: rg.title || '',
                    releaseDate: rg['first-release-date'] || '',
                    secondaryTypes: rg['secondary-types'] || [],
                    artistName: Array.isArray(rg['artist-credit'])
                        ? rg['artist-credit'].map(ac => (ac.name || (ac.artist && ac.artist.name) || '') + (ac.joinphrase || '')).join('').trim()
                        : ''
                }));
                const bestRg = pickValidatedMatch(mapped, ctx);
                if (bestRg) {
                    return {
                        artworkUrl: `https://coverartarchive.org/release-group/${bestRg.id}/front-500`,
                        artist: bestRg.artistName,
                        album: bestRg.collectionName,
                        year: extractYear(bestRg.releaseDate)
                    };
                }
            }
        } catch (e) {}
    }

    return null;
}

async function scrubOpenSourceArtwork(title, artist, album, folderName) {
    const info = await scrubOpenSourceInfo(title, artist, album, folderName);
    return info ? info.artworkUrl : null;
}

// Cache artwork directly in the album's folder as cover.jpg on disk
async function cacheArtworkInAlbumFolder(folderNode, imageUrl) {
    if (!folderNode || !folderNode.handle || !imageUrl) return null;
    suppressExternalDiskSync(2000);
    try {
        const res = await fetch(imageUrl);
        if (!res.ok) return null;
        const blob = await res.blob();
        
        const coverHandle = await folderNode.handle.getFileHandle('cover.jpg', { create: true });
        const writable = await coverHandle.createWritable();
        await writable.write(blob);
        await writable.close();
        suppressExternalDiskSync(2000);
        
        const localBlobUrl = URL.createObjectURL(blob);
        folderNode.artUrl = localBlobUrl;
        if (!folderNode.images) folderNode.images = [];
        folderNode.images = [coverHandle, ...folderNode.images.filter(img => img.name.toLowerCase() !== 'cover.jpg')];
        lastKnownImageSignatures.set(folderNode.path || '', await computeNodeImageSignature(folderNode, true));
        
        console.log(`[AliPlayer] Successfully cached cover.jpg in album folder: ${folderNode.name}`);
        return localBlobUrl;
    } catch (e) {
        console.warn(`[AliPlayer] Could not cache cover.jpg to album folder (${folderNode.name}):`, e);
        return null;
    }
}

const GENRE_CATEGORY_FOLDERS = new Set([
    'pop', 'rock', 'grunge', 'jazz', 'hip hop', 'hip-hop', 'rap', 'electronic', 'electro', 'dance',
    'indie', 'alternative', 'alt', 'metal', 'punk', 'folk', 'blues', 'soul', 'funk', 'r&b', 'rnb',
    'classical', 'country', 'ambient', 'soundtrack', 'ost', 'music', 'albums', 'downloads',
    'misc', 'other', 'singles', 'compilations', 'various', 'vinyl', 'flac', 'wav', 'mp3', 'alac'
]);

// Batch resolve and cache artwork for all album folders missing art
async function resolveMissingFolderArtwork(rootNode = State.tree, forceRefresh = false, includeChildren = true) {
    const sessionId = librarySessionId;
    const foldersToProcess = [];
    function collectFolders(node) {
        if (!node) return;
        if (node.files && node.files.length > 0) {
            foldersToProcess.push(node);
        }
        if (!includeChildren) return;
        for (const k in node.children) {
            collectFolders(node.children[k]);
        }
    }
    collectFolders(rootNode || State.tree);

    for (const folder of foldersToProcess) {
        if (sessionId !== librarySessionId) return;
        // If folder already has local artUrl, or all tracks have artworkUrl, skip
        let hasArt = !!folder.artUrl;
        if (!hasArt) {
            for (const f of folder.files) {
                if (State.meta[f] && State.meta[f].artworkUrl) {
                    folder.artUrl = State.meta[f].artworkUrl;
                    hasArt = true;
                    break;
                }
            }
        }
        if (!forceRefresh && folder.files.every(f => State.meta[f]?.use_local_meta_only)) continue;

        const hasMissingMeta = folder.files.some(f => {
            const m = State.meta[f];
            return m && !m.use_local_meta_only && ((!m.meta_scrubbed && (isPlaceholderMeta(m.album, 'Unknown Album') || isPlaceholderMeta(m.artist, 'Unknown Artist'))) || (!m.year && !m.year_scrubbed) || !m.auth_checked_v3);
        });

        if (!forceRefresh && hasArt && !hasMissingMeta) continue;

        // Find track with best metadata in this folder
        let bestMeta = null;
        for (const f of folder.files) {
            const m = State.meta[f];
            if (m && m.artist && m.artist !== 'Unknown Artist') {
                bestMeta = m;
                break;
            }
        }
        if (!bestMeta && folder.files.length > 0) {
            bestMeta = State.meta[folder.files[0]];
        }
        if (!bestMeta) continue;

        const title = bestMeta.title || '';
        let artist = (bestMeta.artist && bestMeta.artist !== 'Unknown Artist') ? bestMeta.artist : '';
        const album = (bestMeta.album && bestMeta.album !== 'Unknown Album') ? bestMeta.album : '';
        const folderName = folder.name || '';
        const folderHasArtistAndAlbum = !!splitArtistAlbumName(folderName);

        // Only infer artist from parent folder if folderName itself doesn't already specify "Artist - Album"
        // and parent folder is not a multi-artist / genre category folder (like "pop" or "grunge")
        if (!artist && !folderHasArtistAndAlbum && folder.path && folder.path.includes('/')) {
            const parentPath = folder.path.substring(0, folder.path.lastIndexOf('/'));
            const parentFolder = findNodeByPath(State.tree, parentPath);
            if (parentFolder && parentFolder.name && parentFolder.name !== State.tree.name) {
                const parentNameLower = parentFolder.name.trim().toLowerCase();
                if (!GENRE_CATEGORY_FOLDERS.has(parentNameLower) && Object.keys(parentFolder.children).length <= 1) {
                    artist = parentFolder.name;
                }
            }
        }

        const sampleTrackTitles = folder.files
            .slice(0, 6)
            .map(f => State.meta[f]?.title || State.meta[f]?.name || '')
            .map(t => stripRipTags(t.replace(/^\d+[\s.-]+/, '').replace(/\.[^.]+$/, '')))
            .filter(t => t.length >= 3);

        try {
            const info = await scrubOpenSourceInfo(title, artist, album, folderName, sampleTrackTitles);
            const artUrl = info ? info.artworkUrl : null;
            if (info) {
                let updatedMetaInFolder = false;
                for (const f of folder.files) {
                    const m = State.meta[f];
                    if (!m) continue;
                    if (info.album) {
                        if (m.authoritativeAlbum !== info.album) {
                            m.authoritativeAlbum = info.album;
                            updatedMetaInFolder = true;
                        }
                        if (isPlaceholderMeta(m.album, 'Unknown Album')) {
                            m.album = info.album;
                            updatedMetaInFolder = true;
                        }
                    }
                    if (info.artist) {
                        if (m.authoritativeArtist !== info.artist) {
                            m.authoritativeArtist = info.artist;
                            updatedMetaInFolder = true;
                        }
                        if (isPlaceholderMeta(m.artist, 'Unknown Artist')) {
                            m.artist = info.artist;
                            updatedMetaInFolder = true;
                        }
                    }
                    if (info.year) {
                        if (m.authoritativeYear !== info.year) {
                            m.authoritativeYear = info.year;
                            updatedMetaInFolder = true;
                        }
                        if (!m.year) {
                            m.year = info.year;
                            updatedMetaInFolder = true;
                        }
                    }
                    if (!m.auth_checked_v3) updatedMetaInFolder = true;
                    m.auth_checked = true;
                    m.auth_checked_v2 = true;
                    m.auth_checked_v3 = true;
                    m.meta_scrubbed = true;
                    m.meta_scrubbed_v2 = true;
                    m.meta_scrubbed_v3 = true;
                    m.year_scrubbed = true;
                    if (updatedMetaInFolder) queueMetaSave(f);
                }
                if (updatedMetaInFolder) {
                    updateAllTreeLabels();
                }
            } else {
                let cleared = false;
                for (const f of folder.files) {
                    const m = State.meta[f];
                    if (m && (!m.auth_checked || !m.auth_checked_v2 || !m.auth_checked_v3)) {
                        delete m.authoritativeAlbum;
                        delete m.authoritativeArtist;
                        delete m.authoritativeYear;
                        m.auth_checked = true;
                        m.auth_checked_v2 = true;
                        m.auth_checked_v3 = true;
                        queueMetaSave(f);
                        cleared = true;
                    }
                }
                if (cleared) updateAllTreeLabels();
            }
            if ((!hasArt || (forceRefresh && hasMissingMeta)) && artUrl) {
                // 1. Try to cache cover.jpg directly in the folder on disk
                if (folder.handle) {
                    await cacheArtworkInAlbumFolder(folder, artUrl);
                }
                
                // 2. Set folder.artUrl so tree thumbnail (and any inheriting child folders) updates
                if (!folder.artUrl || (forceRefresh && hasMissingMeta)) folder.artUrl = artUrl;
                updateSubtreeArt(folder);

                // 3. Propagate persistent HTTPS artworkUrl to all tracks in this folder
                for (const f of folder.files) {
                    if (State.meta[f]) {
                        State.meta[f].artworkUrl = artUrl;
                        State.meta[f].art_scrubbed = true;
                        queueMetaSave(f);
                    }
                }

                // If currently playing track is in this folder (or a descendant inheriting from it), update now playing immediately
                if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
                    const curPath = State.queue[State.queueIndex];
                    if (folder.files.includes(curPath) || !folder.path || curPath.startsWith(folder.path + '/')) {
                        const resolvedCurArt = getArtworkForTrack(curPath);
                        if (isValidArtworkUrl(resolvedCurArt)) {
                            DOM.npArt.src = resolvedCurArt;
                            syncNowPlayingDisplays();
                            const curMeta = State.meta[curPath];
                            if (curMeta) updateMediaSession(curMeta, resolvedCurArt);
                        }
                    }
                }
            }
            // Gentle 120ms pause between folders to avoid Apple API rate limits
            await new Promise(r => setTimeout(r, 120));
        } catch (err) {
            console.warn(`[AliPlayer] Could not resolve artwork for folder: ${folder.name}`, err);
        }
    }
    await flushMetaSaves();
    updateAllTreeThumbnails();
}

// On-demand artwork resolution for active track
async function resolveTrackArtwork(path, parentNode) {
    const meta = State.meta[path];
    if (!meta) return;
    
    const targetFolderNode = parentNode || findNodeByPath(State.tree, getParentPath(path)) || State.tree;
    const folderName = targetFolderNode ? targetFolderNode.name : '';

    // Check if the track's own folder already has art before hitting remote APIs
    const directFolderArt = targetFolderNode ? getDirectNodeArt(targetFolderNode) : null;
    if (isValidArtworkUrl(directFolderArt)) {
        meta.artworkUrl = directFolderArt;
        if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
            DOM.npArt.src = directFolderArt;
            syncNowPlayingDisplays();
            updateMediaSession(meta, directFolderArt);
        }
        queueMetaSave(path, {
            syncDisk: !directFolderArt.startsWith('blob:'),
            diskDelayMs: 15000
        });
        renderQueue();
        return;
    }

    // Before fetching remotely, ensure local folder images and sibling track tags are checked
    if (targetFolderNode) {
        if (!isValidArtworkUrl(targetFolderNode.artUrl) && Array.isArray(targetFolderNode.images) && targetFolderNode.images.length > 0) {
            await resolveFolderLocalArt(targetFolderNode);
        }
        if (!getDirectNodeArt(targetFolderNode) && Array.isArray(targetFolderNode.files)) {
            for (const sibPath of targetFolderNode.files) {
                if (sibPath === path) continue;
                const sibMeta = State.meta[sibPath];
                const sibHandle = State.files.get(sibPath);
                if (sibMeta && sibHandle && !sibMeta.id3_parsed) {
                    const changed = await parseLocalTrackTags(sibPath, sibHandle, sibMeta, false);
                    if (changed) queueMetaSave(sibPath);
                }
                if (isValidArtworkUrl(sibMeta?.artworkUrl)) break;
            }
        }
        const sameFolderArt = getDirectNodeArt(targetFolderNode);
        if (isValidArtworkUrl(sameFolderArt)) {
            meta.artworkUrl = sameFolderArt;
            if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
                DOM.npArt.src = sameFolderArt;
                syncNowPlayingDisplays();
                updateMediaSession(meta, sameFolderArt);
            }
            updateSubtreeArt(targetFolderNode);
            renderQueue();
            return;
        }
    }

    try {
        const externalArtUrl = await scrubOpenSourceArtwork(meta.title, meta.artist, meta.album, folderName);
        if (externalArtUrl) {
            meta.artworkUrl = externalArtUrl;
            
            if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
                DOM.npArt.src = externalArtUrl;
                syncNowPlayingDisplays();
                updateMediaSession(meta, externalArtUrl);
            }
            if (targetFolderNode) {
                targetFolderNode.artUrl = externalArtUrl;
                updateSubtreeArt(targetFolderNode);
                if (targetFolderNode.handle) {
                    await cacheArtworkInAlbumFolder(targetFolderNode, externalArtUrl);
                }
            }
            queueMetaSave(path, { diskDelayMs: 15000 });
            renderQueue();
        } else {
            const parentFallbackArt = getArtworkForTrack(path);
            if (isValidArtworkUrl(parentFallbackArt) && State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
                DOM.npArt.src = parentFallbackArt;
                syncNowPlayingDisplays();
                updateMediaSession(meta, parentFallbackArt);
            }
        }
    } catch (e) {
        console.warn("Error resolving track artwork:", e);
    }
}

// ==========================================
// Path, Escaping & DOM Lookup Helpers
// ==========================================
function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function getParentPath(path) {
    if (!path || !path.includes('/')) return '';
    return path.substring(0, path.lastIndexOf('/'));
}

function getBaseName(path) {
    if (!path) return '';
    return path.includes('/') ? path.substring(path.lastIndexOf('/') + 1) : path;
}

function joinPath(parentPath, name) {
    return parentPath ? `${parentPath}/${name}` : name;
}

function formatDisplayTrackPath(path) {
    if (!path) return '';
    return State.libraryPath ? `${State.libraryPath}/${path}` : path;
}

function isPlaceholderMeta(val, placeholder) {
    if (!val || typeof val !== 'string') return true;
    const trimmed = val.trim();
    if (!trimmed) return true;
    return trimmed.toLowerCase() === placeholder.toLowerCase();
}

function extractYear(val) {
    if (val === null || val === undefined) return '';
    const m = String(val).match(/\b(19\d{2}|20\d{2})\b/);
    return m ? m[1] : '';
}

function stripDiscSuffix(album) {
    if (!album) return '';
    return album
        .replace(/\s*[-–—:,]?\s*[\(\[]?\b(?:disc|cd|disk|lp|side)\s*(?:\d+|[a-d]|[ivx]+)\b[\)\]]?\s*$/i, '')
        .trim();
}

function getDominantValue(counts) {
    let bestKey = '';
    let bestCount = 0;
    let total = 0;
    for (const [k, c] of counts.entries()) {
        total += c;
        if (c > bestCount || (c === bestCount && bestKey && k.length < bestKey.length)) {
            bestKey = k;
            bestCount = c;
        }
    }
    return { bestKey, bestCount, total, uniqueCount: counts.size };
}

// Derive sidebar/header display strings for a folder node.
// Structural parent folders keep their raw disk name; only leaf album folders adopt
// authoritative/embedded album titles and preserve user metadata alongside differing official names.
function getFolderDisplayParts(node) {
    if (!node) return { title: '', userAlbum: '', artist: '', year: '', displayTitle: '' };

    const hasChildFolders = Object.keys(node.children || {}).some(k => getAllFiles(node.children[k]).length > 0);
    // Never overwrite the title of parent/container folders with child album metadata
    if (hasChildFolders || node.files.length === 0) {
        return { title: node.name, userAlbum: '', artist: '', year: '', displayTitle: node.name };
    }

    const filesToInspect = node.files;
    const rawAlbumCounts = new Map();
    const cleanAlbumCounts = new Map();
    const authAlbumCounts = new Map();
    const artistCounts = new Map();
    const yearCounts = new Map();

    for (const f of filesToInspect) {
        const m = State.meta[f];
        if (!m) continue;
        const rawArtist = !isPlaceholderMeta(m.albumArtist, 'Unknown Artist') ? m.albumArtist : m.artist;
        const authArtistCompatible = isPlaceholderMeta(rawArtist, 'Unknown Artist') ||
            isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist') ||
            areArtistsCompatible(rawArtist, m.authoritativeArtist);

        if (!isPlaceholderMeta(m.album, 'Unknown Album')) {
            const rawAlbum = m.album.trim();
            rawAlbumCounts.set(rawAlbum, (rawAlbumCounts.get(rawAlbum) || 0) + 1);
            const baseAlbum = m.manual_meta
                ? rawAlbum
                : (truncateBeforeFirstDash(stripDiscSuffix(rawAlbum)) || stripDiscSuffix(rawAlbum) || rawAlbum);
            cleanAlbumCounts.set(baseAlbum, (cleanAlbumCounts.get(baseAlbum) || 0) + 1);
        }
        if (!m.use_local_meta_only && authArtistCompatible && !isPlaceholderMeta(m.authoritativeAlbum, 'Unknown Album')) {
            const authAlb = stripDiscSuffix(m.authoritativeAlbum.trim()) || m.authoritativeAlbum.trim();
            authAlbumCounts.set(authAlb, (authAlbumCounts.get(authAlb) || 0) + 1);
        }
        const artistCandidate = (!m.use_local_meta_only && !isPlaceholderMeta(m.authoritativeArtist, 'Unknown Artist') && authArtistCompatible)
            ? m.authoritativeArtist
            : rawArtist;
        if (!isPlaceholderMeta(artistCandidate, 'Unknown Artist')) {
            const cleanArt = artistCandidate.trim();
            artistCounts.set(cleanArt, (artistCounts.get(cleanArt) || 0) + 1);
        }
        const yr = extractYear((!m.use_local_meta_only && authArtistCompatible && m.authoritativeYear) ? m.authoritativeYear : m.year);
        if (yr) {
            yearCounts.set(yr, (yearCounts.get(yr) || 0) + 1);
        }
    }

    const rawAlbumStats = getDominantValue(rawAlbumCounts);
    const cleanAlbumStats = getDominantValue(cleanAlbumCounts);
    const authAlbumStats = getDominantValue(authAlbumCounts);
    const artistStats = getDominantValue(artistCounts);
    const yearStats = getDominantValue(yearCounts);
    const hasSingleArtist = !!(artistStats.bestKey &&
        artistStats.bestKey.toLowerCase() !== 'various artists' &&
        (artistStats.uniqueCount === 1 || artistStats.bestCount / Math.max(1, artistStats.total) >= 0.75));
    const singleArtist = hasSingleArtist ? artistStats.bestKey : '';
    const albumYear = yearStats.bestKey || extractYear(node.name);
    const userAlbum = rawAlbumStats.bestKey || '';

    const pickAlbumFromStats = (stats, map) => {
        if (stats.uniqueCount === 1) return stats.bestKey;
        if (stats.uniqueCount > 1 && (hasSingleArtist || stats.bestCount / Math.max(1, stats.total) >= 0.35)) {
            const keys = Array.from(map.keys()).sort((a, b) => a.length - b.length);
            const shortest = keys[0];
            const shortestLower = shortest.toLowerCase();
            return keys.every(k => k.toLowerCase().startsWith(shortestLower)) ? shortest : stats.bestKey;
        }
        return '';
    };

    // Prefer authoritative DB album name, falling back to user album truncated before first dash
    const chosenAlbum = pickAlbumFromStats(authAlbumStats, authAlbumCounts) || pickAlbumFromStats(cleanAlbumStats, cleanAlbumCounts);

    if (chosenAlbum) {
        return { title: chosenAlbum, userAlbum, artist: singleArtist, year: albumYear, displayTitle: chosenAlbum };
    }

    return { title: node.name, userAlbum, artist: singleArtist, year: albumYear, displayTitle: node.name };
}

function getFolderDisplayTitle(node) {
    return getFolderDisplayParts(node).displayTitle;
}

function updateTracksPaneHeader(pathOverride = null) {
    const folderPath = pathOverride !== null ? pathOverride : State.currentFolderPath;
    const titleEl = DOM.tracksPaneTitle || document.getElementById('tracks-pane-title');
    const folderEl = DOM.tracksPaneFolder || document.getElementById('tracks-pane-folder');
    const artistEl = DOM.tracksPaneArtist || document.getElementById('tracks-pane-artist');
    const coverEl = DOM.tracksHeaderCover || document.getElementById('tracks-header-cover');
    if (!titleEl) return;

    if (!State.dirHandle) {
        if (coverEl) {
            coverEl.classList.add('hidden');
            coverEl.removeAttribute('src');
        }
        if (folderEl) {
            folderEl.textContent = '';
            folderEl.classList.add('hidden');
        }
        if (artistEl) {
            artistEl.textContent = '';
            artistEl.classList.add('hidden');
        }
        titleEl.innerHTML = '<i class="fa-solid fa-music"></i> Tracks';
        return;
    }

    if (!folderPath || folderPath === '__all__') {
        if (coverEl) {
            coverEl.classList.add('hidden');
            coverEl.removeAttribute('src');
        }
        if (folderEl) {
            folderEl.textContent = '';
            folderEl.classList.add('hidden');
        }
        if (artistEl) {
            artistEl.textContent = '';
            artistEl.classList.add('hidden');
        }
        titleEl.innerHTML = '<i class="fa-solid fa-list-music"></i> All Tracks';
        return;
    }

    if (folderPath === '__direct__') {
        if (coverEl) {
            coverEl.classList.add('hidden');
            coverEl.removeAttribute('src');
        }
        if (folderEl) {
            folderEl.textContent = '';
            folderEl.classList.add('hidden');
        }
        if (artistEl) {
            artistEl.textContent = '';
            artistEl.classList.add('hidden');
        }
        titleEl.innerHTML = '<i class="fa-solid fa-folder-open"></i> [Root Tracks]';
        return;
    }

    const node = findNodeByPath(State.tree, folderPath);
    if (!node) return;

    const { title, userAlbum, artist, year } = getFolderDisplayParts(node);
    const artUrl = getEffectiveNodeArt(node);

    if (coverEl) {
        if (artUrl) {
            coverEl.src = artUrl;
            coverEl.classList.remove('hidden');
        } else {
            coverEl.classList.add('hidden');
            coverEl.removeAttribute('src');
        }
    }

    const safeTitle = escapeHtml(title);
    const showUserMeta = userAlbum && userAlbum.trim().toLowerCase() !== title.trim().toLowerCase();
    const userMetaHtml = showUserMeta
        ? ` <span class="tracks-header-user-meta" title="Embedded metadata album">${escapeHtml(userAlbum)}</span>`
        : '';

    if (artUrl) {
        titleEl.innerHTML = `<span title="${safeTitle}">${safeTitle}</span>${userMetaHtml}`;
    } else {
        titleEl.innerHTML = `<i class="fa-solid fa-record-vinyl"></i> <span title="${safeTitle}">${safeTitle}</span>${userMetaHtml}`;
    }

    if (folderEl) {
        if (node.name) {
            folderEl.textContent = node.name;
            folderEl.classList.remove('hidden');
        } else {
            folderEl.textContent = '';
            folderEl.classList.add('hidden');
        }
    }

    if (artistEl) {
        const showArtist = artist && artist.toLowerCase() !== title.toLowerCase();
        const subParts = [];
        if (showArtist) subParts.push(artist);
        if (year) subParts.push(year);
        if (subParts.length > 0) {
            artistEl.textContent = subParts.join(' | ');
            artistEl.classList.remove('hidden');
        } else {
            artistEl.textContent = '';
            artistEl.classList.add('hidden');
        }
    }
}

function updateAllTreeLabels() {
    document.querySelectorAll('[data-node-path]').forEach(el => {
        const path = el.getAttribute('data-node-path');
        const node = findNodeByPath(State.tree, path);
        if (!node) return;
        const row = Array.from(el.children).find(c => c.classList.contains('tree-row'));
        if (!row || row.querySelector('.inline-rename-input')) return;
        const labelEl = row.querySelector('.tree-label');
        const displayTitle = getFolderDisplayTitle(node);
        if (labelEl) {
            labelEl.textContent = displayTitle;
            labelEl.title = displayTitle;
        }
    });

    updateTracksPaneHeader();
}

function replacePathPrefix(path, oldPrefix, newPrefix) {
    if (!path) return path;
    if (path === oldPrefix) return newPrefix;
    if (path.startsWith(oldPrefix + '/')) {
        return newPrefix + path.slice(oldPrefix.length);
    }
    return path;
}

function findTreeNodeElement(path) {
    const items = DOM.treeRoot.querySelectorAll('[data-node-path]');
    for (const el of items) {
        if (el.getAttribute('data-node-path') === path) return el;
    }
    return null;
}

function findTreeRowElement(path) {
    const rows = DOM.treeRoot.querySelectorAll('.tree-row');
    for (const row of rows) {
        if (row.getAttribute('data-path') === path) return row;
    }
    return null;
}

// ==========================================
// Drag & Drop + File System Move/Rename
// ==========================================
function canDropTrackOnFolder(trackPath, targetFolderPath) {
    if (!trackPath) return false;
    return getParentPath(trackPath) !== targetFolderPath;
}

function canDropFolderOnFolder(srcFolderPath, targetFolderPath) {
    if (!srcFolderPath) return false;
    if (srcFolderPath === targetFolderPath) return false;
    if (targetFolderPath && targetFolderPath.startsWith(srcFolderPath + '/')) return false;
    if (getParentPath(srcFolderPath) === targetFolderPath) return false;
    return true;
}

function canDropPayloadOnTarget(payload, targetFolderPath) {
    if (!payload || !payload.path) return false;
    if (payload.type === 'track') {
        return canDropTrackOnFolder(payload.path, targetFolderPath);
    }
    if (payload.type === 'folder') {
        return canDropFolderOnFolder(payload.path, targetFolderPath);
    }
    return false;
}

function clearAllDropIndicators() {
    document.querySelectorAll('.tree-row.drop-target').forEach(el => el.classList.remove('drop-target'));
    if (DOM.treeContainer) DOM.treeContainer.classList.remove('drop-target-root');
}

function initTreeContainerDrop() {
    if (!DOM.treeContainer) return;

    DOM.treeContainer.addEventListener('dragover', (e) => {
        const payload = State.dragPayload;
        if (!payload || e.target.closest('.tree-row')) {
            DOM.treeContainer.classList.remove('drop-target-root');
            return;
        }
        if (canDropPayloadOnTarget(payload, '')) {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            clearAllDropIndicators();
            DOM.treeContainer.classList.add('drop-target-root');
        }
    });

    DOM.treeContainer.addEventListener('dragleave', (e) => {
        if (!e.relatedTarget || !DOM.treeContainer.contains(e.relatedTarget)) {
            DOM.treeContainer.classList.remove('drop-target-root');
        }
    });

    DOM.treeContainer.addEventListener('drop', async (e) => {
        if (e.target.closest('.tree-row')) return;
        const payload = State.dragPayload;
        DOM.treeContainer.classList.remove('drop-target-root');
        if (!payload || !canDropPayloadOnTarget(payload, '')) return;

        e.preventDefault();
        State.dragPayload = null;
        if (payload.type === 'track') {
            await moveOrRenameTrack(payload.path, '', getBaseName(payload.path), null);
        } else if (payload.type === 'folder') {
            await moveOrRenameFolder(payload.path, '', getBaseName(payload.path));
        }
    });
}

async function ensureReadWritePermission(targetHandle = State.dirHandle) {
    const handle = targetHandle || State.dirHandle;
    if (!handle) return false;
    try {
        let status = await handle.queryPermission({ mode: 'readwrite' });
        if (status !== 'granted') {
            status = await handle.requestPermission({ mode: 'readwrite' });
        }
        if (status !== 'granted') {
            showNotification('Write permission is required to modify files.', true);
            return false;
        }
        return true;
    } catch (e) {
        showNotification('Could not verify folder write permission: ' + e.message, true);
        return false;
    }
}

function validateEntryName(name) {
    const trimmed = (name || '').trim();
    if (!trimmed || trimmed === '.' || trimmed === '..') {
        return { valid: false, error: 'Name cannot be empty.' };
    }
    if (/[\/\\:*?"<>|\x00-\x1f]/.test(trimmed)) {
        return { valid: false, error: 'Name cannot contain / \\ : * ? " < > |' };
    }
    return { valid: true, name: trimmed };
}

async function findExistingEntry(dirHandle, targetName) {
    let exactMatch = null;
    let caseMatch = null;
    const lower = targetName.toLowerCase();
    for await (const entry of dirHandle.values()) {
        if (entry.name === targetName) {
            exactMatch = entry;
            break;
        }
        if (entry.name.toLowerCase() === lower) {
            caseMatch = entry;
        }
    }
    return { exactMatch, caseMatch };
}

async function copyFileToDirectory(srcFileHandle, destDirHandle, targetName) {
    const file = await srcFileHandle.getFile();
    const newHandle = await destDirHandle.getFileHandle(targetName, { create: true });
    const writable = await newHandle.createWritable();
    await file.stream().pipeTo(writable);
    return newHandle;
}

async function moveDirectoryContentsRecursive(srcDirHandle, destDirHandle) {
    // Snapshot entries before mutating srcDirHandle so directory iteration never skips items
    const entries = [];
    for await (const entry of srcDirHandle.values()) {
        entries.push(entry);
    }

    for (const entry of entries) {
        if (entry.kind === 'file') {
            await moveFileOnDisk(srcDirHandle, entry.name, entry, destDirHandle, entry.name, false);
        } else if (entry.kind === 'directory') {
            const subDest = await destDirHandle.getDirectoryHandle(entry.name, { create: true });
            await moveDirectoryContentsRecursive(entry, subDest);
            await srcDirHandle.removeEntry(entry.name);
        }
    }
}

async function moveFileOnDisk(srcParentHandle, oldName, fileHandle, destParentHandle, newName, sameDir) {
    const isCaseOnlyRename = sameDir && oldName.toLowerCase() === newName.toLowerCase() && oldName !== newName;

    if (!isCaseOnlyRename) {
        const { exactMatch, caseMatch } = await findExistingEntry(destParentHandle, newName);
        if (exactMatch || caseMatch) {
            throw new Error(`"${newName}" already exists in the destination folder.`);
        }
    }

    if (typeof fileHandle.move === 'function') {
        try {
            if (sameDir) {
                await fileHandle.move(newName);
            } else {
                await fileHandle.move(destParentHandle, newName);
            }
            return fileHandle;
        } catch (err) {
            const canFallback = err.name === 'NotSupportedError' || err.name === 'TypeError' || err.name === 'NotAllowedError';
            if (!canFallback) {
                throw err;
            }
            console.warn('[AliPlayer] Native fileHandle.move() blocked/unsupported, falling back to copy+delete:', err);
        }
    }

    if (isCaseOnlyRename) {
        const tmpName = `.__baseplayer_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const tmpHandle = await copyFileToDirectory(fileHandle, destParentHandle, tmpName);
        await srcParentHandle.removeEntry(oldName);
        const finalHandle = await copyFileToDirectory(tmpHandle, destParentHandle, newName);
        await destParentHandle.removeEntry(tmpName);
        return finalHandle;
    }

    const newHandle = await copyFileToDirectory(fileHandle, destParentHandle, newName);
    await srcParentHandle.removeEntry(oldName);
    return newHandle;
}

async function moveDirectoryOnDisk(srcParentHandle, oldName, srcDirHandle, destParentHandle, newName, sameDir) {
    const isCaseOnlyRename = sameDir && oldName.toLowerCase() === newName.toLowerCase() && oldName !== newName;

    if (!isCaseOnlyRename) {
        const { exactMatch, caseMatch } = await findExistingEntry(destParentHandle, newName);
        if (exactMatch || caseMatch) {
            throw new Error(`A folder or file named "${newName}" already exists in the destination.`);
        }
    }

    if (typeof srcDirHandle.move === 'function') {
        try {
            if (sameDir) {
                await srcDirHandle.move(newName);
            } else {
                await srcDirHandle.move(destParentHandle, newName);
            }
            return await destParentHandle.getDirectoryHandle(newName);
        } catch (err) {
            if (err.name !== 'NotSupportedError' && err.name !== 'TypeError') {
                throw err;
            }
            console.warn('[AliPlayer] Native directoryHandle.move() not supported, moving contents individually:', err);
        }
    }

    if (isCaseOnlyRename) {
        const tmpName = `.__baseplayer_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
        const tmpDir = await destParentHandle.getDirectoryHandle(tmpName, { create: true });
        await moveDirectoryContentsRecursive(srcDirHandle, tmpDir);
        await srcParentHandle.removeEntry(oldName, { recursive: true });
        const finalDir = await destParentHandle.getDirectoryHandle(newName, { create: true });
        await moveDirectoryContentsRecursive(tmpDir, finalDir);
        await destParentHandle.removeEntry(tmpName, { recursive: true });
        return finalDir;
    }

    const newDirHandle = await destParentHandle.getDirectoryHandle(newName, { create: true });
    await moveDirectoryContentsRecursive(srcDirHandle, newDirHandle);
    await srcParentHandle.removeEntry(oldName, { recursive: true });
    return newDirHandle;
}

function getExpandedNodePaths() {
    const paths = [];
    document.querySelectorAll('.tree-item.expanded').forEach(item => {
        const p = item.getAttribute('data-node-path');
        if (p) paths.push(p);
    });
    return paths;
}

function expandPathAndAncestors(targetPath, includeSelf = false) {
    if (!targetPath || targetPath === '__all__' || targetPath === '__direct__') return;
    const parts = targetPath.split('/');
    const limit = includeSelf ? parts.length : parts.length - 1;
    let current = '';
    for (let i = 0; i < limit; i++) {
        current = current ? `${current}/${parts[i]}` : parts[i];
        const itemEl = findTreeNodeElement(current);
        if (!itemEl) continue;
        const childrenContainer = Array.from(itemEl.children).find(c => c.classList.contains('tree-children'));
        const childrenInner = childrenContainer ? Array.from(childrenContainer.children).find(c => c.classList.contains('tree-children-inner')) : null;
        if (childrenContainer && (childrenInner ? childrenInner.children.length > 0 : childrenContainer.children.length > 0)) {
            itemEl.classList.add('expanded');
            childrenContainer.classList.add('expanded');
            const row = Array.from(itemEl.children).find(c => c.classList.contains('tree-row'));
            const icon = row ? row.querySelector('.tree-icon') : null;
            if (icon) {
                icon.classList.remove('fa-folder');
                icon.classList.add('fa-folder-open');
            }
        }
    }
}

function saveExpandedNodePaths() {
    try {
        localStorage.setItem('baseplayer_expanded_paths', JSON.stringify(getExpandedNodePaths()));
    } catch (e) {}
}

function renderTreePreservingState(expandedPaths = null, preferredSelection = null) {
    const savedExpanded = expandedPaths || getExpandedNodePaths();
    const targetSelection = preferredSelection !== null ? preferredSelection : State.currentFolderPath;
    const prevTreeScroll = DOM.treeContainer ? DOM.treeContainer.scrollTop : 0;
    const prevTracksScroll = DOM.tracksContainer ? DOM.tracksContainer.scrollTop : 0;

    renderTree();

    savedExpanded.forEach(p => expandPathAndAncestors(p, true));

    if (targetSelection) {
        expandPathAndAncestors(targetSelection, false);
        saveExpandedNodePaths();
        const row = findTreeRowElement(targetSelection);
        if (row) {
            if (targetSelection === '__all__') {
                selectExplorerRow(row, getAllFiles(State.tree), 'All Tracks', false, '__all__');
                if (DOM.treeContainer) DOM.treeContainer.scrollTop = prevTreeScroll;
                if (DOM.tracksContainer) DOM.tracksContainer.scrollTop = prevTracksScroll;
                return;
            }
            if (targetSelection === '__direct__') {
                const directFiles = [...State.tree.files].sort((a, b) =>
                    a.split('/').pop().localeCompare(b.split('/').pop(), undefined, { numeric: true, sensitivity: 'base' })
                );
                selectExplorerRow(row, directFiles, '[Root Tracks]', false, '__direct__');
                if (DOM.treeContainer) DOM.treeContainer.scrollTop = prevTreeScroll;
                if (DOM.tracksContainer) DOM.tracksContainer.scrollTop = prevTracksScroll;
                return;
            }
            const node = findNodeByPath(State.tree, targetSelection);
            if (node) {
                selectExplorerRow(row, getAllFiles(node), getFolderDisplayTitle(node), false, node.path);
                if (DOM.treeContainer) DOM.treeContainer.scrollTop = prevTreeScroll;
                if (DOM.tracksContainer) DOM.tracksContainer.scrollTop = prevTracksScroll;
                return;
            }
        }
    }

    saveExpandedNodePaths();
    autoSelectInitialFolder();
}

// Serialize all disk rename/move writes through a single FIFO promise chain so instant
// optimistic UI mutations settle in order without racing File System Access handles.
function enqueueDiskSync(taskFn) {
    pendingDiskOps++;
    suppressExternalDiskSync(1500);
    const run = async () => {
        try {
            await taskFn();
        } finally {
            pendingDiskOps = Math.max(0, pendingDiskOps - 1);
            suppressExternalDiskSync(1500);
        }
    };
    diskSyncChain = diskSyncChain.then(run, run);
    return diskSyncChain;
}

async function resyncLibraryFromDisk() {
    if (!State.dirHandle) return;
    const expanded = getExpandedNodePaths();
    const selected = State.currentFolderPath;
    const savedQueue = [...State.queue];
    const savedQueueIdx = State.queueIndex;

    State.files.clear();
    State.tree = { name: State.dirHandle.name, path: '', children: {}, files: [], images: [], artUrl: null, handle: State.dirHandle };
    await walkDirectory(State.dirHandle, State.tree, '');
    await resolveFolderLocalArt(State.tree);
    await refreshAllImageSignatures();

    State.queue = savedQueue.filter(p => State.files.has(p));
    if (State.queue.length === 0) {
        State.queueIndex = -1;
    } else if (savedQueueIdx >= State.queue.length) {
        State.queueIndex = State.queue.length - 1;
    }
    renderTreePreservingState(expanded, selected);
    renderQueue();
}

// ==========================================
// Automatic Disk Library Watcher & Live Sync
// ==========================================
let libraryObserver = null;
let diskWatchPollTimer = null;
let diskWatchSyncTimer = null;
let isDiskSyncRunning = false;
let pendingDiskSyncOpts = null;
let appDiskWriteSuppressionUntil = 0;
let isSavingFolderCover = false;
let lastKnownImageSignatures = new Map();
let lastKnownTrackSignatures = new Map();

function suppressExternalDiskSync(ms = 1500) {
    const until = Date.now() + ms;
    if (until > appDiskWriteSuppressionUntil) {
        appDiskWriteSuppressionUntil = until;
    }
}

function isIgnoredObserverFileName(name) {
    if (!name) return true;
    if (name === META_FILE_NAME || name === '.baseplayer_meta.json' || name === 'library_meta.json' || name === '.DS_Store') {
        return true;
    }
    if (name.startsWith('.__baseplayer_tmp_')) return true;
    if (/\.crswap(\s+\d+|\s*\(\d+\))?$/i.test(name)) return true;
    if (/^(\.)?baseplayer_meta(\s+\d+|\s*\(\d+\))?\.json$/i.test(name)) return true;
    return false;
}

function collectTreeFolders(node, map = new Map()) {
    if (!node) return map;
    map.set(node.path || '', node);
    for (const k in (node.children || {})) {
        collectTreeFolders(node.children[k], map);
    }
    return map;
}

async function computeNodeImageSignature(node, includeFileStat = false) {
    if (!node || !Array.isArray(node.images) || node.images.length === 0) return '';
    const namesKey = node.images.map(img => img.name).sort().join('|');
    if (!includeFileStat) return namesKey;
    const bestImg = pickPreferredLocalImage(node.images);
    if (!bestImg) return namesKey;
    try {
        const f = await bestImg.getFile();
        return `${namesKey}::${bestImg.name}:${f.size}:${f.lastModified}`;
    } catch (e) {
        return namesKey;
    }
}

async function refreshAllImageSignatures(rootNode = State.tree) {
    const folders = collectTreeFolders(rootNode);
    const nextSignatures = new Map();
    for (const [folderPath, node] of folders.entries()) {
        nextSignatures.set(folderPath, await computeNodeImageSignature(node, true));
    }
    lastKnownImageSignatures = nextSignatures;
}

function mergeDiskSyncOpts(a, b) {
    const base = a || {};
    const incoming = b || {};
    const mergedModified = new Set([
        ...(base.modifiedAudioPaths || []),
        ...(incoming.modifiedAudioPaths || [])
    ]);
    return {
        checkImageMtimes: Boolean(base.checkImageMtimes || incoming.checkImageMtimes),
        modifiedAudioPaths: Array.from(mergedModified)
    };
}

function scheduleDiskLibrarySync(options = {}) {
    if (!State.dirHandle) return;
    const { delayMs = 350, ...syncOpts } = options;
    pendingDiskSyncOpts = mergeDiskSyncOpts(pendingDiskSyncOpts, syncOpts);
    if (diskWatchSyncTimer) {
        clearTimeout(diskWatchSyncTimer);
    }
    diskWatchSyncTimer = setTimeout(() => {
        diskWatchSyncTimer = null;
        const opts = pendingDiskSyncOpts || {};
        pendingDiskSyncOpts = null;
        syncLibraryFromDisk(opts);
    }, delayMs);
}

function handleFileSystemObserverRecords(records) {
    if (!State.dirHandle || !Array.isArray(records) || records.length === 0) return;

    let hasRelevantRecord = false;
    let checkImageMtimes = false;
    const modifiedAudioPaths = [];

    for (const record of records) {
        if (!record) continue;
        if (record.type === 'errored' || record.type === 'unknown') {
            hasRelevantRecord = true;
            checkImageMtimes = true;
            continue;
        }
        const parts = Array.isArray(record.relativePathComponents) ? record.relativePathComponents : [];
        const leafName = parts.length > 0 ? parts[parts.length - 1] : '';
        if (leafName && isIgnoredObserverFileName(leafName)) {
            continue;
        }
        hasRelevantRecord = true;
        if (record.type === 'modified' && parts.length > 0) {
            const relPath = parts.join('/');
            const dotIdx = leafName.lastIndexOf('.');
            const ext = dotIdx !== -1 ? leafName.toLowerCase().substring(dotIdx) : '';
            if (IMAGE_EXTS.includes(ext)) {
                checkImageMtimes = true;
            } else if (AUDIO_EXTS.includes(ext)) {
                modifiedAudioPaths.push(relPath);
            }
        } else if (record.type === 'appeared' || record.type === 'disappeared' || record.type === 'moved') {
            checkImageMtimes = true;
        }
    }

    if (!hasRelevantRecord) return;
    const delayMs = (pendingDiskOps > 0 || isWritingFolderMeta || isSavingFolderCover || Date.now() < appDiskWriteSuppressionUntil)
        ? 1200
        : 350;
    scheduleDiskLibrarySync({ delayMs, checkImageMtimes, modifiedAudioPaths });
}

function stopDiskLibraryWatcher() {
    if (libraryObserver) {
        try {
            libraryObserver.disconnect();
        } catch (e) {}
        libraryObserver = null;
    }
    if (diskWatchPollTimer) {
        clearInterval(diskWatchPollTimer);
        diskWatchPollTimer = null;
    }
    if (diskWatchSyncTimer) {
        clearTimeout(diskWatchSyncTimer);
        diskWatchSyncTimer = null;
    }
    pendingDiskSyncOpts = null;
    lastKnownImageSignatures.clear();
    lastKnownTrackSignatures.clear();
}

async function startDiskLibraryWatcher(dirHandle) {
    stopDiskLibraryWatcher();
    if (!dirHandle) return;

    await refreshAllImageSignatures(State.tree);

    if (typeof FileSystemObserver === 'function') {
        try {
            libraryObserver = new FileSystemObserver((records) => {
                handleFileSystemObserverRecords(records);
            });
            await libraryObserver.observe(dirHandle, { recursive: true });
        } catch (err) {
            console.warn('[AliPlayer] FileSystemObserver unavailable, falling back to focus/poll sync:', err);
            libraryObserver = null;
        }
    }

    // Periodic lightweight directory check as fallback (or backup alongside FileSystemObserver)
    const pollMs = 5000;
    diskWatchPollTimer = setInterval(() => {
        if (!document.hidden && State.dirHandle === dirHandle) {
            scheduleDiskLibrarySync({ delayMs: 0, checkImageMtimes: false });
        }
    }, pollMs);
}

async function reconcileMovedAndRemovedTracks(addedTracks, removedTracks, candidateFiles) {
    const movedPathMap = new Map();
    const removedBySignature = new Map();

    for (const oldPath of removedTracks) {
        const m = State.meta[oldPath];
        const size = m && m.size ? m.size : 0;
        if (!size) continue;
        const key = `${getBaseName(oldPath)}::${size}`;
        if (!removedBySignature.has(key)) {
            removedBySignature.set(key, oldPath);
        } else {
            removedBySignature.set(key, null); // Ambiguous duplicate; treat as add/remove
        }
    }

    const trulyAddedTracks = [];
    for (const addedPath of addedTracks) {
        const handle = candidateFiles.get(addedPath);
        let size = 0;
        let lastModified = 0;
        if (handle) {
            try {
                const file = await handle.getFile();
                size = file.size;
                lastModified = file.lastModified;
                lastKnownTrackSignatures.set(addedPath, `${size}:${lastModified}`);
            } catch (e) {}
        }

        const sigKey = size > 0 ? `${getBaseName(addedPath)}::${size}` : '';
        const matchedOldPath = sigKey ? removedBySignature.get(sigKey) : null;
        if (matchedOldPath && !movedPathMap.has(matchedOldPath)) {
            removedBySignature.set(sigKey, null);
            movedPathMap.set(matchedOldPath, addedPath);

            const oldMeta = State.meta[matchedOldPath];
            if (oldMeta) {
                const migratedMeta = { ...oldMeta, path: addedPath, name: getBaseName(addedPath) };
                if (getParentPath(matchedOldPath) !== getParentPath(addedPath) && migratedMeta.artworkUrl && migratedMeta.artworkUrl.startsWith('blob:')) {
                    delete migratedMeta.artworkUrl;
                }
                delete State.meta[matchedOldPath];
                State.meta[addedPath] = migratedMeta;
                queueMetaDelete(matchedOldPath);
                queueMetaSave(addedPath);
            }
            if (State.decodedCache.has(matchedOldPath)) {
                State.decodedCache.set(addedPath, State.decodedCache.get(matchedOldPath));
                State.decodedCache.delete(matchedOldPath);
            }
        } else {
            const name = getBaseName(addedPath);
            const dotIdx = name.lastIndexOf('.');
            const ext = dotIdx !== -1 ? name.toLowerCase().substring(dotIdx) : '';
            if (!State.meta[addedPath]) {
                State.meta[addedPath] = { path: addedPath, name, ext, size, enriched: false };
            } else if (size > 0) {
                State.meta[addedPath].size = size;
            }
            trulyAddedTracks.push(addedPath);
        }
    }

    const trulyRemovedTracks = [];
    for (const oldPath of removedTracks) {
        if (movedPathMap.has(oldPath)) continue;
        trulyRemovedTracks.push(oldPath);
        delete State.meta[oldPath];
        lastKnownTrackSignatures.delete(oldPath);
        queueMetaDelete(oldPath);
        if (State.decodedCache.has(oldPath)) {
            const cached = State.decodedCache.get(oldPath);
            const cachedUrl = (cached && typeof cached === 'object') ? cached.url : cached;
            if (cachedUrl && typeof cachedUrl === 'string' && cachedUrl.startsWith('blob:')) {
                try { URL.revokeObjectURL(cachedUrl); } catch (e) {}
            }
            State.decodedCache.delete(oldPath);
        }
    }

    return { movedPathMap, trulyAddedTracks, trulyRemovedTracks };
}

function reconcileQueueAfterDiskSync(movedPathMap) {
    const prevPlayingPath = (State.queueIndex >= 0 && State.queueIndex < State.queue.length)
        ? State.queue[State.queueIndex]
        : null;
    const nextQueue = [];
    let nextQueueIndex = -1;

    for (let i = 0; i < State.queue.length; i++) {
        const p = State.queue[i];
        const mapped = movedPathMap.get(p) || p;
        if (State.files.has(mapped)) {
            if (i === State.queueIndex) {
                nextQueueIndex = nextQueue.length;
            }
            nextQueue.push(mapped);
        }
    }

    if (nextQueueIndex === -1 && nextQueue.length > 0 && State.queueIndex !== -1) {
        nextQueueIndex = Math.min(State.queueIndex, nextQueue.length - 1);
    }

    State.queue = nextQueue;
    State.queueIndex = nextQueueIndex;

    const curPath = (State.queueIndex >= 0 && State.queueIndex < State.queue.length)
        ? State.queue[State.queueIndex]
        : null;
    if (curPath) {
        const curMeta = State.meta[curPath];
        const curArt = getArtworkForTrack(curPath);
        const wasMoved = prevPlayingPath && movedPathMap.get(prevPlayingPath) === curPath;
        const wasReplaced = prevPlayingPath && prevPlayingPath !== curPath && !wasMoved;
        if ((wasMoved || wasReplaced) && curMeta) {
            DOM.npTitle.textContent = curMeta.title || curMeta.name;
            if (DOM.npPath) DOM.npPath.textContent = formatDisplayTrackPath(curPath);
            DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
        }
        DOM.npArt.src = curArt || NO_ART_SVG;
        syncNowPlayingDisplays();
        if (curMeta) updateMediaSession(curMeta, curArt || '');
    } else if (prevPlayingPath) {
        if (DOM.audio && !DOM.audio.paused) {
            DOM.audio.pause();
        }
        if (DOM.audio) DOM.audio.removeAttribute('src');
        DOM.npTitle.textContent = 'No track selected';
        if (DOM.npPath) DOM.npPath.textContent = '';
        DOM.npArtist.textContent = '—';
        if (DOM.npMeta) DOM.npMeta.textContent = '';
        DOM.npArt.src = NO_ART_SVG;
        syncNowPlayingDisplays();
        updateMediaSession(null, '');
    }
}

function resolveSelectionAfterDiskSync(prevSelection, movedPathMap) {
    if (!prevSelection) return prevSelection;
    if (prevSelection === '__all__' || prevSelection === '__direct__') return prevSelection;
    if (findNodeByPath(State.tree, prevSelection)) return prevSelection;

    for (const [oldPath, newPath] of movedPathMap.entries()) {
        if (oldPath.startsWith(prevSelection + '/')) {
            const newDir = getParentPath(newPath);
            if (newDir && findNodeByPath(State.tree, newDir)) {
                return newDir;
            }
        }
    }

    let candidate = getParentPath(prevSelection);
    while (candidate) {
        if (findNodeByPath(State.tree, candidate)) return candidate;
        candidate = getParentPath(candidate);
    }
    return '__all__';
}

async function enrichSyncedTracks(sessionId, dirHandle, tracksToParse, tracksForFolderLookup, modifiedSet) {
    if (tracksToParse.length === 0) return;

    let anyTagChanged = false;
    for (const trackPath of tracksToParse) {
        if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;
        const handle = State.files.get(trackPath);
        const meta = State.meta[trackPath];
        if (!handle || !meta) continue;
        const changed = await parseLocalTrackTags(trackPath, handle, meta, modifiedSet.has(trackPath));
        if (changed) {
            anyTagChanged = true;
            queueMetaSave(trackPath);
        }
    }
    if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;

    const folderPaths = new Set();
    for (const trackPath of tracksForFolderLookup) {
        folderPaths.add(getParentPath(trackPath));
    }
    for (const folderPath of folderPaths) {
        if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;
        const folderNode = findNodeByPath(State.tree, folderPath);
        if (folderNode) {
            await resolveMissingFolderArtwork(folderNode, false, false);
        }
    }
    if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;

    await flushMetaSaves({ disk: folderMetaDiskDirty });
    if (anyTagChanged || folderPaths.size > 0) {
        if (DOM.treeRoot && !DOM.treeRoot.querySelector('.inline-rename-input')) {
            renderTreePreservingState();
        } else {
            updateAllTreeThumbnails();
            updateAllTreeLabels();
            if (State.currentTracks.length > 0) {
                renderTracks(State.currentTracks);
            }
        }
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            const curArt = getArtworkForTrack(curPath);
            if (isValidArtworkUrl(curArt)) {
                DOM.npArt.src = curArt;
                syncNowPlayingDisplays();
                const curMeta = State.meta[curPath];
                if (curMeta) updateMediaSession(curMeta, curArt);
            }
        }
        renderQueue();
    }
}

async function syncLibraryFromDisk(options = {}) {
    const sessionId = librarySessionId;
    const dirHandle = State.dirHandle;
    if (!dirHandle) return;

    if (
        pendingDiskOps > 0 ||
        isWritingFolderMeta ||
        isSavingFolderCover ||
        State.dragPayload ||
        Date.now() < appDiskWriteSuppressionUntil ||
        document.querySelector('.inline-rename-input')
    ) {
        scheduleDiskLibrarySync({ ...options, delayMs: 900 });
        return;
    }

    if (isDiskSyncRunning) {
        pendingDiskSyncOpts = mergeDiskSyncOpts(pendingDiskSyncOpts, options);
        return;
    }

    isDiskSyncRunning = true;
    try {
        let perm = 'denied';
        try {
            perm = await dirHandle.queryPermission({ mode: 'read' });
        } catch (e) {}
        if (perm !== 'granted') return;

        const candidateFiles = new Map();
        const candidateTree = { name: dirHandle.name, path: '', children: {}, files: [], images: [], artUrl: null, handle: dirHandle };
        const candidateFolders = new Map();
        candidateFolders.set('', candidateTree);

        await walkDirectory(dirHandle, candidateTree, '', null, candidateFiles, null, candidateFolders);
        if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;

        const addedTracks = [];
        for (const path of candidateFiles.keys()) {
            if (!State.files.has(path)) addedTracks.push(path);
        }
        const removedTracks = [];
        for (const path of State.files.keys()) {
            if (!candidateFiles.has(path)) removedTracks.push(path);
        }

        const actuallyModifiedTracks = [];
        for (const modPath of (options.modifiedAudioPaths || [])) {
            if (!candidateFiles.has(modPath) || !State.files.has(modPath)) continue;
            try {
                const f = await candidateFiles.get(modPath).getFile();
                const sig = `${f.size}:${f.lastModified}`;
                if (lastKnownTrackSignatures.get(modPath) !== sig) {
                    lastKnownTrackSignatures.set(modPath, sig);
                    actuallyModifiedTracks.push(modPath);
                }
            } catch (e) {}
        }

        const oldFolders = collectTreeFolders(State.tree);
        const checkImageMtimes = Boolean(options.checkImageMtimes);
        const changedImageFolderPaths = [];
        const nextImageSignatures = new Map();

        for (const [folderPath, candNode] of candidateFolders.entries()) {
            const oldNode = oldFolders.get(folderPath);
            const prevSig = lastKnownImageSignatures.get(folderPath);
            const namesKey = candNode.images.map(img => img.name).sort().join('|');

            if (!oldNode) {
                if (candNode.images.length > 0) {
                    changedImageFolderPaths.push(folderPath);
                }
                continue;
            }

            if (prevSig === undefined) {
                const oldNamesKey = (oldNode.images || []).map(img => img.name).sort().join('|');
                if (namesKey !== oldNamesKey) {
                    changedImageFolderPaths.push(folderPath);
                }
            } else if (checkImageMtimes) {
                const nextFullSig = await computeNodeImageSignature(candNode, true);
                nextImageSignatures.set(folderPath, nextFullSig);
                if (nextFullSig !== prevSig) {
                    changedImageFolderPaths.push(folderPath);
                }
            } else if (namesKey !== prevSig.split('::')[0]) {
                changedImageFolderPaths.push(folderPath);
            }
        }

        const hasTrackOrStructureChanges = addedTracks.length > 0 || removedTracks.length > 0 || actuallyModifiedTracks.length > 0;
        if (!hasTrackOrStructureChanges && changedImageFolderPaths.length === 0) {
            if (checkImageMtimes) {
                lastKnownImageSignatures = nextImageSignatures;
            }
            return;
        }

        // Fast path: only local cover images changed on disk (no added/removed/modified tracks)
        if (!hasTrackOrStructureChanges) {
            for (const folderPath of changedImageFolderPaths) {
                const liveNode = findNodeByPath(State.tree, folderPath);
                const candNode = candidateFolders.get(folderPath);
                if (!liveNode || !candNode) continue;

                if (liveNode.artUrl && typeof liveNode.artUrl === 'string' && liveNode.artUrl.startsWith('blob:')) {
                    try { URL.revokeObjectURL(liveNode.artUrl); } catch (e) {}
                }
                liveNode.artUrl = null;
                liveNode.images = candNode.images;
                liveNode.handle = candNode.handle;
                await resolveSingleFolderLocalArt(liveNode);
                lastKnownImageSignatures.set(folderPath, await computeNodeImageSignature(liveNode, true));
                updateSubtreeArt(liveNode);
            }

            if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
                const curPath = State.queue[State.queueIndex];
                const curArt = getArtworkForTrack(curPath);
                DOM.npArt.src = curArt || NO_ART_SVG;
                syncNowPlayingDisplays();
                const curMeta = State.meta[curPath];
                if (curMeta) updateMediaSession(curMeta, curArt || '');
            }
            renderQueue();
            return;
        }

        // Tracks or folders changed: reconcile metadata, art, queue, and tree cleanly
        const expanded = getExpandedNodePaths();
        const prevSelection = State.currentFolderPath;
        const changedImageSet = new Set(changedImageFolderPaths);

        const { movedPathMap, trulyAddedTracks } = await reconcileMovedAndRemovedTracks(
            addedTracks,
            removedTracks,
            candidateFiles
        );

        const modifiedSet = new Set(actuallyModifiedTracks);
        for (const modPath of actuallyModifiedTracks) {
            const m = State.meta[modPath];
            if (m) {
                delete m.waveform;
                m.id3_parsed = false;
                m.audio_info_parsed = false;
            }
        }

        for (const [folderPath, candNode] of candidateFolders.entries()) {
            const oldNode = oldFolders.get(folderPath);
            if (oldNode && !changedImageSet.has(folderPath)) {
                candNode.artUrl = oldNode.artUrl;
            } else {
                if (oldNode && oldNode.artUrl && typeof oldNode.artUrl === 'string' && oldNode.artUrl.startsWith('blob:')) {
                    try { URL.revokeObjectURL(oldNode.artUrl); } catch (e) {}
                }
                await resolveSingleFolderLocalArt(candNode);
            }
            nextImageSignatures.set(folderPath, await computeNodeImageSignature(candNode, true));
        }

        for (const [oldFolderPath, oldNode] of oldFolders.entries()) {
            if (!candidateFolders.has(oldFolderPath) && oldNode.artUrl && typeof oldNode.artUrl === 'string' && oldNode.artUrl.startsWith('blob:')) {
                try { URL.revokeObjectURL(oldNode.artUrl); } catch (e) {}
            }
        }

        if (sessionId !== librarySessionId || State.dirHandle !== dirHandle) return;

        lastKnownImageSignatures = nextImageSignatures;
        State.files = candidateFiles;
        State.tree = candidateTree;

        reconcileQueueAfterDiskSync(movedPathMap);

        const targetSelection = resolveSelectionAfterDiskSync(prevSelection, movedPathMap);
        renderTreePreservingState(expanded, targetSelection);
        renderQueue();
        updateNowPlayingJumpToAlbum();

        const tracksToParse = [...trulyAddedTracks, ...actuallyModifiedTracks];
        if (tracksToParse.length > 0) {
            await enrichSyncedTracks(sessionId, dirHandle, tracksToParse, trulyAddedTracks, modifiedSet);
        } else {
            await flushMetaSaves({ disk: folderMetaDiskDirty });
        }
    } catch (err) {
        console.warn('[AliPlayer] Automatic disk library sync error:', err);
    } finally {
        isDiskSyncRunning = false;
        if (pendingDiskSyncOpts) {
            const queued = pendingDiskSyncOpts;
            pendingDiskSyncOpts = null;
            scheduleDiskLibrarySync({ ...queued, delayMs: 300 });
        }
    }
}

function repathSubtreeInMemory(node, oldPrefix, newPrefix, newName, subNodeMap = {}, relPrefix = '') {
    node.name = newName;
    node.path = newPrefix;
    subNodeMap[relPrefix] = node;

    node.files = node.files.map(oldFilePath => {
        const newFilePath = replacePathPrefix(oldFilePath, oldPrefix, newPrefix);
        if (oldFilePath !== newFilePath) {
            const handle = State.files.get(oldFilePath);
            if (handle) {
                State.files.delete(oldFilePath);
                State.files.set(newFilePath, handle);
            }
            if (State.meta[oldFilePath]) {
                const migratedMeta = { ...State.meta[oldFilePath], path: newFilePath };
                if (migratedMeta.artworkUrl && migratedMeta.artworkUrl.startsWith('blob:')) {
                    delete migratedMeta.artworkUrl;
                }
                delete State.meta[oldFilePath];
                State.meta[newFilePath] = migratedMeta;
                queueMetaDelete(oldFilePath);
                queueMetaSave(newFilePath);
            }
            if (State.decodedCache.has(oldFilePath)) {
                State.decodedCache.set(newFilePath, State.decodedCache.get(oldFilePath));
                State.decodedCache.delete(oldFilePath);
            }
        }
        return newFilePath;
    });

    for (const childKey of Object.keys(node.children)) {
        const childNode = node.children[childKey];
        const childNewPrefix = joinPath(newPrefix, childNode.name);
        const childRel = relPrefix ? `${relPrefix}/${childNode.name}` : childNode.name;
        repathSubtreeInMemory(childNode, oldPrefix, childNewPrefix, childNode.name, subNodeMap, childRel);
    }
    return subNodeMap;
}

async function refreshSubtreeHandlesFromDisk(dirHandle, subNodeMap, baseTreePath, relPrefix = '') {
    const node = subNodeMap[relPrefix];
    if (node) {
        node.handle = dirHandle;
        node.images = [];
    }
    for await (const entry of dirHandle.values()) {
        if (/^baseplayer_meta(\s+\d+|\s*\(\d+\))?\.json$/i.test(entry.name) || entry.name === '.baseplayer_meta.json' || entry.name === 'library_meta.json') {
            continue;
        }
        const entryRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (entry.kind === 'file') {
            const ext = entry.name.toLowerCase().substring(entry.name.lastIndexOf('.'));
            if (AUDIO_EXTS.includes(ext)) {
                const expectedPath = joinPath(baseTreePath, entryRel);
                if (State.files.has(expectedPath)) {
                    State.files.set(expectedPath, entry);
                }
            } else if (IMAGE_EXTS.includes(ext) && node) {
                node.images.push(entry);
            }
        } else if (entry.kind === 'directory') {
            await refreshSubtreeHandlesFromDisk(entry, subNodeMap, baseTreePath, entryRel);
        }
    }
    if (node && node.images.length > 0) {
        const bestImage = pickPreferredLocalImage(node.images);
        if (bestImage) {
            try {
                const imgFile = await bestImage.getFile();
                node.artUrl = URL.createObjectURL(imgFile);
                updateTreeNodeArt(node);
            } catch (e) {}
        }
    }
}

async function moveOrRenameTrack(oldPath, destFolderPath, newFileName, newTitle = null, options = {}) {
    const validation = validateEntryName(newFileName);
    if (!validation.valid) {
        showNotification(validation.error, true);
        return false;
    }
    const cleanFileName = validation.name;
    const newPath = joinPath(destFolderPath, cleanFileName);
    const isRename = newTitle !== null;

    if (newPath === oldPath && !isRename) return false;

    const fileHandle = State.files.get(oldPath);
    const oldParentPath = getParentPath(oldPath);
    const oldParentNode = findNodeByPath(State.tree, oldParentPath);
    const destNode = findNodeByPath(State.tree, destFolderPath);

    if (!fileHandle || !oldParentNode || !destNode || !oldParentNode.handle || !destNode.handle) {
        showNotification('Could not locate source or destination folder.', true);
        return false;
    }

    const oldFileName = getBaseName(oldPath);
    const sameDir = oldParentPath === destFolderPath;
    const isCaseOnlyRename = sameDir && oldFileName.toLowerCase() === cleanFileName.toLowerCase() && oldFileName !== cleanFileName;

    // Fast in-memory collision check before optimistic UI update
    if (newPath !== oldPath && !isCaseOnlyRename) {
        const lowerTarget = cleanFileName.toLowerCase();
        const fileCollision = destNode.files.some(p => getBaseName(p).toLowerCase() === lowerTarget);
        const dirCollision = Object.keys(destNode.children).some(k => k.toLowerCase() === lowerTarget);
        if (fileCollision || dirCollision) {
            showNotification(`"${cleanFileName}" already exists in the destination folder.`, true);
            return false;
        }
    }

    if (!(await ensureReadWritePermission())) return false;

    // 1. Instant Optimistic UI & State Update
    const expandedPaths = getExpandedNodePaths();
    if (!sameDir || newPath !== oldPath) {
        oldParentNode.files = oldParentNode.files.filter(p => p !== oldPath);
        if (!destNode.files.includes(newPath)) {
            destNode.files.push(newPath);
        }
    }

    State.files.delete(oldPath);
    State.files.set(newPath, fileHandle);

    const ext = cleanFileName.includes('.') ? cleanFileName.substring(cleanFileName.lastIndexOf('.')).toLowerCase() : (State.meta[oldPath]?.ext || '');
    const existingMeta = State.meta[oldPath] ? { ...State.meta[oldPath] } : { ext, size: 0, enriched: false };
    const prevTitle = existingMeta.title;
    if (oldPath !== newPath) {
        delete State.meta[oldPath];
        queueMetaDelete(oldPath);
    }
    queueMetaSave(newPath);
    existingMeta.path = newPath;
    existingMeta.name = cleanFileName;
    if (ext) existingMeta.ext = ext;
    if (!sameDir && existingMeta.artworkUrl && existingMeta.artworkUrl.startsWith('blob:')) {
        delete existingMeta.artworkUrl;
    }
    if (isRename) {
        existingMeta.title = newTitle;
        existingMeta.id3_parsed = true;
    }
    State.meta[newPath] = existingMeta;

    if (oldPath !== newPath && State.decodedCache.has(oldPath)) {
        State.decodedCache.set(newPath, State.decodedCache.get(oldPath));
        State.decodedCache.delete(oldPath);
    }

    if (oldPath !== newPath) {
        State.queue = State.queue.map(p => p === oldPath ? newPath : p);
    }

    if (State.queueIndex !== -1 && State.queue[State.queueIndex] === newPath) {
        DOM.npTitle.textContent = existingMeta.title || existingMeta.name;
        if (DOM.npPath) DOM.npPath.textContent = formatDisplayTrackPath(newPath);
        syncNowPlayingDisplays();
        updateMediaSession(existingMeta, getArtworkForTrack(newPath) || '');
    }

    renderTreePreservingState(expandedPaths);
    renderQueue();

    // 2. Async Background File System Sync & Confirmation
    const destLabel = destFolderPath ? getFolderDisplayTitle(destNode) : 'Library Root';
    const trackLabel = existingMeta.title || cleanFileName;

    enqueueDiskSync(async () => {
        try {
            if (newPath !== oldPath) {
                const liveFileHandle = await oldParentNode.handle.getFileHandle(oldFileName);
                const updatedHandle = await moveFileOnDisk(
                    oldParentNode.handle,
                    oldFileName,
                    liveFileHandle,
                    destNode.handle,
                    cleanFileName,
                    sameDir
                );
                if (State.files.has(newPath)) {
                    State.files.set(newPath, updatedHandle);
                }
            }

            await flushMetaSaves({ disk: true });

            if (isRename && sameDir) {
                showNotification(`Synced: Renamed track to "${newTitle || cleanFileName}".`);
            } else {
                showNotification(`Synced: Moved "${trackLabel}" to "${destLabel}".`);
            }
        } catch (err) {
            console.error('Failed to sync track to disk:', err);
            showNotification('Failed to sync track to disk: ' + err.message, true);
            await resyncLibraryFromDisk();
        }
    });

    if (!options.skipUndo) {
        const undoLabel = (isRename && sameDir) ? `rename "${trackLabel}"` : `move "${trackLabel}"`;
        pushUndoAction({
            label: undoLabel,
            undo: () => moveOrRenameTrack(newPath, oldParentPath, oldFileName, isRename ? (prevTitle || '') : null, { skipUndo: true }),
            redo: () => moveOrRenameTrack(oldPath, destFolderPath, cleanFileName, newTitle, { skipUndo: true })
        });
    }

    return true;
}

async function moveOrRenameFolder(oldFolderPath, destParentPath, newFolderName, options = {}) {
    const validation = validateEntryName(newFolderName);
    if (!validation.valid) {
        showNotification(validation.error, true);
        return false;
    }
    const cleanName = validation.name;

    if (destParentPath === oldFolderPath || (destParentPath && destParentPath.startsWith(oldFolderPath + '/'))) {
        showNotification('Cannot move a folder into itself or its subfolder.', true);
        return false;
    }

    const oldParentPath = getParentPath(oldFolderPath);
    const oldName = getBaseName(oldFolderPath);
    const newFolderPath = joinPath(destParentPath, cleanName);

    if (newFolderPath === oldFolderPath) return false;

    const oldParentNode = findNodeByPath(State.tree, oldParentPath);
    const oldNode = findNodeByPath(State.tree, oldFolderPath);
    const destParentNode = findNodeByPath(State.tree, destParentPath);

    if (!oldParentNode || !oldNode || !destParentNode || !oldParentNode.handle || !oldNode.handle || !destParentNode.handle) {
        showNotification('Could not locate folder handles.', true);
        return false;
    }

    const sameDir = oldParentPath === destParentPath;
    const isCaseOnlyRename = sameDir && oldName.toLowerCase() === cleanName.toLowerCase() && oldName !== cleanName;

    // Fast in-memory collision check before optimistic UI update
    if (!isCaseOnlyRename) {
        const lowerTarget = cleanName.toLowerCase();
        const dirCollision = Object.keys(destParentNode.children).some(k => k.toLowerCase() === lowerTarget);
        const fileCollision = destParentNode.files.some(p => getBaseName(p).toLowerCase() === lowerTarget);
        if (dirCollision || fileCollision) {
            showNotification(`A folder or file named "${cleanName}" already exists in the destination.`, true);
            return false;
        }
    }

    if (!(await ensureReadWritePermission())) return false;

    // 1. Instant Optimistic UI & State Update
    const expandedPaths = getExpandedNodePaths().map(p => replacePathPrefix(p, oldFolderPath, newFolderPath));

    delete oldParentNode.children[oldName];
    destParentNode.children[cleanName] = oldNode;

    const subNodeMap = repathSubtreeInMemory(oldNode, oldFolderPath, newFolderPath, cleanName);

    // Sweep any remaining meta/files/cache keys under oldPrefix
    const oldPrefix = oldFolderPath + '/';
    for (const key of Array.from(State.files.keys())) {
        if (key.startsWith(oldPrefix)) {
            const newKey = newFolderPath + '/' + key.slice(oldPrefix.length);
            State.files.set(newKey, State.files.get(key));
            State.files.delete(key);
        }
    }
    for (const key of Object.keys(State.meta)) {
        if (key.startsWith(oldPrefix)) {
            const newKey = newFolderPath + '/' + key.slice(oldPrefix.length);
            const migratedMeta = { ...State.meta[key], path: newKey };
            if (migratedMeta.artworkUrl && migratedMeta.artworkUrl.startsWith('blob:')) {
                delete migratedMeta.artworkUrl;
            }
            delete State.meta[key];
            State.meta[newKey] = migratedMeta;
            queueMetaDelete(key);
            queueMetaSave(newKey);
        }
    }
    for (const key of Array.from(State.decodedCache.keys())) {
        if (key.startsWith(oldPrefix)) {
            const newKey = newFolderPath + '/' + key.slice(oldPrefix.length);
            State.decodedCache.set(newKey, State.decodedCache.get(key));
            State.decodedCache.delete(key);
        }
    }

    State.queue = State.queue.map(p => replacePathPrefix(p, oldFolderPath, newFolderPath));

    if (State.currentFolderPath) {
        State.currentFolderPath = replacePathPrefix(State.currentFolderPath, oldFolderPath, newFolderPath);
    }
    const savedSelected = localStorage.getItem('baseplayer_last_selected_path');
    if (savedSelected) {
        const updatedSelected = replacePathPrefix(savedSelected, oldFolderPath, newFolderPath);
        if (updatedSelected !== savedSelected) {
            localStorage.setItem('baseplayer_last_selected_path', updatedSelected);
        }
    }

    if (State.queueIndex !== -1 && State.queue[State.queueIndex]?.startsWith(newFolderPath + '/')) {
        const curPath = State.queue[State.queueIndex];
        const curMeta = State.meta[curPath];
        const curArt = getArtworkForTrack(curPath);
        if (DOM.npPath) DOM.npPath.textContent = formatDisplayTrackPath(curPath);
        if (curArt) DOM.npArt.src = curArt;
        syncNowPlayingDisplays();
        if (curMeta) updateMediaSession(curMeta, curArt || '');
    }

    renderTreePreservingState(expandedPaths, State.currentFolderPath);
    renderQueue();

    // 2. Async Background File System Sync & Confirmation
    const destLabel = destParentPath ? getFolderDisplayTitle(destParentNode) : 'Library Root';

    enqueueDiskSync(async () => {
        try {
            const liveSrcDirHandle = await oldParentNode.handle.getDirectoryHandle(oldName);
            const newDirHandle = await moveDirectoryOnDisk(
                oldParentNode.handle,
                oldName,
                liveSrcDirHandle,
                destParentNode.handle,
                cleanName,
                sameDir
            );

            await refreshSubtreeHandlesFromDisk(newDirHandle, subNodeMap, oldNode.path, '');
            await flushMetaSaves({ disk: true });

            if (sameDir) {
                showNotification(`Synced: Renamed folder to "${cleanName}".`);
            } else {
                showNotification(`Synced: Moved "${cleanName}" to "${destLabel}".`);
            }
        } catch (err) {
            console.error('Failed to sync folder to disk:', err);
            showNotification('Failed to sync folder to disk: ' + err.message, true);
            await resyncLibraryFromDisk();
        }
    });

    if (!options.skipUndo) {
        const undoLabel = sameDir ? `rename folder "${cleanName}"` : `move folder "${cleanName}"`;
        pushUndoAction({
            label: undoLabel,
            undo: () => moveOrRenameFolder(newFolderPath, oldParentPath, oldName, { skipUndo: true }),
            redo: () => moveOrRenameFolder(oldFolderPath, destParentPath, cleanName, { skipUndo: true })
        });
    }

    return true;
}

function startInlineRenameInput({ containerEl, textEl, initialValue, draggableEl, onCommit }) {
    if (!containerEl || !textEl) return;
    if (containerEl.querySelector('.inline-rename-input')) return;

    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'inline-rename-input';
    input.value = initialValue;

    const wasDraggable = draggableEl ? draggableEl.draggable : false;
    if (draggableEl) draggableEl.draggable = false;

    const originalDisplay = textEl.style.display;
    textEl.style.display = 'none';
    textEl.parentNode.insertBefore(input, textEl.nextSibling);

    input.focus();
    input.select();

    let finished = false;
    const cleanup = () => {
        if (input.parentNode) input.remove();
        textEl.style.display = originalDisplay;
        if (draggableEl) draggableEl.draggable = wasDraggable;
    };

    const finish = async (commit) => {
        if (finished) return;
        finished = true;
        const rawVal = input.value;
        cleanup();
        if (!commit) return;
        const trimmed = rawVal.trim();
        if (!trimmed || trimmed === initialValue) return;
        await onCommit(trimmed);
    };

    input.addEventListener('click', (e) => e.stopPropagation());
    input.addEventListener('mousedown', (e) => e.stopPropagation());
    input.addEventListener('dblclick', (e) => e.stopPropagation());
    input.addEventListener('dragstart', (e) => {
        e.preventDefault();
        e.stopPropagation();
    });

    input.addEventListener('keydown', (e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
            e.preventDefault();
            finish(true);
        } else if (e.key === 'Escape') {
            e.preventDefault();
            finish(false);
        }
    });

    input.addEventListener('blur', () => {
        finish(true);
    });
}

function hasChildFolders(node) {
    if (!node || !node.children) return false;
    return Object.keys(node.children).length > 0;
}

function isLeafAlbumFolder(node) {
    if (!node || !node.files || node.files.length === 0) return false;
    return !Object.keys(node.children || {}).some(k => getAllFiles(node.children[k]).length > 0);
}

let pendingFolderImageTarget = null;

async function ensureSquareImageFile(file, ext) {
    const url = URL.createObjectURL(file);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Could not decode image.'));
            el.src = url;
        });
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) throw new Error('Image has empty dimensions.');
        if (w === h) return { file, cropped: false };

        const side = Math.min(w, h);
        const sx = Math.floor((w - side) / 2);
        const sy = Math.floor((h - side) / 2);
        const canvas = document.createElement('canvas');
        canvas.width = side;
        canvas.height = side;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, sx, sy, side, side, 0, 0, side, side);

        const targetMime = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
        const outBlob = await new Promise(resolve => canvas.toBlob(resolve, targetMime, 0.92));
        if (!outBlob) throw new Error('Could not crop image.');
        return {
            file: new File([outBlob], `cover${ext}`, { type: targetMime }),
            cropped: true
        };
    } finally {
        URL.revokeObjectURL(url);
    }
}

async function getAvailableArchiveImageName(dirHandle, ext) {
    const cleanExt = ext.startsWith('.') ? ext : `.${ext}`;
    const isFree = async (name) => {
        const { exactMatch, caseMatch } = await findExistingEntry(dirHandle, name);
        return !exactMatch && !caseMatch;
    };
    const candidate = `old${cleanExt}`;
    if (await isFree(candidate)) return candidate;
    let idx = 2;
    while (idx < 1000) {
        const nextName = `old_${idx}${cleanExt}`;
        if (await isFree(nextName)) return nextName;
        idx++;
    }
    return `old_${Date.now()}${cleanExt}`;
}

function getDroppedImageExt(file) {
    const mime = (file?.type || '').toLowerCase();
    const nameLower = (file?.name || '').toLowerCase();
    if (mime.includes('png') || nameLower.endsWith('.png')) return '.png';
    if (mime.includes('webp') || nameLower.endsWith('.webp')) return '.webp';
    if (mime.includes('jpeg') || mime.includes('jpg') || nameLower.endsWith('.jpg') || nameLower.endsWith('.jpeg')) return '.jpg';
    return '';
}

function isExternalImageDragEvent(e) {
    if (State.dragPayload) return false;
    const dt = e?.dataTransfer;
    if (!dt) return false;
    if (dt.items && dt.items.length > 0) {
        const matched = Array.from(dt.items).some(item => {
            if (item.kind === 'file') return !item.type || item.type.startsWith('image/');
            if (item.kind === 'string') return item.type === 'text/uri-list' || item.type === 'text/html';
            return false;
        });
        if (matched) return true;
    }
    if (dt.types) {
        const types = Array.from(dt.types);
        return types.includes('Files') || types.includes('text/uri-list') || types.includes('text/html');
    }
    return false;
}

function normalizeDroppedImageUrl(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    if (trimmed.startsWith('//')) return `https:${trimmed}`;
    if (/^(https?:|data:image\/|blob:)/i.test(trimmed)) return trimmed;
    return '';
}

function extractDroppedImageUrl(html, uriList, plain) {
    if (html) {
        try {
            const doc = new DOMParser().parseFromString(html, 'text/html');
            const img = doc.querySelector('img');
            if (img) {
                const src = normalizeDroppedImageUrl(img.getAttribute('src') || '');
                if (src) return src;
                const srcset = (img.getAttribute('srcset') || '').split(',')[0]?.trim().split(/\s+/)[0];
                const fromSrcset = normalizeDroppedImageUrl(srcset || '');
                if (fromSrcset) return fromSrcset;
            }
        } catch (err) {}
    }

    const candidateLines = `${uriList || ''}\n${plain || ''}`
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));

    for (const line of candidateLines) {
        const url = normalizeDroppedImageUrl(line);
        if (url && (/^data:image\//i.test(url) || /\.(jpe?g|png|webp|avif|gif)(\?|#|$)/i.test(url))) {
            return url;
        }
    }
    for (const line of candidateLines) {
        const url = normalizeDroppedImageUrl(line);
        if (url) return url;
    }
    return '';
}

async function convertImageBlobToSupportedFile(blob, fallbackExt = '.jpg') {
    const mime = (blob.type || '').toLowerCase();
    if (mime === 'image/png') return new File([blob], 'cover.png', { type: 'image/png' });
    if (mime === 'image/webp') return new File([blob], 'cover.webp', { type: 'image/webp' });
    if (mime === 'image/jpeg' || mime === 'image/jpg') return new File([blob], 'cover.jpg', { type: 'image/jpeg' });

    // Re-encode other browser image formats (e.g. avif/gif) via canvas so disk covers stay jpg/png/webp
    const bmpUrl = URL.createObjectURL(blob);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Could not decode image'));
            el.src = bmpUrl;
        });
        const canvas = document.createElement('canvas');
        canvas.width = img.naturalWidth || img.width;
        canvas.height = img.naturalHeight || img.height;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        const targetMime = fallbackExt === '.png' ? 'image/png' : (fallbackExt === '.webp' ? 'image/webp' : 'image/jpeg');
        const outBlob = await new Promise(resolve => canvas.toBlob(resolve, targetMime, 0.92));
        if (!outBlob) throw new Error('Image conversion failed');
        const outExt = targetMime === 'image/png' ? '.png' : (targetMime === 'image/webp' ? '.webp' : '.jpg');
        return new File([outBlob], `cover${outExt}`, { type: targetMime });
    } finally {
        URL.revokeObjectURL(bmpUrl);
    }
}

async function resolveExternalImageDropToFile({ files = [], html = '', uriList = '', plain = '' }) {
    if (files.length > 0) {
        const imgFile = files.find(f => getDroppedImageExt(f) || (f.type && f.type.startsWith('image/'))) || files[0];
        if (getDroppedImageExt(imgFile)) return imgFile;
        if (imgFile.type && imgFile.type.startsWith('image/')) {
            return convertImageBlobToSupportedFile(imgFile);
        }
        return imgFile;
    }

    const imageUrl = extractDroppedImageUrl(html, uriList, plain);
    if (!imageUrl) return null;

    let res;
    try {
        res = await fetch(imageUrl, { mode: 'cors' });
    } catch (err) {
        throw new Error('Site blocked direct image download (CORS). Try another source or save the image first.');
    }
    if (!res.ok) {
        throw new Error(`Could not fetch dropped image (HTTP ${res.status}).`);
    }
    const blob = await res.blob();
    if (blob.type && !blob.type.startsWith('image/')) {
        throw new Error('Dropped item did not resolve to an image.');
    }
    return convertImageBlobToSupportedFile(blob);
}

// Copy an uploaded/dropped image to any folder (parent directory or leaf album) as `cover.<ext>`,
// auto-cropping non-square images to a centered 1:1 square.
// If existing cover art is already present in that folder, renames existing cover art to `old.<ext>`.
async function saveFolderCoverImage(folderNode, file, options = {}) {
    if (!folderNode || !folderNode.handle || !file) return false;

    if (!(await ensureReadWritePermission(folderNode.handle))) return false;

    const ext = getDroppedImageExt(file);
    if (!ext) {
        showNotification('Please use a JPG, PNG, or WebP image file.', true);
        return false;
    }

    let finalFile = file;
    try {
        const prepared = await ensureSquareImageFile(file, ext);
        finalFile = prepared.file;
    } catch (err) {
        showNotification(err.message || 'Could not read image.', true);
        return false;
    }

    const targetFileName = `cover${ext}`;
    isSavingFolderCover = true;
    suppressExternalDiskSync(2000);

    try {
        // Refresh image handle list from disk first so we accurately detect any existing cover art
        const diskImages = [];
        for await (const entry of folderNode.handle.values()) {
            if (entry.kind === 'file') {
                const entryExt = entry.name.includes('.') ? entry.name.substring(entry.name.lastIndexOf('.')).toLowerCase() : '';
                if (IMAGE_EXTS.includes(entryExt)) {
                    diskImages.push(entry);
                }
            }
        }

        const activeArt = pickPreferredLocalImage(diskImages, true);

        // Also archive any existing file matching targetFileName if activeArt was another filename
        const toArchive = [];
        if (activeArt) toArchive.push(activeArt);
        const collidingTarget = diskImages.find(img => img.name.toLowerCase() === targetFileName.toLowerCase() && img !== activeArt && !/^old(?:[_\s.\-(]|$)/i.test(img.name));
        if (collidingTarget) toArchive.push(collidingTarget);

        let archivedAny = false;
        const archivedMoves = [];
        const remainingImages = [...diskImages];
        for (const existingImg of toArchive) {
            const origExt = existingImg.name.includes('.')
                ? existingImg.name.substring(existingImg.name.lastIndexOf('.')).toLowerCase()
                : '.jpg';
            const archiveName = await getAvailableArchiveImageName(folderNode.handle, origExt);
            const movedHandle = await moveFileOnDisk(
                folderNode.handle,
                existingImg.name,
                existingImg,
                folderNode.handle,
                archiveName,
                true
            );
            const idx = remainingImages.indexOf(existingImg);
            if (idx !== -1) remainingImages.splice(idx, 1, movedHandle);
            archivedMoves.push({ origName: existingImg.name, archiveName });
            archivedAny = true;
        }

        const coverHandle = await folderNode.handle.getFileHandle(targetFileName, { create: true });
        const writable = await coverHandle.createWritable();
        await writable.write(finalFile);
        await writable.close();

        const prevTrackArtMeta = {};
        if (Array.isArray(folderNode.files) && folderNode.files.length > 0) {
            for (const f of folderNode.files) {
                const m = State.meta[f];
                if (!m) continue;
                prevTrackArtMeta[f] = {
                    hasArt: Object.prototype.hasOwnProperty.call(m, 'artworkUrl'),
                    artworkUrl: m.artworkUrl,
                    hasScrubbed: Object.prototype.hasOwnProperty.call(m, 'art_scrubbed'),
                    art_scrubbed: m.art_scrubbed
                };
            }
        }

        folderNode.images = [coverHandle, ...remainingImages.filter(img => img.name.toLowerCase() !== targetFileName.toLowerCase())];
        folderNode.artUrl = URL.createObjectURL(finalFile);
        lastKnownImageSignatures.set(folderNode.path || '', await computeNodeImageSignature(folderNode, true));

        // For album folders containing direct tracks, clear stale per-track art overrides so
        // tracks table, queue, and Now Playing immediately reflect the new disk cover.
        let updatedTrackMeta = false;
        if (Array.isArray(folderNode.files) && folderNode.files.length > 0) {
            for (const f of folderNode.files) {
                const m = State.meta[f];
                if (!m) continue;
                if (m.artworkUrl || m.art_scrubbed) {
                    delete m.artworkUrl;
                    delete m.art_scrubbed;
                    queueMetaSave(f);
                    updatedTrackMeta = true;
                }
            }
            if (updatedTrackMeta) {
                await flushMetaSaves({ disk: true });
            }
        }

        updateSubtreeArt(folderNode);
        if (State.currentFolderPath === folderNode.path) {
            updateTracksPaneHeader(folderNode.path);
        }
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            if (!folderNode.path || curPath.startsWith(folderNode.path + '/') || (Array.isArray(folderNode.files) && folderNode.files.includes(curPath))) {
                const curArt = getArtworkForTrack(curPath);
                DOM.npArt.src = curArt || NO_ART_SVG;
                syncNowPlayingDisplays();
                const curMeta = State.meta[curPath];
                if (curMeta) updateMediaSession(curMeta, curArt || '');
            }
        }
        renderQueue();

        const displayLabel = getFolderDisplayTitle(folderNode) || folderNode.name;

        if (!options.skipUndo) {
            const writtenBlob = new Blob([await finalFile.arrayBuffer()], { type: finalFile.type || 'image/jpeg' });
            const folderPath = folderNode.path;
            pushUndoAction({
                label: `artwork change (${displayLabel})`,
                undo: () => enqueueDiskSync(async () => {
                    const node = findNodeByPath(State.tree, folderPath);
                    if (!node || !node.handle) return;
                    if (!(await ensureReadWritePermission(node.handle))) return;

                    try {
                        await node.handle.removeEntry(targetFileName);
                    } catch (remErr) {
                        if (remErr.name !== 'NotFoundError') throw remErr;
                    }

                    for (let i = archivedMoves.length - 1; i >= 0; i--) {
                        const { origName, archiveName } = archivedMoves[i];
                        try {
                            const archHandle = await node.handle.getFileHandle(archiveName);
                            await moveFileOnDisk(node.handle, archiveName, archHandle, node.handle, origName, true);
                        } catch (mvErr) {
                            console.warn('Could not restore archived cover image:', mvErr);
                        }
                    }

                    const refreshedImages = [];
                    for await (const entry of node.handle.values()) {
                        if (entry.kind === 'file') {
                            const eExt = entry.name.includes('.') ? entry.name.substring(entry.name.lastIndexOf('.')).toLowerCase() : '';
                            if (IMAGE_EXTS.includes(eExt)) {
                                refreshedImages.push(entry);
                            }
                        }
                    }
                    node.images = refreshedImages;
                    if (node.artUrl && node.artUrl.startsWith('blob:')) {
                        URL.revokeObjectURL(node.artUrl);
                    }
                    node.artUrl = null;
                    await resolveFolderLocalArt(node);
                    lastKnownImageSignatures.set(node.path || '', await computeNodeImageSignature(node, true));

                    let restoredMeta = false;
                    for (const [f, prev] of Object.entries(prevTrackArtMeta)) {
                        const m = State.meta[f];
                        if (!m) continue;
                        if (prev.hasArt) m.artworkUrl = prev.artworkUrl;
                        else delete m.artworkUrl;
                        if (prev.hasScrubbed) m.art_scrubbed = prev.art_scrubbed;
                        else delete m.art_scrubbed;
                        queueMetaSave(f);
                        restoredMeta = true;
                    }
                    if (restoredMeta) {
                        await flushMetaSaves({ disk: true });
                    }

                    updateSubtreeArt(node);
                    if (State.currentFolderPath === node.path) {
                        updateTracksPaneHeader(node.path);
                    }
                    if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
                        const curPath = State.queue[State.queueIndex];
                        const curArt = getArtworkForTrack(curPath);
                        DOM.npArt.src = curArt || NO_ART_SVG;
                        syncNowPlayingDisplays();
                        const curMeta = State.meta[curPath];
                        if (curMeta) updateMediaSession(curMeta, curArt || '');
                    }
                    renderQueue();
                }),
                redo: () => enqueueDiskSync(async () => {
                    const node = findNodeByPath(State.tree, folderPath);
                    if (!node) return;
                    const redoFile = new File([writtenBlob], targetFileName, { type: writtenBlob.type || 'image/jpeg' });
                    await saveFolderCoverImage(node, redoFile, { skipUndo: true });
                })
            });
        }

        showNotification(
            archivedAny
                ? `Updated artwork for "${displayLabel}" (previous cover renamed to old).`
                : `Saved artwork for "${displayLabel}".`
        );
        return true;
    } catch (err) {
        console.error('Failed to save folder artwork:', err);
        showNotification('Failed to save folder artwork: ' + err.message, true);
        return false;
    } finally {
        isSavingFolderCover = false;
        suppressExternalDiskSync(2000);
    }
}

async function uploadParentFolderImage(folderNode, file) {
    if (!folderNode || !hasChildFolders(folderNode)) {
        showNotification('Folder image upload is for parent folders with child folders.', true);
        return false;
    }
    return saveFolderCoverImage(folderNode, file);
}

// Rename a leaf album folder strictly inside the app (updating local album metadata without
// altering the real filesystem folder name). Copies active scanned artist/year to local first.
async function renameAlbumFolderInApp(node, rawNewTitle) {
    const cleanTitle = (rawNewTitle || '').replace(/\s+/g, ' ').trim();
    if (!node || !cleanTitle) return false;

    const trackPaths = getAllFiles(node).filter(p => State.meta[p]);
    if (trackPaths.length === 0) return false;

    const beforeSnapshot = snapshotMetaMap(trackPaths);
    let updatedCount = 0;
    for (const path of trackPaths) {
        const meta = State.meta[path];
        if (!meta) continue;

        // If scanned metadata is currently active, copy its artist/year into local metadata first
        if (!meta.use_local_meta_only) {
            const rawArtist = !isPlaceholderMeta(meta.albumArtist, 'Unknown Artist') ? meta.albumArtist : meta.artist;
            const authArtistOk = isPlaceholderMeta(rawArtist, 'Unknown Artist') ||
                isPlaceholderMeta(meta.authoritativeArtist, 'Unknown Artist') ||
                areArtistsCompatible(rawArtist, meta.authoritativeArtist);

            if (authArtistOk && !isPlaceholderMeta(meta.authoritativeArtist, 'Unknown Artist')) {
                meta.artist = meta.authoritativeArtist;
                meta.editedArtist = meta.authoritativeArtist;
            }
            if (authArtistOk && meta.authoritativeYear) {
                const yr = extractYear(meta.authoritativeYear) || String(meta.authoritativeYear);
                if (yr) {
                    meta.year = yr;
                    meta.editedYear = yr;
                    meta.year_scrubbed = true;
                }
            }
        }

        meta.album = cleanTitle;
        meta.editedAlbum = cleanTitle;
        meta.manual_meta = true;
        meta.preferExactAlbumTitle = true;
        meta.use_local_meta_only = true;
        meta.auth_checked = true;
        meta.auth_checked_v2 = true;
        meta.auth_checked_v3 = true;

        delete meta.authoritativeAlbum;
        delete meta.authoritativeArtist;
        delete meta.authoritativeYear;
        delete meta.meta_scrubbed;
        delete meta.meta_scrubbed_v2;
        delete meta.meta_scrubbed_v3;

        queueMetaSave(path);
        updatedCount++;
    }

    if (updatedCount > 0) {
        await flushMetaSaves({ disk: true });
        renderTreePreservingState();
        if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
            const curPath = State.queue[State.queueIndex];
            if (trackPaths.includes(curPath)) {
                const curMeta = State.meta[curPath];
                const curArt = getArtworkForTrack(curPath);
                if (curMeta) {
                    DOM.npTitle.textContent = curMeta.title || curMeta.name;
                    DOM.npArtist.textContent = curMeta.artist || 'Unknown Artist';
                    updateMediaSession(curMeta, curArt || '');
                }
            }
        }
        syncNowPlayingDisplays();
        renderQueue();
        const afterSnapshot = snapshotMetaMap(trackPaths);
        pushUndoAction({
            label: `rename album "${cleanTitle}"`,
            undo: () => restoreMetaSnapshot(beforeSnapshot),
            redo: () => restoreMetaSnapshot(afterSnapshot)
        });
        showNotification(`Renamed album to "${cleanTitle}" (disk folder unchanged).`);
    }
    return true;
}

function startInlineFolderRename(rowEl, node) {
    if (!rowEl || !node || !node.path) return;
    const labelEl = rowEl.querySelector('.tree-label');
    if (!labelEl) return;

    const isAlbumLeaf = isLeafAlbumFolder(node);
    const initialValue = isAlbumLeaf
        ? (getFolderDisplayParts(node).displayTitle || node.name)
        : node.name;

    startInlineRenameInput({
        containerEl: rowEl,
        textEl: labelEl,
        initialValue,
        draggableEl: rowEl,
        onCommit: async (newName) => {
            if (isAlbumLeaf) {
                await renameAlbumFolderInApp(node, newName);
            } else {
                await moveOrRenameFolder(node.path, getParentPath(node.path), newName);
            }
        }
    });
}

function startInlineTrackRename(trEl, trackPath) {
    if (!trEl || !trackPath) return;
    const titleCell = trEl.children[1];
    if (!titleCell) return;

    const meta = State.meta[trackPath] || { name: getBaseName(trackPath), ext: '' };
    const oldFileName = getBaseName(trackPath);
    const origExt = meta.ext || (oldFileName.includes('.') ? oldFileName.substring(oldFileName.lastIndexOf('.')) : '');
    const strippedFileName = origExt && oldFileName.toLowerCase().endsWith(origExt.toLowerCase())
        ? oldFileName.slice(0, -origExt.length)
        : oldFileName;
    const initialValue = meta.title || strippedFileName;

    let span = titleCell.querySelector('.track-title-text');
    if (!span) {
        span = document.createElement('span');
        span.className = 'track-title-text';
        span.textContent = titleCell.textContent;
        titleCell.textContent = '';
        titleCell.appendChild(span);
    }

    startInlineRenameInput({
        containerEl: titleCell,
        textEl: span,
        initialValue,
        draggableEl: trEl,
        onCommit: async (enteredName) => {
            const matchedExt = AUDIO_EXTS.find(ext => enteredName.toLowerCase().endsWith(ext));
            const newFileName = matchedExt ? enteredName : `${enteredName}${origExt}`;
            const newTitle = matchedExt
                ? (enteredName.slice(0, -matchedExt.length).trim() || enteredName)
                : enteredName;
            await moveOrRenameTrack(trackPath, getParentPath(trackPath), newFileName, newTitle);
        }
    });
}

// ==========================================
// UI Rendering - Explorer (Contents at Top Level)
// ==========================================
function renderTree() {
    cancelTreeScrollAnim();
    DOM.treeRoot.innerHTML = '';
    
    const childKeys = Object.keys(State.tree.children);
    const hasDirectFiles = State.tree.files.length > 0;
    
    if (childKeys.length === 0 && !hasDirectFiles) {
        DOM.treeRoot.innerHTML = '<div class="empty-state" style="padding: 20px 0;"><p>No audio files or folders found.</p></div>';
        return;
    }
    
    // 1. "All Library Tracks" item at top
    const allFiles = getAllFiles(State.tree);
    if (allFiles.length > 0) {
        const allItem = document.createElement('div');
        allItem.className = 'tree-item';
        allItem.innerHTML = `
            <div class="tree-row selected" data-path="__all__">
                <span class="tree-expander empty"></span>
                <div class="tree-thumbnail-placeholder"><i class="fa-solid fa-list-music"></i></div>
                <span class="tree-label">All Tracks</span>
                <span class="tree-count">${allFiles.length}</span>
            </div>
        `;
        const row = allItem.querySelector('.tree-row');
        row.addEventListener('click', () => {
            collapseUnrelatedBranches('__all__');
            selectExplorerRow(row, allFiles, 'All Tracks', false, '__all__');
            localStorage.setItem('baseplayer_last_selected_path', '__all__');
            saveExpandedNodePaths();
            if (window.innerWidth < NARROW_DECK_BREAKPOINT) {
                setActiveDeckView('tracks');
            }
        });
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, { type: 'folder', tracks: allFiles, title: 'All Tracks' });
        });
        DOM.treeRoot.appendChild(allItem);
    }
    
    // 2. Direct tracks inside root
    if (hasDirectFiles && childKeys.length > 0) {
        const directFiles = [...State.tree.files].sort((a, b) => 
            a.split('/').pop().localeCompare(b.split('/').pop(), undefined, { numeric: true, sensitivity: 'base' })
        );
        const directItem = document.createElement('div');
        directItem.className = 'tree-item';
        directItem.innerHTML = `
            <div class="tree-row" data-path="__direct__">
                <span class="tree-expander empty"></span>
                <div class="tree-thumbnail-placeholder"><i class="fa-solid fa-folder-open"></i></div>
                <span class="tree-label">[Root Tracks]</span>
                <span class="tree-count">${directFiles.length}</span>
            </div>
        `;
        const row = directItem.querySelector('.tree-row');
        row.addEventListener('click', () => {
            collapseUnrelatedBranches('__direct__');
            selectExplorerRow(row, directFiles, '[Root Tracks]', false, '__direct__');
            localStorage.setItem('baseplayer_last_selected_path', '__direct__');
            saveExpandedNodePaths();
            if (window.innerWidth < NARROW_DECK_BREAKPOINT) {
                setActiveDeckView('tracks');
            }
        });
        row.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, { type: 'folder', tracks: directFiles, title: '[Root Tracks]' });
        });

        // Allow dropping tracks or nested folders onto [Root Tracks] to move to library root
        let rootEnterCount = 0;
        row.addEventListener('dragenter', (e) => {
            if (!canDropPayloadOnTarget(State.dragPayload, '')) return;
            e.preventDefault();
            rootEnterCount++;
            clearAllDropIndicators();
            row.classList.add('drop-target');
        });
        row.addEventListener('dragover', (e) => {
            if (!canDropPayloadOnTarget(State.dragPayload, '')) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            row.classList.add('drop-target');
        });
        row.addEventListener('dragleave', () => {
            rootEnterCount = Math.max(0, rootEnterCount - 1);
            if (rootEnterCount === 0) row.classList.remove('drop-target');
        });
        row.addEventListener('drop', async (e) => {
            e.preventDefault();
            e.stopPropagation();
            rootEnterCount = 0;
            row.classList.remove('drop-target');
            const payload = State.dragPayload;
            State.dragPayload = null;
            if (!canDropPayloadOnTarget(payload, '')) return;
            if (payload.type === 'track') {
                await moveOrRenameTrack(payload.path, '', getBaseName(payload.path), null);
            } else if (payload.type === 'folder') {
                await moveOrRenameFolder(payload.path, '', getBaseName(payload.path));
            }
        });

        DOM.treeRoot.appendChild(directItem);
    }
    
    // 3. Child folders directly at the top level (only folders containing music files)
    const validTopKeys = childKeys.filter(key => {
        const tracks = getAllFiles(State.tree.children[key]);
        return tracks && tracks.length > 0;
    });

    validTopKeys.sort((a, b) =>
        compareFolderNodes(State.tree.children[a], State.tree.children[b])
    ).forEach(key => {
        const childNode = State.tree.children[key];
        const el = createTreeNode(childNode);
        if (el) DOM.treeRoot.appendChild(el);
    });
}

let treeScrollAnimId = null;
let treeScrollAbortCleanup = null;

function cancelTreeScrollAnim() {
    if (treeScrollAnimId !== null) {
        cancelAnimationFrame(treeScrollAnimId);
        treeScrollAnimId = null;
    }
    if (treeScrollAbortCleanup) {
        treeScrollAbortCleanup();
        treeScrollAbortCleanup = null;
    }
}

function measureCollapsingBranches(targetPath, targetItemEl) {
    const candidates = [];
    document.querySelectorAll('.tree-item.expanded').forEach(item => {
        const itemPath = item.getAttribute('data-node-path');
        if (!itemPath) return;
        const isAncestorOrSelf = targetPath && (targetPath === itemPath || targetPath.startsWith(itemPath + '/'));
        if (!isAncestorOrSelf) candidates.push(item);
    });

    const candidateSet = new Set(candidates);
    const topmost = candidates.filter(item => {
        let p = item.parentElement;
        while (p) {
            if (candidateSet.has(p)) return false;
            p = p.parentElement;
        }
        return true;
    });

    let collapsedAbove = 0;
    let totalCollapsed = 0;
    topmost.forEach(item => {
        const cc = Array.from(item.children).find(c => c.classList.contains('tree-children'));
        const h = cc ? cc.getBoundingClientRect().height : 0;
        totalCollapsed += h;
        if (targetItemEl && !item.contains(targetItemEl) && (item.compareDocumentPosition(targetItemEl) & Node.DOCUMENT_POSITION_FOLLOWING)) {
            collapsedAbove += h;
        }
    });

    return { collapsedAbove, totalCollapsed };
}

function alignExpandedFolderInView(itemEl, childrenContainer, collapseMetrics) {
    const container = DOM.treeContainer;
    if (!container || !itemEl || !childrenContainer) return;

    cancelTreeScrollAnim();

    const childrenInner = Array.from(childrenContainer.children).find(c => c.classList.contains('tree-children-inner'));
    const containerRect = container.getBoundingClientRect();
    const itemRect = itemEl.getBoundingClientRect();
    const currentChildrenHeight = childrenContainer.getBoundingClientRect().height;
    const fullChildrenHeight = childrenInner ? childrenInner.scrollHeight : 0;
    const baseItemHeight = Math.max(0, itemRect.height - currentChildrenHeight);
    const finalItemHeight = baseItemHeight + fullChildrenHeight;

    const currentItemTopInScroll = (itemRect.top - containerRect.top) + container.scrollTop;
    const finalItemTop = Math.max(0, currentItemTopInScroll - (collapseMetrics ? collapseMetrics.collapsedAbove : 0));
    const finalItemBottom = finalItemTop + finalItemHeight;

    const topPad = parseFloat(getComputedStyle(container).paddingTop) || 0;
    const totalCollapsed = collapseMetrics ? collapseMetrics.totalCollapsed : 0;
    const heightDelta = Math.max(0, fullChildrenHeight - currentChildrenHeight);
    const projectedScrollHeight = Math.max(container.clientHeight, container.scrollHeight - totalCollapsed + heightDelta);
    const projectedMaxScroll = Math.max(0, projectedScrollHeight - container.clientHeight);
    const effectiveViewTop = Math.min(container.scrollTop, projectedMaxScroll);
    const effectiveViewBottom = effectiveViewTop + container.clientHeight;

    const fitsInView = finalItemTop >= effectiveViewTop + Math.max(2, topPad - 10) && finalItemBottom <= effectiveViewBottom - 4;
    if (fitsInView) return;

    const prefersReducedMotion = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReducedMotion) {
        const targetTop = Math.max(0, finalItemTop - topPad);
        container.scrollTop = Math.min(projectedMaxScroll, targetTop);
        return;
    }

    const onUserScroll = () => cancelTreeScrollAnim();
    container.addEventListener('wheel', onUserScroll, { passive: true, once: true });
    container.addEventListener('touchstart', onUserScroll, { passive: true, once: true });
    treeScrollAbortCleanup = () => {
        container.removeEventListener('wheel', onUserScroll);
        container.removeEventListener('touchstart', onUserScroll);
    };

    const duration = 260;
    const startTime = performance.now();
    const startScrollTop = container.scrollTop;

    const step = (now) => {
        if (!itemEl.isConnected || !container.isConnected) {
            cancelTreeScrollAnim();
            return;
        }
        const elapsed = now - startTime;
        const rawProgress = Math.min(1, elapsed / duration);
        const eased = 1 - Math.pow(1 - rawProgress, 3);

        const liveContainerRect = container.getBoundingClientRect();
        const liveItemRect = itemEl.getBoundingClientRect();
        const liveItemTopInScroll = (liveItemRect.top - liveContainerRect.top) + container.scrollTop;
        const desiredTop = Math.max(0, liveItemTopInScroll - topPad);
        const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);

        const interpolated = startScrollTop + (desiredTop - startScrollTop) * eased;
        container.scrollTop = Math.min(maxScroll, interpolated);

        if (rawProgress < 1) {
            treeScrollAnimId = requestAnimationFrame(step);
        } else {
            container.scrollTop = Math.min(maxScroll, desiredTop);
            cancelTreeScrollAnim();
        }
    };

    treeScrollAnimId = requestAnimationFrame(step);
}

function collapseUnrelatedBranches(targetPath) {
    const expandedItems = document.querySelectorAll('.tree-item.expanded');
    expandedItems.forEach(item => {
        const itemPath = item.getAttribute('data-node-path');
        if (!itemPath) return;
        
        // If targetPath is not this node and not a descendant of this node, collapse it
        const isAncestorOrSelf = targetPath && (targetPath === itemPath || targetPath.startsWith(itemPath + '/'));
        if (!isAncestorOrSelf) {
            collapseTreeNode(item);
        }
    });
}

function collapseTreeNode(itemEl) {
    itemEl.classList.remove('expanded');
    
    const childrenContainer = Array.from(itemEl.children).find(c => c.classList.contains('tree-children'));
    if (childrenContainer) {
        childrenContainer.classList.remove('expanded');
    }
    
    const row = Array.from(itemEl.children).find(c => c.classList.contains('tree-row'));
    if (row) {
        const icon = row.querySelector('.tree-icon');
        if (icon && icon.classList.contains('fa-folder-open')) {
            icon.classList.remove('fa-folder-open');
            icon.classList.add('fa-folder');
        }
    }
    
    // Recursively collapse any nested subfolders
    itemEl.querySelectorAll('.tree-item.expanded').forEach(subItem => {
        collapseTreeNode(subItem);
    });
}

function createTreeNode(node) {
    const allTracks = getAllFiles(node);
    // If a folder is empty or does not contain music files, do not display it
    if (!allTracks || allTracks.length === 0) {
        return null;
    }

    const div = document.createElement('div');
    div.className = 'tree-item';
    div.setAttribute('data-node-path', node.path);
    
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.setAttribute('data-path', node.path);
    
    // Only count child folders that actually contain music files
    const validChildKeys = Object.keys(node.children).filter(k => {
        const childTracks = getAllFiles(node.children[k]);
        return childTracks && childTracks.length > 0;
    });
    const hasChildren = validChildKeys.length > 0;
    
    let expanderHtml = hasChildren 
        ? `<i class="tree-expander fa-solid fa-chevron-right"></i>` 
        : `<span class="tree-expander empty"></span>`;

    let thumbHtml = '';
    const artUrl = getEffectiveNodeArt(node);
    if (artUrl) {
        thumbHtml = `<img class="tree-thumbnail" src="${artUrl}" alt="" />`;
    } else {
        thumbHtml = `<div class="tree-thumbnail-placeholder"><i class="tree-icon fa-solid ${hasChildren ? 'fa-folder' : 'fa-compact-disc'}"></i></div>`;
    }
    
    const displayTitle = getFolderDisplayTitle(node);
    const safeTitle = escapeHtml(displayTitle);
    row.innerHTML = `
        ${expanderHtml}
        ${thumbHtml}
        <span class="tree-label" title="${safeTitle}">${safeTitle}</span>
        <span class="tree-count">${allTracks.length}</span>
    `;
    
    div.appendChild(row);
    
    let childrenContainer = null;
    if (hasChildren) {
        childrenContainer = document.createElement('div');
        childrenContainer.className = 'tree-children';

        const childrenInner = document.createElement('div');
        childrenInner.className = 'tree-children-inner';

        validChildKeys.sort((a, b) =>
            compareFolderNodes(node.children[a], node.children[b])
        ).forEach(k => {
            const childEl = createTreeNode(node.children[k]);
            if (childEl) childrenInner.appendChild(childEl);
        });

        childrenContainer.appendChild(childrenInner);
        div.appendChild(childrenContainer);
    }
    
    // Single click expands parent folder and collapses unrelated subfolders
    row.addEventListener('click', () => {
        if (row.querySelector('.inline-rename-input')) return;
        const wasExpanded = childrenContainer ? childrenContainer.classList.contains('expanded') : false;
        const collapseMetrics = (!wasExpanded && hasChildren && childrenContainer)
            ? measureCollapsingBranches(node.path, div)
            : null;
        
        // When navigating away from a parent folder (or its children), collapse its subfolders
        collapseUnrelatedBranches(node.path);
        
        if (hasChildren && childrenContainer) {
            if (wasExpanded) {
                collapseTreeNode(div);
            } else {
                childrenContainer.classList.add('expanded');
                div.classList.add('expanded');
                const icon = row.querySelector('.tree-icon');
                if (icon) {
                    icon.classList.remove('fa-folder');
                    icon.classList.add('fa-folder-open');
                }
                alignExpandedFolderInView(div, childrenContainer, collapseMetrics);
            }
        }
        selectExplorerRow(row, allTracks, getFolderDisplayTitle(node), false, node.path);
        localStorage.setItem('baseplayer_last_selected_path', node.path);
        saveExpandedNodePaths();
        if (!hasChildren && window.innerWidth < NARROW_DECK_BREAKPOINT) {
            setActiveDeckView('tracks');
        }
    });
    
    row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        showContextMenu(e.clientX, e.clientY, { type: 'folder', tracks: allTracks, title: getFolderDisplayTitle(node), path: node.path, node });
    });

    // Drag & Drop for Folder (source & target)
    row.draggable = true;
    row.addEventListener('dragstart', (e) => {
        if (row.querySelector('.inline-rename-input')) {
            e.preventDefault();
            return;
        }
        e.stopPropagation();
        State.dragPayload = { type: 'folder', path: node.path };
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', node.path);
        row.classList.add('dragging');
    });

    row.addEventListener('dragend', () => {
        row.classList.remove('dragging');
        State.dragPayload = null;
        clearAllDropIndicators();
    });

    let dragEnterCount = 0;
    let expandHoverTimer = null;

    const clearHoverTimer = () => {
        if (expandHoverTimer) {
            clearTimeout(expandHoverTimer);
            expandHoverTimer = null;
        }
    };

    row.addEventListener('dragenter', (e) => {
        const internalDrop = canDropPayloadOnTarget(State.dragPayload, node.path);
        const externalImgDrop = !internalDrop && isExternalImageDragEvent(e);
        if (!internalDrop && !externalImgDrop) return;
        e.preventDefault();
        e.stopPropagation();
        dragEnterCount++;
        clearAllDropIndicators();
        row.classList.add('drop-target');

        if (internalDrop && hasChildren && childrenContainer && !div.classList.contains('expanded') && !expandHoverTimer) {
            expandHoverTimer = setTimeout(() => {
                expandHoverTimer = null;
                childrenContainer.classList.add('expanded');
                div.classList.add('expanded');
                const icon = row.querySelector('.tree-icon');
                if (icon) {
                    icon.classList.remove('fa-folder');
                    icon.classList.add('fa-folder-open');
                }
            }, 550);
        }
    });

    row.addEventListener('dragover', (e) => {
        const internalDrop = canDropPayloadOnTarget(State.dragPayload, node.path);
        const externalImgDrop = !internalDrop && isExternalImageDragEvent(e);
        if (!internalDrop && !externalImgDrop) return;
        e.preventDefault();
        e.stopPropagation();
        e.dataTransfer.dropEffect = internalDrop ? 'move' : 'copy';
        row.classList.add('drop-target');
    });

    row.addEventListener('dragleave', (e) => {
        e.stopPropagation();
        dragEnterCount = Math.max(0, dragEnterCount - 1);
        if (dragEnterCount === 0) {
            row.classList.remove('drop-target');
            clearHoverTimer();
        }
    });

    row.addEventListener('drop', async (e) => {
        e.preventDefault();
        e.stopPropagation();
        dragEnterCount = 0;
        clearHoverTimer();
        row.classList.remove('drop-target');

        // Read dataTransfer fields synchronously before any async awaits
        const dt = e.dataTransfer;
        let droppedFiles = (!State.dragPayload && dt && dt.files) ? Array.from(dt.files) : [];
        if (droppedFiles.length === 0 && !State.dragPayload && dt && dt.items) {
            droppedFiles = Array.from(dt.items)
                .map(it => (it.kind === 'file' ? it.getAsFile() : null))
                .filter(Boolean);
        }
        const droppedHtml = (!State.dragPayload && dt) ? (dt.getData('text/html') || '') : '';
        const droppedUriList = (!State.dragPayload && dt) ? (dt.getData('text/uri-list') || '') : '';
        const droppedPlain = (!State.dragPayload && dt) ? (dt.getData('text/plain') || '') : '';

        if (!State.dragPayload && (droppedFiles.length > 0 || droppedHtml || droppedUriList || droppedPlain)) {
            if (!(await ensureReadWritePermission(node.handle))) return;
            try {
                const imageFile = await resolveExternalImageDropToFile({
                    files: droppedFiles,
                    html: droppedHtml,
                    uriList: droppedUriList,
                    plain: droppedPlain
                });
                if (imageFile) {
                    await saveFolderCoverImage(node, imageFile);
                } else {
                    showNotification('Could not find an image in the dropped item.', true);
                }
            } catch (err) {
                showNotification(err.message || 'Failed to read dropped image.', true);
            }
            return;
        }

        const payload = State.dragPayload;
        State.dragPayload = null;
        if (!canDropPayloadOnTarget(payload, node.path)) return;

        if (payload.type === 'track') {
            await moveOrRenameTrack(payload.path, node.path, getBaseName(payload.path), null);
        } else if (payload.type === 'folder') {
            await moveOrRenameFolder(payload.path, node.path, getBaseName(payload.path));
        }
    });
    
    return div;
}

function getPlayingTrackFolderKey() {
    if (State.queueIndex === -1 || !State.queue[State.queueIndex]) return null;
    const currentPath = State.queue[State.queueIndex];
    const lastSlash = currentPath.lastIndexOf('/');
    return lastSlash !== -1 ? currentPath.substring(0, lastSlash) : '__direct__';
}

function syncNowPlayingDisplays() {
    const hasTrack = State.queueIndex >= 0 && State.queueIndex < State.queue.length;
    const title = DOM.npTitle ? DOM.npTitle.textContent : 'No Track Selected';
    const pathText = DOM.npPath ? DOM.npPath.textContent : '';
    const artist = DOM.npArtist ? DOM.npArtist.textContent : '';
    const metaText = DOM.npMeta ? DOM.npMeta.textContent : '';
    let artSrc = DOM.npArt ? DOM.npArt.src : NO_ART_SVG;
    if (hasTrack && isPlaceholderArtworkSrc(artSrc)) {
        const curPath = State.queue[State.queueIndex];
        const fallbackArt = getArtworkForTrack(curPath);
        if (isValidArtworkUrl(fallbackArt)) {
            artSrc = fallbackArt;
            if (DOM.npArt) DOM.npArt.src = fallbackArt;
        }
    }
    const jumpHidden = DOM.btnJumpToAlbum ? DOM.btnJumpToAlbum.classList.contains('hidden') : true;

    if (DOM.queueNpArt) {
        DOM.queueNpArt.classList.toggle('hidden', !hasTrack);
    }
    if (DOM.queueNpDetails) {
        DOM.queueNpDetails.classList.toggle('hidden', !hasTrack);
    }
    if (!hasTrack && DOM.queueNpMetaPanel && DOM.btnQueueMetaInfo) {
        DOM.queueNpMetaPanel.classList.remove('expanded');
        DOM.btnQueueMetaInfo.classList.remove('active');
        DOM.btnQueueMetaInfo.setAttribute('aria-expanded', 'false');
    }
    if (DOM.queueNpArt && artSrc) DOM.queueNpArt.src = artSrc;
    if (DOM.queueNpTitle) DOM.queueNpTitle.textContent = title;
    if (DOM.queueNpPath) DOM.queueNpPath.textContent = pathText;
    if (DOM.queueNpArtist) DOM.queueNpArtist.textContent = artist;
    if (DOM.queueNpMeta) DOM.queueNpMeta.textContent = metaText;
    if (DOM.btnQueueJumpToAlbum) {
        DOM.btnQueueJumpToAlbum.classList.toggle('hidden', jumpHidden);
    }
}

function updateNowPlayingJumpToAlbum() {
    if (!DOM.btnJumpToAlbum && !DOM.btnQueueJumpToAlbum) return;
    const targetKey = getPlayingTrackFolderKey();
    if (!targetKey || State.currentFolderPath === targetKey) {
        if (DOM.btnJumpToAlbum) DOM.btnJumpToAlbum.classList.add('hidden');
        if (DOM.btnQueueJumpToAlbum) DOM.btnQueueJumpToAlbum.classList.add('hidden');
        return;
    }
    const targetExists = targetKey === '__direct__'
        ? !!findTreeRowElement('__direct__')
        : !!findNodeByPath(State.tree, targetKey);
    if (DOM.btnJumpToAlbum) DOM.btnJumpToAlbum.classList.toggle('hidden', !targetExists);
    if (DOM.btnQueueJumpToAlbum) DOM.btnQueueJumpToAlbum.classList.toggle('hidden', !targetExists);
}

function jumpToPlayingTrackAlbum() {
    const targetKey = getPlayingTrackFolderKey();
    if (!targetKey) return;

    collapseUnrelatedBranches(targetKey);
    if (targetKey !== '__direct__') {
        expandPathAndAncestors(targetKey, false);
    }

    const row = findTreeRowElement(targetKey);
    if (!row) return;

    if (targetKey === '__direct__') {
        const directFiles = [...State.tree.files].sort((a, b) =>
            a.split('/').pop().localeCompare(b.split('/').pop(), undefined, { numeric: true, sensitivity: 'base' })
        );
        selectExplorerRow(row, directFiles, '[Root Tracks]', false, '__direct__');
    } else {
        const node = findNodeByPath(State.tree, targetKey);
        if (!node) return;
        selectExplorerRow(row, getAllFiles(node), getFolderDisplayTitle(node), false, node.path);
    }

    localStorage.setItem('baseplayer_last_selected_path', targetKey);
    saveExpandedNodePaths();

    if (window.innerWidth < NARROW_DECK_BREAKPOINT) {
        setActiveDeckView('tracks');
    }

    setTimeout(() => {
        if (row.isConnected) {
            row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
        const playingTr = DOM.tracksTbody ? DOM.tracksTbody.querySelector('tr.playing') : null;
        if (playingTr) {
            playingTr.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        }
    }, 260);
}

function shuffleArray(items) {
    const arr = [...(items || [])];
    for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [arr[i], arr[j]] = [arr[j], arr[i]];
    }
    return arr;
}

function getTrackAlbumGroups(paths) {
    const groups = new Map();
    for (const p of (paths || [])) {
        const idx = p.lastIndexOf('/');
        const folderPath = idx !== -1 ? p.substring(0, idx) : '';
        if (!groups.has(folderPath)) groups.set(folderPath, []);
        groups.get(folderPath).push(p);
    }
    return Array.from(groups.values());
}

function shuffleCurrentTracks() {
    if (!State.currentTracks || State.currentTracks.length === 0) return;
    const shuffled = shuffleArray(State.currentTracks);
    playTrackQueue(shuffled, 0);
    showNotification(`Shuffled ${shuffled.length} ${shuffled.length === 1 ? 'track' : 'tracks'}.`);
}

function shuffleAlbums(paths, label = '') {
    if (!paths || paths.length === 0) return;
    const albumGroups = getTrackAlbumGroups(paths);
    if (albumGroups.length <= 1) {
        playTrackQueue(paths, 0);
        return;
    }
    const shuffledGroups = shuffleArray(albumGroups);
    const queued = shuffledGroups.flat();
    playTrackQueue(queued, 0);
    showNotification(`Queued ${shuffledGroups.length} albums${label ? ` from ${label}` : ''} in random order (${queued.length} tracks).`);
}

function shuffleCurrentAlbums() {
    shuffleAlbums(State.currentTracks);
}

function selectExplorerRow(rowEl, tracks, label, isInitial = false, path = null) {
    document.querySelectorAll('.tree-row').forEach(el => el.classList.remove('selected'));
    rowEl.classList.add('selected');
    State.currentTracks = tracks;
    State.currentFolderPath = path !== null ? path : rowEl.getAttribute('data-path');

    updateTracksPaneHeader(State.currentFolderPath);

    if (DOM.currentFolderLabel) {
        DOM.currentFolderLabel.textContent = `${tracks.length} ${tracks.length === 1 ? 'track' : 'tracks'}`;
    }
    renderTracks(tracks);
    DOM.btnPlayAll.disabled = tracks.length === 0;
    if (DOM.btnShuffleAll) DOM.btnShuffleAll.disabled = tracks.length === 0;
    if (DOM.btnShuffleAlbums) DOM.btnShuffleAlbums.disabled = getTrackAlbumGroups(tracks).length <= 1;
    updateNowPlayingJumpToAlbum();
    scheduleWaveformPrewarm(900);
}

function autoSelectInitialFolder() {
    try {
        const savedExpanded = JSON.parse(localStorage.getItem('baseplayer_expanded_paths') || '[]');
        if (Array.isArray(savedExpanded)) {
            savedExpanded.forEach(p => expandPathAndAncestors(p, true));
        }
    } catch (e) {}

    const savedPath = localStorage.getItem('baseplayer_last_selected_path');
    if (savedPath) {
        if (savedPath === '__all__' || savedPath === '__direct__') {
            const specialRow = findTreeRowElement(savedPath);
            if (specialRow) {
                const tracks = savedPath === '__all__'
                    ? getAllFiles(State.tree)
                    : [...State.tree.files].sort((a, b) => a.split('/').pop().localeCompare(b.split('/').pop(), undefined, { numeric: true, sensitivity: 'base' }));
                const label = savedPath === '__all__' ? 'All Tracks' : '[Root Tracks]';
                selectExplorerRow(specialRow, tracks, label, true, savedPath);
                return;
            }
        } else {
            const targetRow = findTreeRowElement(savedPath);
            if (targetRow) {
                expandPathAndAncestors(savedPath, false);
                const node = findNodeByPath(State.tree, savedPath);
                const tracks = node ? getAllFiles(node) : [];
                selectExplorerRow(targetRow, tracks, node ? getFolderDisplayTitle(node) : '', true, savedPath);
                return;
            }
        }
    }
    
    const firstRow = document.querySelector('.tree-row');
    if (firstRow) {
        const path = firstRow.getAttribute('data-path');
        const tracks = path === '__all__' ? getAllFiles(State.tree) : (path === '__direct__' ? State.tree.files : []);
        selectExplorerRow(firstRow, tracks, firstRow.querySelector('.tree-label')?.textContent || '', true, path);
    }
}

// Resolve artwork belonging directly to a folder node (local cover or direct track art, no child/parent traversal)
function getDirectNodeArt(node) {
    if (!node) return null;
    if (isValidArtworkUrl(node.artUrl)) return node.artUrl;
    let blobFallback = null;
    for (const f of (node.files || [])) {
        const m = State.meta[f];
        if (m && isValidArtworkUrl(m.artworkUrl)) {
            if (!m.artworkUrl.startsWith('blob:')) return m.artworkUrl;
            if (!blobFallback) blobFallback = m.artworkUrl;
        }
    }
    return blobFallback;
}

// Resolve artwork belonging to a folder node or any of its descendants (never walking up to parents)
function getDescendantNodeArt(node) {
    if (!node) return null;
    const directArt = getDirectNodeArt(node);
    if (isValidArtworkUrl(directArt)) return directArt;
    for (const k in (node.children || {})) {
        const subArt = getDescendantNodeArt(node.children[k]);
        if (isValidArtworkUrl(subArt)) return subArt;
    }
    return null;
}

// Walk upward from a folder node to find the closest ancestor folder that has its own direct artwork
function getClosestParentArt(node) {
    if (!node || !node.path) return null;
    let dirPath = getParentPath(node.path);
    while (true) {
        const parentNode = findNodeByPath(State.tree, dirPath);
        if (parentNode) {
            const art = getDirectNodeArt(parentNode);
            if (isValidArtworkUrl(art)) return art;
        }
        if (!dirPath) break;
        dirPath = getParentPath(dirPath);
    }
    return null;
}

// Resolve artwork for direct files inside a folder node (own direct art or closest parent's direct art; never descending into child folders)
function getNodeDirectOrParentArt(node) {
    if (!node) return null;
    const directArt = getDirectNodeArt(node);
    if (isValidArtworkUrl(directArt)) return directArt;
    return getClosestParentArt(node);
}

function getEffectiveNodeArt(node) {
    if (!node) return null;
    const ownOrDescendantArt = getDescendantNodeArt(node);
    if (isValidArtworkUrl(ownOrDescendantArt)) return ownOrDescendantArt;
    return getClosestParentArt(node);
}

// Hierarchically resolve artwork for any track (direct metadata, same folder, or closest parent folder art)
function getArtworkForTrack(path) {
    if (!path) return null;
    const meta = State.meta[path];
    if (meta && isValidArtworkUrl(meta.artworkUrl) && !meta.artworkUrl.startsWith('blob:')) {
        return meta.artworkUrl;
    }

    // 1. Walk up from track's parent folder all the way to root, checking each folder's own art
    let dirPath = getParentPath(path);
    while (true) {
        const node = findNodeByPath(State.tree, dirPath);
        if (node) {
            const art = getDirectNodeArt(node);
            if (isValidArtworkUrl(art)) return art;
        }
        if (!dirPath) break;
        dirPath = getParentPath(dirPath);
    }

    if (meta && isValidArtworkUrl(meta.artworkUrl)) {
        return meta.artworkUrl;
    }

    return null;
}

function updateTreeNodeArt(node) {
    if (!node) return;
    const nodeEl = findTreeNodeElement(node.path);
    const row = nodeEl ? nodeEl.querySelector('.tree-row') : null;
    if (row) {
        const artUrl = getEffectiveNodeArt(node);
        const existingPlaceholder = row.querySelector('.tree-thumbnail-placeholder');
        const existingThumb = row.querySelector('.tree-thumbnail');
        if (artUrl) {
            if (existingThumb) {
                existingThumb.src = artUrl;
            } else if (existingPlaceholder) {
                const img = document.createElement('img');
                img.className = 'tree-thumbnail';
                img.src = artUrl;
                row.replaceChild(img, existingPlaceholder);
            }
        } else if (existingThumb) {
            const hasChildren = Object.keys(node.children || {}).some(k => {
                const childTracks = getAllFiles(node.children[k]);
                return childTracks && childTracks.length > 0;
            });
            const placeholder = document.createElement('div');
            placeholder.className = 'tree-thumbnail-placeholder';
            placeholder.innerHTML = `<i class="tree-icon fa-solid ${hasChildren ? 'fa-folder' : 'fa-compact-disc'}"></i>`;
            row.replaceChild(placeholder, existingThumb);
        }
    }

    if (State.currentFolderPath === node.path) {
        updateTracksPaneHeader(node.path);
    }
    if (
        DOM.tracksTbody &&
        (State.currentFolderPath === '__all__' ||
        State.currentFolderPath === node.path ||
        (State.currentFolderPath && node.path.startsWith(State.currentFolderPath + '/')))
    ) {
        const dividerArtUrl = getNodeDirectOrParentArt(node);
        const dividerRow = Array.from(DOM.tracksTbody.children).find(
            el => el.classList.contains('tracks-album-divider') && el.getAttribute('data-folder-path') === node.path
        );
        if (dividerRow) {
            const linkEl = dividerRow.querySelector('.tracks-album-divider-link');
            const existingImg = dividerRow.querySelector('img.tracks-album-divider-cover');
            const existingDividerPlaceholder = dividerRow.querySelector('.tracks-album-divider-cover.placeholder');
            if (dividerArtUrl) {
                if (existingImg) {
                    existingImg.src = dividerArtUrl;
                } else if (existingDividerPlaceholder && linkEl) {
                    const img = document.createElement('img');
                    img.className = 'tracks-album-divider-cover';
                    img.src = dividerArtUrl;
                    img.alt = '';
                    linkEl.replaceChild(img, existingDividerPlaceholder);
                }
            } else if (existingImg && linkEl) {
                const placeholder = document.createElement('div');
                placeholder.className = 'tracks-album-divider-cover placeholder';
                placeholder.innerHTML = '<i class="fa-solid fa-record-vinyl"></i>';
                linkEl.replaceChild(placeholder, existingImg);
            }
        }
    }
}

function updateSubtreeArt(node) {
    if (!node) return;
    updateTreeNodeArt(node);
    for (const k in (node.children || {})) {
        updateSubtreeArt(node.children[k]);
    }
}

function updateAllTreeThumbnails() {
    document.querySelectorAll('[data-node-path]').forEach(el => {
        const path = el.getAttribute('data-node-path');
        const node = findNodeByPath(State.tree, path);
        if (node) {
            updateTreeNodeArt(node);
        }
    });
    updateTracksPaneHeader();
}

function findNodeByPath(root, targetPath) {
    if (!targetPath) return root;
    if (root.path === targetPath) return root;
    for (const key in root.children) {
        const child = root.children[key];
        if (child.path === targetPath) return child;
        const found = findNodeByPath(child, targetPath);
        if (found) return found;
    }
    return null;
}

function nodeHasAudioFiles(node) {
    if (!node) return false;
    if (node.files && node.files.length > 0) return true;
    for (const k in (node.children || {})) {
        if (nodeHasAudioFiles(node.children[k])) return true;
    }
    return false;
}

function isAlbumFolderNode(node) {
    if (!node || !node.files || node.files.length === 0) return false;
    for (const k in (node.children || {})) {
        if (nodeHasAudioFiles(node.children[k])) return false;
    }
    return true;
}

function compareFolderNodes(nodeA, nodeB) {
    const isAlbumA = isAlbumFolderNode(nodeA);
    const isAlbumB = isAlbumFolderNode(nodeB);
    if (isAlbumA !== isAlbumB) {
        return isAlbumA ? 1 : -1;
    }
    const partsA = getFolderDisplayParts(nodeA);
    const partsB = getFolderDisplayParts(nodeB);
    if (isAlbumA && isAlbumB) {
        const parsedA = partsA.year ? parseInt(partsA.year, 10) : Infinity;
        const parsedB = partsB.year ? parseInt(partsB.year, 10) : Infinity;
        const yearA = Number.isFinite(parsedA) ? parsedA : Infinity;
        const yearB = Number.isFinite(parsedB) ? parsedB : Infinity;
        if (yearA !== yearB) {
            return yearA - yearB;
        }
    }
    return (partsA.displayTitle || nodeA.name).localeCompare(
        partsB.displayTitle || nodeB.name,
        undefined,
        { numeric: true, sensitivity: 'base' }
    );
}

function getAllFiles(node) {
    let files = [...node.files];
    files.sort((a, b) => {
        const nameA = a.split('/').pop();
        const nameB = b.split('/').pop();
        return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
    });
    
    const sortedChildKeys = Object.keys(node.children).sort((a, b) => 
        compareFolderNodes(node.children[a], node.children[b])
    );
    for (const key of sortedChildKeys) {
        files = files.concat(getAllFiles(node.children[key]));
    }
    return files;
}

// ==========================================
// Tracks Table Rendering
// ==========================================
function shouldShowTracklistAlbumDividers() {
    if (!State.currentFolderPath || State.currentFolderPath === '__direct__') return false;
    if (State.currentFolderPath === '__all__') {
        return Object.keys(State.tree.children || {}).some(k => getAllFiles(State.tree.children[k]).length > 0);
    }
    const node = findNodeByPath(State.tree, State.currentFolderPath);
    if (!node) return false;
    return Object.keys(node.children || {}).some(k => getAllFiles(node.children[k]).length > 0);
}

function createTracklistAlbumDividerRow(folderPath, groupCount, allPaths, firstTrackIndex) {
    const tr = document.createElement('tr');
    tr.className = 'tracks-album-divider';
    tr.setAttribute('data-folder-path', folderPath);

    const folderNode = folderPath ? findNodeByPath(State.tree, folderPath) : null;
    const isRootGroup = !folderPath;
    const parts = folderNode ? getFolderDisplayParts(folderNode) : {
        title: '[Root Tracks]',
        userAlbum: '',
        artist: '',
        year: ''
    };
    const artUrl = getNodeDirectOrParentArt(folderNode || State.tree) || getArtworkForTrack(allPaths[firstTrackIndex]);
    const safeTitle = escapeHtml(parts.title);
    const showUserMeta = parts.userAlbum && parts.userAlbum.trim().toLowerCase() !== parts.title.trim().toLowerCase();
    const userMetaHtml = showUserMeta
        ? `<span class="tracks-header-user-meta" title="Embedded metadata album">${escapeHtml(parts.userAlbum)}</span>`
        : '';

    const metaParts = [];
    if (parts.artist && parts.artist.toLowerCase() !== parts.title.toLowerCase()) {
        metaParts.push(parts.artist);
    }
    if (parts.year) {
        metaParts.push(parts.year);
    }
    metaParts.push(`${groupCount} ${groupCount === 1 ? 'track' : 'tracks'}`);

    const coverHtml = artUrl
        ? `<img class="tracks-album-divider-cover" src="${artUrl}" alt="">`
        : `<div class="tracks-album-divider-cover placeholder"><i class="fa-solid ${isRootGroup ? 'fa-folder-open' : 'fa-record-vinyl'}"></i></div>`;

    const td = document.createElement('td');
    td.colSpan = 4;
    td.innerHTML = `
        <div class="tracks-album-divider-inner">
            <div class="tracks-album-divider-link" title="Open ${safeTitle}">
                ${coverHtml}
                <div class="tracks-album-divider-text">
                    <div class="tracks-album-divider-title-row">
                        <span class="tracks-album-divider-title">${safeTitle}</span>
                        ${userMetaHtml}
                    </div>
                    <div class="tracks-album-divider-meta">${escapeHtml(metaParts.join(' • '))}</div>
                </div>
            </div>
            <button type="button" class="tracks-album-divider-play" title="Play ${safeTitle}" aria-label="Play ${safeTitle}">
                <i class="fa-solid fa-play"></i>
            </button>
        </div>
    `;

    const linkEl = td.querySelector('.tracks-album-divider-link');
    if (linkEl) {
        linkEl.addEventListener('click', () => {
            const targetKey = isRootGroup ? '__direct__' : folderPath;
            const row = findTreeRowElement(targetKey);
            if (row) {
                row.click();
            }
        });
        linkEl.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            const groupTracks = allPaths.slice(firstTrackIndex, firstTrackIndex + groupCount);
            if (folderNode) {
                showContextMenu(e.clientX, e.clientY, {
                    type: 'folder',
                    tracks: getAllFiles(folderNode),
                    title: parts.title,
                    path: folderNode.path,
                    node: folderNode,
                    hideMetaOptions: true
                });
            } else {
                showContextMenu(e.clientX, e.clientY, {
                    type: 'folder',
                    tracks: groupTracks,
                    title: '[Root Tracks]',
                    hideMetaOptions: true
                });
            }
        });
    }

    const playBtn = td.querySelector('.tracks-album-divider-play');
    if (playBtn) {
        playBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            playTrackQueue(allPaths, firstTrackIndex);
            if (window.innerWidth < NARROW_DECK_BREAKPOINT) {
                setActiveDeckView('queue');
            }
        });
    }

    tr.appendChild(td);
    return tr;
}

function renderTracks(paths) {
    DOM.tracksTbody.innerHTML = '';
    syncEmptyLibraryState();
    
    if (paths.length === 0) {
        if (DOM.tracksTable) DOM.tracksTable.classList.add('hidden');
        DOM.tracksEmpty.style.display = 'flex';
        return;
    }
    if (DOM.tracksTable) DOM.tracksTable.classList.remove('hidden');
    DOM.tracksEmpty.style.display = 'none';

    const showAlbumDividers = shouldShowTracklistAlbumDividers();
    const getGroupFolderPath = (trackPath) => {
        const idx = trackPath.lastIndexOf('/');
        return idx !== -1 ? trackPath.substring(0, idx) : '';
    };

    let lastGroupPath = null;
    let albumTrackNum = 0;

    paths.forEach((path, index) => {
        if (showAlbumDividers) {
            const groupPath = getGroupFolderPath(path);
            if (groupPath !== lastGroupPath) {
                let groupCount = 1;
                while (index + groupCount < paths.length && getGroupFolderPath(paths[index + groupCount]) === groupPath) {
                    groupCount++;
                }
                DOM.tracksTbody.appendChild(createTracklistAlbumDividerRow(groupPath, groupCount, paths, index));
                lastGroupPath = groupPath;
                albumTrackNum = 0;
            }
            albumTrackNum++;
        }

        const meta = State.meta[path] || { name: path.split('/').pop(), ext: '', size: 0 };
        
        const tr = document.createElement('tr');
        tr.setAttribute('data-path', path);
        tr.draggable = true;
        if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
            tr.classList.add('playing');
        }
        
        const displayNum = showAlbumDividers ? albumTrackNum : (index + 1);
        tr.innerHTML = `
            <td class="track-num">${displayNum}</td>
            <td><span class="track-title-text">${escapeHtml(meta.title || meta.name)}</span></td>
            <td>${meta.duration ? formatTime(meta.duration) : '-'}</td>
            <td>${meta.ext ? escapeHtml(meta.ext.substring(1).toUpperCase()) : ''}</td>
        `;
        
        tr.addEventListener('click', () => {
            if (tr.querySelector('.inline-rename-input')) return;
            playTrackQueue(paths, index);
            if (window.innerWidth < NARROW_DECK_BREAKPOINT) {
                setActiveDeckView('queue');
            }
        });
        
        tr.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            showContextMenu(e.clientX, e.clientY, { type: 'track', path, index, allTracks: paths, rowEl: tr, hideMetaOptions: true });
        });

        tr.addEventListener('dragstart', (e) => {
            if (tr.querySelector('.inline-rename-input')) {
                e.preventDefault();
                return;
            }
            State.dragPayload = { type: 'track', path };
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', path);
            tr.classList.add('dragging');
        });

        tr.addEventListener('dragend', () => {
            tr.classList.remove('dragging');
            State.dragPayload = null;
            clearAllDropIndicators();
        });
        
        DOM.tracksTbody.appendChild(tr);
    });
}

// ==========================================
// Audio Playback & Waveform (with ALAC & M4A support)
// ==========================================
async function playTrackQueue(queue, index, options = {}) {
    if (index < 0 || index >= queue.length) return;

    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    
    State.queue = [...queue];
    State.queueIndex = index;
    isDecodingFallback = false;

    const queueChanged = beforeQueue.length !== State.queue.length || beforeQueue.some((v, i) => v !== State.queue[i]);
    if (queueChanged) {
        expandedQueueAlbumKeys.clear();
    }
    if (!options.skipUndo && queueChanged) {
        recordQueueUndo('change queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    }
    
    renderTracks(State.currentTracks);
    renderQueue();
    
    const path = queue[index];
    let handle = State.files.get(path);
    if (!handle) return;
    
    try {
        let file;
        try {
            file = await handle.getFile();
        } catch (readErr) {
            if (pendingDiskOps > 0) {
                await diskSyncChain;
                handle = State.files.get(path);
                if (!handle) return;
                file = await handle.getFile();
            } else {
                throw readErr;
            }
        }
        const ext = file.name.toLowerCase().substring(file.name.lastIndexOf('.'));
        
        // Check cache first for instant 0ms playback
        let url;
        if (State.decodedCache.has(path)) {
            const cached = State.decodedCache.get(path);
            url = (cached && typeof cached === 'object') ? cached.url : cached;
        } else {
            url = URL.createObjectURL(file);
        }
        DOM.audio.src = url;
        
        // Update Player UI
        const meta = State.meta[path] || { name: file.name, ext };
        if (!meta.size && file.size) meta.size = file.size;
        if (!meta.audio_info_parsed) {
            const tech = await readAudioTechInfo(file, ext);
            const techChanged = applyAudioTechInfoToMeta(meta, tech);
            meta.audio_info_parsed = true;
            if (techChanged && State.meta[path]) {
                queueMetaSave(path, { diskDelayMs: 15000 });
            }
        }
        DOM.npTitle.textContent = meta.title || file.name;
        updateNowPlayingJumpToAlbum();
        if (DOM.npPath) DOM.npPath.textContent = formatDisplayTrackPath(path);
        DOM.npArtist.textContent = meta.artist || 'Unknown Artist';
        DOM.npMeta.textContent = formatNowPlayingMetaText(meta, file.size, ext);
        
        let artSrc = getArtworkForTrack(path);
        
        if (artSrc) {
            DOM.npArt.src = artSrc;
        } else {
            DOM.npArt.src = NO_ART_SVG;
            // On-demand external artwork resolution & folder cache
            const parentNode = findNodeByPath(State.tree, path.includes('/') ? path.substring(0, path.lastIndexOf('/')) : '');
            resolveTrackArtwork(path, parentNode);
        }

        syncNowPlayingDisplays();
        updateMediaSession(meta, artSrc || '');

        // Render cached waveform immediately at 0ms before awaiting playback start
        if (meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
            drawWaveform(meta.waveform);
        } else if (DOM.waveformCanvas) {
            const ctx = DOM.waveformCanvas.getContext('2d');
            ctx.clearRect(0, 0, DOM.waveformCanvas.width, DOM.waveformCanvas.height);
        }
        
        DOM.btnPlayPause.disabled = false;
        DOM.btnPrev.disabled = index === 0;
        DOM.btnNext.disabled = index >= queue.length - 1;
        DOM.seekSlider.disabled = false;
        
        try {
            await DOM.audio.play();
            DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
            // Pre-decode upcoming track in background during playback
            predecodeNextTrack();
        } catch (playError) {
            console.warn("Direct play() returned:", playError.name, playError.message);
            
            // AbortError occurs when play() is interrupted by a new load request (e.g. quick track switching).
            // This is normal and NOT a codec or format error.
            if (playError.name === 'AbortError') {
                return;
            }
            if (playError.name === 'NotAllowedError') {
                DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
            } else if (!DOM.audio.paused) {
                DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
            } else {
                // Real decode / format failure: attempt fallback
                await attemptAudioFallback(file, path);
            }
        }
        
        // Generate waveform if not cached yet, then pre-warm upcoming queue waveforms across all formats
        if (!meta.waveform || !Array.isArray(meta.waveform) || meta.waveform.length === 0) {
            generateWaveform(file, path).then(() => scheduleWaveformPrewarm(350));
        } else {
            scheduleWaveformPrewarm(450);
        }
        
        renderQueue();
    } catch (e) {
        showNotification("Error playing file: " + e.message, true);
        console.error(e);
    }
}

async function attemptAudioFallback(file, path) {
    if (isDecodingFallback) return;
    if (!DOM.audio.paused && DOM.audio.currentTime > 0) return;
    
    isDecodingFallback = true;
    try {
        const ext = file.name.toLowerCase().substring(file.name.lastIndexOf('.'));
        if (ext === '.alac' || ext === '.m4a' || ext === '.m4v' || ext === '.caf') {
            try {
                showNotification("Decoding lossless audio (ALAC/M4A)...");
                const decoded = await decodeAudioFallback(file, path);
                DOM.audio.src = decoded.url;
                await DOM.audio.play();
                DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
                // Pre-decode upcoming track in background during playback
                predecodeNextTrack();
                return;
            } catch (errDec) {
                console.warn("Fallback decode failed:", errDec);
                // Only show warning if audio is not already playing
                if (DOM.audio.paused) {
                    showNotification(`Cannot play "${file.name}": Format/codec (ALAC) not supported by browser.`, true);
                    DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
                }
            }
        } else {
            if (DOM.audio.paused) {
                showNotification(`Cannot play "${file.name}": format not supported by browser.`, true);
                DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
            }
        }
    } finally {
        isDecodingFallback = false;
    }
}

// Background pre-decoding for upcoming queue tracks to eliminate buffering delays
function predecodeNextTrack() {
    if (State.queueIndex < 0 || State.queueIndex >= State.queue.length - 1) return;
    const nextPath = State.queue[State.queueIndex + 1];
    if (State.decodedCache.has(nextPath)) return;
    
    const ext = nextPath.toLowerCase().substring(nextPath.lastIndexOf('.'));
    if (ext === '.alac' || ext === '.m4a' || ext === '.m4v' || ext === '.caf') {
        const handle = State.files.get(nextPath);
        if (handle) {
            setTimeout(async () => {
                try {
                    const file = await handle.getFile();
                    const decoded = await decodeAudioFallback(file, nextPath);
                    console.log('[BasePlayer] Pre-decoded next track into cache:', nextPath);
                    
                    // Pre-compute waveform peaks for upcoming track so transition is instantaneous
                    if (decoded && decoded.decodedResult) {
                        applyDecodedAudioMetadata(nextPath, decoded.decodedResult);
                    }
                } catch (e) {
                    // AAC or other natively handled format doesn't need pre-decoding
                }
            }, 600);
        }
    }
}

function togglePlay() {
    if (DOM.audio.paused) {
        if (!DOM.audio.src && State.queue.length > 0) {
            playTrackQueue(State.queue, Math.max(0, State.queueIndex));
            return;
        }
        DOM.audio.play().then(() => {
            DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
            if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'playing';
        }).catch(err => {
            console.warn("togglePlay error:", err);
        });
    } else {
        DOM.audio.pause();
        DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
        if ('mediaSession' in navigator) navigator.mediaSession.playbackState = 'paused';
    }
}

function playPrev() {
    if (State.queueIndex > 0) {
        playTrackQueue(State.queue, State.queueIndex - 1, { skipUndo: true });
    }
}

function playNext() {
    if (State.queueIndex < State.queue.length - 1) {
        playTrackQueue(State.queue, State.queueIndex + 1, { skipUndo: true });
    }
}

function handleTrackEnded() {
    // Only advance automatically when a track successfully finishes playing
    playNext();
}

function handleAudioError(e) {
    // If the audio element has no error, was aborted by user/track-switch, or is currently playing, ignore
    if (!DOM.audio.error || DOM.audio.error.code === 1 || !DOM.audio.paused) {
        return;
    }

    const currentPath = State.queueIndex !== -1 ? State.queue[State.queueIndex] : null;
    if (!currentPath) return;
    
    const handle = State.files.get(currentPath);
    if (handle && !isDecodingFallback) {
        handle.getFile().then(file => {
            attemptAudioFallback(file, currentPath);
        }).catch(err => {
            showNotification("Playback error: " + err.message, true);
        });
    }
}

function handleAudioLoadedMetadata() {
    const total = DOM.audio.duration;
    if (!total || isNaN(total) || total <= 0) return;
    if (State.queueIndex === -1 || !State.queue[State.queueIndex]) return;
    const path = State.queue[State.queueIndex];
    const meta = State.meta[path];
    if (!meta) return;
    let changed = false;
    if (!meta.duration || Math.abs(meta.duration - total) > 0.5) {
        meta.duration = total;
        updateTrackDurationInView(path, total);
        changed = true;
    }
    if (!meta.bitrate && (meta.audioDataBytes || meta.size)) {
        const bps = Math.round(((meta.audioDataBytes || meta.size) * 8) / (total * 1000));
        if (bps > 0) {
            meta.bitrate = bps;
            updateCurrentNowPlayingMetaDisplay();
            changed = true;
        }
    }
    if (changed) {
        queueMetaSave(path, { diskDelayMs: 15000 });
    }
}

function updateProgress() {
    if (!DOM.audio.duration) return;
    const current = DOM.audio.currentTime;
    const total = DOM.audio.duration;
    
    DOM.timeCurrent.textContent = formatTime(current);
    DOM.timeTotal.textContent = formatTime(total);
    
    const pct = (current / total) * 100;
    DOM.seekSlider.value = pct;
    
    if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
        const path = State.queue[State.queueIndex];
        const meta = State.meta[path];
        if (meta && meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
            drawWaveform(meta.waveform, current / total);
        }
        if (meta && (!meta.duration || Math.abs(meta.duration - total) > 0.5)) {
            meta.duration = total;
            queueMetaSave(path, { diskDelayMs: 15000 });
            updateTrackDurationInView(path, total);
        }
    }

    updateMediaSessionPosition();
}

function seekAudio() {
    if (!DOM.audio.duration) return;
    const pct = DOM.seekSlider.value;
    const ratio = pct / 100;
    DOM.audio.currentTime = ratio * DOM.audio.duration;
    
    if (State.queueIndex !== -1 && State.queue[State.queueIndex]) {
        const path = State.queue[State.queueIndex];
        const meta = State.meta[path];
        if (meta && meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) {
            drawWaveform(meta.waveform, ratio);
        }
    }

    updateMediaSessionPosition();
}

// Media Session API for lockscreen and background controls on mobile & desktop
function updateMediaSession(meta, artSrc) {
    if (!('mediaSession' in navigator)) return;
    try {
        const title = meta.title || meta.name || 'Unknown Track';
        const artist = meta.artist || 'Unknown Artist';
        const album = meta.album || 'Unknown Album';
        
        const artwork = [];
        if (artSrc && typeof artSrc === 'string' && !artSrc.startsWith('data:image/svg+xml')) {
            artwork.push({ src: artSrc, sizes: '512x512', type: 'image/jpeg' });
            artwork.push({ src: artSrc, sizes: '256x256', type: 'image/jpeg' });
            artwork.push({ src: artSrc, sizes: '96x96', type: 'image/jpeg' });
        }
        
        navigator.mediaSession.metadata = new MediaMetadata({
            title,
            artist,
            album,
            artwork
        });
        
        navigator.mediaSession.playbackState = DOM.audio.paused ? 'paused' : 'playing';
        
        navigator.mediaSession.setActionHandler('play', () => {
            DOM.audio.play();
            DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-pause"></i>';
            navigator.mediaSession.playbackState = 'playing';
        });
        
        navigator.mediaSession.setActionHandler('pause', () => {
            DOM.audio.pause();
            DOM.btnPlayPause.innerHTML = '<i class="fa-solid fa-play"></i>';
            navigator.mediaSession.playbackState = 'paused';
        });
        
        navigator.mediaSession.setActionHandler('previoustrack', playPrev);
        navigator.mediaSession.setActionHandler('nexttrack', playNext);
        
        try {
            navigator.mediaSession.setActionHandler('seekto', (details) => {
                if (details.seekTime !== undefined && DOM.audio.duration) {
                    DOM.audio.currentTime = details.seekTime;
                    updateProgress();
                }
            });
        } catch (e) {}
        
        try {
            navigator.mediaSession.setActionHandler('seekbackward', (details) => {
                const skipTime = details.seekOffset || 10;
                DOM.audio.currentTime = Math.max(DOM.audio.currentTime - skipTime, 0);
                updateProgress();
            });
            navigator.mediaSession.setActionHandler('seekforward', (details) => {
                const skipTime = details.seekOffset || 10;
                DOM.audio.currentTime = Math.min(DOM.audio.currentTime + skipTime, DOM.audio.duration || 0);
                updateProgress();
            });
        } catch (e) {}
    } catch (e) {
        console.warn('Failed to update MediaSession:', e);
    }
}

function updateMediaSessionPosition() {
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    try {
        if (DOM.audio.duration && !isNaN(DOM.audio.duration) && DOM.audio.duration > 0) {
            navigator.mediaSession.setPositionState({
                duration: DOM.audio.duration,
                playbackRate: DOM.audio.playbackRate || 1.0,
                position: Math.min(DOM.audio.currentTime, DOM.audio.duration)
            });
        }
    } catch (e) {}
}

// Extract and normalize 100 waveform peaks from decoded audio
function extractWaveformPeaks(decodedResult) {
    if (!decodedResult) return null;
    
    let channelData = null;
    if (typeof decodedResult.getChannelData === 'function') {
        channelData = decodedResult.getChannelData(0);
    } else if (decodedResult.channelData && decodedResult.channelData.length > 0) {
        channelData = decodedResult.channelData[0];
    }
    
    if (!channelData || channelData.length === 0) return null;
    
    const samples = 100;
    const step = Math.max(1, Math.floor(channelData.length / samples));
    // Stride downsampling for fast processing even on large FLAC/ALAC tracks
    const stride = Math.max(1, Math.floor(step / 40));
    const rawPeaks = [];
    let globalMax = 0;
    
    for (let i = 0; i < samples; i++) {
        let peak = 0;
        const start = i * step;
        const end = Math.min(channelData.length, start + step);
        for (let j = start; j < end; j += stride) {
            const val = Math.abs(channelData[j]);
            if (val > peak) peak = val;
        }
        if (peak > globalMax) globalMax = peak;
        rawPeaks.push(peak);
    }
    
    // Normalize peaks between 0.08 and 1.0 so bars are crisp and clearly visible
    return rawPeaks.map(p => {
        if (globalMax === 0) return 0.15;
        const norm = p / globalMax;
        return parseFloat(Math.max(0.08, norm).toFixed(3));
    });
}

const inFlightWaveformTasks = new Map();
let waveformPrewarmTimer = null;
let waveformPrewarmRunning = false;
let waveformPrewarmToken = 0;

function applyDecodedAudioMetadata(path, decodedResult) {
    if (!decodedResult || !State.meta[path]) return null;
    const meta = State.meta[path];
    let peaks = (meta.waveform && Array.isArray(meta.waveform) && meta.waveform.length > 0) ? meta.waveform : null;
    let changed = false;

    if (!peaks) {
        peaks = extractWaveformPeaks(decodedResult);
        if (peaks && peaks.length > 0) {
            meta.waveform = peaks;
            changed = true;
        }
    }

    const dur = decodedResult.duration || (decodedResult.length && decodedResult.sampleRate ? decodedResult.length / decodedResult.sampleRate : 0);
    if (dur && (!meta.duration || isNaN(meta.duration))) {
        meta.duration = dur;
        updateTrackDurationInView(path, dur);
        changed = true;
    }
    if (!meta.bitrate && dur > 0 && (meta.audioDataBytes || meta.size)) {
        meta.bitrate = Math.round(((meta.audioDataBytes || meta.size) * 8) / (dur * 1000));
        if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
            updateCurrentNowPlayingMetaDisplay();
        }
        changed = true;
    }
    if (changed) {
        queueMetaSave(path, { diskDelayMs: 15000 });
    }
    return peaks;
}

async function generateWaveform(file, path) {
    if (!file || !path) return null;
    const existing = State.meta[path]?.waveform;
    if (Array.isArray(existing) && existing.length > 0) {
        if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
            drawWaveform(existing);
        }
        return existing;
    }

    if (inFlightWaveformTasks.has(path)) {
        const peaks = await inFlightWaveformTasks.get(path);
        if (peaks && State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
            drawWaveform(peaks);
        }
        return peaks;
    }

    const task = (async () => {
        if (!State.audioContext) {
            State.audioContext = new (window.AudioContext || window.webkitAudioContext)();
        }
        if (State.audioContext.state === 'suspended') {
            try { await State.audioContext.resume(); } catch (e) {}
        }

        try {
            const arrayBuffer = await file.arrayBuffer();
            let decodedResult = null;

            // 1. Try native Web Audio API decodeAudioData
            try {
                decodedResult = await State.audioContext.decodeAudioData(arrayBuffer.slice(0));
            } catch (eNativeDecode) {
                // 2. Fallback to software decoder for ALAC / lossless M4A
                try {
                    const decoded = await decodeAudioFallback(file, path);
                    decodedResult = decoded.decodedResult;
                } catch (eDecFallback) {
                    console.warn("[BasePlayer] Fallback decoder failed for waveform:", eDecFallback);
                }
            }

            if (!decodedResult) return null;

            const peaks = applyDecodedAudioMetadata(path, decodedResult);
            if (!peaks || peaks.length === 0) return null;

            // Only draw to canvas if this track is still the current active track
            if (State.queueIndex !== -1 && State.queue[State.queueIndex] === path) {
                drawWaveform(peaks);
            }
            return peaks;
        } catch (e) {
            console.warn("Waveform generation skipped for track", e);
            return null;
        } finally {
            inFlightWaveformTasks.delete(path);
        }
    })();

    inFlightWaveformTasks.set(path, task);
    return task;
}

function getWaveformPrewarmCandidates() {
    const candidates = [];
    const seen = new Set();
    const addCandidate = (candidatePath) => {
        if (!candidatePath || seen.has(candidatePath)) return;
        seen.add(candidatePath);
        const m = State.meta[candidatePath];
        if (!m || (Array.isArray(m.waveform) && m.waveform.length > 0)) return;
        if (!State.files.has(candidatePath)) return;
        candidates.push(candidatePath);
    };

    if (State.queueIndex >= 0 && Array.isArray(State.queue) && State.queue.length > 0) {
        const limit = Math.min(State.queue.length, State.queueIndex + 9);
        for (let i = State.queueIndex + 1; i < limit; i++) {
            addCandidate(State.queue[i]);
        }
    }
    if (Array.isArray(State.currentTracks) && State.currentTracks.length > 0 && State.currentTracks.length <= 40) {
        for (const p of State.currentTracks) {
            addCandidate(p);
        }
    }
    return candidates;
}

function scheduleWaveformPrewarm(delayMs = 500) {
    const myToken = ++waveformPrewarmToken;
    if (waveformPrewarmTimer) {
        clearTimeout(waveformPrewarmTimer);
        waveformPrewarmTimer = null;
    }
    waveformPrewarmTimer = setTimeout(async () => {
        waveformPrewarmTimer = null;
        if (waveformPrewarmRunning || myToken !== waveformPrewarmToken) return;
        waveformPrewarmRunning = true;
        try {
            while (myToken === waveformPrewarmToken) {
                const candidates = getWaveformPrewarmCandidates();
                if (candidates.length === 0) break;
                const nextPath = candidates[0];
                const handle = State.files.get(nextPath);
                if (handle) {
                    try {
                        const file = await handle.getFile();
                        await generateWaveform(file, nextPath);
                    } catch (e) {}
                }
                if (myToken !== waveformPrewarmToken) break;
                await new Promise(r => setTimeout(r, 300));
            }
        } finally {
            waveformPrewarmRunning = false;
            if (myToken !== waveformPrewarmToken) {
                scheduleWaveformPrewarm(250);
            }
        }
    }, delayMs);
}

function addRoundedWaveformBarPath(ctx, x, y, w, h, radius) {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    if (r <= 0) {
        ctx.rect(x, y, w, h);
        return;
    }
    if (typeof ctx.roundRect === 'function') {
        ctx.roundRect(x, y, w, h, r);
        return;
    }
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

function drawWaveformBars(ctx, peaks, count, step, barWidth, height, maxBarHeight, maxX, color) {
    ctx.fillStyle = color;
    ctx.beginPath();
    for (let i = 0; i < count; i++) {
        const peak = peaks[i];
        const h = Math.max(2, Math.min(maxBarHeight, peak * maxBarHeight));
        const x = i * step;
        const y = height - h;
        if (x > maxX) break;
        addRoundedWaveformBarPath(ctx, x, y, barWidth, h, 2);
    }
    ctx.fill();
}

function drawWaveform(peaks, progressRatio) {
    const canvas = DOM.waveformCanvas;
    if (!canvas || !canvas.parentElement) return;
    const ctx = canvas.getContext('2d');
    
    const parent = canvas.parentElement;
    const width = parent.clientWidth || canvas.clientWidth || 300;
    const height = parent.clientHeight || canvas.clientHeight || 32;
    if (width <= 0 || height <= 0) return;
    
    const dpr = window.devicePixelRatio || 1;
    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
        canvas.style.width = `${width}px`;
        canvas.style.height = `${height}px`;
    }
    
    ctx.resetTransform();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);
    
    if (!peaks || !Array.isArray(peaks) || peaks.length === 0) return;
    
    if (progressRatio === undefined) {
        if (DOM.audio && DOM.audio.duration && !isNaN(DOM.audio.duration) && DOM.audio.duration > 0) {
            progressRatio = DOM.audio.currentTime / DOM.audio.duration;
        } else {
            progressRatio = 0;
        }
    }
    progressRatio = Math.max(0, Math.min(1, progressRatio));
    
    const count = peaks.length;
    const barSpacing = 1;
    const totalSpacing = (count - 1) * barSpacing;
    const barWidth = Math.max(1.5, (width - totalSpacing) / count);
    const step = barWidth + barSpacing;
    
    const maxBarHeight = height - 1;
    const playheadX = progressRatio * width;
    
    // Respect system light / dark mode: reddish accent behind playhead, neutral muted bars in front
    const isLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    const playedColor = isLight ? '#d32f2f' : '#ff5252';
    const unplayedColor = isLight ? 'rgba(0, 0, 0, 0.32)' : 'rgba(255, 255, 255, 0.28)';
    
    // Pass 1: Draw all bars in unplayed colour
    drawWaveformBars(ctx, peaks, count, step, barWidth, height, maxBarHeight, width + 1 - barWidth, unplayedColor);
    
    // Pass 2: Draw bars behind playhead in accent colour
    if (playheadX > 0) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(0, 0, playheadX, height);
        ctx.clip();
        drawWaveformBars(ctx, peaks, count, step, barWidth, height, maxBarHeight, playheadX, playedColor);
        ctx.restore();
    }
}

function updateTrackDurationInView(path, duration) {
    if (!duration || isNaN(duration)) return;
    const formatted = formatTime(duration);
    
    // Update track table row duration cell if present
    if (State.currentTracks && State.currentTracks.includes(path)) {
        const tr = Array.from(DOM.tracksTbody.children).find(r => r.getAttribute('data-path') === path);
        if (tr && tr.children[2]) {
            tr.children[2].textContent = formatted;
        }
    }
    
    // Update queue item duration if present
    for (const listEl of [DOM.queueNowPlaying, DOM.queueList]) {
        if (!listEl) continue;
        listEl.querySelectorAll('.queue-item[data-path]').forEach(item => {
            if (item.getAttribute('data-path') === path) {
                const queueDurEl = item.querySelector('.queue-item-duration');
                if (queueDurEl) queueDurEl.textContent = formatted;
            }
        });
    }
}

// ==========================================
// Active Queue Management & Shuffle
// ==========================================
const expandedQueueAlbumKeys = new Set();

function buildQueueDisplayEntries(upcoming) {
    const entries = [];
    if (!upcoming || upcoming.length === 0) return entries;

    const playingPath = (State.queueIndex >= 0 && State.queueIndex < State.queue.length)
        ? State.queue[State.queueIndex]
        : null;
    const playingFolderPath = (playingPath && playingPath.includes('/'))
        ? playingPath.substring(0, playingPath.lastIndexOf('/'))
        : '';

    const folderOccurrences = new Map();
    let i = 0;
    while (i < upcoming.length) {
        const firstPath = upcoming[i].path;
        const slashIdx = firstPath.lastIndexOf('/');
        const folderPath = slashIdx !== -1 ? firstPath.substring(0, slashIdx) : '';

        let j = i + 1;
        while (j < upcoming.length) {
            const nextPath = upcoming[j].path;
            const nextSlash = nextPath.lastIndexOf('/');
            const nextFolder = nextSlash !== -1 ? nextPath.substring(0, nextSlash) : '';
            if (nextFolder !== folderPath) break;
            j++;
        }

        const runItems = upcoming.slice(i, j);
        const folderNode = folderPath ? findNodeByPath(State.tree, folderPath) : null;
        let groupAsAlbum = false;

        if (folderNode && isAlbumFolderNode(folderNode)) {
            const albumFiles = getAllFiles(folderNode);
            if (albumFiles.length >= 2) {
                const runPathSet = new Set(runItems.map(it => it.path));
                const isWholeAlbum = runItems.length === albumFiles.length && albumFiles.every(f => runPathSet.has(f));
                const isPlayingPartialAlbum = i === 0 && playingFolderPath === folderPath && runItems.length >= 1;
                if (isWholeAlbum || isPlayingPartialAlbum) {
                    groupAsAlbum = true;
                }
            }
        }

        if (groupAsAlbum) {
            const occ = folderOccurrences.get(folderPath) || 0;
            folderOccurrences.set(folderPath, occ + 1);
            const groupKey = `${folderPath}#${occ}`;
            entries.push({
                type: 'album',
                groupKey,
                folderPath,
                folderNode,
                items: runItems
            });
            i = j;
            continue;
        }

        for (const it of runItems) {
            entries.push({ type: 'track', ...it });
        }
        i = j;
    }

    return entries;
}

function removeAlbumRunFromQueue(indices, albumTitle = 'album') {
    if (!indices || indices.length === 0) return;
    const removeSet = new Set(indices);
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;

    let removedBeforeCurrent = 0;
    for (const idx of removeSet) {
        if (idx < State.queueIndex) removedBeforeCurrent++;
    }
    State.queue = State.queue.filter((_, idx) => !removeSet.has(idx));
    State.queueIndex = Math.max(-1, State.queueIndex - removedBeforeCurrent);

    recordQueueUndo(`remove ${albumTitle} from queue`, beforeQueue, beforeIndex, State.queue, State.queueIndex);
    renderQueue();
    renderTracks(State.currentTracks);
    showNotification(`Removed "${albumTitle}" from queue.`);
}

function setQueueAlbumGroupExpanded(groupKey, expanded) {
    if (!groupKey) return;
    if (expanded) expandedQueueAlbumKeys.add(groupKey);
    else expandedQueueAlbumKeys.delete(groupKey);

    document.querySelectorAll('.queue-album-group').forEach(groupEl => {
        if (groupEl.getAttribute('data-group-key') !== groupKey) return;
        groupEl.classList.toggle('expanded', expanded);
        const childrenEl = Array.from(groupEl.children).find(c => c.classList.contains('queue-album-children'));
        if (childrenEl) childrenEl.classList.toggle('expanded', expanded);
    });
}

function collapseAllQueueAlbumGroups(exceptGroupKey = null) {
    for (const key of Array.from(expandedQueueAlbumKeys)) {
        if (key !== exceptGroupKey) {
            expandedQueueAlbumKeys.delete(key);
        }
    }
    document.querySelectorAll('.queue-album-group.expanded').forEach(groupEl => {
        const k = groupEl.getAttribute('data-group-key');
        if (exceptGroupKey && k === exceptGroupKey) return;
        groupEl.classList.remove('expanded');
        const childrenEl = Array.from(groupEl.children).find(c => c.classList.contains('queue-album-children'));
        if (childrenEl) childrenEl.classList.remove('expanded');
    });
}

let suppressQueueClickUntil = 0;

function syncContainerQueueRanges(containerEl) {
    if (!containerEl) return;
    let cursor = typeof containerEl._queueUpcomingStart === 'number' ? containerEl._queueUpcomingStart : 0;
    Array.from(containerEl.children).forEach((child) => {
        const count = Number(child.dataset.queueCount) || 1;
        child._liveQueueRange = [cursor, cursor + count - 1];
        cursor += count;
    });
}

function flipReorderChildren(parent, mutateDomFn, affectedRange = null) {
    if (!parent) {
        mutateDomFn();
        return;
    }
    const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
        mutateDomFn();
        return;
    }

    const allChildren = Array.from(parent.children);
    const startIdx = affectedRange ? Math.max(0, affectedRange.startIdx) : 0;
    const endIdx = affectedRange ? Math.min(allChildren.length - 1, affectedRange.endIdx) : allChildren.length - 1;
    const children = allChildren.slice(startIdx, endIdx + 1);

    const firstRects = new Map();
    children.forEach((child) => {
        firstRects.set(child, child.getBoundingClientRect());
    });

    // Clear any in-flight transform so lastRect reflects final layout geometry cleanly.
    children.forEach((child) => {
        if (child._flipCleanupTimer) {
            clearTimeout(child._flipCleanupTimer);
            child._flipCleanupTimer = null;
        }
        child.style.transition = 'none';
        child.style.transform = '';
    });

    mutateDomFn();

    const moved = [];
    children.forEach((child) => {
        if (!child.isConnected) return;
        const first = firstRects.get(child);
        if (!first) {
            child.style.transition = '';
            return;
        }
        const last = child.getBoundingClientRect();
        const dx = first.left - last.left;
        const dy = first.top - last.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) {
            child.style.transition = '';
            return;
        }
        child.style.transition = 'none';
        child.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        moved.push(child);
    });

    if (moved.length === 0) return;

    void parent.offsetHeight;
    requestAnimationFrame(() => {
        moved.forEach((child) => {
            if (!child.isConnected) return;
            child.style.transition = 'transform 0.2s cubic-bezier(0.22, 1, 0.36, 1), scale 0.18s cubic-bezier(0.22, 1, 0.36, 1), box-shadow 0.18s ease';
            child.style.transform = 'translate3d(0, 0, 0)';
            const cleanup = () => {
                if (!child.isConnected) return;
                child.style.transition = '';
                child.style.transform = '';
                if (child._flipCleanupTimer) {
                    clearTimeout(child._flipCleanupTimer);
                    child._flipCleanupTimer = null;
                }
            };
            child.addEventListener('transitionend', (ev) => {
                if (ev.propertyName === 'transform') cleanup();
            }, { once: true });
            child._flipCleanupTimer = setTimeout(cleanup, 260);
        });
    });
}

function collectQueueFlipEntries(containerEl) {
    const groupRects = new Map();
    const trackRects = new Map();
    const trackCounts = new Map();
    if (!containerEl) return { groupRects, trackRects };

    const nextTrackKey = (p) => {
        const occ = (trackCounts.get(p) || 0) + 1;
        trackCounts.set(p, occ);
        return `${p}#${occ}`;
    };

    for (const el of Array.from(containerEl.children)) {
        if (el.classList.contains('queue-album-group')) {
            const groupKey = el.getAttribute('data-group-key');
            const groupRect = el.getBoundingClientRect();
            if (groupKey && (groupRect.width > 0 || groupRect.height > 0)) {
                groupRects.set(groupKey, groupRect);
            }
            const isExpanded = el.classList.contains('expanded');
            el.querySelectorAll('.queue-album-children-inner > .queue-item[data-path]').forEach(child => {
                const p = child.getAttribute('data-path');
                if (!p) return;
                const key = nextTrackKey(p);
                const rect = isExpanded ? child.getBoundingClientRect() : groupRect;
                if (rect && (rect.width > 0 || rect.height > 0)) {
                    trackRects.set(key, rect);
                }
            });
        } else if (el.classList.contains('queue-item')) {
            const p = el.getAttribute('data-path');
            if (!p) continue;
            const key = nextTrackKey(p);
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 || rect.height > 0) {
                trackRects.set(key, rect);
            }
        }
    }
    return { groupRects, trackRects };
}

function playQueueFlipFromSnapshot(containerEl, snapshot) {
    if (!containerEl || !snapshot) return;
    const { groupRects, trackRects } = snapshot;
    if (groupRects.size === 0 && trackRects.size === 0) return;

    const trackCounts = new Map();
    const nextTrackKey = (p) => {
        const occ = (trackCounts.get(p) || 0) + 1;
        trackCounts.set(p, occ);
        return `${p}#${occ}`;
    };

    const pendingAnimations = [];
    const queueAnimatedEl = (el, firstRect) => {
        if (!firstRect) return;
        const lastRect = el.getBoundingClientRect();
        if (lastRect.width === 0 && lastRect.height === 0) return;
        const dx = firstRect.left - lastRect.left;
        const dy = firstRect.top - lastRect.top;
        if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) return;
        el.style.transition = 'none';
        el.style.transform = `translate(${dx}px, ${dy}px)`;
        pendingAnimations.push(el);
    };

    for (const el of Array.from(containerEl.children)) {
        if (el.classList.contains('queue-album-group')) {
            const groupKey = el.getAttribute('data-group-key');
            const firstGroupRect = groupKey ? groupRects.get(groupKey) : null;
            const childEls = Array.from(el.querySelectorAll('.queue-album-children-inner > .queue-item[data-path]'));
            if (firstGroupRect) {
                queueAnimatedEl(el, firstGroupRect);
                childEls.forEach(c => {
                    const p = c.getAttribute('data-path');
                    if (p) nextTrackKey(p);
                });
            } else {
                const isExpanded = el.classList.contains('expanded');
                if (isExpanded) {
                    childEls.forEach(c => {
                        const p = c.getAttribute('data-path');
                        if (p) queueAnimatedEl(c, trackRects.get(nextTrackKey(p)));
                    });
                } else if (childEls.length > 0) {
                    let firstChildRect = null;
                    childEls.forEach(c => {
                        const p = c.getAttribute('data-path');
                        if (!p) return;
                        const r = trackRects.get(nextTrackKey(p));
                        if (!firstChildRect && r) firstChildRect = r;
                    });
                    if (firstChildRect) queueAnimatedEl(el, firstChildRect);
                }
            }
        } else if (el.classList.contains('queue-item')) {
            const p = el.getAttribute('data-path');
            if (p) {
                queueAnimatedEl(el, trackRects.get(nextTrackKey(p)));
            }
        }
    }

    if (pendingAnimations.length === 0) return;
    void containerEl.offsetHeight;

    requestAnimationFrame(() => {
        pendingAnimations.forEach(el => {
            el.style.transition = 'transform 0.3s cubic-bezier(0.22, 1, 0.36, 1)';
            el.style.transform = '';
            const cleanup = () => {
                el.style.transition = '';
                el.style.transform = '';
                el.removeEventListener('transitionend', onEnd);
                clearTimeout(timer);
            };
            const onEnd = (ev) => {
                if (ev.target === el && ev.propertyName === 'transform') cleanup();
            };
            el.addEventListener('transitionend', onEnd);
            const timer = setTimeout(cleanup, 340);
        });
    });
}

function animateQueueListFLIP(mutateFn) {
    const prefersReduced = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (prefersReduced) {
        mutateFn();
        return;
    }
    const desktopSnapshot = collectQueueFlipEntries(DOM.queueList);
    mutateFn();
    playQueueFlipFromSnapshot(DOM.queueList, desktopSnapshot);
}

function reorderQueueArray(queue, srcStart, srcEnd, insertPos) {
    if (srcStart < 0 || srcEnd < srcStart || srcEnd >= queue.length) return null;
    if (insertPos >= srcStart && insertPos <= srcEnd + 1) return null;

    const count = srcEnd - srcStart + 1;
    const moved = queue.slice(srcStart, srcEnd + 1);
    const remaining = [...queue.slice(0, srcStart), ...queue.slice(srcEnd + 1)];
    const adjustedPos = Math.max(0, Math.min(remaining.length, insertPos > srcStart ? insertPos - count : insertPos));
    return [...remaining.slice(0, adjustedPos), ...moved, ...remaining.slice(adjustedPos)];
}

function moveQueueRange(srcStart, srcEnd, insertPos, beforeRender = null) {
    const nextQueue = reorderQueueArray(State.queue, srcStart, srcEnd, insertPos);
    if (!nextQueue) return false;

    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    State.queue = nextQueue;
    recordQueueUndo('reorder queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    animateQueueListFLIP(() => {
        if (typeof beforeRender === 'function') beforeRender();
        renderQueue();
    });
    renderTracks(State.currentTracks);
    return true;
}

function attachQueueDragHandlers({ dragEl, highlightEl, getRange }) {
    dragEl.draggable = false;
    const [initStart, initEnd] = getRange();
    highlightEl.dataset.queueCount = String(Math.max(1, initEnd - initStart + 1));

    dragEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || e.pointerType === 'touch' || e.target.closest('.queue-item-remove')) {
            return;
        }
        const parent = highlightEl.parentElement;
        if (!parent || parent.children.length < 2) return;

        const startX = e.clientX;
        const startY = e.clientY;
        let latestClientY = e.clientY;
        let dragActivated = false;
        let initialQueue = null;
        let initialIndex = State.queueIndex;
        let autoScrollRaf = null;
        let reorderRaf = null;
        let holdTimer = null;
        const scrollContainer = parent.closest('.queue-content, .mobile-sheet-body');

        const activateDrag = () => {
            if (dragActivated) return;
            dragActivated = true;
            if (holdTimer) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }
            initialQueue = [...State.queue];
            initialIndex = State.queueIndex;
            syncContainerQueueRanges(parent);
            highlightEl.classList.add('queue-dragging-live');
            document.body.classList.add('queue-reordering');
            const sel = window.getSelection();
            if (sel) sel.removeAllRanges();
            if (scrollContainer && autoScrollRaf === null) {
                autoScrollRaf = requestAnimationFrame(runAutoScroll);
            }
        };

        const evaluateReorderAtY = (clientY) => {
            if (!highlightEl.isConnected || highlightEl.parentElement !== parent) return;
            const myRange = highlightEl._liveQueueRange;
            if (!myRange) return;

            const parentRect = parent.getBoundingClientRect();
            const children = Array.from(parent.children);
            const myIdx = children.indexOf(highlightEl);
            if (myIdx === -1) return;

            // Layout-only midpoint (immune to active FLIP transforms so fast drags never oscillate).
            const getLayoutMidY = (sib) => {
                return parentRect.top + (sib.offsetTop - parent.offsetTop) + (sib.offsetHeight / 2);
            };

            let targetBeforeNode = null;
            let insertPos = null;
            let targetIdx = myIdx;

            for (let i = myIdx - 1; i >= 0; i--) {
                const sib = children[i];
                if (clientY < getLayoutMidY(sib)) {
                    targetBeforeNode = sib;
                    insertPos = sib._liveQueueRange[0];
                    targetIdx = i;
                } else {
                    break;
                }
            }

            if (targetBeforeNode === null) {
                let lastAfterSib = null;
                for (let i = myIdx + 1; i < children.length; i++) {
                    const sib = children[i];
                    if (clientY > getLayoutMidY(sib)) {
                        lastAfterSib = sib;
                        insertPos = sib._liveQueueRange[1] + 1;
                        targetIdx = i;
                    } else {
                        break;
                    }
                }
                if (lastAfterSib !== null) {
                    targetBeforeNode = lastAfterSib.nextSibling;
                }
            }

            if (insertPos === null) return;
            const nextQueue = reorderQueueArray(State.queue, myRange[0], myRange[1], insertPos);
            if (!nextQueue) return;

            State.queue = nextQueue;
            flipReorderChildren(parent, () => {
                parent.insertBefore(highlightEl, targetBeforeNode);
            }, {
                startIdx: Math.min(myIdx, targetIdx),
                endIdx: Math.max(myIdx, targetIdx)
            });
            syncContainerQueueRanges(parent);
        };

        const runAutoScroll = () => {
            if (!dragActivated || !scrollContainer) {
                autoScrollRaf = null;
                return;
            }
            const rect = scrollContainer.getBoundingClientRect();
            const edge = 44;
            const topInset = scrollContainer.classList.contains('queue-content')
                ? (parseFloat(getComputedStyle(scrollContainer).paddingTop) || 0)
                : 0;
            const visibleTop = rect.top + topInset;
            let delta = 0;
            if (latestClientY < visibleTop + edge) {
                delta = -Math.max(2, Math.round(((visibleTop + edge - latestClientY) / edge) * 10));
            } else if (latestClientY > rect.bottom - edge) {
                delta = Math.max(2, Math.round(((latestClientY - (rect.bottom - edge)) / edge) * 10));
            }
            if (delta !== 0) {
                const prevScrollTop = scrollContainer.scrollTop;
                scrollContainer.scrollTop += delta;
                if (scrollContainer.scrollTop !== prevScrollTop) {
                    evaluateReorderAtY(latestClientY);
                }
            }
            autoScrollRaf = requestAnimationFrame(runAutoScroll);
        };

        const onPointerMove = (moveEvent) => {
            latestClientY = moveEvent.clientY;
            if (!dragActivated) {
                const dist = Math.hypot(moveEvent.clientX - startX, moveEvent.clientY - startY);
                if (dist < 5) return;
                activateDrag();
            }
            moveEvent.preventDefault();
            if (reorderRaf === null) {
                reorderRaf = requestAnimationFrame(() => {
                    reorderRaf = null;
                    if (dragActivated) {
                        evaluateReorderAtY(latestClientY);
                    }
                });
            }
        };

        const finishDrag = () => {
            if (holdTimer) {
                clearTimeout(holdTimer);
                holdTimer = null;
            }
            if (reorderRaf !== null) {
                cancelAnimationFrame(reorderRaf);
                reorderRaf = null;
            }
            window.removeEventListener('pointermove', onPointerMove);
            window.removeEventListener('pointerup', finishDrag);
            window.removeEventListener('pointercancel', finishDrag);
            if (autoScrollRaf !== null) {
                cancelAnimationFrame(autoScrollRaf);
                autoScrollRaf = null;
            }
            if (!dragActivated) return;

            suppressQueueClickUntil = Date.now() + 120;
            highlightEl.classList.remove('queue-dragging-live');
            document.body.classList.remove('queue-reordering');

            const changed = initialQueue && (
                initialQueue.length !== State.queue.length ||
                initialQueue.some((p, i) => p !== State.queue[i])
            );
            if (changed) {
                recordQueueUndo('reorder queue', initialQueue, initialIndex, State.queue, State.queueIndex);
            }
        };

        holdTimer = setTimeout(activateDrag, 120);
        window.addEventListener('pointermove', onPointerMove);
        window.addEventListener('pointerup', finishDrag);
        window.addEventListener('pointercancel', finishDrag);
    });
}

function isSingleAlbumPlayingQueue() {
    const total = State.queue.length;
    if (State.queueIndex < 0 || State.queueIndex >= total) return false;
    const npPath = State.queue[State.queueIndex];
    const npSlash = npPath.lastIndexOf('/');
    const npFolder = npSlash !== -1 ? npPath.substring(0, npSlash) : '';
    if (!npFolder) return false;
    for (let i = State.queueIndex + 1; i < total; i++) {
        const p = State.queue[i];
        const s = p.lastIndexOf('/');
        const fp = s !== -1 ? p.substring(0, s) : '';
        if (fp !== npFolder) return false;
    }
    return true;
}

function getNowPlayingAlbumRun() {
    const total = State.queue.length;
    if (State.queueIndex < 0 || State.queueIndex >= total) return null;

    const npPath = State.queue[State.queueIndex];
    const slashIdx = npPath.lastIndexOf('/');
    const folderPath = slashIdx !== -1 ? npPath.substring(0, slashIdx) : '';
    const folderNode = folderPath ? findNodeByPath(State.tree, folderPath) : null;
    if (!folderNode || !isAlbumFolderNode(folderNode)) return null;

    const albumFiles = getAllFiles(folderNode);
    if (albumFiles.length < 2) return null;

    let runStart = State.queueIndex;
    while (runStart > 0) {
        const p = State.queue[runStart - 1];
        const idx = p.lastIndexOf('/');
        const fp = idx !== -1 ? p.substring(0, idx) : '';
        if (fp !== folderPath) break;
        runStart--;
    }

    let runEnd = State.queueIndex;
    while (runEnd + 1 < total) {
        const p = State.queue[runEnd + 1];
        const idx = p.lastIndexOf('/');
        const fp = idx !== -1 ? p.substring(0, idx) : '';
        if (fp !== folderPath) break;
        runEnd++;
    }

    const items = [];
    for (let i = runStart; i <= runEnd; i++) {
        items.push({ path: State.queue[i], originalIndex: i });
    }
    if (items.length < 2) return null;

    return {
        groupKey: `np:${folderPath}`,
        folderPath,
        folderNode,
        runStart,
        runEnd,
        items
    };
}

function createQueueTrackElement(item, options = {}) {
    const { allowRemove = true, allowDrag = true, isActive = false } = options;
    const path = item.path;
    const meta = State.meta[path] || { name: path.split('/').pop() };
    const artSrc = getArtworkForTrack(path);
    const el = document.createElement('div');
    el.className = 'queue-item' + (isActive ? ' active' : '');
    el.setAttribute('data-path', path);
    el.innerHTML = `
        <img class="queue-item-thumb" src="${artSrc || NO_ART_SVG}" alt="">
        <div class="queue-item-info">
            <span class="queue-item-title">${escapeHtml(meta.title || meta.name)}</span>
            <span class="queue-item-artist">${escapeHtml(meta.artist || 'Unknown Artist')}</span>
        </div>
        <span class="queue-item-duration">${meta.duration ? formatTime(meta.duration) : ''}</span>
        ${allowRemove ? '<button class="queue-item-remove btn-icon" title="Remove track from queue"><i class="fa-solid fa-xmark"></i></button>' : ''}
    `;

    el.addEventListener('click', (e) => {
        if (Date.now() < suppressQueueClickUntil) return;
        if (e.target.closest('.queue-item-remove')) return;
        playTrackQueue(State.queue, item.originalIndex);
    });

    const removeBtn = el.querySelector('.queue-item-remove');
    if (removeBtn) {
        removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            removeTrackFromQueue(item.originalIndex);
        });
    }

    if (allowDrag) {
        attachQueueDragHandlers({
            dragEl: el,
            highlightEl: el,
            getRange: () => [item.originalIndex, item.originalIndex]
        });
    }

    return el;
}

function renderQueue() {
    const total = State.queue.length;
    if (DOM.queueCountBadge) DOM.queueCountBadge.textContent = `${total} track${total === 1 ? '' : 's'}`;
    const shouldGroupAlbums = !isSingleAlbumPlayingQueue();
    const npAlbumRun = shouldGroupAlbums ? getNowPlayingAlbumRun() : null;
    
    // Now Playing Card (shown for expandable album runs or empty state; standalone track info lives in #queue-np-showcase)
    if (State.queueIndex >= 0 && State.queueIndex < total) {
        const npPath = State.queue[State.queueIndex];
        const npMeta = State.meta[npPath] || { name: npPath.split('/').pop() };
        const artSrc = getArtworkForTrack(npPath);

        if (npAlbumRun) {
            DOM.queueNowPlaying.classList.remove('hidden');
            const parts = getFolderDisplayParts(npAlbumRun.folderNode);
            const albumArtSrc = getEffectiveNodeArt(npAlbumRun.folderNode) || artSrc;
            const isExpanded = expandedQueueAlbumKeys.has(npAlbumRun.groupKey);

            DOM.queueNowPlaying.classList.add('is-album-group');
            DOM.queueNowPlaying.innerHTML = '';

            const groupEl = document.createElement('div');
            groupEl.className = 'queue-album-group' + (isExpanded ? ' expanded' : '');
            groupEl.setAttribute('data-album-path', npAlbumRun.folderPath);
            groupEl.setAttribute('data-group-key', npAlbumRun.groupKey);

            const headerEl = document.createElement('div');
            headerEl.className = 'queue-item queue-album-item';
            headerEl.title = 'Click to toggle album tracks';
            headerEl.innerHTML = `
                <img class="queue-album-thumb" src="${albumArtSrc || NO_ART_SVG}" alt="">
                <div class="queue-item-info">
                    <span class="queue-item-title">${escapeHtml(parts.title)}</span>
                    <span class="queue-item-artist">${escapeHtml(npMeta.title || npMeta.name)}</span>
                </div>
                <span class="badge" style="color: var(--accent);"><i class="fa-solid fa-volume-high"></i> Playing</span>
                <i class="fa-solid fa-chevron-right queue-album-chevron"></i>
            `;

            headerEl.addEventListener('click', () => {
                const nextExpanded = !groupEl.classList.contains('expanded');
                if (nextExpanded) {
                    collapseAllQueueAlbumGroups(npAlbumRun.groupKey);
                }
                setQueueAlbumGroupExpanded(npAlbumRun.groupKey, nextExpanded);
            });

            const childrenEl = document.createElement('div');
            childrenEl.className = 'queue-album-children' + (isExpanded ? ' expanded' : '');
            const innerEl = document.createElement('div');
            innerEl.className = 'queue-album-children-inner';
            npAlbumRun.items.forEach(item => {
                const isCur = item.originalIndex === State.queueIndex;
                innerEl.appendChild(createQueueTrackElement(item, {
                    allowRemove: !isCur && item.originalIndex > State.queueIndex,
                    allowDrag: false,
                    isActive: isCur
                }));
            });
            childrenEl.appendChild(innerEl);

            groupEl.appendChild(headerEl);
            groupEl.appendChild(childrenEl);
            DOM.queueNowPlaying.appendChild(groupEl);
        } else {
            DOM.queueNowPlaying.classList.add('hidden');
            DOM.queueNowPlaying.classList.remove('is-album-group');
            DOM.queueNowPlaying.innerHTML = '';
        }
    } else {
        DOM.queueNowPlaying.classList.remove('hidden');
        DOM.queueNowPlaying.classList.remove('is-album-group');
        DOM.queueNowPlaying.innerHTML = '<div class="queue-empty-text">Nothing currently playing</div>';
    }
    syncNowPlayingDisplays();
    
    // Up Next List
    DOM.queueList.innerHTML = '';
    
    const upcomingStartIndex = npAlbumRun ? (npAlbumRun.runEnd + 1) : (State.queueIndex + 1);
    DOM.queueList._queueUpcomingStart = upcomingStartIndex;
    const upcoming = [];
    for (let i = upcomingStartIndex; i < total; i++) {
        upcoming.push({ path: State.queue[i], originalIndex: i });
    }
    
    if (upcoming.length === 0) {
        DOM.queueList.innerHTML = '<div class="queue-empty-text">No upcoming tracks in queue</div>';
        return;
    }

    const displayEntries = shouldGroupAlbums
        ? buildQueueDisplayEntries(upcoming)
        : upcoming.map(it => ({ type: 'track', ...it }));

    displayEntries.forEach((entry) => {
        if (entry.type === 'album') {
            const parts = getFolderDisplayParts(entry.folderNode);
            const artSrc = getEffectiveNodeArt(entry.folderNode);
            const count = entry.items.length;
            const totalDuration = entry.items.reduce((sum, it) => {
                const d = State.meta[it.path] && State.meta[it.path].duration;
                return sum + (d && !isNaN(d) ? d : 0);
            }, 0);
            const allHaveDuration = entry.items.every(it => State.meta[it.path] && State.meta[it.path].duration > 0);
            const subParts = [];
            if (parts.artist && parts.artist.toLowerCase() !== parts.title.toLowerCase()) {
                subParts.push(parts.artist);
            }
            subParts.push(`${count} ${count === 1 ? 'track' : 'tracks'}`);
            const isExpanded = expandedQueueAlbumKeys.has(entry.groupKey);

            const createAlbumEl = () => {
                const groupEl = document.createElement('div');
                groupEl.className = 'queue-album-group' + (isExpanded ? ' expanded' : '');
                groupEl.setAttribute('data-album-path', entry.folderPath);
                groupEl.setAttribute('data-group-key', entry.groupKey);

                const headerEl = document.createElement('div');
                headerEl.className = 'queue-item queue-album-item';
                headerEl.title = 'Click to toggle album tracks';
                headerEl.innerHTML = `
                    <img class="queue-album-thumb" src="${artSrc || NO_ART_SVG}" alt="">
                    <div class="queue-item-info">
                        <span class="queue-item-title">${escapeHtml(parts.title)}</span>
                        <span class="queue-item-artist">${escapeHtml(subParts.join(' • '))}</span>
                    </div>
                    <span class="queue-item-duration">${allHaveDuration && totalDuration > 0 ? formatTime(totalDuration) : ''}</span>
                    <i class="fa-solid fa-chevron-right queue-album-chevron"></i>
                    <button class="queue-item-remove btn-icon" title="Remove album from queue"><i class="fa-solid fa-xmark"></i></button>
                `;

                headerEl.addEventListener('click', (e) => {
                    if (Date.now() < suppressQueueClickUntil) return;
                    if (e.target.closest('.queue-item-remove')) return;
                    const nextExpanded = !groupEl.classList.contains('expanded');
                    if (nextExpanded) {
                        collapseAllQueueAlbumGroups(entry.groupKey);
                    }
                    setQueueAlbumGroupExpanded(entry.groupKey, nextExpanded);
                });

                headerEl.querySelector('.queue-item-remove').addEventListener('click', (e) => {
                    e.stopPropagation();
                    removeAlbumRunFromQueue(entry.items.map(it => it.originalIndex), parts.title);
                });

                const childrenEl = document.createElement('div');
                childrenEl.className = 'queue-album-children' + (isExpanded ? ' expanded' : '');
                const innerEl = document.createElement('div');
                innerEl.className = 'queue-album-children-inner';
                innerEl._queueUpcomingStart = entry.items[0].originalIndex;
                entry.items.forEach(item => {
                    innerEl.appendChild(createQueueTrackElement(item));
                });
                childrenEl.appendChild(innerEl);

                groupEl.appendChild(headerEl);
                groupEl.appendChild(childrenEl);

                attachQueueDragHandlers({
                    dragEl: headerEl,
                    highlightEl: groupEl,
                    getRange: () => [entry.items[0].originalIndex, entry.items[entry.items.length - 1].originalIndex]
                });

                return groupEl;
            };

            DOM.queueList.appendChild(createAlbumEl());
            return;
        }

        DOM.queueList.appendChild(createQueueTrackElement(entry));
    });
}

function shuffleQueue() {
    if (State.queue.length <= 1) {
        showNotification('Not enough tracks in queue to shuffle.');
        return;
    }
    
    const startIndex = State.queueIndex + 1;
    if (startIndex >= State.queue.length) {
        showNotification('No upcoming tracks to shuffle.');
        return;
    }

    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    
    const upcoming = State.queue.slice(startIndex);
    for (let i = upcoming.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [upcoming[i], upcoming[j]] = [upcoming[j], upcoming[i]];
    }
    
    State.queue = [...State.queue.slice(0, startIndex), ...upcoming];
    expandedQueueAlbumKeys.clear();
    recordQueueUndo('shuffle queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    animateQueueListFLIP(() => {
        renderQueue();
    });
    showNotification('Upcoming queue shuffled.');
}

function clearQueue() {
    if (State.queue.length === 0) return;

    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    
    if (State.queueIndex >= 0 && State.queueIndex < State.queue.length) {
        State.queue = [State.queue[State.queueIndex]];
        State.queueIndex = 0;
        showNotification('Cleared upcoming queue.');
    } else {
        State.queue = [];
        State.queueIndex = -1;
        showNotification('Queue cleared.');
    }
    expandedQueueAlbumKeys.clear();
    recordQueueUndo('clear queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    renderQueue();
    renderTracks(State.currentTracks);
}

function removeTrackFromQueue(index) {
    if (index < 0 || index >= State.queue.length) return;
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    State.queue.splice(index, 1);
    if (index < State.queueIndex) {
        State.queueIndex--;
    }
    recordQueueUndo('remove from queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    animateQueueListFLIP(() => {
        renderQueue();
    });
    renderTracks(State.currentTracks);
    showNotification('Track removed from queue.');
}

function addTrackToQueue(path) {
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    State.queue.push(path);
    if (State.queueIndex === -1) {
        playTrackQueue(State.queue, 0, { skipUndo: true });
        recordQueueUndo('add to queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    } else {
        recordQueueUndo('add to queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
        renderQueue();
        const meta = State.meta[path];
        showNotification(`Added "${(meta && meta.title) || path.split('/').pop()}" to queue.`);
    }
}

function addTracksToQueue(paths, title = '') {
    if (!paths || paths.length === 0) return;
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    State.queue.push(...paths);
    if (State.queueIndex === -1) {
        playTrackQueue(State.queue, 0, { skipUndo: true });
        recordQueueUndo('add to queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    } else {
        recordQueueUndo('add to queue', beforeQueue, beforeIndex, State.queue, State.queueIndex);
        renderQueue();
        showNotification(`Added ${paths.length} track${paths.length === 1 ? '' : 's'} ${title ? `(${title}) ` : ''}to queue.`);
    }
}

function playTrackNext(path) {
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    if (State.queueIndex === -1 || State.queue.length === 0) {
        playTrackQueue([path], 0, { skipUndo: true });
        recordQueueUndo('play next', beforeQueue, beforeIndex, State.queue, State.queueIndex);
        return;
    }
    State.queue.splice(State.queueIndex + 1, 0, path);
    recordQueueUndo('play next', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    animateQueueListFLIP(() => {
        renderQueue();
    });
    const meta = State.meta[path];
    showNotification(`Will play "${(meta && meta.title) || path.split('/').pop()}" next.`);
}

function playTracksNext(paths, title = '') {
    if (!paths || paths.length === 0) return;
    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    if (State.queueIndex === -1 || State.queue.length === 0) {
        playTrackQueue(paths, 0, { skipUndo: true });
        recordQueueUndo('play next', beforeQueue, beforeIndex, State.queue, State.queueIndex);
        return;
    }
    State.queue.splice(State.queueIndex + 1, 0, ...paths);
    recordQueueUndo('play next', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    animateQueueListFLIP(() => {
        renderQueue();
    });
    showNotification(`Will play ${paths.length} track${paths.length === 1 ? '' : 's'} ${title ? `(${title}) ` : ''}next.`);
}

function shuffleAndPlayTracks(tracks, title = '') {
    if (!tracks || tracks.length === 0) return;

    const beforeQueue = [...State.queue];
    const beforeIndex = State.queueIndex;
    
    const shuffled = [...tracks];
    for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
    }
    
    if (State.queue.length > 0) {
        State.queue = [...shuffled, ...State.queue];
    } else {
        State.queue = [...shuffled];
    }
    
    playTrackQueue(State.queue, 0, { skipUndo: true });
    recordQueueUndo('shuffle play', beforeQueue, beforeIndex, State.queue, State.queueIndex);
    showNotification(`Shuffled and playing ${shuffled.length} tracks ${title ? `(${title}) ` : ''}at front of queue.`);
}

// ==========================================
// Context Menu Management
// ==========================================
function resolveItemDisplayPath(target) {
    if (!target || !State.dirHandle) return null;
    if ((target.type === 'track' || target.type === 'queue') && target.path) {
        return formatDisplayTrackPath(target.path) || target.path;
    }
    if (target.type === 'folder') {
        const rel = target.path || '';
        const displayPath = State.libraryPath ? (rel ? `${State.libraryPath}/${rel}` : State.libraryPath) : rel;
        return displayPath || null;
    }
    return null;
}

async function copyItemPath(target) {
    const displayPath = resolveItemDisplayPath(target);
    if (!displayPath) return;

    let copied = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        try {
            await navigator.clipboard.writeText(displayPath);
            copied = true;
        } catch (e) {}
    }

    if (!copied && document.body) {
        try {
            const ta = document.createElement('textarea');
            ta.value = displayPath;
            ta.setAttribute('readonly', '');
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            copied = document.execCommand('copy');
            document.body.removeChild(ta);
        } catch (e) {}
    }

    showNotification(copied ? `Copied path: ${displayPath}` : `Location: ${displayPath}`);
}

function showContextMenu(x, y, target) {
    State.contextMenuTarget = target;
    
    const folderForAlbums = target.type === 'folder' ? (target.node || (target.title === 'All Tracks' ? State.tree : null)) : null;
    const canShuffleAlbums = !!(folderForAlbums && hasChildFolders(folderForAlbums) && target.tracks && target.tracks.length > 0);
    const canRename = target.type === 'track' || (target.type === 'folder' && target.node && target.path);
    const allowMetaOptions = !target.hideMetaOptions;
    const canEditMeta = allowMetaOptions && target.type === 'folder' && target.tracks && target.tracks.length > 0;
    const canUploadFolderImage = allowMetaOptions && target.type === 'folder' && target.node && target.path && hasChildFolders(target.node);
    const canRescanMeta = canEditMeta;
    const canUseLocalMeta = canRescanMeta && folderUsesRemoteMeta(target.tracks);
    const canCopyPath = !!resolveItemDisplayPath(target);
    if (DOM.cmItemShuffleAlbums) {
        DOM.cmItemShuffleAlbums.classList.toggle('hidden', !canShuffleAlbums);
    }
    if (DOM.cmDividerRename) {
        DOM.cmDividerRename.classList.toggle('hidden', !canRename && !canEditMeta && !canUploadFolderImage && !canRescanMeta && !canUseLocalMeta && !canCopyPath);
    }
    if (DOM.cmItemRename) {
        DOM.cmItemRename.classList.toggle('hidden', !canRename);
    }
    if (DOM.cmItemEditMeta) {
        DOM.cmItemEditMeta.classList.toggle('hidden', !canEditMeta);
    }
    if (DOM.cmItemUploadFolderImage) {
        DOM.cmItemUploadFolderImage.classList.toggle('hidden', !canUploadFolderImage);
    }
    if (DOM.cmItemRescanMeta) {
        DOM.cmItemRescanMeta.classList.toggle('hidden', !canRescanMeta);
    }
    if (DOM.cmItemUseLocalMeta) {
        DOM.cmItemUseLocalMeta.classList.toggle('hidden', !canUseLocalMeta);
    }
    if (DOM.cmItemCopyPath) {
        DOM.cmItemCopyPath.classList.toggle('hidden', !canCopyPath);
    }

    if (target.type === 'queue') {
        DOM.cmDividerRemove.classList.remove('hidden');
        DOM.cmItemRemove.classList.remove('hidden');
    } else {
        DOM.cmDividerRemove.classList.add('hidden');
        DOM.cmItemRemove.classList.add('hidden');
    }
    
    DOM.contextMenu.classList.remove('hidden');
    
    const menuWidth = DOM.contextMenu.offsetWidth || 180;
    const menuHeight = DOM.contextMenu.offsetHeight || (target.type === 'queue' ? 180 : 190);
    let posX = x;
    let posY = y;
    
    if (x + menuWidth > window.innerWidth) posX = window.innerWidth - menuWidth - 10;
    if (y + menuHeight > window.innerHeight) posY = window.innerHeight - menuHeight - 10;
    
    DOM.contextMenu.style.left = `${posX}px`;
    DOM.contextMenu.style.top = `${posY}px`;
}

function hideContextMenu() {
    DOM.contextMenu.classList.add('hidden');
    State.contextMenuTarget = null;
}

function handleContextMenuAction(e) {
    const item = e.target.closest('.context-menu-item');
    if (!item) return;
    
    const action = item.getAttribute('data-action');
    const target = State.contextMenuTarget;
    hideContextMenu();
    if (!target) return;
    
    if (action === 'play-now') {
        if (target.type === 'track') {
            const queue = target.allTracks || State.currentTracks;
            const idx = queue.indexOf(target.path);
            playTrackQueue(queue, idx !== -1 ? idx : 0);
        } else if (target.type === 'folder') {
            if (target.tracks && target.tracks.length > 0) {
                playTrackQueue(target.tracks, 0);
            }
        } else if (target.type === 'queue') {
            playTrackQueue(State.queue, target.index);
        }
    } else if (action === 'shuffle-play') {
        if (target.type === 'folder') {
            shuffleAndPlayTracks(target.tracks, target.title);
        } else if (target.type === 'track') {
            const tracks = target.allTracks || State.currentTracks;
            shuffleAndPlayTracks(tracks, '');
        }
    } else if (action === 'shuffle-albums') {
        if (target.type === 'folder' && target.tracks && target.tracks.length > 0) {
            shuffleAlbums(target.tracks, target.title);
        }
    } else if (action === 'play-next') {
        if (target.type === 'track') {
            playTrackNext(target.path);
        } else if (target.type === 'folder') {
            playTracksNext(target.tracks, target.title);
        }
    } else if (action === 'add-queue') {
        if (target.type === 'track') {
            addTrackToQueue(target.path);
        } else if (target.type === 'folder') {
            addTracksToQueue(target.tracks, target.title);
        }
    } else if (action === 'rename') {
        if (target.type === 'folder' && target.node && target.path) {
            const rowEl = findTreeRowElement(target.path);
            if (rowEl) startInlineFolderRename(rowEl, target.node);
        } else if (target.type === 'track' && target.path) {
            const trEl = target.rowEl || Array.from(DOM.tracksTbody.children).find(r => r.getAttribute('data-path') === target.path);
            if (trEl) startInlineTrackRename(trEl, target.path);
        }
    } else if (action === 'edit-meta') {
        if (target.type === 'folder') {
            openEditMetaModal(target.node || State.tree, target.node ? null : target.tracks, target.title);
        }
    } else if (action === 'upload-folder-image') {
        if (target.type === 'folder' && target.node && hasChildFolders(target.node) && DOM.folderImageInput) {
            pendingFolderImageTarget = target.node;
            DOM.folderImageInput.value = '';
            DOM.folderImageInput.click();
        }
    } else if (action === 'rescan-meta') {
        if (target.type === 'folder') {
            rescanFolderMetadata(target.node || State.tree, target.node ? null : target.tracks, target.title);
        }
    } else if (action === 'use-local-meta') {
        if (target.type === 'folder') {
            useLocalFolderMetadata(target.node || State.tree, target.node ? null : target.tracks, target.title);
        }
    } else if (action === 'copy-path') {
        copyItemPath(target);
    } else if (action === 'remove-queue') {
        if (target.type === 'queue') {
            removeTrackFromQueue(target.index);
        }
    }
}
