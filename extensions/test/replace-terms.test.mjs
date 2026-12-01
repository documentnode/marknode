import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import replaceTerms from '../examples/replace-terms/scripts/replace.js';
import findNextTerm from '../examples/replace-terms/scripts/find-next.js';

const shippedTermsMarkdown = readFileSync(new URL('../examples/replace-terms/data/terms.md', import.meta.url), 'utf8');
const MISSING_TABLE_MESSAGE = 'The dictionary data/terms.md has no table with Find and Replace with columns';

/** Parses the first GFM table of `markdown` into rows keyed by header, like extension.readTable. */
function readFirstTable(markdown) {
  const lines = markdown.split('\n');
  const headerIndex = lines.findIndex((line, index) => line.startsWith('|') && /^\|[\s|:-]+\|$/.test(lines[index + 1] ?? ''));
  if (headerIndex < 0) {
    throw Object.assign(new Error('no table'), { code: 'not-found' });
  }
  const cells = (line) => line.replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
  const headers = cells(lines[headerIndex]);
  const rows = [];
  for (const line of lines.slice(headerIndex + 2)) {
    if (!line.startsWith('|')) break;
    const values = cells(line);
    rows.push(Object.fromEntries(headers.map((header, index) => [header, values[index] ?? ''])));
  }
  return rows;
}

/**
 * Rust `regex` accepts a backslash only before punctuation it lists (or a known class letter);
 * the escapes this extension writes must all be of that kind. JavaScript is laxer, so check.
 */
function assertRustCompatiblePattern(pattern) {
  assert.ok(!/\\[^\\.+*?()|[\]{}^$#&\-~]/.test(pattern), `not valid in Rust regex: ${pattern}`);
}

function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

/**
 * A document of `text` with `doc.find` behaving as the app's: regex (Rust syntax, checked), whole
 * word, case, `skip: 'code'` (fenced blocks), a node's section (sections: indexPath -> [first, last line])
 * and the 1000 limit; it enforces the 1024-byte query and the 200-call limits.
 */
function createFakeContext({ text, termsMarkdown = shippedTermsMarkdown, sections = {}, target = null, selection = null, review = (items) => items }) {
  const lines = text.split('\n');
  const log = { queries: [], findOptions: [], reviews: [], replaceCalls: [], toasts: [], selects: [] };
  const context = {
    target,
    selection,
    extension: { readTable: (path) => { assert.equal(path, 'terms.md'); return readFirstTable(termsMarkdown); } },
    ui: {
      toast: (message) => log.toasts.push(message),
      review: (items, options) => { log.reviews.push({ items, options }); return review(items); },
      select: (range) => log.selects.push(range),
    },
    doc: {
      find(query, options = {}) {
        log.queries.push(query);
        log.findOptions.push(options);
        assert.ok(log.queries.length <= 200, 'more than 200 operation calls');
        assert.ok(Buffer.byteLength(query, 'utf8') <= 1024, 'query over 1 KiB');
        assert.equal(options.regex, true);
        assert.equal(options.wholeWord, true);
        assert.equal(options.skip, 'code');
        assertRustCompatiblePattern(query);
        const pattern = new RegExp(`\\b(?:${query})\\b`, options.caseSensitive ? 'g' : 'gi');
        const handle = options.node;
        const indexPath = handle === undefined ? undefined : (handle.node ?? handle).indexPath;
        const [firstLine, lastLine] = indexPath === undefined ? [0, lines.length - 1] : sections[indexPath];
        const matches = [];
        let inFence = false;
        lines.forEach((line, lineIndex) => {
          if (line.startsWith('```')) { inFence = !inFence; return; }
          if (inFence || lineIndex < firstLine || lineIndex > lastLine) return;
          for (const match of line.matchAll(pattern)) {
            matches.push({
              text: match[0],
              before: '', after: '', node: indexPath ?? null,
              groups: { byIndex: [...match].map((group) => group ?? ''), byName: {} },
              range: { version: 'v1', start: { line: lineIndex, column: match.index }, end: { line: lineIndex, column: match.index + match[0].length } },
            });
          }
        });
        const limit = options.limit ?? 1000;
        return { matches: matches.slice(0, limit), truncated: matches.length > limit, version: 'v1' };
      },
      replaceText: (edits) => { log.replaceCalls.push(edits); return { ranges: [], version: 'v2' }; },
    },
  };
  return { context, log };
}

const range = (line, startColumn, endColumn) => ({ version: 'v1', start: { line, column: startColumn }, end: { line, column: endColumn } });

test('the shipped dictionary parses to three terms with both case classes', async () => {
  const { context, log } = createFakeContext({ text: 'Marknode, Github and E-mail.' });
  await replaceTerms(context);
  const [{ items, options }] = log.reviews;
  assert.deepEqual(items.map((item) => [item.replacement, item.detail]), [['MarkNode', 'Product name'], ['GitHub', 'Product name'], ['email', 'House style']]);
  assert.deepEqual(options, { title: 'Replace terms', applyLabel: 'Replace' });
  assert.deepEqual(log.findOptions.map((options) => options.caseSensitive).sort(), [false, true]);
});

test('every spelling of a term is found and keeps its own range', async () => {
  const { context, log } = createFakeContext({ text: 'Mark Node and mark node and Marknode\nGit Hub' });
  await replaceTerms(context);
  const [{ items }] = log.reviews;
  assert.deepEqual(items.map((item) => item.range), [range(0, 0, 9), range(0, 14, 23), range(0, 28, 36), range(1, 0, 7)]);
  assert.deepEqual(items.map((item) => item.label), ['MarkNode', 'MarkNode', 'MarkNode', 'GitHub']);
});

test('a case-sensitive term does not match another capitalisation', async () => {
  const { context, log } = createFakeContext({ text: 'E-mail, e-mail, E-MAIL and github' });
  await replaceTerms(context);
  const [{ items }] = log.reviews;
  assert.deepEqual(items.map((item) => [item.replacement, item.range]), [
    ['email', range(0, 0, 6)], ['email', range(0, 8, 14)], ['GitHub', range(0, 27, 33)],
  ]);
});

test('a match already equal to its replacement is dropped, and none left shows the toast', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode and GitHub, no change needed' });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
  assert.equal(log.reviews.length, 0);
  assert.equal(log.replaceCalls.length, 0);
});

test('text in a code fence is not searched', async () => {
  const { context, log } = createFakeContext({ text: '```\nMarknode\n```\nMarknode' });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range), [range(3, 0, 8)]);
});

test('overlapping spellings keep the earlier and longer match', async () => {
  const termsMarkdown = ['| Find | Replace with |', '| --- | --- |', '| Mark Node | MN |', '| Mark; Node | Part |', '| Node Server | NS |'].join('\n');
  const { context, log } = createFakeContext({ text: 'Mark Node Server', termsMarkdown });
  await replaceTerms(context);
  // "Mark Node" (0-9) beats "Mark" (0-4) at the same start; "Node" (5-9) and "Node Server" (5-16) overlap it.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['MN', range(0, 0, 9)]]);
});

test('a query never exceeds 1 KiB and 400 spellings take under 20 calls', async () => {
  const spellings = Array.from({ length: 400 }, (_, index) => `Spelling-${index}.x`);
  const termsMarkdown = ['| Find | Replace with | Match case |', '| --- | --- | --- |', `| ${spellings.join('; ')} | Fixed | no |`].join('\n');
  const { context, log } = createFakeContext({ text: 'See Spelling-399.x and spelling-0.X here.', termsMarkdown });
  await replaceTerms(context);
  assert.ok(log.queries.length < 20, `${log.queries.length} calls`);
  assert.ok(log.queries.every((query) => Buffer.byteLength(query, 'utf8') <= 1024));
  assert.deepEqual(log.reviews[0].items.map((item) => item.range), [range(0, 4, 18), range(0, 23, 35)]);
});

test('a target limits the search to its section', async () => {
  const target = { node: { indexPath: '1' }, version: 'v1' };
  const { context, log } = createFakeContext({ text: '# A\nMarknode\n# B\nMarknode', sections: { 1: [2, 3] }, target });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range), [range(3, 0, 8)]);
  assert.ok(log.findOptions.every((options) => options.node === target));
});

test('the accepted items become exactly one replaceText', async () => {
  const { context, log } = createFakeContext({ text: 'Marknode Github Marknode', review: (items) => [items[0], items[2]] });
  await replaceTerms(context);
  assert.equal(log.replaceCalls.length, 1);
  assert.deepEqual(log.replaceCalls[0], [{ range: range(0, 0, 8), text: 'MarkNode' }, { range: range(0, 16, 24), text: 'MarkNode' }]);
});

test('a cancelled review writes nothing', async () => {
  const { context, log } = createFakeContext({ text: 'Marknode', review: () => null });
  await replaceTerms(context);
  assert.equal(log.replaceCalls.length, 0);
});

test('1001 changes review the first 1000 with the note', async () => {
  const { context, log } = createFakeContext({ text: Array.from({ length: 1001 }, () => 'Marknode').join('\n') });
  await replaceTerms(context);
  const [{ items, options }] = log.reviews;
  assert.equal(items.length, 1000);
  assert.equal(items[999].range.start.line, 999);
  assert.equal(options.note, 'Showing the first 1000; run again for the rest');
});

test('1000 changes carry no note', async () => {
  const { context, log } = createFakeContext({ text: Array.from({ length: 1000 }, () => 'Marknode').join('\n') });
  await replaceTerms(context);
  assert.equal(log.reviews[0].options.note, undefined);
});

const findNextText = 'Marknode first\nplain line\nGithub second and Git Hub third';
// Terms in document order: (0,0-8) (2,0-6) (2,18-25)

test('Find next term from a cursor selects the next term', async () => {
  const { context, log } = createFakeContext({ text: findNextText, selection: { range: range(0, 9, 9), text: '' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(2, 0, 6)]);
});

test('Find next term from a selected term selects the following term', async () => {
  const { context, log } = createFakeContext({ text: findNextText, selection: { range: range(2, 0, 6), text: 'Github' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(2, 18, 25)]);
});

test('Find next term at the last term wraps to the first', async () => {
  const { context, log } = createFakeContext({ text: findNextText, selection: { range: range(2, 18, 25), text: 'Git Hub' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
});

test('Find next term without a selection starts at the document start', async () => {
  const { context, log } = createFakeContext({ text: findNextText, selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
});

test('Find next term with no match shows the toast and selects nothing', async () => {
  const { context, log } = createFakeContext({ text: 'nothing here', selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.toasts, ['No terms found']);
  assert.equal(log.selects.length, 0);
});

test('both commands fail with the dictionary message when there is no Find / Replace with table', async () => {
  for (const termsMarkdown of ['# Terms\n\nNo table here.\n', '| Word | Other |\n| --- | --- |\n| a | b |\n']) {
    for (const command of [replaceTerms, findNextTerm]) {
      const { context } = createFakeContext({ text: 'Marknode', termsMarkdown });
      await assert.rejects(command(context), { message: MISSING_TABLE_MESSAGE });
    }
  }
});

test('header names are compared trimmed and without regard to case; empty rows are skipped', async () => {
  const termsMarkdown = ['| find | REPLACE WITH |', '| --- | --- |', '| colour | color |', '| | nothing |', '| x | |'].join('\n');
  const { context, log } = createFakeContext({ text: 'colour x', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.replacement), ['color']);
  assert.equal(log.reviews[0].items[0].detail, undefined);
});

test('a dictionary table without rows finds nothing', async () => {
  const termsMarkdown = '| Find | Replace with |\n| --- | --- |\n';
  const { context, log } = createFakeContext({ text: 'Marknode', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
  assert.equal(log.queries.length, 0);
});

test('spellings with regex metacharacters are escaped as literals in Rust syntax', async () => {
  const termsMarkdown = ['| Find | Replace with |', '| --- | --- |', '| a.b; c+d; e-f; g#h; i&j; k~l; m(n)x; o[p]x; q{r}x; s^tx; u$vx; w*x; y?x | OK |'].join('\n');
  const { context, log } = createFakeContext({ text: 'a.b axb c+d e-f g#h i&j k~l m(n)x o[p]x q{r}x s^tx u$vx w*x y?x wwx', termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 13);
});
