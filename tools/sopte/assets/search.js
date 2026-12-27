// SOPTE v20261226.05.02 — document search and logical line navigation.
//
// The editor owns text mutations. This controller owns only transient query
// state, the original selection boundaries, and the current match index.
// No query, replacement or match is written to persistent storage.
(() => {
  'use strict';

  const byId = id => document.getElementById(id);

  // Direct typing in a secondary field can put an invisible step in the
  // document's native Undo history, even in a separate frame in WebKit.
  // Use setRangeText ONLY for these temporary fields. Never intercept
  // historyUndo/historyRedo or synthesize input into the document itself.
  function protectHistory(field) {
    function change(event, value, start = field.selectionStart, end = field.selectionEnd) {
      event.preventDefault();
      field.setRangeText(value, start, end, 'end');
      field.dispatchEvent(new Event('input', { bubbles: true }));
    }

    field.addEventListener('paste', event => {
      if (event.clipboardData) change(event, event.clipboardData.getData('text/plain'));
    });
    field.addEventListener('cut', event => {
      if (!event.clipboardData || field.selectionStart === field.selectionEnd) return;
      event.clipboardData.setData('text/plain', field.value.slice(field.selectionStart, field.selectionEnd));
      change(event, '');
    });
    field.addEventListener('beforeinput', event => {
      // Native composition owns the marked range while an IME is active.
      if (!event.cancelable || event.isComposing) return;
      if (event.inputType === 'insertText' && event.data !== null) {
        change(event, event.data);
      } else if (event.inputType === 'insertLineBreak') {
        change(event, '\n');
      } else if (/^deleteContent(Backward|Forward)$/.test(event.inputType)) {
        let start = field.selectionStart;
        let end = field.selectionEnd;
        if (start === end) {
          const backward = event.inputType === 'deleteContentBackward';
          const index = backward ? start - 1 : start;
          if (index < 0 || index >= field.value.length) return;
          if (Intl.Segmenter) {
            const segments = new Intl.Segmenter().segment(field.value);
            const part = segments.containing(index);
            start = part.index;
            end = start + part.segment.length;
          } else {
            const chars = Array.from(backward ? field.value.slice(0, start) : field.value.slice(end));
            if (backward) start -= chars.at(-1).length;
            else end += chars[0].length;
          }
        }
        change(event, '', start, end);
      }
    });
  }

  function readValue(field) {
    if (!byId('escapes').checked) return field.value;
    // CRLF, CR and LF all represent one logical line boundary in a textarea.
    return field.value.replace(/\\r\\n|\\[nrt\\]/g, token => {
      if (token === '\\t') return '\t';
      if (token === '\\\\') return '\\';
      return '\n';
    });
  }

  // Translate one-based logical rows into textarea offsets. Invalid
  // requests fail before scanning. A final newline creates an empty row.
  function lineOffset(text, value) {
    const number = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(number) || number < 1) return -1;
    let offset = 0;
    for (let row = 1; row < number; row++) {
      const newline = text.indexOf('\n', offset);
      if (newline < 0) return -1;
      offset = newline + 1;
    }
    return offset;
  }

  window.createSopteSearch = function ({ editor, commit, reveal, countLines, runner, notify }) {
    const panel = byId('searchPanel');
    const goPanel = byId('goPanel');
    const find = byId('findText');
    const replacement = byId('replacementText');
    const target = byId('lineTarget');
    const status = byId('searchStatus');
    const selection = byId('inSelection');
    const options = byId('searchOptions');
    const optionsButton = byId('searchOptionsBtn');
    const previous = byId('previousMatch');
    const next = byId('nextMatch');
    const replaceButton = byId('replaceOne');
    const replaceAllButton = byId('replaceAll');
    const wrap = byId('wrapSearch');
    const layer = byId('matchLayer');
    let scope = null;
    let matches = [];
    let current = -1;
    let committing = false;

    for (const field of [find, replacement, target]) protectHistory(field);

    function close(focus = true) {
      runner.cancel();
      layer.hidden = true;
      panel.hidden = true;
      goPanel.hidden = true;
      scope = null;
      matches = [];
      current = -1;
      if (focus) editor.focus({ preventScroll: true });
    }

    // A match selection is a display detail. It never replaces the frozen
    // scope. Typing or undoing in the actual document invalidates that scope.
    editor.addEventListener('input', () => {
      if (scope && !committing) close(false);
    });

    function showOptions(open) {
      options.hidden = !open;
      optionsButton.setAttribute('aria-expanded', String(open));
    }

    // Only remember the last query for this open file. New, Open and
    // draft recovery must never inherit another document's search terms.
    function reset() {
      close(false);
      find.value = '';
      replacement.value = '';
    }

    function open(command, snapshot) {
      if (command === 'find' && !panel.hidden) {
        find.focus();
        find.select();
        return;
      }
      close(false);
      scope = snapshot;
      if (command === 'goto') {
        goPanel.hidden = false;
        target.value = '';
        target.placeholder = 'Line 1–' + countLines(scope.text);
        byId('lineMessage').textContent = '';
        target.focus();
        return;
      }
      panel.hidden = false;
      selection.checked = scope.start !== scope.end;
      selection.disabled = !selection.checked;
      showOptions(false);
      replacement.value = '';
      refresh();
      find.focus();
      find.select();
    }

    function goToLine() {
      const offset = lineOffset(scope.text, target.value);
      if (offset < 0) {
        byId('lineMessage').textContent = 'Enter a line from 1 to ' + countLines(scope.text) + '.';
        return;
      }
      close();
      reveal(offset, offset);
    }

    function request() {
      return {
        text: scope.text,
        start: selection.checked ? scope.start : 0,
        end: selection.checked ? scope.end : scope.text.length,
        find: readValue(find),
        wholeWord: byId('wholeWord').checked,
        matchCase: byId('matchCase').checked
      };
    }

    function render(message) {
      const count = matches.length;
      const label = selection.checked ? 'Selection' : 'Document';
      const position = current < 0 ? count + ' matches' : (current + 1) + ' of ' + count;
      status.textContent = (message || position) + ' · ' + label;
      const unavailable = runner.busy || !count;
      previous.disabled = unavailable || (!wrap.checked && current === 0);
      next.disabled = unavailable || (!wrap.checked && current === count - 1);
      replaceButton.disabled = runner.busy || current < 0;
      replaceAllButton.disabled = unavailable;
    }

    // The runner owns cancellation and ignores results of superseded
    // requests. Render progress only when a background task is pending.
    function compute(data, done) {
      runner.run(data, done, render);
      if (runner.busy) render(data.command === 'search' ? 'Searching…' : 'Replacing…');
    }

    function showMatch(index) {
      current = index;
      if (index >= 0) reveal(matches[index], matches[index] + readValue(find).length, true);
      render();
    }

    function refresh(resume = 0) {
      runner.cancel();
      layer.hidden = true;
      matches = [];
      current = -1;
      if (!find.value) {
        editor.setSelectionRange(scope.start, scope.end, scope.direction);
        render('Find');
        return;
      }
      compute({ ...request(), command: 'search' }, offsets => {
        matches = offsets;
        if (!matches.length) {
          if (resume === 0) editor.setSelectionRange(scope.start, scope.end, scope.direction);
          render('No matches');
          return;
        }
        let index = matches.findIndex(offset => offset >= resume);
        if (index < 0 && wrap.checked) index = 0;
        showMatch(index);
      });
    }

    function move(step) {
      if (!matches.length || runner.busy) return;
      let index = current < 0 && step < 0 ? matches.length - 1 : current + step;
      if (index < 0 || index >= matches.length) {
        if (!wrap.checked) return;
        index = (index + matches.length) % matches.length;
      }
      showMatch(index);
    }

    // Native input fires during a successful commit. Only that input is
    // part of the search operation. Typing, paste or Undo outside this
    // call must still close the panel and discard its captured positions.
    function commitReplacement(from, to, result) {
      if (!scope || scope.text !== editor.value) {
        close(false);
        notify('Document changed. Search again.');
        return false;
      }
      if (scope.text.slice(from, to) === result) {
        render('No changes');
        return false;
      }

      committing = true;
      try {
        if (commit(from, to, result)) return true;
        render('Could not replace');
        return false;
      } finally {
        committing = false;
      }
    }

    function replaceCurrent() {
      if (runner.busy || current < 0) return;
      const from = matches[current];
      const to = from + readValue(find).length;
      const value = readValue(replacement);
      const returnToField = document.activeElement === replacement;
      if (!commitReplacement(from, to, value)) return;

      // Continue after the inserted text. Only the end of the original
      // selection moves when the replacement is shorter or longer.
      const end = from + value.length;
      scope.text = editor.value;
      if (selection.checked) {
        scope.end += value.length - (to - from);
      } else {
        scope.start = end;
        scope.end = end;
        selection.disabled = true;
      }
      editor.setSelectionRange(end, end);
      if (returnToField) replacement.focus({ preventScroll: true });
      refresh(end);
    }

    function replaceAll() {
      if (runner.busy || !matches.length) return;
      const query = request();
      const selected = selection.checked;
      const count = matches.length;
      const value = readValue(replacement);
      compute({ ...query, command: 'replace', replacement: value }, result => {
        if (!commitReplacement(query.start, query.end, result)) return;
        const caret = Math.min(scope.start, editor.value.length);
        close();
        if (selected) editor.setSelectionRange(query.start, query.start + result.length);
        else editor.setSelectionRange(caret, caret);
        notify('Replaced ' + count + (count === 1 ? ' match.' : ' matches.'));
      });
    }

    find.addEventListener('input', () => refresh());
    replacement.addEventListener('input', () => {
      if (runner.busy) refresh();
    });
    options.addEventListener('change', event => {
      if (event.target === wrap && !runner.busy) render();
      else refresh();
    });
    optionsButton.onclick = () => showOptions(options.hidden);
    previous.onclick = () => move(-1);
    next.onclick = () => move(1);
    replaceButton.onclick = replaceCurrent;
    replaceAllButton.onclick = replaceAll;
    byId('closeSearch').onclick = byId('closeGo').onclick = () => close();
    byId('goLine').onclick = goToLine;

    function shortcut(event) {
      if (!scope || event.isComposing) return false;
      if (event.key === 'Escape') close();
      else if (event.key === 'Enter' && event.target === target) goToLine();
      else if (event.key === 'Enter' && !event.shiftKey && event.target === find) move(1);
      else if (event.key === 'Enter' && !event.shiftKey && event.target === replacement) replaceCurrent();
      else if (event.key === 'F3' && !panel.hidden) move(event.shiftKey ? -1 : 1);
      else return false;
      event.preventDefault();
      return true;
    }

    // A resize can move a wrapped word across lines, including when the
    // software keyboard appears. Recompute positions only while searching.
    const observer = new ResizeObserver(() => {
      if (scope && current >= 0 && !panel.hidden && !runner.busy) showMatch(current);
    });
    observer.observe(editor);
    return { open, close, reset, shortcut };
  };
})();
