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

/**
 * The JavaScript source of a Rust `regex` pattern, with `caseInsensitive` the query's case-insensitive flag. JavaScript
 * RegExp has no inline flags (`(?-i:...)`), so the case folding is done here instead of by the `i` flag: every
 * literal that is under case-insensitivity becomes the class of its lower and upper case, every literal under a
 * `(?-i:...)` group (or in a case-sensitive query) stays exact, and the groups lose their flags. This is the same
 * semantics as Rust's `(?i)` with inline overrides for the constructs this extension writes (literals, escapes,
 * `|`, capturing and non-capturing groups, `(?-i:...)`, `[...]` classes under `(?-i:...)`); anything else throws,
 * so an unmodelled construct cannot pass unnoticed.
 */
function toJavaScriptPattern(rustPattern, caseInsensitive) {
  const escapeLiteral = (character) => character.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  const flagStack = [caseInsensitive];
  let source = '';
  for (let index = 0; index < rustPattern.length; index++) {
    const insensitive = flagStack[flagStack.length - 1];
    let character = rustPattern[index];
    if (character === '\\') {
      character = rustPattern[++index];
    } else if (character === '(') {
      const flagGroup = /^\(\?(-?)i:/.exec(rustPattern.slice(index));
      if (flagGroup !== null) {
        flagStack.push(flagGroup[1] === '');
        source += '(?:';
        index += flagGroup[0].length - 1;
      } else if (rustPattern.startsWith('(?:', index)) {
        flagStack.push(insensitive);
        source += '(?:';
        index += 2;
      } else {
        assert.ok(rustPattern[index + 1] !== '?', `unmodelled group at ${index}: ${rustPattern}`);
        flagStack.push(insensitive);
        source += '(';
      }
      continue;
    } else if (character === ')') {
      flagStack.pop();
      source += ')';
      continue;
    } else if (character === '|') {
      source += '|';
      continue;
    } else if (character === '[') {
      assert.equal(insensitive, false, `a class outside (?-i:) is not modelled: ${rustPattern}`);
      const close = rustPattern.indexOf(']', index);
      source += rustPattern.slice(index, close + 1).replace(/\\([^\\])/g, '\\$1');
      index = close;
      continue;
    }
    const variants = new Set([character, character.toLowerCase(), character.toUpperCase()].filter((variant) => variant.length === 1));
    source += insensitive && variants.size > 1 ? `[${[...variants].map(escapeLiteral).join('')}]` : escapeLiteral(character);
  }
  assert.equal(flagStack.length, 1, `unbalanced groups: ${rustPattern}`);
  return source;
}

function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

/**
 * A document of `text` with `doc.find` behaving as the app's: regex (Rust syntax, checked), whole
 * word, case, `skip: 'code'` (fenced blocks), a node's section (sections: indexPath -> [first, last line]),
 * the 1000 limit and the 40 units of line context before and after each match; `lines` (default: `text` split)
 * is the document, which `replaceText` edits. It counts every call the host counts (`find`, every `ui.*`,
 * `replaceText`; not `readTable`) in `log.calls` and enforces the 1024-byte query and 200-call limits.
 *
 * The regex model is faithful for ASCII text only: case-insensitive queries are modelled by `toJavaScriptPattern`
 * per UTF-16 unit (so no multi-unit or Unicode-only case folding), and JavaScript's `\b` is an ASCII word boundary
 * where Rust's is Unicode. The real Rust engine is not available to these tests.
 */
function createFakeContext({ text, lines = text.split('\n'), termsMarkdown = shippedTermsMarkdown, sections = {}, target = null, selection = null, review = (items) => items }) {
  const log = { queries: [], findOptions: [], reviews: [], replaceCalls: [], toasts: [], selects: [], calls: 0 };
  const countCall = () => {
    log.calls += 1;
    assert.ok(log.calls <= 200, 'more than 200 operation calls');
  };
  const context = {
    target,
    selection,
    extension: { readTable: (path) => { assert.equal(path, 'terms.md'); return readFirstTable(termsMarkdown); } },
    ui: {
      toast: (message) => { countCall(); log.toasts.push(message); },
      review: (items, options) => { countCall(); log.reviews.push({ items, options }); return review(items); },
      select: (range) => { countCall(); log.selects.push(range); },
    },
    doc: {
      find(query, options = {}) {
        countCall();
        log.queries.push(query);
        log.findOptions.push(options);
        assert.ok(Buffer.byteLength(query, 'utf8') <= 1024, 'query over 1 KiB');
        assert.equal(options.regex, true);
        assert.equal(options.wholeWord, true);
        assert.equal(options.skip, 'code');
        assertRustCompatiblePattern(query);
        const pattern = new RegExp(`\\b(?:${toJavaScriptPattern(query, !options.caseSensitive)})\\b`, 'g');
        const handle = options.node;
        const indexPath = handle === undefined ? undefined : (handle.node ?? handle).indexPath;
        const [firstLine, lastLine] = indexPath === undefined ? [0, lines.length - 1] : sections[indexPath];
        const matches = [];
        let inFence = false;
        lines.forEach((line, lineIndex) => {
          if (line.startsWith('```')) { inFence = !inFence; return; }
          if (inFence || lineIndex < firstLine || lineIndex > lastLine) return;
          for (const match of line.matchAll(pattern)) {
            const end = match.index + match[0].length;
            matches.push({
              text: match[0],
              before: line.slice(Math.max(0, match.index - 40), match.index), after: line.slice(end, end + 40), node: indexPath ?? null,
              groups: { byIndex: [...match].map((group) => group ?? ''), byName: {} },
              range: { version: 'v1', start: { line: lineIndex, column: match.index }, end: { line: lineIndex, column: end } },
            });
          }
        });
        const limit = options.limit ?? 1000;
        return { matches: matches.slice(0, limit), truncated: matches.length > limit, version: 'v1' };
      },
      replaceText: (edits) => {
        countCall();
        log.replaceCalls.push(edits);
        for (const { range, text: newText } of [...edits].sort((a, b) => comparePositions(b.range.start, a.range.start))) {
          assert.equal(range.start.line, range.end.line);
          const line = lines[range.start.line];
          lines[range.start.line] = line.slice(0, range.start.column) + newText + line.slice(range.end.column);
        }
        return { ranges: [], version: 'v2' };
      },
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

test('a query never exceeds 1 KiB and 400 spellings take under 20 calls, each reaching its own term across queries', async () => {
  const rows = Array.from({ length: 400 }, (_, index) => `| Spelling-${index}.x | Fixed-${index} | ${index % 2 === 0 ? 'no' : 'yes'} |`);
  const termsMarkdown = ['| Find | Replace with | Match case |', '| --- | --- | --- |', ...rows].join('\n');
  const { context, log } = createFakeContext({ text: 'See Spelling-399.x and spelling-0.X and spelling-398.X and Spelling-1.x here.', termsMarkdown });
  await replaceTerms(context);
  assert.ok(log.queries.length >= 2 && log.queries.length < 20, `${log.queries.length} calls`);
  assert.ok(log.queries.every((query) => Buffer.byteLength(query, 'utf8') <= 1024));
  // Spelling-399 and Spelling-1 are match-case (odd index); spelling-0 and spelling-398 are not.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range, item.replacement]), [
    [range(0, 4, 18), 'Fixed-399'], [range(0, 23, 35), 'Fixed-0'], [range(0, 40, 54), 'Fixed-398'], [range(0, 59, 71), 'Fixed-1'],
  ]);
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

function createLines(count, text) {
  return Array.from({ length: count }, () => text);
}

test('1500 wrong spellings: run again reviews the remaining 500 with no note, then nothing is left', async () => {
  const lines = createLines(1500, 'Marknode');
  const runs = [];
  for (let run = 1; run <= 3; run++) {
    const { context, log } = createFakeContext({ text: '', lines });
    await replaceTerms(context);
    runs.push(log);
  }
  assert.equal(runs[0].reviews[0].items.length, 1000);
  assert.equal(runs[0].reviews[0].options.note, 'Showing the first 1000; run again for the rest');
  assert.equal(runs[1].reviews[0].items.length, 500);
  assert.equal(runs[1].reviews[0].options.note, undefined);
  assert.deepEqual(runs[2].toasts, ['No terms to replace']);
  assert.ok(lines.every((line) => line === 'MarkNode'));
});

test('1000 correct spellings then 5 wrong ones review exactly the 5', async () => {
  const lines = [...createLines(1000, 'MarkNode'), ...createLines(5, 'Marknode')];
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [1000, 1001, 1002, 1003, 1004]);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('a spelling that is its replacement up to case matches every case variant except the replacement', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode marknode MARKNODE markNode Marknode MarkNodes GitHub github GITHUB' });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [
    ['MarkNode', 9], ['MarkNode', 18], ['MarkNode', 27], ['MarkNode', 36], ['GitHub', 62], ['GitHub', 69],
  ]);
});

test('Find next term past the 1000th match wraps to the first of the 1000 it can see', async () => {
  const { context, log } = createFakeContext({ text: createLines(1200, 'Marknode').join('\n'), selection: { range: range(1100, 0, 0), text: '' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
});

test('Find next term before the 1000th match still selects the next one', async () => {
  const { context, log } = createFakeContext({ text: createLines(1200, 'Marknode').join('\n'), selection: { range: range(998, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(999, 0, 8)]);
});

test('spellings are matched longest first even when the dictionary lists the shorter one first', async () => {
  const termsMarkdown = ['| Find | Replace with |', '| --- | --- |', '| Mark | M |', '| Mark Node | MN |'].join('\n');
  const { context, log } = createFakeContext({ text: 'Mark Node', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries, ['(Mark Node)|(Mark)']);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['MN', range(0, 0, 9)]]);
});

test('a too-long spelling is reported by name with the escaped size and limit', async () => {
  const longSpelling = `Long.${'x.'.repeat(400)}end`;
  const termsMarkdown = ['| Find | Replace with |', '| --- | --- |', '| short | S |', `| other; ${longSpelling} | L |`].join('\n');
  const { context } = createFakeContext({ text: 'x', termsMarkdown });
  await assert.rejects(replaceTerms(context), (error) => {
    assert.match(error.message, /The spelling "Long\.x\.x\./);
    assert.match(error.message, /search pattern is \d+ bytes/);
    assert.match(error.message, /over the 1024 byte limit/);
    assert.ok(!error.message.includes('other'));
    return true;
  });
});

/** A dictionary table from rows of [find, replace with, match case, note?]. */
function dictionary(rows) {
  return ['| Find | Replace with | Match case | Note |', '| --- | --- | --- | --- |', ...rows.map(([find, replacement, matchCase = 'no', note = '']) => `| ${find} | ${replacement} | ${matchCase} | ${note} |`)].join('\n');
}

const TOO_MANY_CORRECT_MESSAGE = 'The first 1000 matches need no change; run Replace terms on a smaller section to reach the rest';

test('the first pass searches every spelling plainly, including one equal to its replacement', async () => {
  const termsMarkdown = dictionary([['Marknode; MarkNode', 'MarkNode'], ['email; e-mail', 'email', 'yes']]);
  const { context, log } = createFakeContext({ text: 'MarkNode email', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries, ['(Marknode)|(MarkNode)', '(e\\-mail)|(email)']);
  assert.deepEqual(log.toasts, ['No terms to replace']);
});

test('an uncased replacement equal to a spelling is dropped after the search', async () => {
  const termsMarkdown = dictionary([['2024', '2024'], ['V-2; v2', 'v2']]);
  const { context, log } = createFakeContext({ text: '2024 V-2 v2 V2 v-2', termsMarkdown });
  await replaceTerms(context);
  // "V-2" and "v-2" match the spelling V-2; "V2" differs from the replacement "v2" only in case; "v2" is correct.
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.column), [5, 12, 15]);
});

test('a case-sensitive spelling equal to its replacement is dropped from the review', async () => {
  const termsMarkdown = dictionary([['email; e-mail', 'email', 'yes']]);
  const { context, log } = createFakeContext({ text: 'email e-mail Email', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range), [range(0, 6, 12)]);
});

test('a longer correct term shields a shorter spelling inside it (case-insensitive row)', async () => {
  const termsMarkdown = dictionary([['google docs; Google docs', 'Google Docs'], ['Docs', 'documents']]);
  const { context, log } = createFakeContext({ text: 'Open Google Docs and the Docs folder.', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['documents', range(0, 25, 29)]]);
});

test('a longer correct term shields a shorter spelling inside it and leaves nothing to replace', async () => {
  const termsMarkdown = dictionary([['Github.io; GitHub.io', 'github.io'], ['Github', 'GitHub']]);
  const { context, log } = createFakeContext({ text: 'Visit github.io today', termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, ['No terms to replace']);
});

test('an identity row protects the text it names from a shorter spelling', async () => {
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs', 'yes'], ['Docs', 'documents']]);
  const { context, log } = createFakeContext({ text: 'Open Google Docs and the Docs folder.', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['documents', range(0, 25, 29)]]);
});

test('400 spellings in the shape of the shipped dictionary take under 20 calls', async () => {
  const rows = Array.from({ length: 200 }, (_, index) => {
    const name = `Acme Widget Pro ${String(index).padStart(3, '0')}`;
    return [`${name.toLowerCase()}; ${name.replaceAll(' ', '')}`, name];
  });
  const text = 'acme widget pro 007 and Acme Widget Pro 008 and AcmeWidgetPro199';
  const { context, log } = createFakeContext({ text, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.ok(log.queries.length < 20, `${log.queries.length} find calls`);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['Acme Widget Pro 007', 0], ['Acme Widget Pro 199', 48]]);
});

test('a truncated query is searched again without correct text, and shielding still holds there', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['google docs; Google docs', 'Google Docs'], ['Docs', 'documents']]);
  const lines = ['Open Google Docs and the Docs folder.', ...createLines(1001, 'Marknode')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  const { items, options } = log.reviews[0];
  assert.equal(log.queries.length, 2, 'one first-pass query and its second pass');
  assert.ok(log.queries[1].includes('(?-i:'));
  // "Docs" inside the correct "Google Docs" is not proposed, "Docs" on its own is. The shielded match used a slot of
  // the 1000-match window, so 998 Marknode lines follow, and more may remain.
  assert.deepEqual(items.slice(0, 2).map((item) => [item.replacement, item.range]), [['documents', range(0, 25, 29)], ['MarkNode', range(1, 0, 8)]]);
  assert.equal(items.length, 999);
  assert.equal(options.note, 'Showing the first 1000; run again for the rest');
});

test('1500 wrong spellings: run again reviews the remaining 500 with no note, then nothing is left', async () => {
  const lines = createLines(1500, 'Marknode');
  const runs = [];
  for (let run = 1; run <= 3; run++) {
    const { context, log } = createFakeContext({ text: '', lines });
    await replaceTerms(context);
    runs.push(log);
  }
  assert.equal(runs[0].reviews[0].items.length, 1000);
  assert.equal(runs[0].reviews[0].options.note, 'Showing the first 1000; run again for the rest');
  assert.equal(runs[1].reviews[0].items.length, 500);
  assert.equal(runs[1].reviews[0].options.note, undefined);
  assert.deepEqual(runs[2].toasts, ['No terms to replace']);
  assert.ok(lines.every((line) => line === 'MarkNode'));
});

test('1000 correct spellings then 5 wrong ones review exactly the 5', async () => {
  const lines = [...createLines(1000, 'MarkNode'), ...createLines(5, 'Marknode')];
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [1000, 1001, 1002, 1003, 1004]);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('a replacement too long for the exclusion form leaves the window full of correct text and says so', async () => {
  // 40 letters: its exclusion group is over 1 KiB (29 or more cased letters), so the plain spelling is searched again.
  const termsMarkdown = dictionary([['A'.repeat(40), 'a'.repeat(40)]]);
  const lines = [...createLines(1000, 'a'.repeat(40)), ...createLines(5, 'A'.repeat(40))];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('28 cased letters still fit the exclusion form; 29 do not', async () => {
  for (const [letters, fits] of [[28, true], [29, false]]) {
    const termsMarkdown = dictionary([['A'.repeat(letters), 'a'.repeat(letters)]]);
    const lines = [...createLines(1000, 'a'.repeat(letters)), ...createLines(5, 'A'.repeat(letters))];
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
    await replaceTerms(context);
    assert.equal(log.reviews.length, fits ? 1 : 0, `${letters} letters`);
  }
});

test('with a truncated query the list is the first changes in document order, not later matches of other queries', async () => {
  // The window of the first query ends at line 999. Line 1200 holds a change it never saw, so "Zeta" at line 1300 is not next.
  const termsMarkdown = dictionary([['A'.repeat(40), 'a'.repeat(40)], ['Zeta', 'ZETA', 'yes']]);
  const lines = createLines(1400, 'a'.repeat(40));
  lines.splice(500, 5, ...createLines(5, 'A'.repeat(40)));
  lines[1200] = 'A'.repeat(40);
  lines[1300] = 'Zeta';
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [500, 501, 502, 503, 504]);
  assert.equal(log.reviews[0].options.note, 'Showing the first 1000; run again for the rest');
});

test('the exclusion form does not add a case variant that does not fold to the letter (dotless i)', async () => {
  const termsMarkdown = dictionary([['xıx', 'xıx']]);
  const lines = [...createLines(1000, 'xıx'), 'xıX'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries[1], '((?-i:X)ıx|(?-i:xıX))');
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [1000]);
});

test('Find next term selects text that is already correct', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode and GitHub\nMarknode', selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
});

test('Find next term finds text that is already correct and wraps over it', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode and GitHub', selection: { range: range(0, 13, 19), text: 'GitHub' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
  assert.equal(log.toasts.length, 0);
});

test('Find next term does not skip over matches a truncated query did not see', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(1200, 'Marknode'), 'Zeta'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown, selection: { range: range(998, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(999, 0, 8)]);
  const past = createFakeContext({ text: '', lines, termsMarkdown, selection: { range: range(999, 0, 8), text: 'Marknode' } });
  await findNextTerm(past.context);
  // Line 1200 ("Zeta") is later than the last match the truncated query saw, so it is not offered; the list wraps.
  assert.deepEqual(past.log.selects, [range(0, 0, 8)]);
});

/** A dictionary of `count` spellings that each fill a query of their own (about 900 bytes), the first ones matching `matchingText`. */
function bigSpellingDictionary(count, extraRows = []) {
  const rows = Array.from({ length: count }, (_, index) => [`${String(index).padStart(3, '0')}${'w'.repeat(900)}`, `R${index}`]);
  return dictionary([...rows, ...extraRows]);
}

test('Replace terms makes at most 200 calls: 198 queries plus the review and the write are allowed, 199 are refused', async () => {
  const fits = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(198) });
  await replaceTerms(fits.context);
  assert.equal(fits.log.queries.length, 198);
  assert.equal(fits.log.calls, 200);
  assert.equal(fits.log.replaceCalls.length, 1);

  const refused = createFakeContext({ text: 'x', termsMarkdown: bigSpellingDictionary(199) });
  await assert.rejects(replaceTerms(refused.context), /needs 199 searches, but a run can make at most 198/);
  assert.equal(refused.log.calls, 0);
});

test('Find next term makes at most 200 calls: 199 queries plus the selection are allowed, 200 are refused', async () => {
  const fits = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(199) });
  await findNextTerm(fits.context);
  assert.equal(fits.log.calls, 200);
  assert.equal(fits.log.selects.length, 1);

  const refused = createFakeContext({ text: 'x', termsMarkdown: bigSpellingDictionary(200) });
  await assert.rejects(findNextTerm(refused.context), /needs 200 searches, but a run can make at most 199/);
  assert.equal(refused.log.calls, 0);
});

test('the second pass runs only when it fits the budget left after the review and the write', async () => {
  // The Marknode spelling joins the last big query; its exclusion form no longer fits there, so the second pass needs 2 queries.
  const lines = [...createLines(1000, 'MarkNode'), ...createLines(5, 'Marknode')];
  const fitsCase = createFakeContext({ text: '', lines: [...lines], termsMarkdown: bigSpellingDictionary(196, [['Marknode', 'MarkNode']]) });
  await replaceTerms(fitsCase.context);
  assert.equal(fitsCase.log.queries.length, 196 + 2);
  assert.equal(fitsCase.log.calls, 196 + 2 + 2);
  assert.equal(fitsCase.log.reviews[0].items.length, 5);

  const tooTight = createFakeContext({ text: '', lines: [...lines], termsMarkdown: bigSpellingDictionary(197, [['Marknode', 'MarkNode']]) });
  await replaceTerms(tooTight.context);
  assert.equal(tooTight.log.queries.length, 197, 'no second pass');
  assert.equal(tooTight.log.reviews.length, 0);
  assert.deepEqual(tooTight.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('a dictionary whose every spelling is its replacement searches and finds nothing to replace', async () => {
  const termsMarkdown = dictionary([['email', 'email', 'yes'], ['42', '42']]);
  const { context, log } = createFakeContext({ text: 'email 42', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
});

test('the case-insensitive fake keeps (?-i:) groups exact', () => {
  const source = toJavaScriptPattern('(?-i:m)arknode|(ab)', true);
  const pattern = new RegExp(`^(?:${source})$`);
  assert.ok(pattern.test('mARKNODE') && pattern.test('mark node'.replace(' ', '')) && pattern.test('AB'));
  assert.ok(!pattern.test('Marknode'));
});
