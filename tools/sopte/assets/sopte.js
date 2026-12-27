/**
 * SOPTE — Simple Offline Plain Text Editor, version v20261226.05.02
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

  function isDirty(length = editor.textLength) {
    // A restored draft has a null baseline. Even a completely emptied
    // document must remain unsaved until the user saves or discards it.
    if (baseline.text === null || metadataChanged()) return true;
    if (length !== undefined && length !== baseline.text.length) return true;
    return editor.value !== baseline.text;
  }

  function focusAtStart() {
    editor.setSelectionRange(0, 0);
    editor.scrollTop = 0;
    editor.scrollLeft = 0;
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
    if (reader.viewing) return false;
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

  const files = window.SopteFiles;
  let largeMode = false;
  let openSequence = 0;
  const reader = files.createReader({
    displayPage(text) {
      editor.value = text;
      editor.scrollTop = 0;
      editor.scrollLeft = 0;
      editor.setSelectionRange(0, 0);
      recordSavedState(editor.value, documentName, eolSelect.value);
    },
    notify: showAppStatus
  });

  // A browser download is a new copy. Construct it in bounded pieces,
  // without materializing another document-sized line-ending conversion.
  function downloadFileFallback(filename, parts) {
    const blob = files.downloadBlob(parts);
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
  function replaceDocument({ text, name, eol, handle = null, recovery = null,
                             previewFile = null, large = false }) {
    invalidateScope();
    search?.reset();
    documentId++;
    openSequence++;
    reader.setPreview(previewFile);
    currentFileHandle = previewFile ? null : handle;
    documentName = cleanSuggestedFileName(name);
    editor.readOnly = reader.viewing;
    fileNameInput.readOnly = reader.viewing;
    for (const button of [editButton, saveBtn, saveAsBtn, eolSelect]) button.disabled = reader.viewing;
    largeMode = !reader.viewing && (large || text.length >= files.LARGE);
    largeLineCount = null;
    wrapCache = null;
    // Apply the final wrap, spellcheck and visibility settings before
    // installing the new text. Avoid scroll and geometry reads until the
    // column width is ready. Either would force layout of the whole file
    // at the old width, followed by another layout at the correct width.
    applyPreferences(preferences, { refresh: false });
    editor.value = text;
    eolSelect.value = eol;
    const normalized = editor.value;
    const lineCount = lineNumbers.hidden ? null : countLogicalLines(normalized);
    if (lineCount !== null) reserveGutterWidth(lineCount);
    if (largeMode) largeLineCount = lineCount;

    if (recovery) {
      baseline = {
        text: null,
        name: documentName,
        eol,
        savedTextLength: recovery.savedTextLength,
        metadataDirty: recovery.metadataDirty === true
      };
    } else {
      recordSavedState(normalized, documentName, eol);
      drafts.clear();
    }

    fileNameInput.value = documentName;
    updateStatus(normalized.length);
    focusAtStart();
    updateLineNumbers(lineCount);
  }

  // A native picker, a drop or an installed app launch may supply a handle.
  // A plain browser file input can only supply a readable File.
  async function openDocument({ handle = null, file = null }) {
    if (reader.busy) return false;
    const requestId = ++openSequence;
    const originalId = documentId;
    const originalText = editor.value;
    const originalName = documentName;
    const originalEol = eolSelect.value;
    const source = file ?? await handle.getFile();
    if (requestId !== openSequence) return false;
    const loaded = await reader.read(source);
    if (!loaded || requestId !== openSequence || documentId !== originalId) return false;
    const { text } = loaded;
    const edited = editor.value !== originalText || documentName !== originalName ||
      eolSelect.value !== originalEol;
    if (edited && !confirm('The document changed while opening. Discard those changes?')) {
      return false;
    }

    // Detect line endings before assigning to the textarea, which normalizes
    // newlines to LF. Mixed and single-line files retain the current choice.
    replaceDocument({
      ...loaded,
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
    if (!text.includes('\r')) return text.includes('\n') ? 'lf' : null;
    if (!text.includes('\n')) return 'cr';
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
    const t = text.includes('\r') ? text.replace(/\r\n?/g, '\n') : text;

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
  function updateDocumentIdentity(length) {
    if (fileNameInput.title !== documentName) fileNameInput.title = documentName;
    const clean = !isDirty(length);
    if (dirtyIndicator.hidden !== clean) dirtyIndicator.hidden = clean;
  }

  function countCharacters(text) {
    // Each valid UTF-16 pair represents one code point. Ordinary BMP text
    // needs no per-character work. Count isolated halves individually,
    // matching JavaScript string iteration even across selection boundaries.
    let count = text.length;
    const pairs = /[\ud800-\udbff][\udc00-\udfff]/g;
    while (pairs.test(text)) count--;
    return count;
  }

  function formatCount(count) {
    return count.toLocaleString() + (count === 1 ? ' character' : ' characters');
  }

  // Caret movement alone never changes the count. Refresh on text changes only.
  function updateStatus(length) {
    updateDocumentIdentity(length);
    // Statistics are optional; avoid calculating them on every keystroke
    // when the user has chosen to hide them.
    if (editorStatus.hidden) return;
    // Count Unicode code points rather than UTF-16 code units, so a single
    // supplementary-plane symbol (for example an emoji) counts once.
    const label = formatCount(countCharacters(editor.value));
    if (statusText.textContent !== label) statusText.textContent = label;
  }

  // =========================
  // Document recovery
  // =========================

  function parseRecord(raw) {
    try {
      const value = JSON.parse(raw);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }

  // A slow startup lookup never replaces a document that was opened,
  // renamed or edited while the database was being read.
  const drafts = window.createSopteRecovery({
    notify: showAppStatus,
    warning: byId('recoveryWarning'),
    isDirty,
    canRestore: () => documentId === 0 && openSequence === 0 && !isDirty() &&
      !reader.busy && !fileDialog.open && !settingsDialog.open && !editDialog.open,
    capture: () => ({
      text: editor.value,
      eol: eolSelect.value,
      name: documentName,
      large: largeMode,
      metadataDirty: metadataChanged() || baseline.metadataDirty === true,
      savedTextLength: baseline.text?.length ?? baseline.savedTextLength ?? null
    }),
    restore: draft => replaceDocument({
      text: draft.text,
      name: draft.name,
      eol: LINE_ENDINGS.includes(draft.eol) ? draft.eol : detectLineEnding(draft.text) ?? 'lf',
      large: draft.large === true,
      recovery: draft
    })
  });

  function scheduleAutosave(length) {
    if (!reader.viewing) drafts.schedule(length ?? editor.textLength ?? editor.value.length);
  }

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
    if (reader.viewing) return;
    if (saveInProgress) {
      showAppStatus('Save in progress. Please wait.');
      return;
    }
    commitFileNameInput();
    const id = documentId;
    const text = editor.value;
    const name = documentName;
    const lineEnding = eolSelect.value;
    const parts = files.outputParts(text, lineEnding, normalizeEOL);
    let target = saveAs ? null : currentFileHandle;
    const needsPicker = !target;
    let savedName = name;
    let message = 'File saved';

    saveInProgress = true;
    try {
      if (!supportsFileSystemAccess()) {
        downloadFileFallback(name, parts);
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
        await files.write(target, parts);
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
      if (drafts.flush()) {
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
    if (byId('largeChoice').open || byId('loadingDialog').open) return;
    if (search?.shortcut(event)) return;
    if (!event.ctrlKey && !event.metaKey) return;
    const keyName = event.key.toLowerCase();
    if (!reader.viewing && !event.shiftKey && !event.altKey && ['f', 'h', 'g'].includes(keyName)) {
      event.preventDefault();
      openSearch(keyName === 'g' ? 'goto' : 'find', captureScope());
      if (keyName === 'h' && byId('findText').value) byId('replacementText').focus();
      return;
    }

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
    tabWidth: 4,
    defaultLineEnding: 'crlf'
  });
  const MIN_FONT_SIZE = 12;
  const MAX_FONT_SIZE = 32;
  let preferences;
  let displayed;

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
      if ([2, 4, 8].includes(stored.tabWidth)) result.tabWidth = stored.tabWidth;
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
  // A document replacement has its own final status and gutter pass.
  // Suppress intermediate measurements while the new layout is being set.
  function applyPreferences(saved, { refresh = true } = {}) {
    preferences = saved;
    const previous = displayed;
    const limited = largeMode || reader.viewing;
    // Keep persisted values independent from temporary layout decisions.
    // Opening a smaller file restores all four settings, even across tabs.
    const next = limited ? {
      ...saved,
      spellcheck: false,
      lineWrap: false,
      showStatistics: false,
      showLineNumbers: !reader.viewing && saved.showLineNumbers
    } : saved;
    displayed = next;
    byId('largeLabel').hidden = !largeMode;
    const note = byId('largeSettings');
    note.hidden = !limited;
    note.textContent = reader.viewing
      ? 'Read-only preview. Editing, line numbers, wrapping and counts resume in a regular document.'
      : 'Large file. Word wrap, spell check and character count are temporarily off.';
    for (const [key, control] of Object.entries(checkboxControls)) {
      control.checked = next[key];
      control.disabled = reader.viewing || (largeMode && key !== 'showLineNumbers');
    }

    if (previous?.spellcheck !== next.spellcheck) editor.spellcheck = next.spellcheck;
    if (previous?.showStatistics !== next.showStatistics) {
      editorStatus.hidden = !next.showStatistics;
      if (refresh && next.showStatistics) updateStatus();
    }

    const widthChanged = previous?.tabWidth !== next.tabWidth;
    if (widthChanged) {
      byId('tabWidth').value = String(next.tabWidth);
      editor.style.tabSize = String(next.tabWidth);
    }
    const resized = previous?.fontSize !== next.fontSize;
    const wrapChanged = previous?.lineWrap !== next.lineWrap;
    if (resized) renderFontSize(next.fontSize);
    if (wrapChanged) {
      editor.style.whiteSpace = next.lineWrap ? 'pre-wrap' : 'pre';
      editor.style.overflowX = next.lineWrap ? 'hidden' : 'auto';
      if (refresh) editor.scrollLeft = 0;
    }
    if (widthChanged || resized || wrapChanged || previous?.showLineNumbers !== next.showLineNumbers ||
        previous?.showStatistics !== next.showStatistics) {
      lineNumbers.hidden = !next.showLineNumbers;
      if (refresh) updateLineNumbers();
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

  byId('tabWidth').addEventListener('change', event => {
    changePreference('tabWidth', Number(event.target.value));
  });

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
  let largeLineCount = null;
  let visibleRange = null;
  let simpleInsertion = false;
  let lineUpdatePending = false;
  let wrapCache = null;

  function countLogicalLines(text, end = text.length) {
    // The textarea exposes newlines as LF, including pasted CRLF text.
    // There is always a first row and a final newline adds an empty row.
    let count = 1;
    for (let i = text.indexOf('\n'); i >= 0 && i < end; i = text.indexOf('\n', i + 1)) {
      count++;
    }
    return count;
  }

  function chooseLineNumberMode(text, count) {
    if (!displayed.lineWrap) return 'nowrap';
    if (count <= WRAP_AWARE_LINE_LIMIT && text.length <= WRAP_AWARE_CHAR_LIMIT) return 'wrapped';

    // With no extra visual rows, labels depend only on logical line count.
    // A client-height minimum covers a short file on a tall display.
    const style = getComputedStyle(editor);
    const padding = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const unwrappedHeight = Math.max(editor.clientHeight || 0, count * parseFloat(style.lineHeight) + padding);
    return editor.scrollHeight > unwrappedHeight + 1 ? 'wrapped' : 'fast';
  }

  const MIRROR_PROPERTIES = [
    'paddingLeft', 'paddingRight', 'paddingTop', 'paddingBottom',
    'fontFamily', 'fontSize', 'lineHeight', 'whiteSpace', 'overflowWrap',
    'wordBreak', 'letterSpacing', 'tabSize'
  ];

  function syncMirrorBox() {
    // CSS sets the common monospace font, line height and vertical padding.
    // Mirror the textarea's available width after accounting for the gutter
    // and scrollbars. clientWidth includes padding and excludes borders.
    const style = getComputedStyle(editor);
    // Snapshot computed values before writing any styles. Alternating
    // layout reads and style updates can force extra browser layout work.
    const box = { width: editor.clientWidth + 'px' };
    for (const property of MIRROR_PROPERTIES) box[property] = style[property];
    for (const [property, value] of Object.entries(box)) {
      if (mirror.style[property] !== value) mirror.style[property] = value;
    }
    return parseFloat(box.lineHeight) || preferences.fontSize * 1.25;
  }

  // Rows are independent blocks in the hidden mirror. Reuse an exact
  // browser measurement only when both the text and layout still match.
  // Comparing the common ends also keeps the suffix valid when a newline
  // is inserted or removed, including on paste, composition and Undo.
  function changedRows(lines, previous) {
    if (!previous) return { first: 0, end: lines.length, spans: new Uint32Array(lines.length) };

    const old = previous.lines;
    let first = 0;
    while (first < lines.length && lines[first] === old[first]) first++;
    let end = lines.length;
    let oldEnd = old.length;
    while (end > first && oldEnd > first && lines[end - 1] === old[oldEnd - 1]) {
      end--;
      oldEnd--;
    }
    if (old.length === lines.length) return { first, end, spans: previous.spans };

    const spans = new Uint32Array(lines.length);
    spans.set(previous.spans.subarray(0, first));
    spans.set(previous.spans.subarray(oldEnd), end);
    return { first, end, spans };
  }

  function writeMirrorRows(lines, first, end, base) {
    // Batch every DOM write before measuring. Never interpret a file as
    // HTML. A zero-width space gives an empty line its correct row height.
    for (let i = first; i < end; i++) {
      const row = mirror.children[i - base] ?? mirror.appendChild(document.createElement('div'));
      const content = lines[i] || '\u200b';
      if (row.textContent !== content) row.textContent = content;
    }
  }

  function alignMirrorRows(lines, previous, first, end) {
    // Short files have one DOM node per line. A new file or a switch from
    // a batched mirror needs a full copy. Otherwise keep both unchanged
    // ends in place, even when pressing Enter near the top of the document.
    if (!previous || previous.lines.length > WRAP_AWARE_LINE_LIMIT) {
      while (mirror.childElementCount > lines.length) mirror.lastElementChild.remove();
      writeMirrorRows(lines, 0, lines.length, 0);
      return;
    }

    // Resize only the changed interval. The suffix starts at oldEnd before
    // the edit and at end afterwards. Overlapping rows keep their nodes.
    const oldEnd = end + previous.lines.length - lines.length;
    const suffix = mirror.children[oldEnd] ?? null;
    for (let i = oldEnd; i < end; i++) {
      mirror.insertBefore(document.createElement('div'), suffix);
    }
    for (let i = oldEnd; i > end; i--) mirror.children[i - 1].remove();
    writeMirrorRows(lines, first, end, 0);
  }

  function measureWrappedRows(lines, previous, lineHeight) {
    const { first, end, spans } = changedRows(lines, previous);
    const compact = lines.length <= WRAP_AWARE_LINE_LIMIT;
    let labelsChanged = !previous || previous.lines.length !== lines.length;

    // Larger files reuse the same limited workspace for each changed batch.
    if (compact) alignMirrorRows(lines, previous, first, end);
    for (let start = first; start < end; start += WRAP_AWARE_LINE_LIMIT) {
      const stop = Math.min(end, start + WRAP_AWARE_LINE_LIMIT);
      const base = compact ? 0 : start;
      if (!compact) writeMirrorRows(lines, start, stop, base);
      for (let i = start; i < stop; i++) {
        const height = mirror.children[i - base].getBoundingClientRect().height;
        const rows = Math.max(1, Math.round(height / lineHeight));
        if (spans[i] !== rows) labelsChanged = true;
        spans[i] = rows;
      }
    }
    return { spans, labelsChanged };
  }

  function updateWrappedNumbers(text) {
    const lineHeight = syncMirrorBox();
    // syncMirrorBox copies the current usable width, padding and typography.
    // A different width (even from a new gutter digit) invalidates all rows.
    const layout = mirror.style.cssText;
    const previous = wrapCache?.layout === layout ? wrapCache : null;
    const lines = text.split('\n');
    const { spans, labelsChanged } = measureWrappedRows(lines, previous, lineHeight);
    wrapCache = { layout, lines, spans };
    if (!labelsChanged) return;

    // A continuation occupies a blank gutter row. The final zero-width
    // space prevents the browser from discarding a trailing empty line.
    const labels = [];
    for (let i = 0; i < spans.length; i++) {
      labels.push(String(i + 1));
      for (let row = 1; row < spans[i]; row++) labels.push('');
    }
    if (labels.at(-1) === '') labels[labels.length - 1] = '\u200b';
    const next = labels.join('\n');
    if (lineNumbers.textContent !== next) lineNumbers.textContent = next;
  }

  function clearMirror() {
    wrapCache = null;
    mirror.replaceChildren();
  }

  function reserveGutterWidth(count) {
    // Reserve the new digit width before measuring wrapped rows. At the
    // transition from 9 to 10 lines the textarea becomes one column narrower.
    const width = String(count).length + 'ch';
    if (lineNumbers.style.width !== width) lineNumbers.style.width = width;
  }

  // A short buffer above and below the viewport lets most scroll events
  // move a single span without rebuilding text or laying out new numbers.
  // All indices are zero-based and the upper bound is exclusive.
  function renderVisibleNumbers() {
    if (largeLineCount === null) largeLineCount = countLogicalLines(editor.value);
    reserveGutterWidth(largeLineCount);
    if (lineNumberMode !== 'visible') {
      clearMirror();
      lineNumbers.textContent = '';
      lineNumbers.scrollTop = 0;
      lineNumbers.appendChild(document.createElement('span'));
      lineNumberMode = 'visible';
      visibleRange = null;
    }

    const height = parseFloat(getComputedStyle(editor).lineHeight);
    const scrollTop = editor.scrollTop;
    const first = Math.max(0, Math.floor(scrollTop / height));
    const editorHeight = editor.clientHeight;
    const capacity = Math.ceil(editorHeight / height) + 2;
    const last = Math.min(largeLineCount, first + capacity);
    const labels = lineNumbers.children[0];

    // A resize changes the buffer size. Deleting lines near the end must
    // also drop stale numbers, even when the viewport stays in the buffer.
    if (!visibleRange || visibleRange.capacity !== capacity ||
        first < visibleRange.start || last > visibleRange.end ||
        visibleRange.end > largeLineCount) {
      const margin = Math.ceil(capacity / 2);
      // Four rows have an integral CSS height for every supported
      // font size. Start there so scrolling the gutter by an integer
      // number of pixels retains the baseline of quarter-pixel lines.
      const start = Math.max(0, Math.floor((first - margin) / 4) * 4);
      const end = Math.min(largeLineCount, last + margin);
      const rows = [];
      for (let row = start; row < end; row++) rows.push(row + 1);
      labels.textContent = rows.join('\n');
      // Leave room to scroll the final line into place even when a
      // horizontal scrollbar reduces the textarea's usable height.
      labels.style.paddingBottom = editorHeight + 'px';
      visibleRange = { start, end, capacity };
    }

    // Reuse the same native scrolling mechanism as the ordinary gutter.
    // Only the position within the current buffer is needed, even when
    // the file contains millions of lines.
    lineNumbers.scrollTop = scrollTop - visibleRange.start * height;
  }

  function updateLineNumbers(knownCount = null) {
    if (lineNumbers.hidden) {
      if (lineNumberMode !== 'hidden') {
        clearMirror();
        lineNumbers.textContent = '';
        renderedLineCount = 0;
        lineNumberMode = 'hidden';
      }
      return;
    }

    if (largeMode) {
      renderVisibleNumbers();
      return;
    }
    if (lineNumberMode === 'visible') {
      lineNumbers.textContent = '';
      renderedLineCount = 0;
    }
    const text = editor.value;
    const count = knownCount ?? countLogicalLines(text);
    reserveGutterWidth(count);

    const mode = chooseLineNumberMode(text, count);
    if (mode === 'wrapped') {
      updateWrappedNumbers(text);
    } else {
      if (lineNumberMode === 'wrapped') clearMirror();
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

  // A textarea has no public caret rectangle. Measure the same text with
  // the existing wrap-aware typography in a temporary mirror. The gutter
  // owns the original mirror and its children, which must remain untouched.
  function reveal(start, end, mark = false) {
    editor.setSelectionRange(start, end);
    const height = syncMirrorBox();
    const probe = mirror.cloneNode(false);
    probe.removeAttribute('id');
    probe.className = 'position-probe';
    const text = editor.value;
    const newline = text.indexOf('\n', end);
    const first = largeMode && start ? text.lastIndexOf('\n', start - 1) + 1 : 0;
    const rowOffset = first ? (countLogicalLines(text, first) - 1) * height : 0;
    probe.textContent = text.slice(first, newline < 0 ? text.length : newline) + '\u200b';
    mirror.after(probe);
    // Keep the geometry read-only until the probe has been removed.
    const range = document.createRange();
    let rect;
    let box;
    let fragments;
    try {
      range.setStart(probe.firstChild, start - first);
      range.setEnd(probe.firstChild, Math.min(start - first + 1, probe.firstChild.length));
      rect = range.getBoundingClientRect();
      box = probe.getBoundingClientRect();
      box = { top: box.top - rowOffset, left: box.left };
      if (mark) {
        range.setEnd(probe.firstChild, end - first);
        fragments = range.getClientRects();
      }
    } finally {
      probe.remove();
    }
    const top = rect.top - box.top;
    const left = rect.left - box.left;
    if (mark) paintMatch(fragments, box, rect, height);
    if (top < editor.scrollTop || top + height > editor.scrollTop + editor.clientHeight) {
      editor.scrollTop = Math.max(0, top - editor.clientHeight / 3);
    }
    if (!displayed.lineWrap && (left < editor.scrollLeft || left + height > editor.scrollLeft + editor.clientWidth)) {
      editor.scrollLeft = Math.max(0, left - editor.clientWidth / 3);
    }
    if (mark) alignMatch();
  }

  function paintMatch(fragments, box, rect, height) {
    // Match rectangles are local to the line layout. Scrolling shifts
    // the marker, never the textarea contents or the line-number mirror.
    const layer = byId('matchLayer');
    const marks = document.createDocumentFragment();
    layer.style.left = editor.offsetLeft + 'px';
    layer.style.top = editor.offsetTop + 'px';
    layer.style.width = editor.clientWidth + 'px';
    layer.style.height = editor.clientHeight + 'px';
    for (const fragment of fragments) {
      if (fragment.top - rect.top > editor.clientHeight) break;
      const item = document.createElement('span');
      item.style.top = fragment.top - box.top + 'px';
      item.style.left = fragment.left - box.left + 'px';
      item.style.width = Math.max(3, fragment.width) + 'px';
      item.style.height = height + 'px';
      marks.appendChild(item);
    }
    layer.replaceChildren(marks);
    layer.hidden = false;
  }

  function alignMatch() {
    const layer = byId('matchLayer');
    if (layer.hidden) return;
    for (const item of layer.children) {
      item.style.transform = 'translate(' + (-editor.scrollLeft) + 'px,' + (-editor.scrollTop) + 'px)';
    }
  }

  editor.addEventListener('scroll', () => {
    if (!lineNumbers.hidden) {
      if (largeMode) scheduleLineNumbers();
      else lineNumbers.scrollTop = editor.scrollTop;
    }
    if (search) alignMatch();
  });
  window.addEventListener('resize', scheduleLineNumbers);

  // A scrollbar or container resize can change the wrapping width without
  // resizing the window. A newly available font can change glyph widths
  // even when its CSS name stays the same.
  if (window.ResizeObserver) new ResizeObserver(scheduleLineNumbers).observe(editor);
  document.fonts?.addEventListener('loadingdone', () => {
    wrapCache = null;
    scheduleLineNumbers();
  });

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
    if (!reader.viewing && writeSelection(event) && replaceNativeSelection('')) event.preventDefault();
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
  // Ordinary typing with an empty selection cannot remove a line. Only
  // trust a matching beforeinput/input pair. Undo, paste, composition and
  // range edits fall back to a full count once per animation frame.
  editor.addEventListener('beforeinput', event => {
    simpleInsertion = largeMode && !lineNumbers.hidden && event.inputType === 'insertText' && !event.isComposing &&
      editor.selectionStart === editor.selectionEnd;
  });

  function handleTextChange(event) {
    const length = editor.textLength ?? editor.value.length;
    if (!simpleInsertion || event?.inputType !== 'insertText' || !event.data || /[\r\n]/.test(event.data)) {
      largeLineCount = null;
    }
    simpleInsertion = false;
    // Hysteresis prevents toggling the entire layout on every keystroke
    // near the threshold. A large paste and Undo use the same policy.
    if ((!largeMode && length >= files.LARGE) || (largeMode && length < files.MiB)) {
      largeMode = !largeMode;
      applyPreferences(preferences, { refresh: false });
    }
    // Share one native length read across all three consumers. Same-size
    // changes still compare the full saved text for accurate Undo state.
    updateStatus(length);
    scheduleLineNumbers();
    scheduleAutosave(length);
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

  const workerURL = 'assets/edits.js?v=' + getMetaContent('version');
  const menuRunner = window.createSopteRunner(workerURL, showMenuProgress);
  const SHOW_PROGRESS_AFTER_MS = 200;
  const lineCommands = new Set(['duplicateLine', 'deleteLine', 'moveUp', 'moveDown', 'above', 'below']);
  let search = null;
  let pointerScope = null;
  let editScope = null;
  let progressTimer;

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
    search?.close(false);
    editScope = event.detail && pointerScope ? pointerScope : captureScope();
    pointerScope = null;
    const { start, end, text } = editScope;
    const scopeLabel = byId('editScope');
    if (start !== end) {
      // Keep the menu responsive when a user selects a multi-megabyte file.
      scopeLabel.textContent = largeMode && end - start >= files.MiB
        ? 'Selected text'
        : 'Selected text · ' + formatCount(countCharacters(text.slice(start, end)));
    } else {
      scopeLabel.textContent = text ? 'Entire document' : 'Empty document';
    }
    byId('lineScope').textContent = start === end
      ? 'Applies to the current line only.'
      : 'Applies to complete selected lines only.';
    editMessage.textContent = '';
    editCommands.disabled = !text;
    for (const group of editCommands.querySelectorAll('details')) group.open = false;
    editDialog.showModal();
    editDialog.scrollTop = 0;
    editButton.setAttribute('aria-expanded', 'true');
  });

  // Keep worker ownership separate from the delayed progress indicator.
  // A fast response never flashes a spinner or moves focus to Cancel.
  function showMenuProgress(busy) {
    clearTimeout(progressTimer);
    editCommands.disabled = busy;
    editCommands.hidden = false;
    editProgress.hidden = true;
    if (busy) {
      progressTimer = setTimeout(() => {
        if (!menuRunner.busy) return;
        editCommands.hidden = true;
        editProgress.hidden = false;
        byId('cancelEdit').focus();
      }, SHOW_PROGRESS_AFTER_MS);
    }
  }

  function invalidateScope() {
    menuRunner.cancel();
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
    menuRunner.cancel();
    editDialog.close();
  });

  function reportEditProblem(message) {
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

  // One native commit for one action, including Replace All and line moves.
  // Do not rewrite the textarea or manufacture an Undo/Redo history.
  function commit(from, to, result, direction = 'forward') {
    focusRange(from, to, direction);
    return replaceNativeSelection(result);
  }

  function openSearch(command, scope) {
    if (editDialog.open) editDialog.close();
    search ??= window.createSopteSearch({
      editor, commit, reveal, countLines: countLogicalLines,
      runner: window.createSopteRunner(workerURL),
      notify: showAppStatus
    });
    search.open(command, scope);
  }

  // A line command can expand the replacement range to swap neighbors.
  // Other transformations operate on the exact selection or the whole file.
  // Resolve that decision once, before any asynchronous work begins.
  function transformRange(scope) {
    if (scope.start !== scope.end) return { from: scope.start, to: scope.end };
    return { from: 0, to: scope.text.length };
  }

  function applyMenuEdit(scope, plan) {
    if (!currentScope(scope)) {
      if (editDialog.open) reportEditProblem('Document changed. Close Edit and try again.');
      return;
    }
    const { from, to, result } = plan;
    if (scope.text.slice(from, to) === result) {
      reportEditProblem('No changes needed.');
      return;
    }

    // Line plans specify their destination. Ordinary transformations keep
    // the selection direction and scroll position from the original text.
    const isLineEdit = plan.position !== undefined;
    const direction = isLineEdit ? 'forward' : scope.direction;
    if (!commit(from, to, result, direction)) {
      editor.setSelectionRange(scope.start, scope.end, scope.direction);
      showAppStatus('This browser could not apply the edit. Text unchanged.');
    } else if (isLineEdit) {
      reveal(plan.position, plan.position + plan.extent);
      return;
    } else if (scope.start !== scope.end) {
      // Case conversion can change the number of UTF-16 units in a word.
      editor.setSelectionRange(from, from + result.length, scope.direction);
    } else {
      const caret = Math.min(scope.start, editor.value.length);
      editor.setSelectionRange(caret, caret);
    }
    editor.scrollTop = scope.top;
    editor.scrollLeft = scope.left;
  }

  // Prompts belong to the user interface. The worker receives plain values
  // and never opens UI. Cancel a prompt without even starting the operation.
  function readArguments(command, scope) {
    if (command === 'ascii') {
      const target = scope.start === scope.end ? 'the entire document' : 'the selection';
      const warning = 'Remove all non-ASCII characters, including accented letters and emoji, from ';
      if (!confirm(warning + target + '?')) return null;
    }
    if (command === 'prefix' || command === 'suffix') {
      const affix = window.prompt('Text to add as a ' + command + ' to each line', '');
      return affix === null ? null : { affix };
    }
    if (command === 'chunk') {
      const size = window.prompt('Characters per chunk', '80');
      return size === null ? null : { size: Number(size) };
    }
    return {};
  }

  function runTransform(scope, command) {
    const args = readArguments(command, scope);
    if (!args) return;
    const { from, to } = transformRange(scope);
    const text = scope.text.slice(from, to);
    const request = { command, text, tabWidth: preferences.tabWidth, ...args };
    menuRunner.run(request, result => applyMenuEdit(scope, { from, to, result }), reportEditProblem);
  }

  editCommands.addEventListener('click', event => {
    const command = event.target.closest('button[data-edit]')?.dataset.edit;
    const scope = editScope;
    if (!command || !scope || menuRunner.busy) return;
    if (!currentScope(scope)) {
      reportEditProblem('Document changed. Close Edit and try again.');
      return;
    }

    editMessage.textContent = '';
    if (command === 'select') {
      focusRange(0, scope.text.length);
    } else if (command === 'find' || command === 'goto') {
      openSearch(command, scope);
    } else if (lineCommands.has(command)) {
      try {
        applyMenuEdit(scope, window.sopteLinePlan(scope, command));
      } catch (error) {
        reportEditProblem(error.message);
      }
    } else {
      runTransform(scope, command);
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
      search?.close(false);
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
    for (const hint of document.querySelectorAll('#fileDialog kbd, #editDialog kbd')) {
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
  if (!isFileHandlerLaunch) drafts.load();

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
