// SOPTE v20261226.05.01 — bounded file I/O and read-only navigation.
//
// Editing still uses a native textarea. Chunking the file I/O keeps temporary
// buffers small. Only the read-only viewer avoids loading the entire file.
(() => {
  'use strict';

  const MiB = 1024 * 1024;
  const PAGE = MiB / 4;
  const LARGE = 5 * MiB;
  const WARN = 25 * MiB;
  const byId = id => document.getElementById(id);

  // The decoder retains an incomplete UTF-8 sequence between chunks.
  // Leave line endings intact until the editor has detected the file format.
  async function readText(file, progress) {
    if (!(file.size >= MiB) || !file.slice) return file.text();
    const decoder = new TextDecoder();
    const chunks = [];
    for (let offset = 0; offset < file.size; offset += MiB) {
      const end = Math.min(file.size, offset + MiB);
      const bytes = await file.slice(offset, end).arrayBuffer();
      if (!progress(end)) return null;
      chunks.push(decoder.decode(bytes, { stream: end !== file.size }));
    }
    return chunks.join('');
  }

  // A shared boundary rule lets readers jump directly to any page. Advance
  // past continuation bytes or the LF in CRLF, assigning the entire sequence
  // to the preceding page. At most three bytes of lookahead are required.
  function boundary(bytes, offset) {
    while ((bytes[offset] & 0xc0) === 0x80) offset++;
    if (bytes[offset - 1] === 13 && bytes[offset] === 10) offset++;
    return offset;
  }

  async function readPage(file, index) {
    const start = index * PAGE;
    const end = Math.min(file.size, start + PAGE);
    const base = Math.max(0, start - 1);
    const bytes = new Uint8Array(await file.slice(base, end + 3).arrayBuffer());
    const left = start ? boundary(bytes, start - base) : 0;
    const right = end === file.size ? bytes.length : boundary(bytes, end - base);
    const decoder = new TextDecoder('utf-8', { ignoreBOM: index !== 0 });
    return decoder.decode(bytes.subarray(left, right));
  }

  // Save from an immutable text snapshot. Never divide a surrogate pair
  // between independent UTF-8 encoders, or a CRLF pair between conversions.
  function* outputParts(text, eol, normalize) {
    let start = 0;
    while (start < text.length) {
      let end = Math.min(text.length, start + MiB);
      if (end < text.length) {
        const last = text.charCodeAt(end - 1);
        if ((last >= 0xd800 && last <= 0xdbff) || (last === 13 && text[end] === '\n')) end--;
      }
      yield normalize(text.slice(start, end), eol);
      start = end;
    }
    if (!text.length) yield '';
  }

  async function write(handle, parts) {
    const output = await handle.createWritable();
    try {
      for (const part of parts) await output.write(part);
      await output.close();
    } catch (error) {
      try {
        await output.abort?.();
      } catch {
        // Report the original write failure even if cleanup also fails.
      }
      throw error;
    }
  }

  function downloadBlob(parts) {
    const chunks = [];
    for (const part of parts) chunks.push(new Blob([part]));
    return new Blob(chunks, { type: 'text/plain;charset=utf-8' });
  }

  // Each request gets a token. A late read from an abandoned file or page
  // cannot replace the document opened in the meantime.
  function createReader({ displayPage, notify }) {
    const choice = byId('largeChoice');
    const loading = byId('loadingDialog');
    const progress = byId('readProgress');
    const bar = byId('previewBar');
    const previous = byId('previousPage');
    const next = byId('nextPage');
    const position = byId('pagePosition');
    let generation = 0;
    let preview = null;
    let active = false;

    function choose(file) {
      byId('largeSize').textContent = file.name + ' · ' + (file.size / MiB).toFixed(1) + ' MiB';
      choice.returnValue = 'cancel';
      return new Promise(resolve => {
        choice.addEventListener('close', () => resolve(choice.returnValue), { once: true });
        choice.showModal();
      });
    }

    function cancel() {
      generation++;
      active = false;
      if (loading.open) loading.close();
      if (choice.open) choice.close('cancel');
    }

    byId('cancelRead').onclick = cancel;
    loading.addEventListener('cancel', cancel);

    async function read(file) {
      const token = ++generation;
      active = true;
      try {
        if (file.size >= WARN && file.slice) {
          const mode = await choose(file);
          if (token !== generation || mode === 'cancel') return null;
          if (mode === 'view') {
            const text = await readPage(file, 0);
            return token === generation ? { text, previewFile: file } : null;
          }
          if (mode !== 'edit') return null;
        }
        if (file.size >= LARGE) {
          progress.max = file.size;
          progress.value = 0;
          loading.showModal();
        }
        const text = await readText(file, bytes => {
          if (token !== generation) return false;
          if (loading.open) progress.value = bytes;
          return true;
        });
        if (token !== generation || text === null) return null;
        return { text, large: file.size >= LARGE };
      } finally {
        if (token === generation) {
          active = false;
          if (loading.open) loading.close();
        }
      }
    }

    function updateBar() {
      const { index, count } = preview;
      previous.disabled = index === 0;
      next.disabled = index === count - 1;
      position.max = count;
      position.value = index + 1;
      byId('pageLabel').textContent = 'Read-only · ' + (index + 1) + ' / ' + count;
    }

    function setPreview(file) {
      cancel();
      preview = file ? { file, index: 0, count: Math.ceil(file.size / PAGE) } : null;
      bar.hidden = !preview;
      if (preview) updateBar();
    }

    async function navigate(index) {
      if (!preview || active || index < 0 || index >= preview.count) return;
      const token = ++generation;
      try {
        const text = await readPage(preview.file, index);
        if (token !== generation) return;
        preview.index = index;
        updateBar();
        displayPage(text);
      } catch {
        if (token !== generation) return;
        updateBar();
        notify('Could not read that page. Reopen the file if it changed.');
      }
    }

    previous.onclick = () => navigate(preview.index - 1);
    next.onclick = () => navigate(preview.index + 1);
    position.addEventListener('change', () => navigate(Number(position.value) - 1));

    return {
      read, setPreview,
      get busy() { return active; },
      get viewing() { return !!preview; }
    };
  }

  window.SopteFiles = Object.freeze({ MiB, LARGE, createReader, outputParts, write, downloadBlob, readPage, readText });
})();
