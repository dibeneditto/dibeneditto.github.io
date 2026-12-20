/**
 * SOPTE — Simple Offline Plain Text Editor, version v20261219.02.02
 *
 * Architecture: vanilla browser JavaScript, no dependencies. This file owns
 * only the editor; site navigation and typography belong to the shared site.
 *
 * Maintenance map:
 *  1. DOM references, document state, metadata and status messages
 *  2. File names, local file permissions, file loading and PWA launches
 *  3. Line endings, character counts, and per-tab document recovery
 *  4. File commands, shortcuts, persistent UI preferences and line endings
 *  5. Wrap-aware gutter, clipboard, Edit menu, and drag/drop
 *  6. Startup, settings dialog, launch queue and service worker registration
 *
 * File handles are deliberately never serialized. Saving a recovered document
 * requires choosing its destination again; a filename is not a permission.
 */
(() => {
  'use strict';

  // The deferred script runs after the markup is parsed. Keep all required
  // elements here so a change to an HTML id has one matching binding.
  const byId = id => document.getElementById(id);
  const editor = byId('editor');
  const lineNumbers = byId('lineNumbers');
  const mirror = byId('editorMirror');
  const fileNameInput = byId('fileName');
  const dirtyIndicator = byId('dirtyIndicator');
  const editorStatus = document.querySelector('.editorStatus');
  const statusText = byId('statusText');
  const appStatus = byId('appStatus');
  const versionText = byId('versionText');

  const fileMenuButton = byId('fileMenuBtn');
  const fileDialog = byId('fileDialog');
  const newBtn = byId('newBtn');
  const openBtn = byId('openBtn');
  const saveBtn = byId('saveBtn');
  const saveAsBtn = byId('saveAsBtn');
  const fileInput = byId('fileInput');

  const editButton = byId('editBtn');
  const editDialog = byId('editDialog');
  const settingsButton = byId('settingsBtn');
  const settingsDialog = byId('settingsDialog');
  const eolSelect = byId('eolSelect');
  const fontSizeDecreaseButton = byId('fontSizeDecrease');
  const fontSizeIncreaseButton = byId('fontSizeIncrease');
  const fontSizeValue = byId('fontSizeValue');

  // These keys are also the persistent names used in previous releases.
  // Reuse the mapping for validation, rendering and change listeners.
  const checkboxControls = {
    spellcheck: byId('spellcheck'),
    lineWrap: byId('linewrap'),
    showStatistics: byId('showStatusInfo'),
    showLineNumbers: byId('showLineNumbers')
  };

  const UNTITLED = 'untitled.txt';
  const LINE_ENDINGS = ['lf', 'crlf', 'cr'];

  // A name is a suggestion for Save As. Only a browser-supplied handle
  // authorizes writing back to a specific file.
  let documentName = UNTITLED;
  let currentFileHandle = null;
  let saveInProgress = false;

  // An async write can finish after New or Open. A generation number
  // distinguishes documents even if both happen to have the same name.
  let documentId = 0;

  // Retain the editor's representation of saved content. The disk version
  // can have different line endings. Recovery deliberately keeps only the
  // length of the old text and never serializes the writable file handle.
  let baseline = { text: '', name: UNTITLED, eol: 'crlf' };

  function recordSavedState(text, name, eol) {
    baseline = { text, name, eol };
  }

  function metadataChanged() {
    return documentName !== baseline.name || eolSelect.value !== baseline.eol;
  }

  function isDirty() {
    // A restored draft has a null baseline. Even a completely emptied
    // document must remain unsaved until the user saves or discards it.
    return editor.value !== baseline.text || metadataChanged();
  }

  function focusAtStart() {
    editor.setSelectionRange(0, 0);
    editor.scrollTop = 0;
    editor.focus();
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
    const cleaned = String(name || UNTITLED)
      .trim()
      .replace(/[\\/:*?"<>|\x00-\x1F]/g, '_') // Windows/path/control-invalid chars
      .slice(0, 240);

    return cleaned || UNTITLED;
  }

  // Update the visible File Name input from documentName.
  function syncFileNameInput() {
    fileNameInput.value = cleanSuggestedFileName(documentName);
    updateDocumentIdentity();
  }

  // Commit the File Name input back into documentName.
  //
  // If the user manually changes the filename, we clear currentFileHandle.
  // That prevents a dangerous mismatch where the input says one filename
  // but Save File silently overwrites a different file handle.
  function commitFileNameInput() {
    const nextName = cleanSuggestedFileName(fileNameInput.value);

    if (fileNameInput.value !== nextName) {
      fileNameInput.value = nextName;
    }

    if (nextName !== documentName) {
      documentName = nextName;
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

  // =========================
  // File types and installed app preferences
  // =========================
  // Reading the profile setting is asynchronous. Construct picker options
  // synchronously on each user gesture to preserve the browser's short-lived
  // permission to open a picker. Normal Save still reuses the current handle.
  const typePanel = byId('fileTypes');
  const typeGroups = byId('typeGroups');
  const typeChoices = byId('typeChoices');
  const typeCount = byId('typeCount');
  const typeFeedback = byId('typeFeedback');
  const applyTypesButton = byId('applyTypes');
  let activeTypes = SopteFileTypes.defaults;
  let pendingTypes = null;
  let readingTypes = 0;
  let savingTypes = false;

  function pickerOptions() {
    // All files must stay available for extensionless files and unusual
    // text formats, even when no Windows associations have been selected.
    const types = activeTypes.length ? [{
      description: 'Text files',
      accept: { 'text/plain': [...activeTypes] }
    }] : [];
    return { types, excludeAcceptAllOption: false };
  }

  function setActiveTypes(list) {
    activeTypes = list ?? SopteFileTypes.defaults;
    typeCount.textContent = activeTypes.length + ' selected';
    // Keep fallback pickers unrestricted by default. Some mobile pickers
    // cannot override a filter. A custom list supplies an explicit hint.
    fileInput.accept = list ? list.join(',') : '';
  }

  function hasTypeChanges() {
    return pendingTypes && (pendingTypes.size !== activeTypes.length ||
      activeTypes.some(extension => !pendingTypes.has(extension)));
  }

  function refreshTypeCounts() {
    for (const group of typeGroups.children) {
      const checked = group.querySelectorAll('input:checked').length;
      const total = group.querySelectorAll('input').length;
      group.querySelector('span').textContent = checked + ' / ' + total;
    }
    typeCount.textContent = pendingTypes.size + ' selected';
    applyTypesButton.disabled = !hasTypeChanges();
    typeFeedback.textContent = hasTypeChanges()
      ? 'Apply changes to save this list.' : '';
  }

  // Only create the list while the disclosure is open. A checkbox edits a
  // draft until Apply, so choosing a group of extensions is a single update.
  function showTypeGroups(openCustom = false) {
    const groups = [...SopteFileTypes.groups];
    const custom = [...pendingTypes].filter(ext => !SopteFileTypes.defaults.includes(ext));
    if (custom.length) groups.unshift({ name: 'Custom', extensions: custom });
    typeGroups.replaceChildren();
    for (const { name, extensions } of groups) {
      const section = document.createElement('details');
      section.open = openCustom && name === 'Custom';
      const title = document.createElement('summary');
      const list = document.createElement('div');
      list.className = 'type-list';
      title.append(name, document.createElement('span'));
      for (const extension of extensions) {
        const label = document.createElement('label');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.value = extension;
        box.checked = pendingTypes.has(extension);
        label.append(box, extension);
        list.append(label);
      }
      section.append(title, list);
      typeGroups.append(section);
    }
    refreshTypeCounts();
  }

  function startTypeSelection() {
    pendingTypes = new Set(activeTypes);
    showTypeGroups();
  }

  async function loadTypes() {
    if (savingTypes) return;
    const read = ++readingTypes;
    try {
      const saved = await SopteFileTypes.read();
      if (read !== readingTypes) return;
      const editing = hasTypeChanges();
      setActiveTypes(saved);
      if (typePanel.open) {
        if (!editing) startTypeSelection();
        else refreshTypeCounts();
      }
    } catch {
      // The editor and ordinary file operations do not depend on persistent
      // storage. Do not claim the installed app was updated if it is blocked.
      typeFeedback.textContent = 'Could not load saved types. Check site storage.';
    }
  }

  // Changes in other windows are read from the same source as the worker.
  // The notification contains no names, extensions or document information.
  let typeChannel;
  try {
    typeChannel = new BroadcastChannel('sopte-file-types');
    typeChannel.onmessage = loadTypes;
  } catch {
    // Windows can still pick up changes when reopened if messaging is blocked.
  }

  async function saveTypes(reset) {
    if (savingTypes || !pendingTypes) return;
    ++readingTypes;
    savingTypes = true;
    typeChoices.disabled = true;
    try {
      // Delete the override when the user restores the built-in set. This
      // lets later releases add defaults without changing a customized set.
      const sameAsDefault = pendingTypes.size === SopteFileTypes.defaults.length &&
        SopteFileTypes.defaults.every(ext => pendingTypes.has(ext));
      const list = reset || sameAsDefault ? null : SopteFileTypes.normalize([...pendingTypes]);
      await SopteFileTypes.write(list);
      setActiveTypes(list);
      typeChannel?.postMessage('changed');
      if (typePanel.open) startTypeSelection();
      typeFeedback.textContent = list === null ? 'Defaults restored.' : 'File types saved.';
      // Replacing the link lets the browser fetch the current manifest
      // without reloading the editor or disturbing unsaved work. Chrome
      // decides when to apply the change to its operating-system handlers.
      if (navigator.serviceWorker?.controller) {
        const link = document.querySelector('link[rel="manifest"]');
        link.replaceWith(link.cloneNode());
      } else {
        typeFeedback.textContent += ' Reopen SOPTE online to update the installed app.';
      }
    } catch (error) {
      typeFeedback.textContent = error instanceof Error && error.message.startsWith('Choose up to')
        ? error.message : 'Could not save file types. Check site storage and try again.';
    } finally {
      savingTypes = false;
      typeChoices.disabled = false;
    }
  }

  typePanel.addEventListener('toggle', () => {
    if (typePanel.open) {
      startTypeSelection();
    } else {
      pendingTypes = null;
      typeGroups.replaceChildren();
      typeCount.textContent = activeTypes.length + ' selected';
    }
  });
  settingsDialog.addEventListener('close', () => { typePanel.open = false; });
  typeGroups.addEventListener('change', event => {
    const box = event.target;
    if (box.checked) pendingTypes.add(box.value);
    else pendingTypes.delete(box.value);
    refreshTypeCounts();
  });
  byId('clearTypes').addEventListener('click', () => {
    pendingTypes.clear();
    showTypeGroups();
  });
  byId('addTypes').addEventListener('click', () => {
    // Use a prompt to avoid adding input-field edits to document Undo.
    const answer = window.prompt('Add text extensions separated by spaces or commas, such as .tex, .lua');
    if (!answer?.trim()) return;
    try {
      const values = answer.split(/[\s,;]+/).filter(Boolean);
      pendingTypes = new Set(SopteFileTypes.normalize([...pendingTypes, ...values]));
      showTypeGroups(true);
    } catch (error) {
      typeFeedback.textContent = error.message;
      typeFeedback.scrollIntoView({ block: 'nearest' });
    }
  });
  applyTypesButton.addEventListener('click', () => saveTypes(false));
  byId('resetTypes').addEventListener('click', () => saveTypes(true));
  setActiveTypes(null);
  loadTypes();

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
    a.download = filename || UNTITLED;

    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  // New, Open and Restore switch all document state together. If a read
  // fails, the previous text, handle and recovery draft remain intact.
  function replaceDocument({ text, name, eol, handle = null, recovery = null }) {
    invalidateScope();
    lastFind = '';
    documentId++;
    currentFileHandle = handle;
    documentName = cleanSuggestedFileName(name);
    editor.value = text;
    eolSelect.value = eol;

    if (recovery) {
      baseline = {
        text: null,
        name: documentName,
        eol,
        savedTextLength: recovery.savedTextLength,
        metadataDirty: recovery.metadataDirty === true
      };
    } else {
      recordSavedState(editor.value, documentName, eol);
      clearCurrentDraft();
    }

    fileNameInput.value = documentName;
    updateStatus();
    focusAtStart();
    updateLineNumbers();
  }

  // A native picker, a drop or an installed app launch may supply a handle.
  // A plain browser file input can only supply a readable File.
  async function openDocument({ handle = null, file = null }) {
    const originalId = documentId;
    const originalText = editor.value;
    const originalName = documentName;
    const originalEol = eolSelect.value;
    const source = file ?? await handle.getFile();
    const text = await source.text();

    if (documentId !== originalId) return false;
    const edited = editor.value !== originalText || documentName !== originalName ||
      eolSelect.value !== originalEol;
    if (edited && !confirm('The document changed while opening. Discard those changes?')) {
      return false;
    }

    // Detect line endings before assigning to the textarea, which normalizes
    // newlines to LF. Mixed and single-line files retain the current choice.
    replaceDocument({
      text,
      name: source.name,
      eol: detectLineEnding(text) ?? eolSelect.value,
      handle
    });

    return true;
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

      if (!await openDocument({ handle })) return;
      showAppStatus('File opened from Windows');

      // Remove the internal file-handler marker from the visible URL.
      history.replaceState(
        null,
        '',
        window.location.pathname
      );

    } catch (err) {

      console.error(err);

      showAppStatus('Could not open file.');
      alert('Could not open file.');

    }
  }

  // Line endings
  // Text files use different newline characters depending on the OS:
  //   Windows: "\r\n" (carriage return + line feed)
  //   Old MacOS (pre-OSX): "\r" (carriage return only)
  //   Unix/Linux/macOS: "\n" (line feed only)
  // These helpers let us detect and convert between them consistently.

  // Scan without copying the entire file. Consume a CRLF pair together,
  // otherwise every Windows file would look like a mixed-ending document.
  function detectLineEnding(text) {
    let detected = null;
    for (let index = 0; index < text.length; index++) {
      const character = text[index];
      if (character !== '\r' && character !== '\n') continue;

      let style = character === '\n' ? 'lf' : 'cr';
      if (character === '\r' && text[index + 1] === '\n') {
        style = 'crlf';
        index++;
      }
      if (detected && detected !== style) return null;
      detected = style;
    }
    return detected;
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
  // Document identity and optional character count
  // =========================

  // Renaming and format changes only need the inexpensive dirty check.
  function updateDocumentIdentity() {
    fileNameInput.title = documentName;
    dirtyIndicator.hidden = !isDirty();
  }

  function countCharacters(text) {
    let count = 0;
    for (const character of text) count++;
    return count;
  }

  function formatCount(count) {
    return count.toLocaleString() + (count === 1 ? ' character' : ' characters');
  }

  // Caret movement alone never changes the count. Refresh on text changes only.
  function updateStatus() {
    updateDocumentIdentity();
    // Statistics are optional; avoid calculating them on every keystroke
    // when the user has chosen to hide them.
    if (editorStatus.hidden) return;
    // Count Unicode code points rather than UTF-16 code units, so a single
    // supplementary-plane symbol (for example an emoji) counts once.
    // Iteration avoids allocating an array proportional to the file size.
    statusText.textContent = formatCount(countCharacters(editor.value));
  }

  // =========================
  // Per-tab draft recovery
  // =========================

  // Each load owns a separate draft. Keep the original key format and the
  // six-entry index so an upgrade can find drafts written by older releases.
  const TAB_ID = crypto.randomUUID?.() ?? Date.now() + ':' + Math.random().toString(16).slice(2);
  const SNAP_BASE = 'offline-editor:snapshot:' + location.pathname;
  const INDEX_KEY = SNAP_BASE + ':index';
  const INDEX_LIMIT = 6;
  const AUTOSAVE_DELAY = 400;
  let autosaveTimer;
  let storageWarningShown = false;
  let pendingRestore = null;

  function draftKey(id) {
    return SNAP_BASE + ':' + id;
  }

  // A failed read must not look like a successful read of an empty index
  // during a write. Propagate storage errors and tolerate malformed JSON.
  function parseRecord(raw) {
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  function readIndex() {
    return parseRecord(localStorage.getItem(INDEX_KEY)) ?? {};
  }

  function newestFirst(index) {
    return Object.entries(index)
      .filter(([id]) => id && id !== 'index')
      .sort(([, left], [, right]) => (right?.ts || 0) - (left?.ts || 0));
  }

  function writeIndex(index) {
    const recent = newestFirst(index).slice(0, INDEX_LIMIT);
    if (recent.length) {
      localStorage.setItem(INDEX_KEY, JSON.stringify(Object.fromEntries(recent)));
    } else {
      localStorage.removeItem(INDEX_KEY);
    }
  }

  function warnAboutRecovery() {
    if (storageWarningShown) return;
    storageWarningShown = true;
    showAppStatus('Recovery storage unavailable. Save your file before closing.', 8000);
  }

  // The restore prompt can stay open while another tab edits its draft.
  // Check the stored copy again before consuming or discarding it.
  function removeDraft(id, expectedRaw) {
    const key = draftKey(id);
    const raw = localStorage.getItem(key);
    if (expectedRaw !== undefined && expectedRaw !== raw) return;
    if (raw === null) return;
    localStorage.removeItem(key);
    const index = readIndex();
    if (Object.hasOwn(index, id)) {
      delete index[id];
      writeIndex(index);
    }
  }

  function finishRestore() {
    if (!pendingRestore) return;
    removeDraft(pendingRestore.id, pendingRestore.raw);
    pendingRestore = null;
  }

  function clearCurrentDraft() {
    clearTimeout(autosaveTimer);
    try {
      removeDraft(TAB_ID);
      // Explicitly saving or discarding a recovered document also retires
      // its old copy if a previous attempt to transfer it ran out of space.
      finishRestore();
    } catch {
      // An unavailable store must never prevent New, Open or Save.
    }
  }

  function captureDraft() {
    return {
      text: editor.value,
      eol: eolSelect.value,
      name: documentName,
      ts: Date.now(),
      tab: TAB_ID,
      dirty: true,
      metadataDirty: metadataChanged() || baseline.metadataDirty === true,
      savedTextLength: baseline.text?.length ?? baseline.savedTextLength ?? null
    };
  }

  function flushRecovery() {
    clearTimeout(autosaveTimer);
    if (!isDirty()) {
      clearCurrentDraft();
      return true;
    }

    try {
      const draft = captureDraft();
      const index = readIndex();
      // Publish the payload before its index entry. A restore is complete
      // only after both writes succeed. If either fails, the original copy
      // remains available and the next edit can retry the transfer.
      localStorage.setItem(draftKey(TAB_ID), JSON.stringify(draft));
      index[TAB_ID] = { ts: draft.ts, name: draft.name };
      writeIndex(index);
      finishRestore();
      storageWarningShown = false;
      return true;
    } catch {
      warnAboutRecovery();
      return false;
    }
  }

  function scheduleAutosave() {
    clearTimeout(autosaveTimer);
    if (document.visibilityState === 'hidden') {
      flushRecovery();
    } else {
      autosaveTimer = setTimeout(flushRecovery, AUTOSAVE_DELAY);
    }
  }

  function canRestore(draft) {
    if (draft?.dirty !== true || typeof draft.text !== 'string') return false;
    // An empty document may represent a deliberate deletion, a rename or
    // an output format change. Ignore only meaningless blank snapshots.
    return draft.text.length > 0 || draft.metadataDirty === true ||
      (typeof draft.savedTextLength === 'number' && draft.savedTextLength > 0);
  }

  function findLatestDraft() {
    for (const [id] of newestFirst(readIndex())) {
      const raw = localStorage.getItem(draftKey(id));
      const draft = parseRecord(raw);
      if (canRestore(draft)) return { id, raw, draft };
      // Ignore malformed entries. Retire older clean copies left by
      // releases that used to save every document, even unchanged files.
      if (draft?.dirty === false) removeDraft(id, raw);
    }
    return null;
  }

  function tryRestoreSnapshot() {
    try {
      const previous = findLatestDraft();
      if (!previous) return;
      const { id, raw, draft } = previous;
      const when = Number.isFinite(draft.ts) ? new Date(draft.ts).toLocaleString() : 'earlier';
      if (!confirm(`A previous UNSAVED SESSION was found (${when}). Restore it?`)) {
        removeDraft(id, raw);
        showAppStatus('Recovery copy discarded.');
        return;
      }

      pendingRestore = { id, raw };
      replaceDocument({
        text: draft.text,
        name: draft.name,
        eol: LINE_ENDINGS.includes(draft.eol) ? draft.eol : detectLineEnding(draft.text) ?? 'lf',
        recovery: draft
      });
      if (flushRecovery()) showAppStatus('Unsaved session restored.');
    } catch {
      warnAboutRecovery();
    }
  }

  // Mobile browsers can suspend a background tab before pagehide or before
  // the debounce expires. Flush on both paths and cancel the pending timer.
  window.addEventListener('pagehide', flushRecovery);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushRecovery();
  });

  // =========================
  // File commands and keyboard shortcuts
  // =========================

  newBtn.onclick = () => {
    if (isDirty() && !confirm('Changes you made may not be saved. New file?')) return;
    replaceDocument({ text: '', name: UNTITLED, eol: preferences.defaultLineEnding });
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
        const [handle] = await window.showOpenFilePicker({ ...pickerOptions(), multiple: false });

        if (await openDocument({ handle })) showAppStatus('File opened');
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

  // Reset even on failure so selecting the same file triggers another read.
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    if (!file) return;
    try {
      if (await openDocument({ file })) showAppStatus('File opened');
    } catch (error) {
      console.error(error);
      showAppStatus('Could not open file.');
      alert('Could not open file.');
    } finally {
      fileInput.value = '';
    }
  };

  // Both commands use the same permission, encoding and recovery logic.
  // Save As always asks for a destination. Save reuses a handle only when
  // the editor still owns it. A manual rename releases that handle.
  async function saveDocument({ saveAs = false } = {}) {
    if (saveInProgress) {
      showAppStatus('Save in progress. Please wait.');
      return;
    }
    commitFileNameInput();
    const id = documentId;
    const text = editor.value;
    const name = documentName;
    const lineEnding = eolSelect.value;
    const contents = normalizeEOL(text, lineEnding);
    let target = saveAs ? null : currentFileHandle;
    const needsPicker = !target;
    let savedName = name;
    let message = 'File saved';

    saveInProgress = true;
    try {
      if (!supportsFileSystemAccess()) {
        downloadFileFallback(name, contents);
        message = 'File downloaded';
      } else {
        if (needsPicker) {
          target = await window.showSaveFilePicker({
            ...pickerOptions(),
            suggestedName: name
          });
        }
        if (id !== documentId) return;
        const allowed = await verifyFilePermission(target, true);
        if (id !== documentId) return;
        if (!allowed) {
          const warning = 'Permission to save this file was not granted.';
          showAppStatus(warning);
          alert(warning);
          return;
        }
        await writeToFileHandle(target, contents);
        if (id !== documentId) return;

        // Save As changes the target only after the write commits. Respect
        // a later rename even when it occurred during a permission prompt.
        if (needsPicker) {
          savedName = cleanSuggestedFileName(target.name || name);
          if (documentName === name) {
            currentFileHandle = target;
            documentName = savedName;
            syncFileNameInput();
          }
          message = 'File saved as ' + savedName;
        }
      }

      // Typing remains possible during disk I/O. Compare the live buffer
      // against the exact snapshot written, never against itself.
      recordSavedState(text, savedName, lineEnding);
      updateDocumentIdentity();
      // A failed draft write has its own warning. Do not immediately
      // cover it with a success message for the earlier disk write.
      if (flushRecovery()) {
        showAppStatus(isDirty() ? 'Earlier changes saved. New edits are unsaved.' : message);
      }
    } catch (error) {
      if (error?.name === 'AbortError' || id !== documentId) return;
      console.error(error);
      const warning = needsPicker ? 'Could not save file as.' : 'Could not save file.';
      showAppStatus(warning);
      alert(warning);
    } finally {
      saveInProgress = false;
    }
  }

  saveBtn.onclick = () => saveDocument();
  saveAsBtn.onclick = () => saveDocument({ saveAs: true });

  // Keyboard commands go through their menu buttons to share validation,
  // dialog dismissal and native file picker behavior. Allow Ctrl+Alt on
  // platforms that reserve plain Ctrl+N and Ctrl+O for the browser.
  const shortcuts = new Map([
    ['n', newBtn],
    ['o', openBtn],
    ['s', saveBtn],
    ['shift+s', saveAsBtn]
  ]);

  document.addEventListener('keydown', event => {
    if (event.isComposing || settingsDialog.open || fileDialog.open || editDialog.open) return;
    if (!event.ctrlKey && !event.metaKey) return;

    const key = (event.shiftKey ? 'shift+' : '') + event.key.toLowerCase();
    const command = shortcuts.get(key);
    if (!command) return;
    event.preventDefault();
    command.click();
  });

  // =========================
  // Application preferences
  // =========================

  // Settings outlive a document. Never include the text, file handle or
  // recovery metadata when synchronizing preferences between tabs.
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
  let preferences;

  function readPreferences() {
    const result = { ...DEFAULT_PREFERENCES };
    try {
      const stored = parseRecord(localStorage.getItem(PREFERENCES_KEY));
      if (!stored) return result;

      // Accept valid values independently. For example, an obsolete font
      // size must not discard a person's saved word-wrap preference.
      for (const key of Object.keys(checkboxControls)) {
        if (typeof stored[key] === 'boolean') result[key] = stored[key];
      }
      const size = stored.fontSize;
      if (Number.isInteger(size) && size >= MIN_FONT_SIZE && size <= MAX_FONT_SIZE) {
        result.fontSize = size;
      }
      if (LINE_ENDINGS.includes(stored.defaultLineEnding)) {
        result.defaultLineEnding = stored.defaultLineEnding;
      }
    } catch {
      // Disabled storage still permits editing with in-memory preferences.
    }
    return result;
  }

  function renderFontSize(size) {
    document.body.style.setProperty('--editor-font-size', `${size}px`);
    document.body.style.setProperty('--editor-line-height', `${size * 1.25}px`);
    fontSizeValue.textContent = `${size} px`;
    fontSizeDecreaseButton.disabled = size <= MIN_FONT_SIZE;
    fontSizeIncreaseButton.disabled = size >= MAX_FONT_SIZE;
  }

  // Startup, a local change and a storage event all use the same rendering
  // rules. Apply related CSS changes together before measuring any lines.
  function applyPreferences(next) {
    const previous = preferences;
    preferences = next;
    for (const [key, control] of Object.entries(checkboxControls)) {
      control.checked = next[key];
    }

    if (previous?.spellcheck !== next.spellcheck) editor.spellcheck = next.spellcheck;
    if (previous?.showStatistics !== next.showStatistics) {
      editorStatus.hidden = !next.showStatistics;
      if (next.showStatistics) updateStatus();
    }

    const resized = previous?.fontSize !== next.fontSize;
    const wrapChanged = previous?.lineWrap !== next.lineWrap;
    if (resized) renderFontSize(next.fontSize);
    if (wrapChanged) {
      editor.style.whiteSpace = next.lineWrap ? 'pre-wrap' : 'pre';
      editor.style.overflowX = next.lineWrap ? 'hidden' : 'auto';
      editor.scrollLeft = 0;
    }
    if (resized || wrapChanged || previous?.showLineNumbers !== next.showLineNumbers ||
        previous?.showStatistics !== next.showStatistics) {
      lineNumbers.hidden = !next.showLineNumbers;
      updateLineNumbers();
    }
  }

  function changePreference(key, value) {
    if (preferences[key] === value) return;
    applyPreferences({ ...preferences, [key]: value });
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      showAppStatus('Browser storage unavailable. Settings may not be remembered.');
    }
  }

  for (const [key, control] of Object.entries(checkboxControls)) {
    control.addEventListener('change', () => changePreference(key, control.checked));
  }

  function changeFontSize(delta) {
    const size = Math.max(MIN_FONT_SIZE, Math.min(MAX_FONT_SIZE, preferences.fontSize + delta));
    changePreference('fontSize', size);
  }

  fontSizeDecreaseButton.addEventListener('click', () => changeFontSize(-1));
  fontSizeIncreaseButton.addEventListener('click', () => changeFontSize(1));

  // Storage events apply remote changes without writing them back. Another
  // tab can change the default for New, never the open file's output format.
  window.addEventListener('storage', event => {
    if (event.key === PREFERENCES_KEY || event.key === null) {
      applyPreferences(readPreferences());
    }
  });

  eolSelect.addEventListener('change', () => {
    // A textarea exposes LF internally. Convert only at Save and Copy so
    // changing the output format never resets the selection or undo history.
    changePreference('defaultLineEnding', eolSelect.value);
    updateDocumentIdentity();
    scheduleAutosave();
  });

  // =========================
  // Line numbers and wrapping
  // =========================

  // Use the old fast-mode thresholds to decide when to check whether a
  // large document wraps. Never assume that long files have short rows.
  // Bound the number of live measurement nodes even for a huge paste.
  const WRAP_AWARE_LINE_LIMIT = 3000;
  const WRAP_AWARE_CHAR_LIMIT = 250000;
  let lineNumberMode = 'hidden';
  let renderedLineCount = 0;
  let lineUpdatePending = false;

  function countLogicalLines(text) {
    // The textarea exposes newlines as LF, including pasted CRLF text.
    // There is always a first row and a final newline adds an empty row.
    let count = 1;
    for (let i = 0; i < text.length; i++) {
      if (text.charCodeAt(i) === 10) count++;
    }
    return count;
  }

  function chooseLineNumberMode(text, count) {
    if (!preferences.lineWrap) return 'nowrap';
    if (count <= WRAP_AWARE_LINE_LIMIT && text.length <= WRAP_AWARE_CHAR_LIMIT) return 'wrapped';

    // With no extra visual rows, labels depend only on logical line count.
    // A client-height minimum covers a short file on a tall display.
    const style = getComputedStyle(editor);
    const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const unwrappedHeight = Math.max(editor.clientHeight || 0, count * parseFloat(style.lineHeight) + padding);
    return editor.scrollHeight > unwrappedHeight + 1 ? 'wrapped' : 'fast';
  }

  function syncMirrorBox() {
    // CSS sets the common monospace font, line height and vertical padding.
    // Mirror the textarea's available width after accounting for the gutter
    // and scrollbars. clientWidth includes padding and excludes borders.
    const style = getComputedStyle(editor);
    mirror.style.width = editor.clientWidth + 'px';
    for (const property of [
      'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
      'fontFamily', 'fontSize', 'lineHeight', 'whiteSpace', 'overflowWrap',
      'wordBreak', 'letterSpacing', 'tabSize'
    ]) {
      mirror.style[property] = style[property];
    }
    return parseFloat(style.lineHeight) || preferences.fontSize * 1.25;
  }

  function updateMirrorLines(lines) {
    // Keep unchanged nodes so typing a character does not rebuild a whole
    // document. Use textContent even for HTML files. Never parse file text
    // as markup. A zero-width space gives an empty line a measurable height.
    while (mirror.childElementCount > lines.length) mirror.lastElementChild.remove();
    for (let i = 0; i < lines.length; i++) {
      const row = mirror.children[i] ?? mirror.appendChild(document.createElement('div'));
      const content = lines[i] || '\u200b';
      if (row.textContent !== content) row.textContent = content;
    }
  }

  function wrappedLabels(text) {
    const lineHeight = syncMirrorBox();
    const lines = text.split('\n');
    const labels = [];
    for (let first = 0; first < lines.length; first += WRAP_AWARE_LINE_LIMIT) {
      const batch = lines.length <= WRAP_AWARE_LINE_LIMIT
        ? lines : lines.slice(first, first + WRAP_AWARE_LINE_LIMIT);
      updateMirrorLines(batch);

      // Batch writes before reading layout. Continuations need a blank
      // label each so wrapping one row never shifts subsequent numbers.
      for (let i = 0; i < batch.length; i++) {
        const height = mirror.children[i].getBoundingClientRect().height;
        const rows = Math.max(1, Math.round(height / lineHeight));
        labels.push(String(first + i + 1));
        for (let row = 1; row < rows; row++) labels.push('');
      }
    }
    if (labels.at(-1) === '') labels[labels.length - 1] = '\u200b';
    return labels.join('\n');
  }

  function updateLineNumbers() {
    if (lineNumbers.hidden) {
      if (lineNumberMode !== 'hidden') {
        mirror.replaceChildren();
        lineNumbers.textContent = '';
        renderedLineCount = 0;
        lineNumberMode = 'hidden';
      }
      return;
    }

    const text = editor.value;
    const count = countLogicalLines(text);
    // Reserve the new digit width *before* measuring wrapped rows. At the
    // transition from 9 to 10 lines the textarea becomes one column narrower.
    const width = String(count).length + 'ch';
    if (lineNumbers.style.width !== width) lineNumbers.style.width = width;

    const mode = chooseLineNumberMode(text, count);
    if (mode === 'wrapped') {
      const labels = wrappedLabels(text);
      if (lineNumbers.textContent !== labels) lineNumbers.textContent = labels;
    } else {
      if (lineNumberMode === 'wrapped') mirror.replaceChildren();
      // When every row fits, the labels depend only on line count.
      // Use one preformatted text node instead of a DOM node per number.
      if (renderedLineCount !== count || lineNumberMode === 'wrapped') {
        lineNumbers.textContent = Array.from({ length: count }, (_, i) => i + 1).join('\n');
      }
    }

    renderedLineCount = count;
    lineNumberMode = mode;
    lineNumbers.scrollTop = editor.scrollTop;
  }

  function scheduleLineNumbers() {
    if (lineNumbers.hidden || lineUpdatePending) return;
    lineUpdatePending = true;
    requestAnimationFrame(() => {
      lineUpdatePending = false;
      updateLineNumbers();
    });
  }

  editor.addEventListener('scroll', () => {
    if (!lineNumbers.hidden) lineNumbers.scrollTop = editor.scrollTop;
  });
  window.addEventListener('resize', scheduleLineNumbers);

  // =========================
  // Clipboard and text changes
  // =========================

  // Copy and Cut must serialize the same line endings as Save. Let the
  // browser handle empty selections and unavailable clipboard access.
  function writeSelection(event) {
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    if (!event.clipboardData || start == null || end == null || start === end) return false;

    const text = normalizeEOL(editor.value.slice(start, end), eolSelect.value);
    event.clipboardData.setData('text/plain', text);
    return true;
  }

  editor.addEventListener('copy', event => {
    if (writeSelection(event)) event.preventDefault();
  });
  editor.addEventListener('cut', event => {
    // Only take over Cut if a native deletion succeeded. Otherwise let
    // the browser handle the original command and its own clipboard data.
    if (writeSelection(event) && replaceNativeSelection('')) event.preventDefault();
  });

  // Paste → after the native paste completes, collapse selection to caret end
  editor.addEventListener('paste', () => {
    const top = editor.scrollTop; // preserve vertical scroll

    // Let native paste happen first
    requestAnimationFrame(() => {
      try {
        const end = editor.selectionEnd ?? editor.value.length;
        editor.setSelectionRange(end, end); // collapse selection to end
      } catch {}

      editor.scrollTop = top; // restore scroll

    });
  });

  // A native paste fires input, so no second timer is needed. Keep the
  // dirty indicator immediate and defer layout and storage independently.
  function handleTextChange() {
    updateStatus();
    scheduleLineNumbers();
    scheduleAutosave();
  }

  editor.addEventListener('input', handleTextChange);

  // =========================
  // Edit menu and native history
  // =========================
  // Keep exactly one route to programmatic text edits. In particular, never
  // assign editor.value or call setRangeText here. Both can invalidate the
  // browser's undo chain. execCommand is legacy, but these editing commands make
  // an actual textarea edit in the engines covered by the browser tests.
  // If unavailable, decline the edit rather than destroy existing history.
  function replaceNativeSelection(replacement) {
    const before = editor.value;
    const start = editor.selectionStart;
    const end = editor.selectionEnd;
    if (document.activeElement !== editor || start === end) return false;

    // Blink and WebKit can spend many seconds inserting thousands of
    // individual newlines through insertText. A single escaped text node
    // uses their native bulk insertion path. Never pass raw file contents
    // as markup. Skip the optimization for NUL (HTML cannot preserve it)
    // and leave common final line breaks in place because WebKit drops
    // one trailing newline when importing a text fragment.
    if (replacement.length > 500 && countLogicalLines(replacement) > 200 &&
        !replacement.includes('\0')) {
      let length = replacement.length;
      let limit = end;
      while (length && replacement[length - 1] === '\n' && limit > start && before[limit - 1] === '\n') {
        length--;
        limit--;
      }
      if (length && limit > start && replacement[length - 1] !== '\n') {
        const container = document.createElement('div');
        container.textContent = replacement.slice(0, length);
        editor.setSelectionRange(start, limit);
        try {
          document.execCommand('insertHTML', false, container.innerHTML);
        } catch {
          // Firefox and some policy configurations disallow HTML insertion
          // in a textarea. Only retry if the editor is completely unchanged.
        }
      }
    }
    if (editor.value === before) {
      editor.setSelectionRange(start, end);
      try {
        document.execCommand(replacement ? 'insertText' : 'delete', false, replacement);
      } catch {
        // Read back the value below. A command's return value is not a
        // reliable indicator of whether the browser actually changed text.
      }
    }
    const after = editor.value;
    if (after === before) return false;
    if (after !== before.slice(0, start) + replacement + before.slice(end)) {
      showAppStatus('Unexpected edit result. Check the document and use Undo.');
    }
    // The native input event updates the gutter, dirty flag and draft just
    // like ordinary typing. Undo and Redo use the very same input listener.
    return true;
  }

  const editCommands = byId('editCommands');
  const editProgress = byId('editProgress');
  const editMessage = byId('editMessage');

  // A browser prompt keeps editing of command parameters out of the
  // document's native history. In-page Find fields added invisible Ctrl+Z
  // steps to the page-wide undo chains in WebKit and Chromium.
  const WORKER_TEXT_THRESHOLD = 50000;
  const SHOW_PROGRESS_AFTER_MS = 200;
  let lastFind = '';
  let pointerScope = null;
  let editScope = null;
  let editJob = null;

  function captureScope() {
    const { selectionStart: start, selectionEnd: end, selectionDirection: direction } = editor;
    return { start, end, direction, text: editor.value, id: documentId,
      top: editor.scrollTop, left: editor.scrollLeft };
  }

  // On touch devices a toolbar tap can move focus before click. Keyboard
  // activation still uses the textarea's own saved range. Never recalculate
  // scope from a Find field or a collapsed range while the menu is open.
  editButton.addEventListener('pointerdown', () => { pointerScope = captureScope(); });
  editButton.addEventListener('pointercancel', () => { pointerScope = null; });
  editButton.addEventListener('click', event => {
    editScope = event.detail && pointerScope ? pointerScope : captureScope();
    pointerScope = null;
    const { start, end, text } = editScope;
    const scopeLabel = byId('editScope');
    if (start !== end) {
      const count = countCharacters(text.slice(start, end));
      scopeLabel.textContent = 'Selected text · ' + formatCount(count);
    } else {
      scopeLabel.textContent = text ? 'Entire document' : 'Empty document';
    }
    editMessage.textContent = '';
    editCommands.disabled = !text;
    for (const group of editCommands.querySelectorAll('details')) group.open = false;
    editDialog.showModal();
    editDialog.scrollTop = 0;
    editButton.setAttribute('aria-expanded', 'true');
  });

  function stopJob() {
    if (!editJob) return;
    clearTimeout(editJob.timer);
    editJob.worker.terminate();
    editJob = null;
    editCommands.hidden = false;
    editCommands.disabled = false;
    editProgress.hidden = true;
  }

  function invalidateScope() {
    stopJob();
    editScope = null;
    pointerScope = null;
    if (editDialog.open) editDialog.close();
  }

  editDialog.addEventListener('close', () => {
    if (editDialog.open) return;
    invalidateScope();
    editButton.setAttribute('aria-expanded', 'false');
  });
  byId('cancelEdit').addEventListener('click', () => {
    stopJob();
    editDialog.close();
  });

  function reportEditProblem(message) {
    stopJob();
    editMessage.textContent = message;
    editDialog.scrollTop = 0;
  }

  function currentScope(scope) {
    return editDialog.open && scope === editScope &&
      documentId === scope.id && editor.value === scope.text;
  }

  function focusRange(start, end, direction = 'forward') {
    editDialog.close();
    editor.focus({ preventScroll: true });
    editor.setSelectionRange(start, end, direction);
  }

  function finishEdit(scope, result) {
    stopJob();
    if (!currentScope(scope)) {
      if (editDialog.open) reportEditProblem('Document changed. Close Edit and try again.');
      return;
    }
    const selected = scope.start !== scope.end;
    const start = selected ? scope.start : 0;
    const end = selected ? scope.end : scope.text.length;
    if (result === scope.text.slice(start, end)) {
      reportEditProblem('No changes needed.');
      return;
    }

    focusRange(start, end, scope.direction);
    const changed = replaceNativeSelection(result);
    if (!changed) {
      editor.setSelectionRange(scope.start, scope.end, scope.direction);
      showAppStatus('This browser could not apply the edit. Text unchanged.');
    } else if (selected) {
      // Keep exactly the transformed selection, even if the number of code
      // units changed (for example the uppercase form of a German sharp s).
      editor.setSelectionRange(start, start + result.length, scope.direction);
    } else {
      const caret = Math.min(scope.start, editor.value.length);
      editor.setSelectionRange(caret, caret);
    }
    editor.scrollTop = scope.top;
    editor.scrollLeft = scope.left;
  }

  function runLargeEdit(scope, request) {
    const version = getMetaContent('version');
    const worker = new Worker('assets/edits.js?v=' + version);
    // Hold the dialog open while work is outstanding. Cancel terminates
    // the worker before any mutation. Queued late messages are ignored.
    const job = { worker };
    editJob = job;
    editCommands.disabled = true;
    job.timer = setTimeout(() => {
      if (editJob !== job) return;
      editCommands.hidden = true;
      editProgress.hidden = false;
      byId('cancelEdit').focus();
    }, SHOW_PROGRESS_AFTER_MS);
    worker.onmessage = ({ data }) => {
      if (editJob !== job) return;
      if (data.error) reportEditProblem(data.error);
      else finishEdit(scope, data.text);
    };
    worker.onerror = () => {
      if (editJob === job) reportEditProblem('Could not process this edit. Text unchanged.');
    };
    worker.postMessage(request);
  }

  editCommands.addEventListener('click', event => {
    const command = event.target.closest('button[data-edit]')?.dataset.edit;
    const scope = editScope;
    if (!command || !scope || editJob) return;
    if (!currentScope(scope)) {
      reportEditProblem('Document changed. Close Edit and try again.');
      return;
    }
    const selected = scope.start !== scope.end;
    const text = selected ? scope.text.slice(scope.start, scope.end) : scope.text;
    const request = { command, text };
    editMessage.textContent = '';
    if (command === 'select') {
      focusRange(0, scope.text.length);
      return;
    }
    if (command === 'find' || command === 'replace') {
      const find = window.prompt('Find exact text (case-sensitive)', lastFind);
      if (find === null) return;
      lastFind = find;
      if (!find) return reportEditProblem('Enter text to find.');
      const index = text.indexOf(find);
      if (index < 0) return reportEditProblem('No matches in this range.');
      if (command === 'find') {
        const start = index + (selected ? scope.start : 0);
        focusRange(start, start + find.length);
        return;
      }
      request.find = find;
      request.replacement = window.prompt('Replace all matches with (leave empty to delete)', '');
      if (request.replacement === null) return;
    }
    if (command === 'ascii' && !confirm('Remove all non-ASCII characters, including accented letters and emoji, from ' +
        (selected ? 'the selection?' : 'the entire document?'))) return;
    if (command === 'prefix' || command === 'suffix') {
      request.affix = window.prompt('Text to add as a ' + command + ' to each line', '');
      if (request.affix === null) return;
    }
    if (command === 'chunk') {
      const size = window.prompt('Characters per chunk', '80');
      if (size === null) return;
      request.size = Number(size);
    }

    try {
      if (text.length >= WORKER_TEXT_THRESHOLD) runLargeEdit(scope, request);
      else finishEdit(scope, window.sopteTransform(request));
    } catch (error) {
      reportEditProblem(error.message);
    }
  });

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

      if (!await openDocument({ file: dropped.file, handle: dropped.handle })) return;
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
  // Close the file dialog before invoking a native picker to keep the
  // original click within the current user activation.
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

  // Apply stored controls before recovery. Restoring the file can override
  // its own output format without changing the default for future documents.
  applyPreferences(readPreferences());
  eolSelect.value = preferences.defaultLineEnding;
  recordSavedState(editor.value, documentName, eolSelect.value);
  syncFileNameInput();
  updateVersionText();

  // launchQueue delivers the file asynchronously. A recovery prompt would
  // compete with that launch and could replace the requested document.
  if (!isFileHandlerLaunch) tryRestoreSnapshot();

  // Desktop keyboard users can type immediately. On touch-first devices,
  // leave the software keyboard closed until the user taps the editor.
  if (!window.matchMedia('(pointer: coarse)').matches && !isDirty()) {
    focusAtStart();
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
      navigator.serviceWorker.register('./service-worker.js').catch(error => {
        console.error('Service worker registration failed:', error);
      });
    });
  }
})();
