// Tests of the streaming helpers of the Markdown page. Run with: node --test Tests/
const test = require('node:test');
const assert = require('node:assert/strict');
const { heal, nextCut, isCutPoint, createPacer } = require('../Sources/MarkdownWebView/Resources/markdown-streaming.js');

test('finished Markdown is left as it is', () => {
  for (const text of [
    'Plain text.',
    'A **bold** and *italic* and `code` line.',
    '# Title\n\nParagraph.\n\n- one\n- two\n',
    '| a | b |\n| --- | --- |\n| 1 | 2 |\n',
    'A [link](https://example.com) here.',
    '5 * 3 = 15 and snake_case_word and 2 < 3',
    '---\n\nAfter the rule.',
    'Text\n\n',
  ]) assert.equal(heal(text), text);
});

test('emphasis that is still open is closed', () => {
  assert.equal(heal('This is **bold te'), 'This is **bold te**');
  assert.equal(heal('This is *italic te'), 'This is *italic te*');
  assert.equal(heal('This is ***both'), 'This is ***both***');
  assert.equal(heal('This is __bold'), 'This is __bold__');
  assert.equal(heal('This is ~~struck'), 'This is ~~struck~~');
  assert.equal(heal('This is ==marked'), 'This is ==marked==');
  assert.equal(heal('**bold with *italic in'), '**bold with *italic in***');
});

test('closing markers go before the white space at the end', () => {
  assert.equal(heal('This is **bold text '), 'This is **bold text** ');
  assert.equal(heal('Run `git commit -m '), 'Run `git commit -m` ');
});

test('a marker without its text yet is not shown', () => {
  assert.equal(heal('Here is the **'), 'Here is the ');
  assert.equal(heal('Here is the *'), 'Here is the ');
  assert.equal(heal('Result: `'), 'Result: ');
  assert.equal(heal('**bold*'), '**bold**');          // half of the closing marker
  assert.equal(heal('~~struck~'), '~~struck~~');
  assert.equal(heal('A trailing escape \\'), 'A trailing escape ');
});

test('code spans', () => {
  assert.equal(heal('Use `let x'), 'Use `let x`');
  assert.equal(heal('Use `a` and `b'), 'Use `a` and `b`');
  assert.equal(heal('In code `**not bold'), 'In code `**not bold`');
});

test('links and images', () => {
  assert.equal(heal('See [the docs'), 'See the docs');
  assert.equal(heal('See [the docs]'), 'See the docs');
  assert.equal(heal('See [the docs](https://exa'), 'See the docs');
  assert.equal(heal('See [the docs](https://example.com) now'), 'See [the docs](https://example.com) now');
  assert.equal(heal('Look ![a cat](https://exa'), 'Look ');
  assert.equal(heal('A list [1] of things'), 'A list [1] of things');
});

test('a block marker alone on the last line waits for its text', () => {
  assert.equal(heal('Intro:\n-'), 'Intro:\n');             // would turn "Intro:" into a heading
  assert.equal(heal('Intro:\n- '), 'Intro:\n');
  assert.equal(heal('Intro:\n\n#'), 'Intro:\n\n');
  assert.equal(heal('Intro:\n\n## '), 'Intro:\n\n');
  assert.equal(heal('Intro:\n\n1.'), 'Intro:\n\n');
  assert.equal(heal('Intro:\n\n>'), 'Intro:\n\n');
  assert.equal(heal('- one\n- **'), '- one\n');
  assert.equal(heal('- [x] done\n- [ '), '- [x] done\n');
  assert.equal(heal('Text\n--'), 'Text\n');
  assert.equal(heal('Text\n\n---'), 'Text\n\n---');         // a rule
  assert.equal(heal('Text\n---\n'), 'Text\n---\n');         // a finished line is the author's
});

test('list items and headings keep their marker', () => {
  assert.equal(heal('- first **bold'), '- first **bold**');
  assert.equal(heal('1. first *it'), '1. first *it*');
  assert.equal(heal('## Title with `co'), '## Title with `co`');
  assert.equal(heal('> quote **bo'), '> quote **bo**');
  // Emphasis of an earlier item is not paired with the last one.
  assert.equal(heal('- a **b\n- c **d'), '- a **b\n- c **d**');
});

test('a table gets its delimiter row while its header arrives', () => {
  assert.equal(heal('| Metric'), '| Metric |\n| --- |');
  assert.equal(heal('| Metric | Last week'), '| Metric | Last week |\n| --- | --- |');
  assert.equal(heal('| Metric | Last week |\n'), '| Metric | Last week |\n| --- | --- |\n');
  assert.equal(heal('| Metric | Last week |\n|'), '| Metric | Last week |\n| --- | --- |\n');
  assert.equal(heal('| Metric | Last week |\n| --- | -'), '| Metric | Last week |\n| --- | --- |');
  assert.equal(heal('| Metric | **Las'), '| Metric | **Las** |\n| --- | --- |');
  assert.equal(heal('|'), '');
});

test('a table that has its delimiter row is left alone', () => {
  const table = '| a | b |\n|:--|--:|\n| 1 | **2';
  assert.equal(heal(table), '| a | b |\n|:--|--:|\n| 1 | **2**');
  assert.equal(heal('| a | b |\n| --- | --- |\n|'), '| a | b |\n| --- | --- |\n');
});

test('code fences', () => {
  const open = 'Text\n\n```swift\nlet a = "**x';
  assert.equal(heal(open), open);                           // an open fence is drawn as a code block
  assert.equal(heal('Text\n\n```swift\nlet a = 1\n``'), 'Text\n\n```swift\nlet a = 1\n');
  assert.equal(heal('```\ncode\n```\n\nAfter **bo'), '```\ncode\n```\n\nAfter **bo**');
});

test('only the last block is touched', () => {
  assert.equal(heal('An unclosed **marker\n\nNext paragraph'), 'An unclosed **marker\n\nNext paragraph');
});

test('the shown text ends between words', () => {
  const text = 'Hello brave new world';
  assert.equal(nextCut(text, 0, 8, false), 6);              // "Hello "
  assert.equal(nextCut(text, 6, 9, false), 6);              // "brave" does not fit yet
  assert.equal(nextCut(text, 6, 13, false), 12);
  assert.equal(nextCut(text, 12, 99, false), 16);           // "world" may still grow
  assert.equal(nextCut(text, 12, 99, true), text.length);   // the stream has ended
  assert.equal(isCutPoint('日本語のテキスト', 3), true);      // no spaces between words
  assert.equal(isCutPoint('a 😀 b', 3), false);              // not inside a surrogate pair
});

test('the pacer shows everything, in order, and ends with the whole text', () => {
  const pacer = createPacer();
  const text = 'The quick brown fox jumps over the lazy dog. '.repeat(20);
  let shown = 0;
  for (let frame = 0, sent = 0; frame < 2000; frame++) {
    sent = Math.min(text.length, sent + 19);                // about 1 150 characters a second
    pacer.receive(text.slice(0, sent), sent === text.length);
    const now = pacer.advance(1 / 60);
    if (now >= 0) { assert.ok(now > shown); shown = now; }
    if (pacer.isEnded && pacer.isCaughtUp) break;
  }
  assert.equal(shown, text.length);
});

test('a text that does not continue the shown one starts over', () => {
  const pacer = createPacer();
  pacer.receive('First answer that is shown. ', false);
  pacer.advance(1);
  assert.ok(pacer.shown > 0);
  pacer.receive('Another', false);
  assert.equal(pacer.shown, 0);
});
