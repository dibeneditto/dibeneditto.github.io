// SOPTE v20261226.05.02 — plain text transformations.
//
// This file runs unchanged as a deferred script for short edits and as a
// dedicated worker for long edits. Neither path has access to the editor
// through its arguments. Transforms receive a fragment. Search also needs
// the surrounding characters to check word boundaries at selection edges.
(() => {
  'use strict';

  // Avoid allocating a huge temporary string for e.g. "replace every space
  // with a pasted chapter". This estimates expansion, not the size of a file
  // that the user is allowed to open or save.
  const MAX_GROWTH = 8 * 1024 * 1024;
  const EXPANSION_ERROR = 'This edit would add too much text. Try a smaller selection.';

  function checkExpansion(extra) {
    if (extra > MAX_GROWTH) throw new Error(EXPANSION_ERROR);
  }

  // A match index always refers to the original textarea value. Search and
  // replacement share this implementation so the counter predicts the edit.
  // Escape all operators. Pasted code is a literal string, never a pattern.
  function findMatches({ text, start = 0, end = text.length, find, matchCase = true, wholeWord }) {
    if (!find) throw new Error('Enter text to find.');
    if (find.length > 16384) {
      // Large pasted strings can exceed the browser's pattern compiler
      // limit. The ordinary literal path can search them without compiling.
      if (!matchCase || wholeWord) throw new Error('Use a shorter query with these options.');
      const hits = [];
      for (let i = text.indexOf(find, start); i >= 0 && i + find.length <= end; i = text.indexOf(find, i + find.length)) {
        hits.push(i);
      }
      return Uint32Array.from(hits);
    }
    const literal = find.replace(/[.*+?^$()|[\]{}\\]/g, '\\$&');
    const word = '[\\p{L}\\p{M}\\p{N}_]';
    const pattern = wholeWord ? '(?<!' + word + ')' + literal + '(?!' + word + ')' : literal;
    const matcher = new RegExp(pattern, matchCase ? 'gu' : 'giu');
    matcher.lastIndex = start;

    // Allocate in blocks for dense matches. Sending one typed array to the
    // main thread avoids a separate JavaScript object for each occurrence.
    let offsets = new Uint32Array(256);
    let count = 0;
    let match;
    while ((match = matcher.exec(text)) && matcher.lastIndex <= end) {
      // With a Unicode pattern, a malformed selection between the two
      // halves of a surrogate pair may cause a match one unit too early.
      if (match.index < start) continue;
      if (count === offsets.length) {
        const larger = new Uint32Array(count * 2);
        larger.set(offsets);
        offsets = larger;
      }
      offsets[count++] = match.index;
    }
    return offsets.subarray(0, count);
  }

  function replaceLiteral(request) {
    const { text, find, replacement, start = 0, end = text.length } = request;
    // Use the native literal implementation for the common full range.
    // Preflight expansion before constructing any large replacement.
    if (!request.wholeWord && request.matchCase !== false) {
      if (!find) throw new Error('Enter text to find.');
      const fragment = text.slice(start, end);
      const growth = replacement.length - find.length;
      if (growth > 0) {
        let count = 0;
        for (let i = fragment.indexOf(find); i >= 0; i = fragment.indexOf(find, i + find.length)) {
          checkExpansion(++count * growth);
        }
      }
      return fragment.replaceAll(find, () => replacement);
    }
    const offsets = findMatches(request);
    checkExpansion((replacement.length - find.length) * offsets.length);
    let cursor = start;
    let output = '';
    for (const offset of offsets) {
      output += text.slice(cursor, offset) + replacement;
      cursor = offset + find.length;
    }
    return output + text.slice(cursor, end);
  }

  // Structural operations use whole logical rows. A partial selection is
  // never expanded silently. End at the next row's first column to include
  // the preceding newline without moving the next row along with it.
  function linePlan({ text, start, end }, command) {
    const selected = start !== end;
    const first = start ? text.lastIndexOf('\n', start - 1) + 1 : 0;
    const includedBreak = selected && text[end - 1] === '\n';
    const nextBreak = text.indexOf('\n', end);
    const last = includedBreak ? end - 1 : nextBreak < 0 ? text.length : nextBreak;
    if (selected && (start !== first || (!includedBreak && end !== last))) {
      throw new Error('Select complete lines or place the cursor on one line.');
    }

    const block = text.slice(first, last);
    let from = first;
    let to = last;
    let result = block;
    let position = start;
    let extent = selected ? block.length : 0;
    switch (command) {
      case 'deleteLine':
        if (last < text.length) to++;
        else if (first) from--;
        result = '';
        position = from;
        extent = 0;
        break;
      case 'duplicateLine':
        result = block + '\n' + block;
        position += block.length + 1;
        break;
      case 'above':
        result = '\n' + block;
        position = first;
        extent = 0;
        break;
      case 'below':
        result = block + '\n';
        position = last + 1;
        extent = 0;
        break;
      case 'moveUp':
        if (!first) throw new Error('Already at the first line.');
        from = first > 1 ? text.lastIndexOf('\n', first - 2) + 1 : 0;
        result = block + '\n' + text.slice(from, first - 1);
        position -= first - from;
        break;
      case 'moveDown': {
        if (last === text.length) throw new Error('Already at the last line.');
        const after = text.indexOf('\n', last + 1);
        to = after < 0 ? text.length : after;
        result = text.slice(last + 1, to) + '\n' + block;
        position += to - last;
        break;
      }
      default: throw new Error('Unknown line command.');
    }
    // A blank row has no selectable text. Include one existing line break
    // in the replacement to keep this a single native history operation.
    if (from === to && result) {
      if (to < text.length) {
        to++;
        result += '\n';
      } else if (from) {
        from--;
        result = '\n' + result;
      }
    }
    return { from, to, result, position, extent };
  }

  function leadingNumber(line) {
    const match = line.match(/^\s*[+-]?(?:\d+\.?\d*|\.\d+)(?:[Ee][+-]?\d+)?/);
    return match ? Number(match[0]) : Infinity;
  }

  // Each row becomes one identifier. Split acronym boundaries before
  // normalizing case, so "HTTPServer" yields the words "HTTP" and "Server".
  function identifier(line, command) {
    const words = line.replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
      .toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu);
    if (!words) return line;
    if (command === 'constant') return words.join('_').toUpperCase();
    if (command === 'snake' || command === 'kebab') return words.join(command === 'snake' ? '_' : '-');
    return words.map((word, index) => {
      if (command === 'camel' && index === 0) return word;
      return word.replace(/^./u, first => first.toUpperCase());
    }).join('');
  }

  // Decode only the basic escapes we emit, plus numeric character references.
  // Never parse user text as a document, even in an isolated worker.
  const escapes = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const characters = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&apos;': "'", '&nbsp;': '\u00a0' };

  function decodeEntity(entity) {
    if (characters[entity]) return characters[entity];
    const body = entity.slice(2, -1);
    const code = /^x/i.test(body) ? parseInt(body.slice(1), 16) : Number(body);
    if (!code || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) return entity;
    return String.fromCodePoint(code);
  }

  function trimTrailing(text) {
    // Inspect each whitespace run once, including long indented blocks.
    return text.replace(/[ \t]+/g, (run, i) => {
      const next = text[i + run.length];
      return next === '\n' || next === undefined ? '' : run;
    });
  }

  function editLines(command, text, affix) {
    // Keep a final terminator attached to the block, independent of sort
    // order. Every other newline separates two rows, including empty rows.
    const terminator = text.endsWith('\n') ? '\n' : '';
    let lines = (terminator ? text.slice(0, -1) : text).split('\n');
    switch (command) {
      case 'blank':
        lines = lines.filter(line => line.trim() !== '');
        break;
      case 'unique':
        lines = [...new Set(lines)];
        break;
      case 'consecutive':
        lines = lines.filter((line, i) => !i || line !== lines[i - 1]);
        break;
      case 'unnumber':
        lines = lines.map(line => line.replace(/^([ \t]*)\d+[.)][ \t]+/, '$1'));
        break;
      case 'numeric':
      case 'length': {
        const keyed = lines.map(line => ({
          line, key: command === 'length' ? Array.from(line).length : leadingNumber(line)
        }));
        keyed.sort((a, b) => a.key - b.key);
        lines = keyed.map(item => item.line);
        break;
      }
      case 'ignoreCase':
      case 'ascending':
      case 'descending': {
        const order = command === 'descending' ? -1 : 1;
        const collator = new Intl.Collator(undefined, {
          numeric: true, sensitivity: command === 'ignoreCase' ? 'accent' : 'variant'
        });
        lines.sort((a, b) => order * collator.compare(a, b));
        break;
      }
      case 'reverse':
        lines.reverse();
        break;
      case 'shuffle':
        for (let i = lines.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [lines[i], lines[j]] = [lines[j], lines[i]];
        }
        break;
      case 'number':
        lines = lines.map((line, i) => (i + 1) + '. ' + line);
        break;
      case 'prefix':
      case 'suffix':
        if (!affix) throw new Error('Enter the text to add.');
        checkExpansion(affix.length * lines.length);
        lines = lines.map(line => command === 'prefix' ? affix + line : line + affix);
        break;
      default:
        throw new Error('Unknown edit command.');
    }
    return lines.length ? lines.join('\n') + terminator : '';
  }

  function chunks(text, size) {
    if (!Number.isSafeInteger(size) || size < 1) {
      throw new Error('Enter a positive whole number for the chunk size.');
    }
    // Iterate over Unicode code points. Never cut a surrogate pair in half.
    // Existing line endings start a fresh chunk and are preserved.
    let column = 0;
    let output = '';
    for (const character of text) {
      if (character === '\n') {
        column = 0;
      } else {
        if (column === size) {
          output += '\n';
          column = 0;
        }
        column++;
      }
      output += character;
    }
    return output;
  }

  // The same literal conversion is available across a fragment or on
  // its indentation alone. Never replace interior spacing in leading mode.
  function convertTabs(text, width, { toSpaces, leadingOnly }) {
    const spaces = ' '.repeat(width);
    const source = toSpaces ? '\t' : spaces;
    const target = toSpaces ? spaces : '\t';
    const convert = value => value.replaceAll(source, target);
    return leadingOnly ? text.replace(/^[ \t]+/gm, convert) : convert(text);
  }

  function transform(request) {
    const { command, text, affix, size, tabWidth = 4 } = request;
    const titleStart = /(^|[^\p{L}\p{M}\p{N}'’])(\p{L})/gu;
    const sentenceStart = /(^|[.!?]\s+|\n)[^\p{L}\p{N}\n]*\p{L}/gu;

    switch (command) {
      // Change case
      case 'lower': return text.toLowerCase();
      case 'upper': return text.toUpperCase();
      case 'title':
      case 'titleKeep':
        return (command === 'title' ? text.toLowerCase() : text)
          .replace(titleStart, (_, before, first) => before + first.toUpperCase());
      case 'sentence':
      case 'sentenceKeep':
        return (command === 'sentence' ? text.toLowerCase() : text)
          .replace(sentenceStart, start => start.toUpperCase());
      case 'invert':
        return text.replace(/\p{L}/gu, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());

      // Whitespace and logical line boundaries
      case 'trimStart': return text.replace(/^[ \t]+/gm, '');
      case 'trimEnd': return trimTrailing(text);
      case 'trimBoth': return trimTrailing(text.replace(/^[ \t]+/gm, ''));
      case 'spaces': return text.replace(/ {2,}/g, ' ');
      case 'breaks': return text.replace(/\n{2,}/g, '\n');
      case 'paragraphs': return text.replace(/\n(?:[ \t]*\n)+/g, '\n\n');
      case 'join': return text.replaceAll('\n', ' ');
      case 'unjoin': return text.replaceAll('\n', '');
      case 'ensureEnd': return text.endsWith('\n') ? text : text + '\n';
      case 'stripEnd': {
        let end = text.length;
        while (end && text[end - 1] === '\n') end--;
        return text.slice(0, end);
      }

      // Indentation and tabs
      case 'indent': return text.replace(/^(?=.)/gm, ' '.repeat(tabWidth));
      case 'outdent': return text.replace(new RegExp('^(?:\\t| {1,' + tabWidth + '})', 'gm'), '');
      case 'expandLeading': return convertTabs(text, tabWidth, { toSpaces: true, leadingOnly: true });
      case 'compressLeading': return convertTabs(text, tabWidth, { toSpaces: false, leadingOnly: true });
      case 'expandTabs': return convertTabs(text, tabWidth, { toSpaces: true, leadingOnly: false });
      case 'tabs': return convertTabs(text, tabWidth, { toSpaces: false, leadingOnly: false });

      // Identifier styles, HTML and URL conversion
      case 'camel':
      case 'pascal':
      case 'snake':
      case 'kebab':
      case 'constant':
        return text.replace(/[^\n]+/g, line => identifier(line, command));
      case 'htmlEncode': return text.replace(/[&<>"']/g, ch => escapes[ch]);
      case 'htmlDecode':
        return text.replace(/&(?:amp|lt|gt|quot|apos|nbsp|#\d+|#[xX][a-fA-F0-9]+);/g, decodeEntity);
      case 'urlEncode': return encodeURIComponent(text);
      case 'urlDecode': return decodeURIComponent(text);

      // Search and smaller utilities
      case 'replace': return replaceLiteral(request);
      case 'initials': return (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’]*/gu) || [])
        .map(word => String.fromCodePoint(word.codePointAt(0))).join('');
      case 'ascii': return text.replace(/[^\x00-\x7f]/g, '');
      case 'chunk': return chunks(text, size);
      default: return editLines(command, text, affix);
    }
  }

  function checkedTransform(request) {
    // Textareas internally use LF even when the saved file uses CRLF.
    const result = transform(request).replace(/\r\n?/g, '\n');
    checkExpansion(result.length - request.text.length);
    return result;
  }

  // The page and the worker use the same dispatch and response format.
  // A successful deletion returns an empty string, which is a valid result.
  function evaluate(request) {
    try {
      if (request.command === 'search') return { offsets: findMatches(request) };
      return { text: checkedTransform(request) };
    } catch (error) {
      return { error: error.message };
    }
  }

  // Each panel gets its own runner. Closing one panel cannot accidentally
  // cancel a request started by the other while a dialog was closing.
  // Short edits must stay synchronous to preserve focus and native history.
  const WORKER_TEXT_THRESHOLD = 50000;

  function createRunner(workerURL, onBusyChange) {
    let active = null;

    function cancel() {
      if (!active) return;
      const task = active;
      active = null;
      task.terminate();
      onBusyChange?.(false);
    }

    function run(request, complete, fail) {
      cancel();

      function deliver(response) {
        if (response.error) fail(response.error);
        else complete(response.offsets ?? response.text);
      }

      if (request.text.length < WORKER_TEXT_THRESHOLD) {
        deliver(evaluate(request));
        return;
      }

      try {
        const task = new Worker(workerURL);
        active = task;
        onBusyChange?.(true);

        // A queued message can outlive termination. Check identity before
        // clearing busy state or calling a consumer. Release the task first
        // because a replacement may immediately start the next search.
        function finish(response) {
          if (active !== task) return;
          cancel();
          deliver(response);
        }

        task.onmessage = event => finish(event.data);
        task.onerror = task.onmessageerror = () => finish({ error: 'Processing failed' });
        task.postMessage(request);
      } catch {
        cancel();
        fail('Processing unavailable');
      }
    }

    return {
      run,
      cancel,
      get busy() { return active !== null; }
    };
  }

  // Large edits already run in a disposable worker. Keep the module there
  // as well. Closing Edit can then stop a calculation and release its memory
  // without interrupting selection, input or native Undo in the main page.
  // In worker round trips the fixed module cost dominated small inputs.
  // Trimming has a particularly cheap JavaScript path for short fragments.
  const RUST_THRESHOLD = 1024 * 1024;
  const TRIM_END_THRESHOLD = 5 * RUST_THRESHOLD;
  const operations = new Map([
    ['chunk', 1], ['trimEnd', 2], ['invert', 3], ['camel', 4], ['pascal', 5],
    ['snake', 6], ['kebab', 7], ['constant', 8], ['title', 9], ['titleKeep', 10],
    ['trimBoth', 11]
  ]);

  // These operations compare only ASCII delimiters and copy other UTF-8
  // bytes verbatim. The remaining operations rely on ASCII case rules.
  function handlesUnicode(operation) {
    return operation === 1 || operation === 2 || operation === 11;
  }

  function acceleratedOperation({ command, text, size }) {
    const op = operations.get(command);
    if (!op || text.length < RUST_THRESHOLD || typeof WebAssembly === 'undefined') return 0;
    if (command === 'trimEnd' && text.length < TRIM_END_THRESHOLD) return 0;
    if (command === 'chunk' && (!Number.isSafeInteger(size) || size < 1 || size > text.length)) {
      return 0;
    }
    // Multiline ^ in the original command also recognizes these unusual
    // line separators. Preserve that exact behavior on the fallback path.
    if (command === 'trimBoth' && /[\r\u2028\u2029]/.test(text)) return 0;
    // JavaScript owns Unicode case mappings and identifier categories.
    // Encoding an isolated surrogate would silently replace it, even when
    // the requested edit should preserve that part of the text.
    if (!handlesUnicode(op) && /[^\x00-\x7f]/.test(text)) return 0;
    if (handlesUnicode(op) && /[\ud800-\udfff]/u.test(text)) return 0;
    return op;
  }

  async function loadEngine() {
    const url = new URL('text-engine.wasm', self.location.href);
    const version = new URL(self.location.href).searchParams.get('v');
    url.searchParams.set('v', version);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    try {
      // Fetch only the local code asset. No document data leaves the worker.
      // Using bytes also works with static hosts that serve a generic MIME type.
      const response = await fetch(url, { signal: controller.signal });
      if (!response.ok) return null;
      const { instance } = await WebAssembly.instantiate(await response.arrayBuffer());
      const api = instance.exports;
      const transform = api['sopte_' + version];
      return typeof transform === 'function' ? { api, transform } : null;
    } finally {
      clearTimeout(timer);
    }
  }

  async function accelerate(request, operation) {
    try {
      const engine = await loadEngine();
      if (!engine) return null;
      const { api, transform } = engine;
      const width = request.size || 0;
      const encoder = new TextEncoder();
      // ASCII code units occupy one byte each. Encode directly into the
      // reserved region for these fragments and avoid a second large copy.
      const unicode = handlesUnicode(operation) && /[^\x00-\x7f]/.test(request.text);
      const bytes = unicode ? encoder.encode(request.text) : null;
      const size = bytes ? bytes.length : request.text.length;
      const input = api.prepare(size, operation, width);
      if (!input) return null;
      const target = new Uint8Array(api.memory.buffer, input, size);
      if (bytes) target.set(bytes);
      else if (encoder.encodeInto(request.text, target).written !== size) return null;
      const length = transform(operation, width);
      if (length === -2) return { error: EXPANSION_ERROR, engine: 'wasm' };
      if (length < 0) return null;

      // Output follows the input in the reserved region. Preserve a leading
      // U+FEFF as ordinary selected text, even in the middle of a file.
      const output = new Uint8Array(api.memory.buffer, input + size, length);
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const text = decoder.decode(output).replace(/\r\n?/g, '\n');
      if (text.length - request.text.length > MAX_GROWTH) return { error: EXPANSION_ERROR };
      return { text, engine: 'wasm' };
    } catch {
      // A failed fetch, restricted execution policy, corrupt asset or memory
      // allocation failure must leave the established operation available.
      return null;
    }
  }

  function sendResponse(response) {
    const transfer = response.offsets ? [response.offsets.buffer] : [];
    self.postMessage(response, transfer);
  }

  if (typeof window !== 'undefined') {
    window.sopteTransform = checkedTransform;
    window.sopteMatches = findMatches;
    window.sopteLinePlan = linePlan;
    window.createSopteRunner = createRunner;
  } else {
    self.onmessage = event => {
      const request = event.data;
      const operation = acceleratedOperation(request);
      if (operation) {
        return accelerate(request, operation).then(result => sendResponse(result ?? evaluate(request)));
      }
      sendResponse(evaluate(request));
    };
  }
})();
