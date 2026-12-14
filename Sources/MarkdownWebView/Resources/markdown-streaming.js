/*
 Streaming support for the Markdown page.

 The text of an answer arrives in small pieces. If every piece is rendered as it comes, the
 reader sees Markdown that is not finished yet: an opened ** before its closing **, the first
 row of a table as a line of pipes, a "-" that turns the line above it into a heading. This file
 holds the parts that do not need the page:

   heal(text)      completes the Markdown that is still open at the end of `text`, so the parser
                   draws what the text is going to be instead of its raw symbols;
   nextCut(...)    where the shown text may end, so that a word or a marker is never cut in two;
   createPacer()   moves the shown text towards the received text at a steady pace.

 The page (template.html) wires them to markdown-it and the DOM. Nothing here touches the DOM,
 so the same file runs under Node for tests (see Tests/streaming-heal.test.js).
*/
(function (root) {
  'use strict';

  // ---------------------------------------------------------------------------------------------
  // 1. Completing Markdown that is still open
  // ---------------------------------------------------------------------------------------------

  const FENCE = /^ {0,3}(`{3,}|~{3,})/;
  // Quote marks, a list marker (with a task box) and a heading marker in front of the text of a line.
  const BLOCK_PREFIX = /^(\s*(?:>\s?)*\s*(?:(?:[-*+]|\d{1,9}[.)])\s+(?:\[[ xX]\]\s+)?)?(?:#{1,6}\s+)?)/;

  const isSpace = (ch) => ch === ' ' || ch === '\n' || ch === '\t' || ch === '\r';
  const isWordChar = (ch) => !!ch && /[\p{L}\p{N}]/u.test(ch);

  /// The part of the text whose meaning can still change: what follows the last blank line
  /// outside a code fence. While a fence is open nothing has to be completed, the parser draws
  /// an open fence as a code block.
  function locateTail(text) {
    let fence = null;
    let tailStart = 0;
    let lineStart = 0;
    for (;;) {
      let lineEnd = text.indexOf('\n', lineStart);
      const isLast = lineEnd === -1;
      if (isLast) lineEnd = text.length;
      const line = text.slice(lineStart, lineEnd);
      const match = FENCE.exec(line);
      if (fence) {
        if (match && match[1][0] === fence[0] && match[1].length >= fence.length
          && line.slice(match[0].length).trim() === '') {
          fence = null;
          tailStart = Math.min(lineEnd + 1, text.length);
        }
      } else if (match) {
        fence = match[1];
      } else if (line.trim() === '' && !isLast) {
        // The empty rest after a final line break is not a blank line yet.
        tailStart = Math.min(lineEnd + 1, text.length);
      }
      if (isLast) break;
      lineStart = lineEnd + 1;
    }
    return { fenceOpen: fence !== null, tailStart };
  }

  /// Index of the first pipe that separates cells (not escaped, not inside `code`), or -1.
  function splitCells(line) {
    const cells = [];
    let current = '';
    let code = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\' && i + 1 < line.length) { current += ch + line[i + 1]; i++; continue; }
      if (ch === '`') {
        let n = 1;
        while (line[i + n] === '`') n++;
        if (code === 0) code = n; else if (code === n) code = 0;
        current += line.substr(i, n);
        i += n - 1;
        continue;
      }
      if (ch === '|' && code === 0) { cells.push(current); current = ''; continue; }
      current += ch;
    }
    cells.push(current);
    return cells;
  }

  const hasCellPipe = (line) => splitCells(line).length > 1;
  const startsWithPipe = (line) => /^\s{0,3}\|/.test(line);

  /// Number of cells of a header row that may still be growing.
  function headerCellCount(line) {
    const cells = splitCells(line);
    if (cells.length && cells[0].trim() === '') cells.shift();
    if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
    return cells.length;
  }

  const isDelimiterRow = (line) =>
    /^\s{0,3}\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.indexOf('-') !== -1;
  /// A delimiter row that is still being written: "|", "| -", "| --- | --".
  const isDelimiterPrefix = (line) => /^\s{0,3}\|?[\s:|-]*$/.test(line);

  function delimiterCellCount(line) {
    const cells = splitCells(line);
    if (cells.length && cells[0].trim() === '') cells.shift();
    if (cells.length && cells[cells.length - 1].trim() === '') cells.pop();
    return cells.length;
  }

  /// A table is recognised only once its `| --- |` row is complete, so until then its header is
  /// drawn as plain text with pipes. This writes the missing row for a header that is still
  /// arriving, which makes the table appear with its first cell.
  function healTable(lines) {
    const last = lines.length - 1;
    for (let i = 0; i <= last; i++) {
      if (!hasCellPipe(lines[i])) continue;
      const count = headerCellCount(lines[i]);
      if (i === last) {
        if (!startsWithPipe(lines[i])) return;
        if (count === 0) { lines.pop(); return; }
        if (!/\|\s*$/.test(lines[i])) lines[i] = lines[i].replace(/\s*$/, '') + ' |';
        lines.push('|' + ' --- |'.repeat(count));
        return;
      }
      const next = lines[i + 1];
      if (i + 1 === last) {
        // The delimiter row is the last line: it may look complete and still miss columns.
        if (isDelimiterRow(next) && delimiterCellCount(next) === count && /\|\s*$/.test(next)) return;
        if (isDelimiterPrefix(next) && count > 0) {
          lines[i + 1] = '|' + ' --- |'.repeat(count);
          return;
        }
        continue;
      }
      if (isDelimiterRow(next)) return; // the table is there; its rows may grow as they are
    }
  }

  /// Text between the pipes of the cell that is being written.
  function lastCellStart(line) {
    let code = 0;
    let start = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '\\') { i++; continue; }
      if (ch === '`') {
        let n = 1;
        while (line[i + n] === '`') n++;
        if (code === 0) code = n; else if (code === n) code = 0;
        i += n - 1;
        continue;
      }
      if (ch === '|' && code === 0) start = i + 1;
    }
    return start;
  }

  /// Closes the inline Markdown that is open at the end of `source`: emphasis, strike-through,
  /// marks, code spans and links. A marker with nothing after it yet is left out, so it is not
  /// drawn as a symbol while its text is on the way.
  function healInline(source) {
    const trail = /\s*$/.exec(source)[0];
    let body = source.slice(0, source.length - trail.length);
    if (/(^|[^\\])(\\\\)*\\$/.test(body)) body = body.slice(0, -1); // an escape without its character

    let out = '';
    const open = []; // emphasis that was opened and not closed: { ch, len }
    let i = 0;

    const closeFrom = (ch, count) => {
      // Closes up to `count` marker characters against the openers of the same kind, innermost
      // first. Returns how many characters found no opener.
      let left = count;
      while (left > 0) {
        let index = -1;
        for (let k = open.length - 1; k >= 0; k--) {
          if (open[k].ch === ch) { index = k; break; }
        }
        if (index < 0) break;
        open.length = index + 1; // openers above it stay as plain symbols
        const used = Math.min(open[index].len, left);
        open[index].len -= used;
        left -= used;
        if (open[index].len === 0) open.pop();
      }
      return left;
    };

    while (i < body.length) {
      const ch = body[i];

      if (ch === '\\') { out += body.substr(i, 2); i += 2; continue; }

      if (ch === '`') {
        let n = 1;
        while (body[i + n] === '`') n++;
        let close = -1;
        for (let j = i + n; j < body.length;) {
          if (body[j] !== '`') { j++; continue; }
          let k = 1;
          while (body[j + k] === '`') k++;
          if (k === n) { close = j; break; }
          j += k;
        }
        if (close >= 0) { out += body.slice(i, close + n); i = close + n; continue; }
        const rest = body.slice(i + n);
        if (rest.trim() !== '') out += '`'.repeat(n) + rest + '`'.repeat(n);
        i = body.length; // an open code span takes the rest of the text
        continue;
      }

      if (ch === '[' || (ch === '!' && body[i + 1] === '[')) {
        const isImage = ch === '!';
        const textStart = i + (isImage ? 2 : 1);
        let depth = 1;
        let closeBracket = -1;
        for (let j = textStart; j < body.length; j++) {
          if (body[j] === '\\') { j++; continue; }
          if (body[j] === '[') depth++;
          else if (body[j] === ']' && --depth === 0) { closeBracket = j; break; }
        }
        if (closeBracket < 0) {
          if (isImage) { i = body.length; continue; }   // an image without its address: nothing to show yet
          i = textStart;                                 // a link whose text is still coming: show the text
          continue;
        }
        if (closeBracket === body.length - 1 && trail === '') {
          // "[text]" with nothing after it yet: its "(address)" is most likely next.
          if (!isImage) out += body.slice(textStart, closeBracket);
          i = body.length;
          continue;
        }
        if (body[closeBracket + 1] === '(') {
          let parens = 1;
          let closeParen = -1;
          for (let j = closeBracket + 2; j < body.length; j++) {
            if (body[j] === '\\') { j++; continue; }
            if (body[j] === '(') parens++;
            else if (body[j] === ')' && --parens === 0) { closeParen = j; break; }
          }
          if (closeParen >= 0) { out += body.slice(i, closeParen + 1); i = closeParen + 1; continue; }
          if (!isImage) out += body.slice(textStart, closeBracket); // the address is still coming
          i = body.length;
          continue;
        }
        out += body.slice(i, textStart);
        i = textStart;
        continue;
      }

      if (ch === '*' || ch === '_' || ch === '~' || ch === '=') {
        let n = 1;
        while (body[i + n] === ch) n++;
        const pairOnly = ch === '~' || ch === '=';
        if (pairOnly && n === 1 && i + 1 === body.length && trail === '') { i++; continue; } // half of ~~ or ==
        if ((pairOnly && n !== 2) || n > 3) { out += body.substr(i, n); i += n; continue; }
        const prev = i > 0 ? body[i - 1] : '';
        const next = i + n < body.length ? body[i + n] : '';
        const atEnd = i + n === body.length;
        const canClose = prev !== '' && !isSpace(prev) && (ch !== '_' || !isWordChar(next));
        const canOpen = next !== '' && !isSpace(next) && (ch !== '_' || !isWordChar(prev));
        const hasOpener = open.some((entry) => entry.ch === ch);

        if (atEnd) {
          if (canClose && hasOpener) {
            const openLen = open.filter((entry) => entry.ch === ch).reduce((sum, entry) => sum + entry.len, 0);
            // A whole closer is kept; half of one ("**bold*") is dropped and written again below.
            if (n >= openLen || open[open.length - 1].len <= n) {
              const kept = Math.min(n, openLen);
              closeFrom(ch, kept);
              out += ch.repeat(kept);
            }
          }
          i += n; // an opener with no text yet is not drawn
          continue;
        }

        if (canClose && hasOpener) {
          const left = closeFrom(ch, n);
          out += ch.repeat(n);
          if (left > 0 && canOpen) open.push({ ch, len: left });
        } else if (canOpen) {
          out += ch.repeat(n);
          open.push({ ch, len: n });
        } else {
          out += ch.repeat(n);
        }
        i += n;
        continue;
      }

      out += ch;
      i++;
    }

    for (let k = open.length - 1; k >= 0; k--) out += open[k].ch.repeat(open[k].len);
    return out + trail;
  }

  /// A last line, still being written, that holds only the marker of a block so far
  /// ("#", "-", "1.", ">", "|", "``"). Drawn as it is, it would show a symbol, an empty bullet,
  /// or turn the line above it into a heading ("text" + "-" is a setext heading), so it waits
  /// for its text.
  function isBareMarker(line, previous) {
    const text = line.trim();
    if (text === '') return false;
    if (/^(>\s*)+$/.test(text)) return true;
    const inner = text.replace(/^(>\s*)+/, '');
    if (/^#{1,6}$/.test(inner)) return true;
    if (/^([-*+]|\d{1,9}[.)])(\s+\[[ xX]?\]?)?$/.test(inner)) return true;
    if (/^\d{1,9}$/.test(inner)) return true;
    if (/^[-=_*~`]{1,2}$/.test(inner)) return true;       // the start of a rule, a fence or emphasis
    if (/^[*_]{3,}$/.test(inner)) return true;            // a rule, or the opening of bold italic text
    if (/^[-*_]\s+[-*_]$/.test(inner)) return true;       // "* *": a spaced rule or a bullet with emphasis
    if (/^\|+$/.test(inner)) return true;
    if (/^[-=]+$/.test(inner) && previous !== null && previous.trim() !== '' && !hasCellPipe(previous)) return true;
    return false;
  }

  /// A line made of one repeated rule character ("---", "* * *", "==="): a rule or a heading
  /// underline, which has no inline Markdown to complete.
  const isRuleLine = (line) => /^\s*([-=_*])(?:\s*\1)*\s*$/.test(line);

  /// Index of the line where the paragraph of the last line starts: emphasis may run over the
  /// soft line breaks of one paragraph, not over list items, rows or headings.
  function inlineContextStart(lines) {
    let start = lines.length - 1;
    while (start > 0) {
      const line = lines[start];
      if (BLOCK_PREFIX.exec(line)[1].trim() !== '' || startsWithPipe(line) || hasCellPipe(line)) break;
      start--;
    }
    return start;
  }

  function heal(text) {
    if (!text) return text;
    const { fenceOpen, tailStart } = locateTail(text);
    if (fenceOpen) {
      // The first one or two characters of the closing fence would be drawn as code.
      const lineStart = text.lastIndexOf('\n') + 1;
      return /^ {0,3}[`~]{1,2}$/.test(text.slice(lineStart)) && lineStart > 0 ? text.slice(0, lineStart) : text;
    }
    const head = text.slice(0, tailStart);
    const lines = text.slice(tailStart).split('\n');
    let endsWithNewline = false;
    if (lines.length > 1 && lines[lines.length - 1] === '') { lines.pop(); endsWithNewline = true; }
    if (lines.length === 1 && lines[0] === '') return text;

    const dropBareMarker = () => {
      if (endsWithNewline || lines.length === 0) return false;
      const previous = lines.length > 1 ? lines[lines.length - 2] : null;
      if (!isBareMarker(lines[lines.length - 1], previous)) return false;
      lines.pop();
      endsWithNewline = lines.length > 0;
      return true;
    };

    // 1. A marker without its text yet ("-", "#", "1.", "- [x").
    dropBareMarker();

    // 2. Inline Markdown of the paragraph (or the table cell) that is being written.
    if (lines.length) {
      const lastIndex = lines.length - 1;
      const lastLine = lines[lastIndex];
      if (!isRuleLine(lastLine) && !isDelimiterPrefix(lastLine)) {
        if (hasCellPipe(lastLine)) {
          const cut = lastCellStart(lastLine);
          lines[lastIndex] = lastLine.slice(0, cut) + healInline(lastLine.slice(cut));
        } else {
          const start = inlineContextStart(lines);
          const prefix = BLOCK_PREFIX.exec(lines[start])[1];
          const context = [lines[start].slice(prefix.length)].concat(lines.slice(start + 1)).join('\n');
          const healed = (prefix + healInline(context)).split('\n');
          lines.splice(start, lines.length - start, ...healed);
        }
        // "- **" is a bare "- " once its opening marker is left out.
        dropBareMarker();
      }
    }

    // 3. A table whose `| --- |` row is not there yet.
    if (lines.length) healTable(lines);

    return head + lines.join('\n') + (endsWithNewline ? '\n' : '');
  }

  // ---------------------------------------------------------------------------------------------
  // 2. Where the shown text may end
  // ---------------------------------------------------------------------------------------------

  // Scripts written without spaces between words: a cut after any of their characters is fine.
  const NO_SPACE_SCRIPT = /[　-ヿ㐀-䶿一-鿿豈-﫿＀-￯฀-໿က-႟ក-៿]/;
  // Characters that belong to the one before them.
  const JOINS_PREVIOUS = /[̀-ͯ‍︀-️゙゚\udc00-\udfff]/;
  const LONGEST_WAIT = 96; // characters without a place to cut (a long address) before cutting anyway

  function isCutPoint(text, index) {
    if (index <= 0 || index > text.length) return false;
    const before = text[index - 1];
    if (index === text.length) return isSpace(before);
    const after = text[index];
    if (isSpace(before)) return !isSpace(after);
    return NO_SPACE_SCRIPT.test(before) && !JOINS_PREVIOUS.test(after) && !/[*_~`=\])]/.test(after);
  }

  /// The furthest end of the shown text between `from` (what is shown) and `limit` (what the pace
  /// allows) that does not cut a word or a marker. Returns `from` when the text has to wait.
  function nextCut(text, from, limit, isComplete) {
    const end = Math.min(limit, text.length);
    if (isComplete && end >= text.length) return text.length;
    for (let index = end; index > from; index--) {
      if (isCutPoint(text, index)) return index;
    }
    if (end - from >= LONGEST_WAIT) {
      let index = end;
      while (index > from && JOINS_PREVIOUS.test(text[index] || '')) index--;
      return index;
    }
    return from;
  }

  // ---------------------------------------------------------------------------------------------
  // 3. Pace
  // ---------------------------------------------------------------------------------------------

  const DEFAULT_PACE = {
    lag: 0.22,          // seconds the shown text runs behind the received text
    minimumRate: 60,    // characters per second while text is arriving, so a short backlog does not crawl
    drain: 0.28,        // seconds to show what is left once the stream has ended
    drainRate: 240,     // characters per second at least, once the stream has ended
    firstWords: 40,     // characters that may be shown at once when nothing is on screen yet
    longestFrame: 0.1,  // a frame longer than this (a stalled page) is counted as this long
  };

  /// Decides, frame by frame, how much of the received text is shown. The network delivers text
  /// in bursts with pauses between them; the pacer shows it at the speed that empties its backlog
  /// in `lag` seconds, which follows the network closely and evens the bursts out.
  function createPacer(options) {
    const pace = Object.assign({}, DEFAULT_PACE, options || {});
    let target = '';
    let shown = 0;
    let budget = 0;
    let ended = false;
    let backlogAtEnd = 0;

    return {
      get target() { return target; },
      get shown() { return shown; },
      get isEnded() { return ended; },
      get isCaughtUp() { return shown >= target.length; },
      reset() { target = ''; shown = 0; budget = 0; ended = false; backlogAtEnd = 0; },
      receive(text, isComplete) {
        // The stream only grows. If it does not (a retry replaced the text), start over.
        if (!text.startsWith(target.slice(0, shown))) { shown = 0; budget = 0; }
        target = text;
        if (isComplete && !ended) { ended = true; backlogAtEnd = target.length - shown; }
      },
      /// Moves the shown text forward by `seconds` of pace. Returns the new length, or -1 when
      /// nothing changed.
      advance(seconds) {
        const backlog = target.length - shown;
        if (backlog <= 0) return -1;
        const elapsed = Math.min(Math.max(seconds, 0), pace.longestFrame);
        let rate = Math.max(pace.minimumRate, backlog / pace.lag);
        if (ended) rate = Math.max(rate, pace.drainRate, backlogAtEnd / pace.drain);
        budget += rate * elapsed;
        // The first words are not paced: they are what the reader is waiting for.
        if (shown === 0) budget = Math.max(budget, pace.firstWords);
        const cut = nextCut(target, shown, shown + Math.floor(budget), ended);
        if (cut <= shown) {
          budget = Math.min(budget, LONGEST_WAIT * 2);
          return -1;
        }
        budget = Math.max(0, budget - (cut - shown));
        shown = cut;
        return shown;
      },
      /// Shows everything that has been received (the page went to the background, or was told to stop).
      flush() { shown = target.length; budget = 0; return shown; },
    };
  }

  const api = { heal, healInline, locateTail, isCutPoint, nextCut, createPacer, DEFAULT_PACE };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  root.MarkdownStreaming = api;
})(typeof window !== 'undefined' ? window : globalThis);
