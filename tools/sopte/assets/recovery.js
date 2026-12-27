// SOPTE v20261226.05.02 — local recovery for unsaved documents.
//
// IndexedDB is the primary store. A large document travels as a Blob so a
// transaction does not have to serialize a large JSON string. No permission
// or file handle is stored. Only the editor can authorize a replacement.
(() => {
  'use strict';

  const MiB = 1024 * 1024;
  const LIMIT = 6;
  const STORE = 'drafts';
  const PREFIX = 'offline-editor:snapshot:' + location.pathname + ':';
  const INDEX = PREFIX + 'index';

  function valid(draft) {
    if (!draft?.dirty || typeof draft.text !== 'string') return false;
    return draft.text.length > 0 || draft.metadataDirty === true || draft.savedTextLength > 0;
  }

  // Keep compatibility with earlier releases and with browsers that deny
  // IndexedDB. Never attempt multi-megabyte JSON writes as a quota fallback.
  function parse(raw) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  function readIndex() {
    const index = parse(localStorage.getItem(INDEX));
    return index && typeof index === 'object' && !Array.isArray(index) ? index : {};
  }

  function ordered(index) {
    return Object.entries(index)
      .filter(([id]) => id && id !== 'index')
      .sort(([, a], [, b]) => (b?.ts || 0) - (a?.ts || 0));
  }

  function writeIndex(index) {
    const entries = ordered(index);
    if (!entries.length) {
      localStorage.removeItem(INDEX);
      return;
    }
    localStorage.setItem(INDEX, JSON.stringify(Object.fromEntries(entries.slice(0, LIMIT))));
    for (const [id] of entries.slice(LIMIT)) localStorage.removeItem(PREFIX + id);
  }

  function saveLegacy(draft) {
    if (draft.text.length >= MiB) throw new Error('Recovery requires database storage.');
    const index = readIndex();
    localStorage.setItem(PREFIX + draft.tab, JSON.stringify(draft));
    index[draft.tab] = { ts: draft.ts, name: draft.name };
    writeIndex(index);
  }

  function removeLegacy(id, expected) {
    const raw = localStorage.getItem(PREFIX + id);
    if (raw === null || (expected !== undefined && raw !== expected)) return;
    localStorage.removeItem(PREFIX + id);
    const index = readIndex();
    delete index[id];
    writeIndex(index);
  }

  function legacyCandidate() {
    for (const [id] of ordered(readIndex())) {
      const raw = localStorage.getItem(PREFIX + id);
      const draft = parse(raw);
      if (valid(draft)) return { draft, id, raw };
      if (draft?.dirty === false) removeLegacy(id, raw);
    }
    return null;
  }

  function connect() {
    return new Promise(resolve => {
      let request;
      try {
        request = window.indexedDB.open('sopte-recovery:' + location.pathname, 1);
      } catch {
        resolve(null);
        return;
      }
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore(STORE, { keyPath: 'tab' });
        store.createIndex('recent', 'ts');
      };
      request.onerror = request.onblocked = () => resolve(null);
      request.onsuccess = () => {
        const database = request.result;
        database.onversionchange = () => database.close();
        resolve(database);
      };
    });
  }

  // Run all mutations on one store so the browser orders overlapping
  // writes, clears and restores. Never await file I/O inside a transaction.
  function change(database, action) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readwrite');
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      try {
        action(transaction.objectStore(STORE));
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  }

  function newest(database) {
    return new Promise((resolve, reject) => {
      const transaction = database.transaction(STORE, 'readonly');
      const cursor = transaction.objectStore(STORE).index('recent').openCursor(null, 'prev');
      transaction.onabort = () => reject(transaction.error);
      cursor.onsuccess = () => resolve(cursor.result?.value);
    });
  }

  // A prompt can stay open while the originating tab changes its draft.
  // Compare the captured revision in the same transaction as the deletion.
  function retire(store, source) {
    if (source?.databaseTs === undefined) return;
    const read = store.get(source.id);
    read.onsuccess = () => {
      if (read.result?.ts === source.databaseTs) store.delete(source.id);
    };
  }

  function storeDraft(database, draft, source, text) {
    // Blob.text() consumes a leading byte order mark. Preserve a literal
    // U+FEFF entered in the editor when turning the draft back into text.
    const leadingMark = draft.text.startsWith('\ufeff');
    return change(database, store => {
      store.put({ ...draft, text, leadingMark });
      retire(store, source);
      // Count keys, not payloads. Pruning must not read six large files.
      const scan = store.index('recent').openKeyCursor(null, 'prev');
      let kept = 0;
      scan.onsuccess = () => {
        const cursor = scan.result;
        if (!cursor) return;
        if (++kept > LIMIT) store.delete(cursor.primaryKey);
        cursor.continue();
      };
    });
  }

  window.createSopteRecovery = function ({ capture, restore, canRestore, isDirty, notify, warning }) {
    const tab = crypto.randomUUID?.() ?? Date.now() + ':' + Math.random().toString(16).slice(2);
    let database = null;
    let opening = null;
    let timer;
    let source = null;
    let generation = 0;
    let timestamp = 0;
    let lastError = false;
    let pending = false;
    let modified = false;
    let useBytes = false;

    // Some databases accept strings and byte arrays but abort transactions
    // containing Blobs. Retry once with UTF-8 bytes for that store. An older
    // attempt must never run again after a Save, New or more recent write.
    async function persist(draft, previous, revision) {
      if (draft.text.length < MiB) return storeDraft(database, draft, previous, draft.text);
      if (!useBytes) {
        try {
          await storeDraft(database, draft, previous, new Blob([draft.text]));
          return;
        } catch (error) {
          if (revision !== generation) return;
          if (!['UnknownError', 'DataCloneError', 'NotSupportedError'].includes(error?.name)) throw error;
          useBytes = true;
        }
      }
      const bytes = new TextEncoder().encode(draft.text);
      return storeDraft(database, draft, previous, bytes);
    }

    // No open database is required on a restricted browser. Keep the
    // original synchronous fallback available when storage access is denied.
    try {
      if (window.indexedDB) {
        opening = connect().then(db => {
          database = db;
          opening = null;
        });
      }
    } catch {
      // The capability check itself can throw in a restricted context.
    }

    function warn() {
      warning.hidden = false;
      if (!lastError) notify('Recovery storage unavailable. Save your file before closing.', 8000);
      lastError = true;
    }

    function recovered() {
      lastError = false;
      warning.hidden = true;
    }

    function removeOldLocal(previous) {
      if (previous?.raw !== undefined) removeLegacy(previous.id, previous.raw);
    }

    function clear() {
      clearTimeout(timer);
      const previous = source;
      source = null;
      modified = false;
      pending = false;
      const revision = ++generation;
      recovered();
      try {
        removeLegacy(tab);
        removeOldLocal(previous);
      } catch {
        // IndexedDB may still be available even if localStorage is not.
      }
      function erase() {
        if (!database) return;
        change(database, store => {
          store.delete(tab);
          retire(store, previous);
        }).catch(() => {
          if (revision === generation) notify('Could not clear the old recovery copy.');
        });
      }
      if (opening) opening.then(erase);
      else erase();
    }

    function flush() {
      clearTimeout(timer);
      if (!isDirty()) {
        clear();
        return true;
      }
      if (pending) return !lastError;
      pending = true;
      modified = false;
      const revision = ++generation;
      const previous = source;
      timestamp = Math.max(Date.now(), timestamp + 1);
      const draft = { ...capture(), tab, ts: timestamp, dirty: true };

      function finish() {
        if (generation !== revision) return;
        pending = false;
        try {
          removeOldLocal(previous);
        } catch {
          // A duplicate is safer than losing a committed recovery copy.
        }
        source = null;
        recovered();
      }

      function fallback() {
        if (generation !== revision) return;
        try {
          saveLegacy(draft);
          finish();
          return true;
        } catch {
          pending = false;
          warn();
          return false;
        }
      }

      function write() {
        if (generation !== revision) return;
        if (!database) return fallback();
        persist(draft, previous, revision).then(() => {
          if (generation !== revision) return;
          try {
            removeLegacy(tab);
          } catch {
            // No fallback storage is required after a database commit.
          }
          finish();
        }).catch(fallback);
        return true;
      }

      if (opening) {
        opening.then(write);
        return true;
      }
      return write();
    }

    function schedule(length) {
      clearTimeout(timer);
      pending = false;
      modified = true;
      if (document.visibilityState === 'hidden') {
        flush();
        return;
      }
      const delay = length >= 5 * MiB ? 1200 : length >= MiB ? 750 : 400;
      timer = setTimeout(flush, delay);
    }

    function offer(candidate) {
      if (!candidate || !canRestore()) return;
      const { draft, id, raw } = candidate;
      const previous = { id, raw, databaseTs: candidate.databaseTs };
      const when = Number.isFinite(draft.ts) ? new Date(draft.ts).toLocaleString() : 'earlier';
      if (!confirm('A previous UNSAVED SESSION was found (' + when + '). Restore it?')) {
        if (raw !== undefined) removeLegacy(id, raw);
        if (previous.databaseTs !== undefined) change(database, store => retire(store, previous)).catch(warn);
        notify('Recovery copy discarded.');
        return;
      }
      source = previous;
      restore(draft);
      if (flush()) notify('Unsaved session restored.');
    }

    async function load() {
      let legacy;
      try {
        legacy = legacyCandidate();
      } catch {
        // A blocked legacy store must not mask an available database.
      }
      try {
        if (opening) await opening;
        if (database) {
          const draft = await newest(database);
          // A suspended tab may have left both a synchronous backup and a
          // database record. Offer its newest revision once and retire both
          // captured revisions only after the new draft has been committed.
          const paired = draft && legacy?.id === draft.tab;
          if (paired) legacy.databaseTs = draft.ts;
          if (draft && (!legacy || draft.ts >= legacy.draft.ts)) {
            if (draft.text instanceof Uint8Array) {
              draft.text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(draft.text);
            } else if (draft.text instanceof Blob) {
              const text = await draft.text.text();
              draft.text = draft.leadingMark ? '\ufeff' + text : text;
            }
            if (valid(draft)) {
              offer({ draft, id: draft.tab, databaseTs: draft.ts, raw: paired ? legacy.raw : undefined });
              return;
            }
          }
        }
        offer(legacy);
      } catch {
        warn();
      }
    }

    // A page may be suspended before an asynchronous transaction finishes.
    // Keep a synchronous emergency copy of small drafts during suspension.
    function suspend() {
      // A previously committed draft needs no new transaction on tab close.
      if (!modified && !pending && !lastError) return;
      if ((database || opening) && isDirty()) {
        try {
          const current = capture();
          if (current.text.length < MiB) {
            saveLegacy({ ...current, tab, ts: Date.now(), dirty: true });
          }
        } catch {
          // The normal database write below is still attempted.
        }
      }
      flush();
    }

    window.addEventListener('pagehide', suspend);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') suspend();
    });
    return { load, clear, flush, schedule };
  };
})();
