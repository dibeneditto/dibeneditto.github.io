// SOPTE v20261219.02.02 — plain text transformations.
//
// This file runs unchanged as a deferred script for short edits and as a
// dedicated worker for long edits. Neither path has access to the editor
// through its arguments. The caller supplies only the exact text in scope.
(() => {
  'use strict';

  // Avoid allocating a huge temporary string for e.g. "replace every space
  // with a pasted chapter". This estimates expansion, not the size of a file
  // that the user is allowed to open or save.
  function checkExpansion(extra) {
    if (extra > 8 * 1024 * 1024) {
      throw new Error('This edit would add too much text. Try a smaller selection.');
    }
  }

  function replaceLiteral(text, find, replacement) {
    if (!find) throw new Error('Enter text to find.');
    const growth = replacement.length - find.length;
    if (growth > 0) {
      let count = 0;
      for (let i = text.indexOf(find); i !== -1; i = text.indexOf(find, i + find.length)) {
        checkExpansion(++count * growth);
      }
    }
    // A callback keeps $&, $1 and other replacement patterns literal.
    return text.replaceAll(find, () => replacement);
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
      case 'ascending':
      case 'descending': {
        const order = command === 'ascending' ? 1 : -1;
        const collator = new Intl.Collator(undefined, { numeric: true });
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

  function transform({ command, text, find, replacement, affix, size }) {
    switch (command) {
      case 'lower': return text.toLowerCase();
      case 'upper': return text.toUpperCase();
      case 'title':
        return text.toLowerCase().replace(/(^|[^\p{L}\p{M}\p{N}'’])(\p{L})/gu,
          (_, before, first) => before + first.toUpperCase());
      case 'sentence':
        return text.toLowerCase().replace(/(^|[.!?]\s+|\n)[^\p{L}\p{N}\n]*\p{L}/gu,
          start => start.toUpperCase());
      case 'invert':
        return text.replace(/\p{L}/gu, c => c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase());
      case 'trimStart': return text.replace(/^[ \t]+/gm, '');
      case 'trimEnd':
        // Begin only once per run. Retrying a trailing-space expression at
        // every offset in a large indented block can take quadratic time.
        return text.replace(/[ \t]+/g, (run, i) => {
          const next = text[i + run.length];
          return next === '\n' || next === undefined ? '' : run;
        });
      case 'spaces': return text.replace(/ {2,}/g, ' ');
      case 'breaks': return text.replace(/\n{2,}/g, '\n');
      case 'join': return text.replaceAll('\n', ' ');
      case 'expandTabs': return text.replaceAll('\t', '    ');
      case 'tabs': return text.replaceAll('    ', '\t');
      case 'replace': return replaceLiteral(text, find, replacement);
      case 'initials': return (text.match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}'’]*/gu) || [])
        .map(word => String.fromCodePoint(word.codePointAt(0))).join('');
      case 'ascii': return text.replace(/[^\x00-\x7f]/g, '');
      case 'chunk': return chunks(text, size);
      default: return editLines(command, text, affix);
    }
  }

  if (typeof window !== 'undefined') {
    window.sopteTransform = transform;
  } else {
    self.onmessage = event => {
      try {
        self.postMessage({ text: transform(event.data) });
      } catch (error) {
        self.postMessage({ error: error.message });
      }
    };
  }
})();
