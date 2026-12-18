/**
 * SOPTE — Simple Offline Plain Text Editor, version v20261218.01.29
 *
 * Architecture: vanilla browser JavaScript, no dependencies. This file owns
 * only the editor; site navigation and typography belong to the shared site.
 *
 * Maintenance map:
 *  1. DOM references, document state, metadata and status messages
 *  2. File names, local file permissions, file loading and PWA launches
 *  3. Line endings, caret metrics, and per-tab document recovery
 *  4. File commands, shortcuts, persistent UI preferences and line endings
 *  5. Wrap-aware gutter, clipboard, editor events, and drag/drop
 *  6. Startup, settings dialog, launch queue and service worker registration
 *
 * File handles are deliberately never serialized. Saving a recovered document
 * requires choosing its destination again; a filename is not a permission.
 */
(() => {
  'use strict';

  // --- DOM element references ---
  // Grab references to key UI elements in the page so we can control them with JS.
  const editor     = document.getElementById('editor');      // main <textarea>
  const newBtn     = document.getElementById('newBtn');      // "New File" button
  const openBtn    = document.getElementById('openBtn');     // "Open File" button
  const saveBtn    = document.getElementById('saveBtn');     // "Save File" button
  const saveAsBtn  = document.getElementById('saveAsBtn');   // "Save File As" button
  const fileNameInput = document.getElementById('fileName');    // editable current filename field
  const appStatus  = document.getElementById('appStatus');   // live app status message
  const fileInput     = document.getElementById('fileInput');   // hidden <input type=file>
  const spellcheckCheckbox     = document.getElementById('spellcheck');       // spellcheck toggle checkbox
  const lineWrapCheckbox      = document.getElementById('linewrap');         // line-wrap toggle checkbox
  const showLineNumbersCheckbox = document.getElementById('showLineNumbers');
  const fontSizeDecreaseButton = document.getElementById('fontSizeDecrease');
  const fontSizeIncreaseButton = document.getElementById('fontSizeIncrease');
  const fontSizeValue = document.getElementById('fontSizeValue');
  const showStatisticsCheckbox = document.getElementById('showStatusInfo');  // footer editor-metrics visibility toggle
  const editorStatus = document.querySelector('.editorStatus');   // footer editor metrics group
  const eolSelect    = document.getElementById('eolSelect');       // dropdown for line-ending style
  const statusText   = document.getElementById('statusText');      // footer status bar text
  const dirtyIndicator = document.getElementById('dirtyIndicator'); // unsaved document indicator
  const versionText  = document.getElementById('versionText');     // Settings → About version


  // --- State variables ---
  // Handle to the real local file selected through the File System Access API.
  //
  // Important:
  // - lastName only stores the filename as text.
  // - currentFileHandle stores permission/path access to the actual file.
  // - Without this handle, the browser cannot overwrite the original local file.
  let currentFileHandle = null;

  // Name of the current file.
  // Used for status, snapshots, and suggested filename when doing Save As / first save.
  let lastName = 'untitled.txt';

  // Last editor value that was successfully saved.
  // Used by isDirty() and beforeunload warning logic.
  //
  // This may be set to null after restoring an unsaved recovery snapshot
  // so the restored text still counts as dirty until it is saved or discarded.
  let lastSavedValue = '';
  let lastSavedName = 'untitled.txt';
  let lastSavedEol = 'crlf';

  // When a restored dirty recovery snapshot needs lastSavedValue = null,
  // keep the prior saved buffer length here so future empty dirty snapshots
  // can still be distinguished from meaningless blank recovery copies.
  let recoverySavedTextLength = null;


  // --- Helpers ---
  // Returns true if there are unsaved edits in the editor buffer.
  function isDirty() {

    // A renamed document or changed line-ending format also needs saving.
    // A filename is only a suggestion until a new destination is selected.
    return editor.value !== lastSavedValue || lastName !== lastSavedName ||
      eolSelect.value !== lastSavedEol;

  }


  // Moves caret to the start of the textarea, scrolls back to top,
  // and focuses the editor (used after file open/load/new).
  function focusAtStart(el) {

    try { el.setSelectionRange(0, 0); } catch {} // safe caret move

    el.scrollTop = 0;  // make sure scroll is at the top
    el.focus();        // focus the editor so user can type immediately
  }


  // =========================
  // Metadata helpers
  // =========================

  // Read a <meta name="..." content="..."> value.
  function getMetaContent(name, fallback = '') {
    const el = document.querySelector(`meta[name="${name}"]`);
    return el ? el.content : fallback;
  }


  // About uses the full release identifier from HTML. Its date is already
  // embedded, so appending the modified date would show the same date twice.
  function updateVersionText() {
    if (versionText) versionText.textContent = getMetaContent('version', '').trim();
  }


  // =========================
  // App status helpers
  // =========================

  let appStatusTimer = null;
  let appStatusClearTimer = null;

  // Show a short, accessible status message without moving focus.
  // The element uses role="status" in the HTML, so screen readers can
  // announce updates politely while the visual message fades out.
  function showAppStatus(message, visibleMs = 4000) {
    clearTimeout(appStatusTimer);
    clearTimeout(appStatusClearTimer);

    const text = String(message || '').trim();
    appStatus.textContent = text;
    appStatus.title = text;

    if (!text) {
      appStatus.classList.remove('is-visible');
      return;
    }

    appStatus.classList.add('is-visible');

    appStatusTimer = setTimeout(() => {
      appStatus.classList.remove('is-visible');

      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      const clearDelay = reduceMotion ? 0 : 450;

      appStatusClearTimer = setTimeout(() => {
        if (!appStatus.classList.contains('is-visible')) {
          appStatus.textContent = '';
          appStatus.title = '';
        }
      }, clearDelay);
    }, visibleMs);
  }


  // =========================
  // File name field helpers
  // =========================

  // Clean user-entered filenames so they are safe as Save As suggestions.
  //
  // This does not create directories or accept paths. It only keeps a filename.
  function cleanSuggestedFileName(name) {
    const fallback = 'untitled.txt';

    const cleaned = String(name || fallback)
      .trim()
      .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_') // Windows/path/control-invalid chars
      .slice(0, 240);

    return cleaned || fallback;
  }


  // Update the visible File Name input from lastName.
  function syncFileNameInput() {
    fileNameInput.value = cleanSuggestedFileName(lastName);
    updateDocumentIdentity();
  }


  // Commit the File Name input back into lastName.
  //
  // If the user manually changes the filename, we clear currentFileHandle.
  // That prevents a dangerous mismatch where the input says one filename
  // but Save File silently overwrites a different file handle.
  function commitFileNameInput() {
    const nextName = cleanSuggestedFileName(fileNameInput.value);

    if (fileNameInput.value !== nextName) {
      fileNameInput.value = nextName;
    }

    if (nextName !== lastName) {
      lastName = nextName;
      updateDocumentIdentity();
      currentFileHandle = null;
      scheduleAutosave();
      showAppStatus('File name changed. Use Save File to choose where to save.');
      return true;
    }

    return false;
  }


  // When the user finishes editing the File Name field, treat that as a
  // rename/save-as intent. The next Save File will ask where to save.
  fileNameInput.addEventListener('change', commitFileNameInput);
  fileNameInput.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      commitFileNameInput();
      fileNameInput.blur();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      syncFileNameInput();
      fileNameInput.blur();
    }
  });


  // =========================
  // Local File System helpers
  // =========================

  // Returns true if the browser supports direct local file open/save.
  //
  // This is needed because the File System Access API is not supported everywhere.
  // Chrome and Edge support it well. Firefox/Safari may not.
  // If unsupported, the app can still fall back to the old download behavior.
  function supportsFileSystemAccess() {
    return (
      'showOpenFilePicker' in window &&
      'showSaveFilePicker' in window
    );
  }


  // File type filters shared by Open and Save As.
  //
  // This is intentionally broad because this is a plain text editor.
  // You can add/remove extensions as needed.
  const textFileTypes = [
    {
      description: 'Text files',
      accept: {
        'text/plain': [
          '.txt',
          '.md',
          '.js',
          '.html',
          '.css',
          '.json',
          '.csv',
          '.tsv',
          '.xml',
          '.svg',
          '.log'
        ]
      }
    }
  ];


  // Options used only when opening an existing file.
  //
  // multiple belongs here because showOpenFilePicker() can technically
  // allow selecting more than one file. This editor only opens one file.
  const openFilePickerOptions = {
    types: textFileTypes,

    // Allow the user to choose other file types too.
    // This matters for extensionless files or uncommon text formats.
    excludeAcceptAllOption: false,

    // This editor only opens one file at a time.
    multiple: false
  };


  // Options used only when choosing where to save a new file.
  //
  // Do not include multiple here. showSaveFilePicker() saves one file.
  const saveFilePickerOptions = {
    types: textFileTypes,

    // Allow the user to choose other file types too.
    // This matters for extensionless files or uncommon text formats.
    excludeAcceptAllOption: false
  };


  // Ask the browser whether we already have permission to read/write this file.
  // If not, request permission from the user.
  //
  // readWrite = true means we need write permission, not just read permission.
  async function verifyFilePermission(fileHandle, readWrite = false) {
    const options = readWrite ? { mode: 'readwrite' } : {};

    // If permission was already granted, do not prompt again.
    if ((await fileHandle.queryPermission(options)) === 'granted') {
      return true;
    }

    // If permission was not already granted, ask the user.
    if ((await fileHandle.requestPermission(options)) === 'granted') {
      return true;
    }

    // User denied permission.
    return false;
  }


  // Write text to an existing file handle.
  //
  // This is the real "Save" behavior.
  // It writes to the same local file that was opened or previously chosen.
  async function writeToFileHandle(fileHandle, contents) {
    // Create a writable stream to the local file.
    const writable = await fileHandle.createWritable();

    // Write the full file contents.
    await writable.write(contents);

    // Closing commits the write to disk.
    await writable.close();
  }


  // Old fallback save behavior.
  //
  // This does NOT overwrite the original file.
  // It creates a browser download.
  // Keep it only for browsers that do not support direct local file saving.
  function downloadFileFallback(filename, contents) {
    const blob = new Blob([contents], { type: 'text/plain;charset=utf-8' });
    const url  = URL.createObjectURL(blob);

    const a = document.createElement('a');
    a.href = url;
    a.download = filename || 'untitled.txt';

    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 0);
  }


  // Centralized file-load routine.
  //
  // This avoids duplicating the same editor setup logic between:
  // - modern File System Access open
  // - old file input fallback open
  function loadTextIntoEditor(text, fileName) {
    editor.value = text;
    lastName = cleanSuggestedFileName(fileName || 'untitled.txt');
    syncFileNameInput();
    lastSavedValue = editor.value;
    recoverySavedTextLength = null;

    // Detect if the file uses one consistent line-ending style.
    // If mixed, leave the dropdown alone so the user can decide.
    const { kinds } = detectMixedEOLKinds(text);

    if (kinds === 1) {
      const detected = detectEOL(text);

      eolSelect.value =
        detected === 'Windows (CR LF)' ? 'crlf' :
        detected === 'Macintosh (CR)' ? 'cr' :
        'lf';
    }

    lastSavedName = lastName;
    lastSavedEol = eolSelect.value;
    updateStatus();
    focusAtStart(editor);
    updateLineNumbers();
    scheduleAutosave();
  }

  // =========================
  // Installed PWA file handling
  // =========================

  // True when SOPTE was launched through the PWA file-handler action URL.
  //
  // The actual local file handle is delivered separately through launchQueue.
  // This flag is used during startup to prevent recovery from interfering with
  // the file Windows is launching SOPTE to open.
  const isFileHandlerLaunch =
    new URLSearchParams(window.location.search).has('file-handler');


  // Open a file delivered to SOPTE through the installed PWA file handler.
  async function handlePwaFileLaunch(launchParams) {

    const handle =
      launchParams.files && launchParams.files.length
        ? launchParams.files[0]
        : null;

    if (!handle || handle.kind !== 'file') return;

    if (isDirty()) {
      const ok = confirm(
        'Changes you made may not be saved. Open file?'
      );

      if (!ok) {
        showAppStatus('File open canceled.');
        return;
      }
    }

    try {

      // Keep the actual local filesystem handle so Save File can write back
      // to the same file that Windows launched SOPTE with.
      currentFileHandle = handle;

      const file = await handle.getFile();
      const text = await file.text();

      loadTextIntoEditor(text, file.name);

      showAppStatus('File opened from Windows');

      // Remove the internal file-handler marker from the visible URL.
      history.replaceState(
        null,
        '',
        window.location.pathname
      );

    } catch (err) {

      console.error(err);

      currentFileHandle = null;

      showAppStatus('Could not open file.');
      alert('Could not open file.');

    }
  }


  // --- EOL (End Of Line) helpers ---
  // Text files use different newline characters depending on the OS:
  //   Windows: "\r\n" (carriage return + line feed)
  //   Old MacOS (pre-OSX): "\r" (carriage return only)
  //   Unix/Linux/macOS: "\n" (line feed only)
  // These helpers let us detect and convert between them consistently.


  // Detects the *first* newline style found in a given text.
  function detectEOL(text) {

    if (/\r\n/.test(text)) return 'Windows (CR LF)';  // found CRLF pairs
    if (/\r/.test(text))   return 'Macintosh (CR)';   // found standalone CRs
    if (/\n/.test(text))   return 'Unix (LF)';        // found LF

    return 'Unix (LF)';    // fallback if no newlines at all
  }


  // Detects if a text buffer has a mix of newline kinds.
  function detectMixedEOLKinds(text) {

    const hasCRLF = /\r\n/.test(text);              // check for Windows style
    const noCRLF = text.replace(/\r\n/g, '');       // strip CRLF to avoid double-counting
    const hasCR  = /\r/.test(noCRLF);               // check for classic Mac style
    const hasLF  = /\n/.test(noCRLF);               // check for Unix style

    // Count how many distinct types exist in the text
    const kinds = (hasCRLF ? 1 : 0) + (hasCR ? 1 : 0) + (hasLF ? 1 : 0);

    return { hasCRLF, hasCR, hasLF, kinds };        // return detailed breakdown
  }


  // Normalize all line endings in a given text to a specific style.
  function normalizeEOL(text, style) {

    // Step 1: unify everything into LF ("\n")
    let t = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // Step 2: convert LF into the requested style
    if (style === 'lf')   return t;                     // keep LF as-is
    if (style === 'crlf') return t.replace(/\n/g, '\r\n'); // convert LF → CRLF
    if (style === 'cr')   return t.replace(/\n/g, '\r');   // convert LF → CR
    return text; // if style is invalid, leave text unchanged
  }


  // =========================
  // Caret (cursor) helpers
  // =========================

  // Find the caret index (character position) based on which end of the selection is "active".
  // - If user selected backwards (Shift+ArrowUp), caret is at selectionStart.
  // - If forwards (normal typing/selection), caret is at selectionEnd.
  // - If neither, default to the end of the selection or buffer.
  function activeCaretIndex(el) {
    try {
      const { selectionStart, selectionEnd, selectionDirection } = el;
      if (selectionDirection === 'backward') return selectionStart;
      if (selectionDirection === 'forward')  return selectionEnd;
      return selectionEnd ?? selectionStart ?? el.value.length;
    } catch {
      // If selection APIs not available, fallback: caret is at end
      return el.value.length;
    }
  }

  // Given a caret index, compute:
  // - line number
  // - column number
  // - absolute position (1-based)
  //
  // Avoid text.slice(...).split(...) here. After Ctrl+A on a very large
  // document, the caret/selection can be at the end of the buffer. Splitting
  // the whole buffer just to update the footer can allocate a huge array and
  // make the editor status appear stale after the user deletes everything.
  function computeCaretMetrics(text, caretIndex) {
    const limit = Math.max(0, Math.min(caretIndex ?? text.length, text.length));

    let lineNo = 1;
    let colNo = 1;

    for (let i = 0; i < limit; i++) {
      const code = text.charCodeAt(i);

      if (code === 13) { // CR
        lineNo++;
        colNo = 1;

        // Treat CRLF as one newline.
        if (text.charCodeAt(i + 1) === 10 && i + 1 < limit) i++;
      } else if (code === 10) { // LF
        lineNo++;
        colNo = 1;
      } else {
        colNo++;
      }
    }

    return { lineNo, colNo, pos: limit + 1 };
  }


  // =========================
  // Status bar updater
  // =========================

  // The filename and unsaved indicator are always current, even when the
  // expensive character/line statistics are disabled. Keep this lightweight.
  function updateDocumentIdentity() {
    fileNameInput.title = lastName;
    dirtyIndicator.hidden = !isDirty();
  }

  // Recompute optional document stats and caret metrics when requested.
  function updateStatus() {
    updateDocumentIdentity();
    // Statistics are optional; avoid calculating them on every keystroke
    // when the user has chosen to hide them.
    if (editorStatus.hidden) return;
    // Count Unicode code points rather than UTF-16 code units, so a single
    // supplementary-plane symbol (for example an emoji) counts once.
    const characterCount = Array.from(editor.value).length;
    statusText.textContent = `${characterCount.toLocaleString()} ${characterCount === 1 ? 'character' : 'characters'}`;
  }

  // Helper to sync the EOL dropdown to whatever we detect in the file
  function setSelectFromDetected(text) {
    const detected = detectEOL(text);
    if (detected === 'Windows (CR LF)') eolSelect.value = 'crlf';
    else if (detected === 'Macintosh (CR)') eolSelect.value = 'cr';
    else eolSelect.value = 'lf';
  }


  // =========================
  // TAB-SAFE AUTOSAVE / RECOVERY
  // =========================

  // Unique ID for this browser tab.
  // - Prefer crypto.randomUUID() if available.
  // - Fallback: timestamp + random hex string.
  const TAB_ID = (crypto.randomUUID ? crypto.randomUUID() :
                 (Date.now() + ':' + Math.random().toString(16).slice(2)));

  // Keys used in localStorage
  const SNAP_BASE  = 'offline-editor:snapshot:' + location.pathname; // scope snapshots by URL path
  const SNAP_KEY   = `${SNAP_BASE}:${TAB_ID}`;                       // per-tab snapshot key
  const INDEX_KEY  = `${SNAP_BASE}:index`;                           // shared index of all tabs
  const INDEX_LIMIT = 6;                                             // keep only N most recent snapshots

  // ----- Index helpers -----

  // Read the index of snapshots from localStorage
  function readIndex() {
    try {
      const raw = localStorage.getItem(INDEX_KEY);
      const idx = raw ? JSON.parse(raw) : {};
      return (idx && typeof idx === 'object') ? idx : {};
    } catch {
      return {};
    }
  }

  // Write the index back, with optional mutation logic
  function writeIndex(mutator) {
    const idx = readIndex();
    const next = mutator(idx) || idx;

    // Sort by timestamp, newest first
    const entries = Object.entries(next)
      .sort((a,b) => (b[1]?.ts||0) - (a[1]?.ts||0));

    // Keep only the most recent INDEX_LIMIT entries
    const pruned = Object.fromEntries(entries.slice(0, INDEX_LIMIT));

    try { localStorage.setItem(INDEX_KEY, JSON.stringify(pruned)); } catch {}
  }
  // ----- Snapshot helpers -----

  // Capture current editor state into a snapshot object
  function snapshot() {
    const dirty = isDirty();
    const savedTextLength =
      (typeof lastSavedValue === 'string') ? lastSavedValue.length : recoverySavedTextLength;

    return {
      text: editor.value,
      eol: eolSelect.value,                      // 'lf' | 'crlf' | 'cr'
      name: lastName,
      ts: Date.now(),
      tab: TAB_ID,
      dirty,                                     // true if unsaved changes
      metadataDirty: lastName !== lastSavedName || eolSelect.value !== lastSavedEol,
      savedTextLength                            // prior saved buffer length, if known
    };
  }

  let autosaveTimer = null;

  // Schedule autosave after a short idle period
  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    if (document.visibilityState !== 'visible') return; // only save if tab is visible
    autosaveTimer = setTimeout(persistSnapshot, 400);   // debounce ~0.4s
  }

  // Actually write snapshot to localStorage
  function persistSnapshot() {
    const snap = snapshot();
    try {
      // Save full snapshot under this tab’s key
      localStorage.setItem(SNAP_KEY, JSON.stringify(snap));

      // Update shared index (tab ID → timestamp + filename)
      writeIndex(idx => {
        idx[TAB_ID] = { ts: snap.ts, name: snap.name || 'untitled.txt' };
        return idx;
      });
    } catch {}
  }

  // Build the localStorage key for a snapshot created by a specific tab ID.
  function snapshotKeyForTab(tabId) {
    return `${SNAP_BASE}:${tabId}`;
  }


  // Remove one specific recovery snapshot by tab ID.
  //
  // This is used when the user rejects or consumes an old recovery copy
  // that may not belong to the current TAB_ID after a reload.
  function clearRecoverySnapshotById(tabId) {
    if (!tabId) return;

    try { localStorage.removeItem(snapshotKeyForTab(tabId)); } catch {}
    writeIndex(idx => { delete idx[tabId]; return idx; });
  }


  // Remove this tab’s snapshot from storage (on exit/clean state).
  function clearSnapshotForThisTab() {
    clearRecoverySnapshotById(TAB_ID);
  }


  // Attempt to restore unsaved work from snapshots.
  function tryRestoreSnapshot() {
    let best = null;
    let bestTabId = null;

    // Search this tab first, then the shared recovery index newest-first.
    // Clean, missing, or invalid snapshots are discarded and skipped so they
    // do not block older dirty recovery copies from being offered.
    const idx = readIndex();
    const ordered = Object.keys(idx)
      .sort((a,b) => (idx[b]?.ts||0) - (idx[a]?.ts||0));
    const candidateIds = [TAB_ID, ...ordered.filter(id => id !== TAB_ID)];

    for (const id of candidateIds) {
      let snap = null;

      try {
        const raw = localStorage.getItem(snapshotKeyForTab(id));
        if (!raw) {
          if (id !== TAB_ID) clearRecoverySnapshotById(id);
          continue;
        }

        snap = JSON.parse(raw);
      } catch {
        clearRecoverySnapshotById(id);
        continue;
      }

      // Invalid snapshots are storage debris. Remove them and keep looking.
      if (!snap || typeof snap.text !== 'string') {
        clearRecoverySnapshotById(id);
        continue;
      }

      // Clean/saved snapshots should never prompt. Remove them and keep looking
      // in case an older dirty snapshot is still available.
      if (snap.dirty !== true) {
        clearRecoverySnapshotById(id);
        continue;
      }

      // Empty dirty snapshots are only useful if they represent a known edit
      // from a previously non-empty saved buffer. Otherwise they are usually
      // meaningless blank recovery copies and should not prompt the user.
      if (snap.text.length === 0) {
        const hadPriorSavedContent =
          (typeof snap.savedTextLength === 'number' && snap.savedTextLength > 0);

        if (!hadPriorSavedContent && snap.metadataDirty !== true) {
          clearRecoverySnapshotById(id);
          continue;
        }
      }

      // A dirty snapshot with empty text can be valid. It may represent an
      // unsaved edit where the user deleted all content from a non-empty file.
      best = snap;
      bestTabId = id;
      break;
    }

    // No dirty recovery snapshot exists.
    if (!best) return;

    // Prompt user to restore.
    const when = best.ts ? new Date(best.ts).toLocaleString() : 'earlier';
    const ok = confirm(`A previous UNSAVED SESSION was found (${when}). Restore it?`);

    // If the user declines the recovery copy, discard that exact old snapshot
    // so the app does not keep asking about the same abandoned session.
    if (!ok) {
      clearRecoverySnapshotById(bestTabId);
      showAppStatus('Recovery copy discarded.');
      return;
    }

    // Restore state into editor.
    editor.value = best.text;
    currentFileHandle = null;
    lastName = cleanSuggestedFileName(best.name || 'untitled.txt');
    syncFileNameInput();

    if (best.eol === 'lf' || best.eol === 'crlf' || best.eol === 'cr') {
      eolSelect.value = best.eol;
    } else {
      setSelectFromDetected(editor.value);
    }

    // Recovery restores document state, not application preferences.

    // Preserve dirty state after restore, including the edge case where the
    // recovered text is empty. Otherwise an empty dirty recovery could look
    // clean because the startup buffer was also empty.
    recoverySavedTextLength =
      (typeof best.savedTextLength === 'number') ? best.savedTextLength : null;
    lastSavedValue = null;

    // The old snapshot has now been consumed. Remove that exact recovery copy
    // and immediately re-save the restored dirty state under this tab’s current ID.
    // This prevents the old snapshot from reappearing after New File or reload.
    clearRecoverySnapshotById(bestTabId);

    updateStatus();
    updateLineNumbers();
    editor.focus();
    persistSnapshot();
    showAppStatus('Unsaved session restored.');
  }


  // Clean up or preserve recovery snapshot when tab/page is closed.
  window.addEventListener('pagehide', () => {
    if (isDirty()) {
      // Force one final snapshot so very recent edits are not lost
      // just because the debounce timer had not fired yet.
      persistSnapshot();
    } else {
      // If the document is clean, remove this tab's recovery snapshot.
      clearSnapshotForThisTab();
    }
  });

  // Resume autosaving when tab becomes visible again
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleAutosave();
  });


  // =========================
  // UI actions
  // =========================

  // --- New File ---
  newBtn.onclick = () => {
    if (isDirty()) {
      // If current text differs from last saved, warn user
      const ok = confirm('Changes you made may not be saved. New file?');
      if (!ok) return;
    }

    // Clear editor content
    editor.value = '';

    // Clear the file handle so a new blank document does not overwrite
    // the file that was previously opened.
    currentFileHandle = null;

    lastName = 'untitled.txt';   // reset filename
    syncFileNameInput();
    lastSavedValue = '';         // reset saved buffer
    recoverySavedTextLength = null;

    // A new document uses the most recently chosen line-ending preference.
    // Opening an existing file still detects and preserves that file's style.
    eolSelect.value = defaultLineEnding;
    editor.value = normalizeEOL(editor.value, defaultLineEnding);
    lastSavedName = lastName;
    lastSavedEol = eolSelect.value;

    // Refresh UI + caret, clear autosave snapshot
    updateStatus();
    focusAtStart(editor);
    updateLineNumbers();
    clearSnapshotForThisTab();
    scheduleAutosave();
    showAppStatus('New file');
  };


  // --- Open File ---
  openBtn.onclick = async () => {
    if (isDirty()) {
      const ok = confirm('Changes you made may not be saved. Open file?');
      if (!ok) return;
    }

    // Preferred path:
    // Use the File System Access API so the app gets a real file handle.
    // That handle can later be reused by Save File.
    if (supportsFileSystemAccess()) {
      try {
        const [handle] = await window.showOpenFilePicker(openFilePickerOptions);

        // Store the real local file handle.
        // This is what makes future Save operations save back to the same file.
        currentFileHandle = handle;

        // Read the file contents from the handle.
        const file = await currentFileHandle.getFile();
        const text = await file.text();

        // Load text into the editor and mark it as clean/saved.
        loadTextIntoEditor(text, file.name);
        showAppStatus('File opened');

      } catch (err) {
        // AbortError usually means the user canceled the picker.
        // That is normal and should not show an error.
        if (err && err.name !== 'AbortError') {
          console.error(err);
          showAppStatus('Could not open file.');
          alert('Could not open file.');
        }
      }

      return;
    }

    // Fallback path:
    // This uses the old hidden <input type="file"> behavior.
    // It can read a file but cannot save back to the same original file.
    fileInput.click();
  };


  // Handle fallback file selection from the hidden <input type="file">.
  //
  // Important:
  // This does NOT give us a writable file handle.
  // So Save will fall back to downloading a new file in unsupported browsers.
  fileInput.onchange = () => {
    const f = (fileInput.files && fileInput.files[0]) ? fileInput.files[0] : null;
    if (!f) return;

    f.text().then(text => {
      // Since this came from <input type="file">, there is no writable file handle.
      currentFileHandle = null;

      // Load text into the editor and mark it as clean/saved.
      loadTextIntoEditor(text, f.name);
      showAppStatus('File opened');

      // Reset the input so the same file can be selected again later.
      fileInput.value = '';

    }).catch(err => {
      console.error(err);
      showAppStatus('Could not open file.');
      alert('Could not open file.');
    });
  };


  // --- Save helpers ---

  // Return the text that should be written to disk.
  //
  // This keeps the save behavior consistent between:
  // - Save File
  // - Save File As
  // - unsupported-browser download fallback
  function getFileContentsForSave() {
    const style = eolSelect.value;

    // Normalize the saved file contents to the selected EOL style.
    //
    // Note:
    // This does not necessarily mean editor.value itself has to be rewritten here.
    // We save the normalized version to disk while keeping the editor buffer stable.
    return normalizeEOL(editor.value, style);
  }


  // Mark the current editor state as saved.
  //
  // Important:
  // lastSavedValue should match editor.value, not fileContents,
  // because fileContents may have normalized EOLs for disk.
  function markCurrentBufferSaved(message = 'File saved') {
    lastSavedValue = editor.value;
    lastSavedName = lastName;
    lastSavedEol = eolSelect.value;
    recoverySavedTextLength = null;
    updateDocumentIdentity();
    scheduleAutosave();
    showAppStatus(message);
  }


  // --- Save File ---
  //
  // Normal Save behavior:
  // - If a file handle already exists, write back to that same file.
  // - If no file handle exists yet, behave like Save File As once.
  saveBtn.onclick = async () => {
    commitFileNameInput();

    // Unsupported browser fallback needs contents immediately.
    if (!supportsFileSystemAccess()) {
      const fileContents = getFileContentsForSave();
      downloadFileFallback(lastName || 'untitled.txt', fileContents);
      markCurrentBufferSaved('File downloaded');
      return;
    }

    // If no file handle exists, this is an untitled/new file.
    if (!currentFileHandle) {
      await saveFileAs();
      return;
    }

    const fileContents = getFileContentsForSave();

    try {
      const ok = await verifyFilePermission(currentFileHandle, true);
      if (!ok) {
        showAppStatus('Permission to save this file was not granted.');
        alert('Permission to save this file was not granted.');
        return;
      }

      await writeToFileHandle(currentFileHandle, fileContents);
      markCurrentBufferSaved();

    } catch (err) {
      if (err && err.name !== 'AbortError') {
        console.error(err);
        showAppStatus('Could not save file.');
        alert('Could not save file.');
      }
    }
  };


  // --- Save File As ---
  //
  // Save As behavior:
  // - Always asks the user for a filename/location.
  // - Replaces currentFileHandle with the newly chosen file.
  // - Future Save File clicks write to this new file.
  async function saveFileAs() {
    commitFileNameInput();

    const fileContents = getFileContentsForSave();

    // Unsupported browser fallback:
    // This creates a download. It cannot create a persistent writable handle.
    if (!supportsFileSystemAccess()) {
      downloadFileFallback(lastName || 'untitled.txt', fileContents);
      markCurrentBufferSaved('File downloaded');
      return;
    }

    try {
      // Always show the Save As picker.
      const newFileHandle = await window.showSaveFilePicker({
        suggestedName: lastName || 'untitled.txt',
        ...saveFilePickerOptions
      });

      // Make sure we have write permission for the newly chosen file.
      const ok = await verifyFilePermission(newFileHandle, true);
      if (!ok) {
        showAppStatus('Permission to save this file was not granted.');
        alert('Permission to save this file was not granted.');
        return;
      }

      // Write the current editor contents to the newly chosen file.
      await writeToFileHandle(newFileHandle, fileContents);

      // This is the key Save As behavior:
      // future Save File clicks now write to the newly chosen file.
      currentFileHandle = newFileHandle;
      lastName = cleanSuggestedFileName(currentFileHandle.name || lastName);
      syncFileNameInput();

      // Mark current editor contents as saved.
      markCurrentBufferSaved('File saved as ' + lastName);

    } catch (err) {
      // AbortError usually means the user canceled the picker.
      if (err && err.name !== 'AbortError') {
        console.error(err);
        showAppStatus('Could not save file as.');
        alert('Could not save file as.');
      }
    }
  }


  // Wire the Save File As button.
  saveAsBtn.onclick = saveFileAs;

  // --- Keyboard shortcuts: New/Open/Save with dual combos ---
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || document.getElementById('settingsDialog').open ||
        document.getElementById('fileDialog').open) return;

    const isMod = e.ctrlKey || e.metaKey;       // Ctrl on Win/Linux, Cmd on macOS
    const k = e.key.toLowerCase();

    // NEW: Ctrl/Cmd + N OR Ctrl/Cmd + Alt + N
    if (isMod && !e.shiftKey && k === 'n') {
      // browsers usually block plain Ctrl/Cmd+N; this still covers Ctrl/Cmd+Alt+N
      e.preventDefault();
      newBtn.click();
      return;
    }

    // OPEN: Ctrl/Cmd + O OR Ctrl/Cmd + Alt + O
    if (isMod && !e.shiftKey && k === 'o') {
      e.preventDefault();   // prevent browser's default Open File dialog
      openBtn.click();
      return;
    }

    // SAVE AS: Ctrl/Cmd + Shift + S
    if (isMod && e.shiftKey && k === 's') {
      e.preventDefault();   // prevent browser's Save Page As
      saveAsBtn.click();
      return;
    }

    // SAVE: Ctrl/Cmd + S OR Ctrl/Cmd + Alt + S
    if (isMod && !e.shiftKey && k === 's') {
      e.preventDefault();   // prevent browser's Save Page As
      saveBtn.click();
      return;
    }
  });


  // =============================================================================
  // Application preferences
  // =============================================================================
  // Persist only user interface preferences here. Document text, file handles and
  // recovery metadata have a different lifecycle and must never share this key.
  // A clean tab close removes recovery snapshots but leaves preferences intact.
  // The key is stable across releases and independent of the application's URL.
  const PREFERENCES_KEY = 'sopte:preferences:v1';
  const DEFAULT_PREFERENCES = Object.freeze({
    spellcheck: false,
    lineWrap: true,
    showStatistics: false,
    showLineNumbers: false,
    fontSize: 16,
    defaultLineEnding: 'crlf'
  });
  const MIN_FONT_SIZE = 12;
  const MAX_FONT_SIZE = 32;
  let fontSize = DEFAULT_PREFERENCES.fontSize;
  let defaultLineEnding = DEFAULT_PREFERENCES.defaultLineEnding;

  function validatedFontSize(value) {
    return Number.isInteger(value) && value >= MIN_FONT_SIZE && value <= MAX_FONT_SIZE
      ? value : DEFAULT_PREFERENCES.fontSize;
  }

  function validatedLineEnding(value) {
    return ['lf', 'crlf', 'cr'].includes(value) ? value : DEFAULT_PREFERENCES.defaultLineEnding;
  }

  function readPreferences() {
    try {
      const stored = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || '{}');
      // Validate each value independently: older or malformed settings must not
      // prevent the editor from starting, or silently turn strings into booleans.
      const preferences = { ...DEFAULT_PREFERENCES };
      for (const key of ['spellcheck', 'lineWrap', 'showStatistics', 'showLineNumbers']) {
        if (typeof stored?.[key] === 'boolean') preferences[key] = stored[key];
      }
      preferences.fontSize = validatedFontSize(stored?.fontSize);
      preferences.defaultLineEnding = validatedLineEnding(stored?.defaultLineEnding);
      return preferences;
    } catch {
      return { ...DEFAULT_PREFERENCES };
    }
  }

  function savePreferences() {
    const preferences = {
      spellcheck: spellcheckCheckbox.checked,
      lineWrap: lineWrapCheckbox.checked,
      showStatistics: showStatisticsCheckbox.checked,
      showLineNumbers: showLineNumbersCheckbox.checked,
      fontSize,
      defaultLineEnding
    };
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      // A private browser or disabled storage must not make editing impossible.
      showAppStatus('Browser storage unavailable; settings may not be remembered.');
    }
  }

  function applySpellcheckPreference() {
    editor.spellcheck = spellcheckCheckbox.checked;
  }

  function updateStatusInfoVisibility() {
    editorStatus.hidden = !showStatisticsCheckbox.checked;
    if (showStatisticsCheckbox.checked) updateStatus();
  }

  function applyLineWrapPreference() {
    // The textarea, measurement mirror and line-number gutter must agree about
    // wrapping; otherwise gutter numbers drift away from the displayed text.
    editor.style.whiteSpace = lineWrapCheckbox.checked ? 'pre-wrap' : 'pre';
    editor.style.overflowX = lineWrapCheckbox.checked ? 'hidden' : 'auto';
    editor.scrollLeft = 0;
    syncGutterMetrics();
    updateLineNumbers();
    lineNumbers.scrollTop = editor.scrollTop;
  }

  // Hidden line numbers need no measurement work. Turning them back on
  // rebuilds the gutter using the current text, width and font metrics.
  function applyLineNumbersPreference() {
    lineNumbers.hidden = !showLineNumbersCheckbox.checked;
    updateLineNumbers();
  }

  // One font metric source keeps the textarea, gutter and mirror aligned.
  // Changes preserve the editing selection and do not alter document text.
  function applyFontSizePreference() {
    document.body.style.setProperty('--editor-font-size', `${fontSize}px`);
    document.body.style.setProperty('--editor-line-height', `${fontSize * 1.25}px`);
    fontSizeValue.textContent = `${fontSize} px`;
    fontSizeDecreaseButton.disabled = fontSize <= MIN_FONT_SIZE;
    fontSizeIncreaseButton.disabled = fontSize >= MAX_FONT_SIZE;
    syncGutterMetrics();
    updateLineNumbers();
  }

  function changeFontSize(delta) {
    fontSize = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, fontSize + delta));
    applyFontSizePreference();
    savePreferences();
  }

  function applyPreferences(preferences) {
    spellcheckCheckbox.checked = preferences.spellcheck;
    lineWrapCheckbox.checked = preferences.lineWrap;
    showStatisticsCheckbox.checked = preferences.showStatistics;
    showLineNumbersCheckbox.checked = preferences.showLineNumbers;
    fontSize = preferences.fontSize;
    defaultLineEnding = preferences.defaultLineEnding;
    // Set visibility before wrap/font work to avoid measuring a hidden gutter.
    lineNumbers.hidden = !showLineNumbersCheckbox.checked;
    applyFontSizePreference();
    applySpellcheckPreference();
    applyLineWrapPreference();
    updateStatusInfoVisibility();
  }

  // Keep focus in Settings while a person adjusts multiple options. Returning
  // focus to the editor on every checkbox change would disrupt the native dialog
  // or make keyboard navigation needlessly difficult.
  spellcheckCheckbox.addEventListener('change', () => {
    applySpellcheckPreference();
    savePreferences();
  });

  lineWrapCheckbox.addEventListener('change', () => {
    applyLineWrapPreference();
    savePreferences();
  });

  showStatisticsCheckbox.addEventListener('change', () => {
    updateStatusInfoVisibility();
    savePreferences();
  });

  showLineNumbersCheckbox.addEventListener('change', () => {
    applyLineNumbersPreference();
    savePreferences();
  });
  fontSizeDecreaseButton.addEventListener('click', () => changeFontSize(-1));
  fontSizeIncreaseButton.addEventListener('click', () => changeFontSize(1));

  // Reflect preference changes made by another SOPTE tab without altering its
  // document or writing the same settings back into storage in a feedback loop.
  window.addEventListener('storage', (event) => {
    if (event.key === PREFERENCES_KEY || event.key === null) {
      applyPreferences(readPreferences());
    }
  });


  // --- End-of-Line Style Dropdown ---
  eolSelect.addEventListener('change', () => {
    const style = eolSelect.value;
    defaultLineEnding = style;
    savePreferences();

    // Preserve caret + scroll
    const start = editor.selectionStart, end = editor.selectionEnd, top = editor.scrollTop;

    // Rewrite buffer with new EOL style
    editor.value = normalizeEOL(editor.value, style);

    // Restore caret and scroll
    try { editor.setSelectionRange(start, end); } catch {}
    editor.scrollTop = top;

    updateStatus();
    updateLineNumbers();
    scheduleAutosave();
  });


  // =========================
  // Manage Line Numbers (wrap-aware)
  // =========================

  // Elements
  const lineNumbers = document.getElementById('lineNumbers');
  const mirror = document.getElementById('editorMirror');

  // --- Keep gutter metrics in sync with the textarea ---
  function syncGutterMetrics() {
    const cs = getComputedStyle(editor);
    lineNumbers.style.fontFamily  = cs.fontFamily;
    lineNumbers.style.fontSize    = cs.fontSize;
    lineNumbers.style.lineHeight  = cs.lineHeight;
    // match vertical paddings so first & last lines align
    lineNumbers.style.paddingTop    = cs.paddingTop;
    lineNumbers.style.paddingBottom = cs.paddingBottom;
  }
  syncGutterMetrics(); // run once after DOM refs exist


  // Utility: get numeric px from computed style
  function cssPx(el, prop) {
    const v = getComputedStyle(el).getPropertyValue(prop);
    const n = parseFloat(v);
    return Number.isNaN(n) ? 0 : n;
  }

  // Sync mirror’s typography, white-space, and box metrics to match editor
  function syncMirrorBox() {
    const cs = getComputedStyle(editor);

    // Match width to the *content box* of the editor
    const padL = cssPx(editor, 'padding-left');
    const padR = cssPx(editor, 'padding-right');
    const padT = cssPx(editor, 'padding-top');
    const padB = cssPx(editor, 'padding-bottom');
    const bwL  = cssPx(editor, 'border-left-width');
    const bwR  = cssPx(editor, 'border-right-width');
    const bwT  = cssPx(editor, 'border-top-width');
    const bwB  = cssPx(editor, 'border-bottom-width');

    // clientWidth includes padding; mirror uses border-box — set width to editor.clientWidth
    mirror.style.width  = editor.clientWidth + 'px';
    mirror.style.paddingLeft   = padL + 'px';
    mirror.style.paddingRight  = padR + 'px';
    mirror.style.paddingTop    = padT + 'px';
    mirror.style.paddingBottom = padB + 'px';
    mirror.style.borderLeftWidth   = bwL + 'px';
    mirror.style.borderRightWidth  = bwR + 'px';
    mirror.style.borderTopWidth    = bwT + 'px';
    mirror.style.borderBottomWidth = bwB + 'px';
    mirror.style.borderStyle = 'solid';
    mirror.style.borderColor = 'transparent'; // avoid affecting metrics

    // Typography and wrapping
    mirror.style.fontFamily = cs.fontFamily;
    mirror.style.fontSize   = cs.fontSize;
    mirror.style.lineHeight = cs.lineHeight;
    mirror.style.whiteSpace = cs.whiteSpace;          // 'pre' or 'pre-wrap'
    mirror.style.overflowWrap = cs.overflowWrap;      // 'break-word' etc.
    mirror.style.wordBreak    = cs.wordBreak || 'normal';
    mirror.style.letterSpacing = cs.letterSpacing;
    mirror.style.tabSize       = cs.tabSize;

    // Position mirror so it doesn’t reflow layout
    mirror.style.left = '-99999px'; // keep offscreen
    mirror.style.top  = '0px';
  }

  // Build gutter so wrapped rows get blanks (only first row per logical line gets a number)
  // Count logical lines without allocating a huge array.
  //
  // This is used by both the footer status and line-number rendering.
  // It avoids text.split(...) on very large pasted buffers.
  function countLogicalLines(text) {
    if (text.length === 0) return 1;

    let lines = 1;

    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);

      if (code === 13) { // CR
        lines++;
        if (text.charCodeAt(i + 1) === 10) i++; // skip LF in CRLF
      } else if (code === 10) { // LF
        lines++;
      }
    }

    return lines;
  }


  // Build plain logical line numbers.
  //
  // This is much cheaper than wrap-aware measurement because it does not build
  // a hidden mirror and measure every logical line.
  function renderLogicalLineNumbers(lineCount) {
    const nums = new Array(lineCount);

    for (let i = 0; i < lineCount; i++) {
      nums[i] = String(i + 1);
    }

    lineNumbers.innerHTML = nums.join('<br>');
    lineNumbers.scrollTop = editor.scrollTop;
  }


  // Above these limits, full wrap-aware gutter measurement becomes expensive
  // enough to make large paste operations feel broken. In that case, SOPTE
  // falls back to fast logical line numbers.
  const WRAP_AWARE_LINE_LIMIT = 3000;
  const WRAP_AWARE_CHAR_LIMIT = 250000;

  let lineNumberMode = 'wrap-aware';


  function shouldUseFastLineNumbers(text, logicalLineCount) {
    return (
      logicalLineCount > WRAP_AWARE_LINE_LIMIT ||
      text.length > WRAP_AWARE_CHAR_LIMIT
    );
  }


  function setLineNumberMode(nextMode) {
    if (lineNumberMode === nextMode) return;

    lineNumberMode = nextMode;

    if (nextMode === 'fast') {
      showAppStatus('Line numbers using fast mode for large document.');
    }
  }


  function updateLineNumbers() {
    if (lineNumbers.hidden) {
      // Release any measurement nodes from the previous visible state.
      if (mirror.hasChildNodes()) mirror.replaceChildren();
      if (lineNumbers.hasChildNodes()) lineNumbers.replaceChildren();
      return;
    }
    const text = editor.value;
    const logicalLineCount = countLogicalLines(text);

    // Quick path when nowrap: simple logical line numbers are exact.
    const isNowrap = getComputedStyle(editor).whiteSpace === 'pre';
    if (isNowrap) {
      setLineNumberMode('nowrap');
      mirror.innerHTML = ''; // free any leftover wrapped nodes
      renderLogicalLineNumbers(logicalLineCount);
      return;
    }

    // Large-document safety path:
    // In wrap mode, exact line numbers require measuring every logical line in
    // a hidden mirror. That is the expensive path that can make large pastes
    // lag badly. For large buffers, use fast logical line numbers instead.
    if (shouldUseFastLineNumbers(text, logicalLineCount)) {
      setLineNumberMode('fast');
      mirror.innerHTML = ''; // avoid retaining a huge mirror tree
      renderLogicalLineNumbers(logicalLineCount);
      return;
    }

    setLineNumberMode('wrap-aware');

    // Wrap-aware path
    syncMirrorBox();

    // Build the mirror’s HTML with one block element per *logical* line.
    // We use <div> so each logical line starts on a new line in layout.
    const logicalLines = text.split(/\r\n|\r|\n/);
    // Escape HTML once
    const esc = (s) => s
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');

    mirror.innerHTML = logicalLines.map(s => `<div>${esc(s) || '&#8203;'}</div>`).join('');

    // Compute line height in px (from computed style)
    const lh = cssPx(editor, 'line-height') || editor.getBoundingClientRect().height; // fallback

    // For each logical line, determine how many *visual rows* it occupies
    const children = mirror.children;
    const nums = [];
    for (let i = 0; i < children.length; i++) {
      const h = children[i].getBoundingClientRect().height;
      const rows = Math.max(1, Math.round(h / lh));

      // First visual row: show the line number
      nums.push(String(i + 1));
      // Continuation rows: push blanks to keep vertical alignment
      for (let k = 1; k < rows; k++) nums.push('');
    }

    // Render gutter
    lineNumbers.style.lineHeight = getComputedStyle(editor).lineHeight; // exact match
    lineNumbers.innerHTML = nums.join('<br>');
    lineNumbers.scrollTop = editor.scrollTop; // keep in sync
  }


  // Throttle updates with requestAnimationFrame
  let lnPending = false;
  function scheduleLineNumbers() {
    if (!lnPending) {
      lnPending = true;
      requestAnimationFrame(() => {
        updateLineNumbers();
        lnPending = false;
      });
    }
  }

  // Events that can change wrapping or width → recalc.
  // Input is handled in the main editor input listener below so footer status,
  // autosave, and gutter work stay in one predictable update path.
  editor.addEventListener('scroll', () => { lineNumbers.scrollTop = editor.scrollTop; });
  window.addEventListener('resize', scheduleLineNumbers);

  // Initial paint
  updateLineNumbers();


  // =========================
  // Clipboard normalization (no textarea mutation)
  // =========================


  // Normalize copied text to match current EOL style
  function normalizeForClipboard(e) {
    if (!e.clipboardData) return;

    const selStart = editor.selectionStart;
    const selEnd   = editor.selectionEnd;

    // If no text is selected, do nothing
    if (selStart == null || selEnd == null || selStart === selEnd) return;

    const style = eolSelect.value; // 'lf' | 'crlf' | 'cr'
    const selectedText = editor.value.slice(selStart, selEnd);

    // Normalize EOLs of the selected text
    const normalized = normalizeEOL(selectedText, style);

    // Place normalized text on clipboard (override default)
    e.preventDefault();
    e.clipboardData.setData('text/plain', normalized);
  }


  // Cut → normalize text written to clipboard AND remove it from editor
  editor.addEventListener('cut', (e) => {
    if (!e.clipboardData) return;

    const selStart = editor.selectionStart;
    const selEnd   = editor.selectionEnd;
    if (selStart == null || selEnd == null || selStart === selEnd) return;

    const style = eolSelect.value;
    const selectedText = editor.value.slice(selStart, selEnd);
    const normalized   = normalizeEOL(selectedText, style);

    // Override clipboard payload
    e.preventDefault();
    e.clipboardData.setData('text/plain', normalized);

    // Remove selected text from editor
    // Prefer setRangeText (keeps undo/redo stack correct)
    if (typeof editor.setRangeText === 'function') {
      editor.setRangeText('', selStart, selEnd, 'start');
    } else {
      // Fallback if setRangeText unsupported
      const before = editor.value.slice(0, selStart);
      const after  = editor.value.slice(selEnd);
      editor.value = before + after;
      try { editor.setSelectionRange(selStart, selStart); } catch {}
    }

    // After cut, update caret metrics + autosave
    requestAnimationFrame(() => {
      updateStatus();
      scheduleAutosave();
    });
  });


  // Copy → override clipboard contents but do not alter textarea
  editor.addEventListener('copy', normalizeForClipboard);


  // Paste → after the native paste completes, collapse selection to caret end
  let pasteTimer = null;
  editor.addEventListener('paste', () => {
    const top = editor.scrollTop; // preserve vertical scroll

    // Let native paste happen first
    requestAnimationFrame(() => {
      try {
        const end = editor.selectionEnd ?? editor.value.length;
        editor.setSelectionRange(end, end); // collapse selection to end
      } catch {}

      editor.scrollTop = top; // restore scroll

      // Debounce heavy updates
      clearTimeout(pasteTimer);
      pasteTimer = setTimeout(() => {
        updateStatus();              // refresh footer
        scheduleLineNumbers();       // debounce gutter rebuild
        scheduleAutosave();          // snapshot
      }, 150); // wait ~150ms after last paste
    });
  });


  // =========================
  // Keep status reactive
  // =========================

  // Helper: update status in the next animation frame
  const rafUpdate = () => requestAnimationFrame(updateStatus);

  // Input → user typed, pasted, deleted, etc.
  editor.addEventListener('input', () => {
    // If a large paste scheduled delayed cleanup and the user immediately
    // selects all and deletes, do not let the old paste timer be the next
    // thing that controls the visible editor status. The current input wins.
    clearTimeout(pasteTimer);

    updateStatus();
    scheduleLineNumbers();
    scheduleAutosave();
  });

  // Keyup → catch caret moves from arrow keys, Home/End, etc.
  editor.addEventListener('keyup', updateStatus);

  // Mouse interactions → click/mouseup/dblclick may move caret or selection
  editor.addEventListener('click', rafUpdate);
  editor.addEventListener('mouseup', rafUpdate);
  editor.addEventListener('dblclick', rafUpdate);

  // Selection change (e.g., Shift+Arrow, keyboard shortcuts)
  editor.addEventListener('select', rafUpdate);

  // Global selection change (needed because some browsers only fire at document)
  document.addEventListener('selectionchange', () => {
    if (document.activeElement === editor) updateStatus();
  });

  // Focus → when the editor gains focus, refresh status display
  editor.addEventListener('focus', updateStatus);


  // =========================
  // Drag-and-drop file open
  // =========================

  let dragFileDepth = 0;

  // Return true when the drag/drop payload appears to contain files.
  function dataTransferHasFiles(dataTransfer) {
    if (!dataTransfer) return false;

    const types = Array.from(dataTransfer.types || []);
    return types.includes('Files') || (dataTransfer.files && dataTransfer.files.length > 0);
  }


  // Extract the first usable file from a drop event.
  //
  // In Chromium browsers, a dropped file may expose a FileSystemFileHandle.
  // When available, we keep that handle so Save File can write back to the
  // same dropped file. Otherwise, we still open the File object, but Save File
  // will need to ask where to save because there is no writable handle.
  async function getFirstDroppedFile(dataTransfer) {
    const items = Array.from(dataTransfer?.items || []);
    const fileItems = items.filter(item => item.kind === 'file');

    for (const item of fileItems) {
      // Modern Chromium path: try to preserve a writable file handle.
      if (typeof item.getAsFileSystemHandle === 'function') {
        try {
          const handle = await item.getAsFileSystemHandle();

          if (handle && handle.kind === 'file') {
            const file = await handle.getFile();
            return { file, handle, fileCount: fileItems.length };
          }
        } catch {
          // Fall through to the plain File path below.
        }
      }

      // Broad fallback path: opens the file, but cannot save back to it directly.
      const file = item.getAsFile ? item.getAsFile() : null;
      if (file) return { file, handle: null, fileCount: fileItems.length };
    }

    // Last-resort fallback for browsers that expose only dataTransfer.files.
    const files = Array.from(dataTransfer?.files || []);
    if (files.length > 0) {
      return { file: files[0], handle: null, fileCount: files.length };
    }

    return null;
  }


  // Open a file dropped anywhere on the app.
  async function openDroppedFile(e) {
    e.preventDefault();
    e.stopPropagation();

    try {
      const dropped = await getFirstDroppedFile(e.dataTransfer);

      if (!dropped || !dropped.file) {
        showAppStatus('No dropped file to open.');
        return;
      }

      if (isDirty()) {
        const ok = confirm('Changes you made may not be saved. Open dropped file?');
        if (!ok) {
          showAppStatus('File drop canceled.');
          return;
        }
      }

      currentFileHandle = dropped.handle || null;

      const text = await dropped.file.text();
      loadTextIntoEditor(text, dropped.file.name);
  if (dropped.fileCount > 1) {
        showAppStatus('Opened first dropped file.');
      } else if (currentFileHandle) {
        showAppStatus('File opened');
      } else {
        showAppStatus('File opened. Use Save File As to save changes.');
      }

    } catch (err) {
      console.error(err);
      showAppStatus('Could not open dropped file.');
      alert('Could not open dropped file.');
    }
  }


  window.addEventListener('dragenter', (e) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;

    e.preventDefault();
    dragFileDepth++;
    document.body.classList.add('is-dragging-file');
  });


  window.addEventListener('dragover', (e) => {
    if (dataTransferHasFiles(e.dataTransfer)) {
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'copy';
      return;
    }

    // Preserve the old safety behavior: prevent non-editor drops from
    // navigating away, while still allowing native text drops into the editor.
    if (!editor.contains(e.target)) e.preventDefault();
  });


  window.addEventListener('dragleave', (e) => {
    if (!dataTransferHasFiles(e.dataTransfer)) return;

    dragFileDepth = Math.max(0, dragFileDepth - 1);
    if (dragFileDepth === 0) {
      document.body.classList.remove('is-dragging-file');
    }
  });


  window.addEventListener('drop', async (e) => {
    document.body.classList.remove('is-dragging-file');
    dragFileDepth = 0;

    if (dataTransferHasFiles(e.dataTransfer)) {
      await openDroppedFile(e);
      return;
    }

    // Preserve the old safety behavior for non-file drops.
    if (!editor.contains(e.target)) e.preventDefault();
  });

  // Before unload: warn if unsaved changes
  window.addEventListener('beforeunload', (e) => {
    if (isDirty()) {
      e.preventDefault();
      e.returnValue = ''; // required for Chrome/Edge/Firefox to show a prompt
    }
  });

  // =============================================================================
  // Compact application shell and native dialogs
  // =============================================================================
  // The file and settings dialogs are intentionally separate: document actions
  // are not preferences. Closing the file dialog before invoking a file picker
  // retains the original synchronous user activation required by browsers.
  const settingsDialog = document.getElementById('settingsDialog');
  const settingsButton = document.getElementById('settingsBtn');
  const fileDialog = document.getElementById('fileDialog');
  const fileMenuButton = document.getElementById('fileMenuBtn');

  function bindDialog(trigger, dialog) {
    trigger.addEventListener('click', () => {
      // A mobile keyboard should not remain open behind the dialog.
      if (document.activeElement === editor) editor.blur();
      dialog.showModal();
      trigger.setAttribute('aria-expanded', 'true');
    });
    dialog.addEventListener('close', () => {
      trigger.setAttribute('aria-expanded', 'false');
      // Native dialog close restores focus; avoid overriding focus explicitly
      // moved by New/Open or a subsequent user action.
    });
  }

  // The same shortcuts use Command instead of Ctrl on Apple desktops.
  if (/Mac/i.test(navigator.platform)) {
    for (const hint of fileDialog.querySelectorAll('kbd')) {
      hint.textContent = hint.textContent.replace('Ctrl', '⌘');
    }
  }

  bindDialog(settingsButton, settingsDialog);
  bindDialog(fileMenuButton, fileDialog);

  // Close during the capture phase, before the original click handler runs.
  // Keyboard shortcuts invoke these same buttons even when the menu is closed.
  for (const command of [newBtn, openBtn, saveBtn, saveAsBtn]) {
    command.addEventListener('click', () => {
      if (fileDialog.open) fileDialog.close();
    }, { capture: true });
  }

  // A visual viewport can shrink for an on-screen keyboard even when the CSS
  // layout viewport does not (notably iOS Safari). Use its height at normal
  // zoom only, leaving pinch-zoom accessibility under the browser's control.
  function updateWorkspaceHeight() {
    const viewport = window.visualViewport;
    if (viewport && Math.abs(viewport.scale - 1) < 0.01) {
      document.body.style.setProperty('--sopte-viewport-height', `${Math.round(viewport.height)}px`);
    } else {
      document.body.style.removeProperty('--sopte-viewport-height');
    }
  }

  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', updateWorkspaceHeight);
    window.addEventListener('resize', updateWorkspaceHeight);
    updateWorkspaceHeight();
  }

  // Startup: load independently stored preferences before document recovery.
  // Gutter elements and other state are initialized by this point.
  applyPreferences(readPreferences());

  // Restore the new-document line-ending preference; opened files override it.
  eolSelect.value = defaultLineEnding;

  // Normalize the current buffer (empty or prefilled) to CRLF visually,
  // but do not mutate the user's file until Save.
  editor.value = normalizeEOL(editor.value, defaultLineEnding);

  // Mark the buffer as "clean" at startup (so beforeunload won't warn immediately)
  lastSavedValue = editor.value;
  lastSavedName = lastName;
  lastSavedEol = eolSelect.value;
  recoverySavedTextLength = null;

  // Make sure the visible File Name field matches the current filename state.
  syncFileNameInput();

  // Populate Settings → About from the release metadata.
  updateVersionText();

  // Paint initial status line
  updateStatus();

  // Restore a previous dirty recovery snapshot only during a normal SOPTE launch.
  //
  // Normal SOPTE launch:
  // - Check for previous unsaved work and offer to restore it.
  //
  // Windows/PWA file-handler launch:
  // - Skip recovery so an old unsaved session cannot replace or interfere with
  //   the file Windows is launching SOPTE to open.
  if (!isFileHandlerLaunch) {
    tryRestoreSnapshot();
  }

  // Begin autosaving snapshots for crash/tab-close recovery
  scheduleAutosave();

  // Desktop keyboard users can type immediately. On touch-first devices,
  // leave the software keyboard closed until the user taps the editor.
  if (!window.matchMedia('(pointer: coarse)').matches && !isDirty()) {
    focusAtStart(editor);
  }


  // =========================
  // Installed PWA launch queue
  // =========================

  // Register the launch consumer only after the editor and all startup state
  // have been initialized.
  //
  // launchQueue buffers incoming launch parameters until a consumer is
  // registered, so registering here does not lose a Windows file launch.
  if ('launchQueue' in window) {
    window.launchQueue.setConsumer(handlePwaFileLaunch);
  }


  // =========================
  // Service worker
  // =========================

  if ('serviceWorker' in navigator) {

    window.addEventListener('load', () => {

      navigator.serviceWorker
        .register('./service-worker.js')
        .catch(err => {
          console.error('Service worker registration failed:', err);
        });

    });

  }
})();
