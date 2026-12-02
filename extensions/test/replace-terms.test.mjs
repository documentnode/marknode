import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock } from 'node:test';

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
  // `\b` (a word boundary) is the one letter escape this extension writes, for a replacement that is searched without the whole-word option.
  assert.ok(!/\\[^\\.+*?()|[\]{}^$#&\-~b]/.test(pattern), `not valid in Rust regex: ${pattern}`);
}

/**
 * The JavaScript source of a Rust `regex` pattern, with `caseInsensitive` the query's case-insensitive flag. JavaScript
 * RegExp has no inline flags (`(?-i:...)`), so the case folding is done here instead of by the `i` flag: every
 * literal that is under case-insensitivity becomes the class of its lower and upper case, every literal under a
 * `(?-i:...)` group (or in a case-sensitive query) stays exact, and the groups lose their flags. This is the same
 * semantics as Rust's `(?i)` with inline overrides for the constructs this extension writes (literals, escapes, `\b`,
 * `|`, capturing and non-capturing groups, `(?-i:...)`, `[...]` classes under `(?-i:...)`); anything else throws,
 * so an unmodelled construct cannot pass unnoticed.
 */
const WORD_CHARACTER_CLASS = '[\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}]';
/** Rust's `\b` (Unicode): between a word character and a character that is none, or the start or end of the text. */
const UNICODE_WORD_BOUNDARY = `(?:(?<=${WORD_CHARACTER_CLASS})(?!${WORD_CHARACTER_CLASS})|(?<!${WORD_CHARACTER_CLASS})(?=${WORD_CHARACTER_CLASS}))`;

function toJavaScriptPattern(rustPattern, caseInsensitive) {
  // For a RegExp in unicode mode: a `-` outside a class is no syntax character, and `\-` is refused there.
  const escapeLiteral = (character) => character.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const flagStack = [caseInsensitive];
  let source = '';
  for (let index = 0; index < rustPattern.length; index++) {
    const insensitive = flagStack[flagStack.length - 1];
    let character = rustPattern[index];
    if (character === '\\') {
      character = rustPattern[++index];
      if (character === 'b') {
        source += UNICODE_WORD_BOUNDARY;
        continue;
      }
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
 * the `limit` option (1 to 1000, as the app's find; `ignoreFindLimit` returns every match instead, as the reference for
 * what a search without a limit would find) and the 40 units of line context before and after each match; `lines` (default: `text` split)
 * is the document, which `replaceText` edits. It counts every call the host counts (`find`, every `ui.*`,
 * `replaceText`; not `readTable`) in `log.calls` and enforces the 1024-byte query and 200-call limits.
 *
 * The regex model is faithful for text whose letters have a single-unit lower and upper case: case-insensitive queries
 * are modelled by `toJavaScriptPattern` per UTF-16 unit (so no multi-unit or Unicode-only case folding), and `\b` is
 * the Unicode word boundary of Rust (`UNICODE_WORD_BOUNDARY`: Alphabetic, Mark, Nd, Pc and Join_Control are word
 * characters), which is what the extension's `isWordCharacter` assumes. The real Rust engine is not available to
 * these tests; it was compared with this model by hand (see doc/testing/replace-terms-example.md).
 */
function createFakeContext({ text, lines = text.split('\n'), termsMarkdown = shippedTermsMarkdown, sections = {}, target = null, selection = null, review = (items) => items, ignoreFindLimit = false }) {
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
        assert.equal(typeof options.wholeWord, 'boolean');
        assert.equal(options.skip, 'code');
        assertRustCompatiblePattern(query);
        const source = toJavaScriptPattern(query, !options.caseSensitive);
        const pattern = new RegExp(options.wholeWord ? `${UNICODE_WORD_BOUNDARY}(?:${source})${UNICODE_WORD_BOUNDARY}` : `(?:${source})`, 'gu');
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
        assert.ok(options.limit === undefined || (Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= 1000), `limit ${options.limit} is refused by doc.find`);
        const limit = ignoreFindLimit ? Infinity : options.limit ?? 1000;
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
  // The spellings of the ignore-case rows, those of them that are their replacement up to case (`Marknode`, `Github`), the match-case spellings and the exact replacement `email`.
  assert.deepEqual(log.findOptions.map((options) => options.caseSensitive).sort(), [false, false, true, true]);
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
  // The replacements, searched as correct text, are implicit spellings of their rows in a query of their own.
  assert.deepEqual(log.queries, ['(Mark Node)|(Mark)', '(MN)|(M)']);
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
/** The queries of a run, each once: a query searched again with a larger limit is one query. */
function distinctQueries(log) {
  return [...new Set(log.queries)];
}

function dictionary(rows) {
  return ['| Find | Replace with | Match case | Note |', '| --- | --- | --- | --- |', ...rows.map(([find, replacement, matchCase = 'no', note = '']) => `| ${find} | ${replacement} | ${matchCase} | ${note} |`)].join('\n');
}

const TOO_MANY_CORRECT_MESSAGE = 'The first 1000 matches need no change; run Replace terms on a smaller section to reach the rest';
const TIME_LIMIT = 'the time a command may take';
const CALLS_LIMIT = 'the number of operation calls a command may make';
const stoppedEarlyToast = (limit) => `The search stopped early to stay within ${limit}, before finding a change; run Replace terms on a smaller section`;
const stoppedEarlyNote = (shown, limit) => `Showing the first ${shown}; the search stopped early to stay within ${limit}. Run again for the rest`;

test('the first pass searches every spelling plainly, including one equal to its replacement', async () => {
  const termsMarkdown = dictionary([['Marknode; MarkNode', 'MarkNode'], ['email; e-mail', 'email', 'yes']]);
  const { context, log } = createFakeContext({ text: 'MarkNode email', termsMarkdown });
  await replaceTerms(context);
  // "MarkNode" as correct text is not an entry of its own: the row's spelling "MarkNode" (without case) already matches it.
  // So is `email`, the exact replacement of its row: a spelling equal to its replacement is correct text, in a query apart from the spellings (`e-mail`).
  assert.deepEqual(log.queries, ['(Marknode)|(MarkNode)', '(e\\-mail)', '(email)']);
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
  const queries = distinctQueries(log);
  // The spelling `Docs`, the query of the correct text (`Marknode`, `google docs`, the replacement `documents`) and its second pass.
  assert.equal(queries.length, 3);
  assert.ok(queries[2].includes('(?-i:'));
  // "Docs" inside the correct "Google Docs" is not proposed, "Docs" on its own is. The spelling `Docs` is in a query of its own, so the shielded
  // match does not use a slot of the window of the truncated query: 999 Marknode lines follow, and more remain.
  assert.deepEqual(items.slice(0, 2).map((item) => [item.replacement, item.range]), [['documents', range(0, 25, 29)], ['MarkNode', range(1, 0, 8)]]);
  assert.equal(items.length, 1000);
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
  assert.equal(log.reviews[0].options.note, 'Showing the first 5; run again for the rest');
});

test('the exclusion form does not add a case variant that does not fold to the letter (dotless i)', async () => {
  const termsMarkdown = dictionary([['xıx', 'xıx']]);
  const lines = [...createLines(1000, 'xıx'), 'xıX'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries[2], '((?-i:X)ıx|(?-i:xıX))');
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

/**
 * A dictionary of `count` spellings that each fill a query of their own (about 900 bytes), all replaced by `R`.
 * Replace terms searches the replacements too (as correct text), which here adds one more query to `count`.
 */
function bigSpellingDictionary(count, extraRows = []) {
  const rows = Array.from({ length: count }, (_, index) => [`${String(index).padStart(3, '0')}${'w'.repeat(900)}`, 'R']);
  return dictionary([...rows, ...extraRows]);
}

test('Replace terms makes at most 200 calls: 198 queries (197 spellings, the replacement is one more) plus the review and the write are allowed, 199 are refused', async () => {
  const fits = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(197) });
  await replaceTerms(fits.context);
  assert.equal(fits.log.queries.length, 198);
  assert.equal(fits.log.calls, 200);
  assert.equal(fits.log.replaceCalls.length, 1);

  const refused = createFakeContext({ text: 'x', termsMarkdown: bigSpellingDictionary(198) });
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
  // The big spellings fill a query each, and the correct text (the replacement `R` and `Marknode`, its replacement up to case) is one query more: the second pass of that one is a single query.
  const lines = [...createLines(1000, 'MarkNode'), ...createLines(5, 'Marknode')];
  const fitsCase = createFakeContext({ text: '', lines: [...lines], termsMarkdown: bigSpellingDictionary(196, [['Marknode', 'MarkNode']]) });
  await replaceTerms(fitsCase.context);
  assert.equal(fitsCase.log.queries.length, 196 + 1 + 1);
  assert.equal(fitsCase.log.calls, 196 + 1 + 1 + 2);
  assert.equal(fitsCase.log.reviews[0].items.length, 5);

  const tooTight = createFakeContext({ text: '', lines: [...lines], termsMarkdown: bigSpellingDictionary(197, [['Marknode', 'MarkNode']]) });
  await replaceTerms(tooTight.context);
  assert.equal(tooTight.log.queries.length, 197 + 1, 'no second pass');
  assert.equal(tooTight.log.reviews.length, 0);
  assert.deepEqual(tooTight.log.toasts, [stoppedEarlyToast(CALLS_LIMIT)], 'the second pass was skipped for lack of calls, and the toast says so');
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

/** `count` lines of `perLine` copies of `text` joined by spaces, then `lastLine`. */
function repeatedTextThenLine(count, text, lastLine, perLine = 10) {
  return [...Array.from({ length: count / perLine }, () => Array(perLine).fill(text).join(' ')), lastLine];
}

const COUNTS_BELOW_AND_ABOVE_WINDOW = [990, 1100];

test('a replacement is correct text: a spelling inside it is not proposed there, and a run again finds nothing', async () => {
  const termsMarkdown = dictionary([['Node; NodeJS; node js', 'Node.js', 'yes', 'Product name']]);
  const lines = ['Install Node.js and NodeJS.'];
  const first = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(first.context);
  assert.deepEqual(first.log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Node.js', range(0, 20, 26)]]);
  assert.equal(lines[0], 'Install Node.js and Node.js.');
  const again = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(again.context);
  assert.deepEqual(again.log.toasts, ['No terms to replace']);
});

test('a row for a spelling inside another row\'s replacement leaves that replacement alone', async () => {
  const termsMarkdown = dictionary([['GDocs', 'Google Docs'], ['Docs', 'documents']]);
  const { context, log } = createFakeContext({ text: 'Open Google Docs and GDocs, not the Docs.', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Google Docs', range(0, 21, 26)], ['documents', range(0, 36, 40)]]);
});

test('Find next term does not search the replacements: it selects a spelling, not correct text before it', async () => {
  const termsMarkdown = dictionary([['GDocs', 'Google Docs']]);
  const { context, log } = createFakeContext({ text: 'Google Docs and GDocs', termsMarkdown, selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.queries, ['(GDocs)']);
  assert.deepEqual(log.selects, [range(0, 16, 21)]);
});

test('a replacement longer than the query limit is not searched as correct text and does not fail the run', async () => {
  const longReplacement = `Long.${'x.'.repeat(600)}end`;
  const termsMarkdown = dictionary([['short', longReplacement]]);
  const { context, log } = createFakeContext({ text: 'a short b', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries, ['(short)']);
  assert.equal(log.reviews[0].items.length, 1);
});

test('a spelling repeated in two rows belongs to the first row in every pass, so run again does not swap it back', async () => {
  const termsMarkdown = dictionary([['Desktop', 'Desktop', 'no', 'Product name'], ['Desktop; Desk top', 'desktop', 'no', 'Generic']]);
  const lines = repeatedTextThenLine(1100, 'Desktop', 'the desktop and the DESKTOP and Desk top');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  const last = lines.length - 1;
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range.start.line, item.replacement, item.range.start.column]), [
    [last, 'Desktop', 4], [last, 'Desktop', 20], [last, 'desktop', 32],
  ]);
});

test('a spelling that differs only by case from one of an earlier row is dropped; the same row keeps both', async () => {
  const termsMarkdown = dictionary([['Marknode; marknode', 'MarkNode'], ['MARKNODE', 'markNode'], ['Github', 'GitHub', 'yes'], ['Github', 'Git Hub', 'yes']]);
  const { context, log } = createFakeContext({ text: 'marknode MARKNODE Github', termsMarkdown });
  await replaceTerms(context);
  // Ignore case: MARKNODE of the second row is dropped, and so is its replacement markNode (it differs only by case from
  // a spelling of the first row). Match case: the second Github is dropped; the rest are the replacements.
  assert.deepEqual(log.queries, ['(Marknode)|(marknode)', '(Github)', '(Git Hub)|(GitHub)']);
  assert.deepEqual(log.reviews[0].items.map((item) => item.replacement), ['MarkNode', 'MarkNode', 'GitHub']);
});

test('two rows matching one range pick the same row whether or not the first pass came back truncated', async () => {
  // "github" (ignore case) and "Github" (match case, already correct) both match "Github": the ignore-case row comes first.
  const termsMarkdown = dictionary([['github', 'GitHub'], ['Github', 'Github', 'yes']]);
  const small = createFakeContext({ text: '', lines: ['Github'], termsMarkdown });
  await replaceTerms(small.context);
  // 600 lines of correct "GitHub" fill the window of the ignore-case query, so it is searched again without them.
  const big = createFakeContext({ text: '', lines: ['Github', ...createLines(600, 'GitHub'), ...createLines(1001, 'GITHUB')], termsMarkdown });
  await replaceTerms(big.context);
  assert.deepEqual(small.log.reviews[0].items.map((item) => [item.replacement, item.range.start.line]), [['GitHub', 0]]);
  assert.equal(distinctQueries(big.log).length, 3);
  assert.deepEqual(big.log.reviews[0].items.slice(0, 2).map((item) => [item.replacement, item.range.start.line]), [['GitHub', 0], ['GitHub', 601]]);
});

test('correct text that a spelling can start inside and end beyond stays plain in the second pass, and the run says so', async () => {
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs Editor', 'Docs editor'], ['Editor Pro', 'EditorPro']]);
  const [below, above] = COUNTS_BELOW_AND_ABOVE_WINDOW.map((count) => repeatedTextThenLine(count, 'Google Docs', 'Open it in Google Docs Editor Pro today.'));
  const small = createFakeContext({ text: '', lines: below, termsMarkdown });
  await replaceTerms(small.context);
  assert.deepEqual(small.log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['EditorPro', 23]]);
  // "Docs Editor" would match inside the left-out "Google Docs" and consume "Editor", losing "Editor Pro": not left out.
  const big = createFakeContext({ text: '', lines: above, termsMarkdown });
  await replaceTerms(big.context);
  assert.equal(big.log.reviews.length, 0);
  assert.deepEqual(big.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('the spelling that can start inside correct text is found among hundreds of spellings that begin like it', async () => {
  // 300 spellings `Dock 000`..`Dock 299`, `Doc` and `Docz 1` sort around `Docs Editor`, the only one that begins with the tail `Docs` of `Google Docs` and is longer.
  const filler = Array.from({ length: 300 }, (_, index) => [`Dock ${String(index).padStart(3, '0')}`, `Dock${index}`]);
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs Editor', 'Docs editor'], ['Editor Pro', 'EditorPro'], ...filler, ['Doc', 'Document'], ['Docz 1', 'Docz1']]);
  const [, above] = COUNTS_BELOW_AND_ABOVE_WINDOW.map((count) => repeatedTextThenLine(count, 'Google Docs', 'Open it in Google Docs Editor Pro today.'));
  const big = createFakeContext({ text: '', lines: above, termsMarkdown });
  await replaceTerms(big.context);
  assert.equal(big.log.reviews.length, 0);
  assert.deepEqual(big.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('the query of the implicit replacements, dense with correct text, is searched again without it: the spelling after 1100 correct lines is reached', async () => {
  // `Google Docs` is the implicit spelling of the row, in a query of its own with no spelling: it holds 1100 correct matches (more than the window), `gdocs` follows.
  const termsMarkdown = dictionary([['gdocs', 'Google Docs']]);
  const lines = [...createLines(1100, 'Google Docs'), 'Use gdocs now.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Google Docs', range(1100, 4, 9)]]);
  assert.equal(log.reviews[0].options.note, undefined);
  assert.ok(distinctQueries(log).some((query) => query.includes('(?-i:')), 'the implicit spelling was searched again as the variants of the replacement except the replacement');
});

test('correct text that overlaps another correct text at its end stays plain in the second pass', async () => {
  const termsMarkdown = dictionary([['Visual Studio', 'Visual Studio'], ['Studio Code', 'VS Code'], ['Code Review', 'code review'], ['Review Board', 'ReviewBoard']]);
  const [below, above] = COUNTS_BELOW_AND_ABOVE_WINDOW.map((count) => repeatedTextThenLine(count, 'Visual Studio', 'Use Visual Studio Code Review Board.'));
  const small = createFakeContext({ text: '', lines: below, termsMarkdown });
  await replaceTerms(small.context);
  assert.deepEqual(small.log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['code review', 18]]);
  const big = createFakeContext({ text: '', lines: above, termsMarkdown });
  await replaceTerms(big.context);
  assert.equal(big.log.reviews.length, 0);
  assert.deepEqual(big.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('a correct text that repeats itself ("Bora Bora" before "Bora island") is found as correct text beside the one it overlaps, in either pass', async () => {
  const termsMarkdown = dictionary([['Bora Bora', 'Bora Bora'], ['Bora island', 'Bora Bora island', 'yes']]);
  const [below, above] = COUNTS_BELOW_AND_ABOVE_WINDOW.map((count) => repeatedTextThenLine(count, 'Bora Bora', 'Fly to Bora Bora Bora island now.'));
  const small = createFakeContext({ text: '', lines: below, termsMarkdown });
  await replaceTerms(small.context);
  // The exact replacement `Bora Bora island` of the match-case row is in a query of its own: its match at the second `Bora`
  // lies inside the earlier `Bora Bora` and is dropped, and it consumes nothing. The spelling `Bora island` after it stands
  // inside that correct text (`isInsideOwnReplacement`), so nothing is proposed.
  assert.equal(small.log.reviews.length, 0);
  const big = createFakeContext({ text: '', lines: above, termsMarkdown });
  await replaceTerms(big.context);
  assert.equal(big.log.reviews.length, 0);
  assert.deepEqual(big.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('correct text is left out of the second pass when no spelling can start inside it and end beyond it, and shielded matches fill the window', async () => {
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs', 'documents']]);
  const lines = repeatedTextThenLine(1100, 'Google Docs', 'Share the Docs.');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  // The ignore-case query is truncated; its second pass leaves "Google Docs" out, but "Docs" inside each
  // occurrence is a shielded match that fills the window: the run says so rather than losing the "Docs" at the end.
  // The spelling `Docs`, the query of the correct text (`Google Docs`, a spelling that is its replacement, and the replacement `documents`) and its second pass.
  assert.equal(distinctQueries(log).length, 3);
  assert.ok(distinctQueries(log)[2].includes('(?-i:'));
  assert.deepEqual(log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

/**
 * Makes `Date.now` a clock that each `doc.find` of `context` advances by `findDurationMs`, for the time budget. Returns the function that restores the real clock.
 */
function useFakeClock(context, findDurationMs) {
  let nowMs = 1_000_000;
  const dateNow = mock.method(Date, 'now', () => nowMs);
  const find = context.doc.find;
  context.doc.find = (query, options) => {
    nowMs += findDurationMs;
    return find(query, options);
  };
  return () => dateNow.mock.restore();
}

/**
 * 1001 lines of two correct terms ("MarkNode" for the ignore-case row, two "Zeta" for the match-case row, which fill its
 * window to line 499), one line (600) with a wrong "Zeta2" that only the second pass of the match-case query reaches.
 */
function twoTruncatedQueriesDictionary() {
  // The correct `Mark Node` and `Node Zeta` overlap, so they are in two queries (with `Zeta`, which holds the start of neither): both are dense with correct text.
  const termsMarkdown = dictionary([['mark node', 'Mark Node'], ['node zeta', 'Node Zeta'], ['Zeta2', 'Zeta']]);
  const lines = createLines(1001, 'Mark Node Zeta');
  lines[600] = 'Mark Node Zeta2';
  return { termsMarkdown, lines };
}

async function runReplaceWithFakeClock(findDurationMs, { termsMarkdown, lines }) {
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  const restoreClock = useFakeClock(context, findDurationMs);
  try {
    await replaceTerms(context);
  } finally {
    restoreClock();
  }
  return log;
}

test('the second pass searches the earliest-truncated query first and stops starting searches past the time budget', async () => {
  // Three queries searched with a small limit, the two of correct text again with the limit 1000 (one search each); then the
  // query truncated first (`Mark Node` and `Zeta`: 2 matches a line, so at line 499) is searched again without its correct
  // `Zeta`. The other group, `Node Zeta`, is unchanged and already at the limit 1000: it is not searched again.
  const log = await runReplaceWithFakeClock(500, twoTruncatedQueriesDictionary());
  assert.equal(log.queries.length, 6);
  assert.deepEqual(log.findOptions.map((options) => options.limit), [48, 48, 48, 1000, 1000, 1000]);
  assert.ok(log.queries[5].startsWith('(mark node)|((?-i:z)eta'), log.queries[5]);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.line]), [['Zeta', 600]]);
  // 600 ms for each search: the fifth ends past the budget, the second pass is not started, and the list ends at line 499, before the change.
  const stopped = await runReplaceWithFakeClock(600, twoTruncatedQueriesDictionary());
  assert.equal(stopped.queries.length, 5);
  assert.equal(stopped.reviews.length, 0);
  assert.deepEqual(stopped.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('past the time budget after the first pass, no second pass runs and the first-pass result says so', async () => {
  const log = await runReplaceWithFakeClock(800, twoTruncatedQueriesDictionary());
  assert.equal(log.queries.length, 4);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('with the time to spare, both truncated queries are searched again', async () => {
  const log = await runReplaceWithFakeClock(10, twoTruncatedQueriesDictionary());
  assert.equal(log.queries.length, 6);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.line]), [['Zeta', 600]]);
  // `Node Zeta` begins inside `Mark Node` and ends beyond it, so its query keeps its correct text and stays truncated at line 999: the list may go on past it.
  assert.equal(log.reviews[0].options.note, 'Showing the first 1; run again for the rest');
});

test('a spelling equal to its replacement only by Unicode lowercasing is not taken for it: it is searched plainly, not lost', async () => {
  // "Straẞe" (capital sharp s) lowercases to "straße", but "ß" has no single-character other case: the exclusion
  // form of "Straße" would not match "Straẞe", so the spelling stays and the window says it is full of correct text.
  const termsMarkdown = dictionary([['Straẞe', 'Straße']]);
  const lines = [...createLines(1001, 'Straße'), 'Straẞe'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('a replacement that starts with a non-word character shields a spelling inside it, also at the start of a line', async () => {
  const termsMarkdown = dictionary([['.net platform', '.NET Platform'], ['NET', 'Net']]);
  const { context, log } = createFakeContext({ text: '', lines: ['.NET Platform', 'in .NET Platform and ASP.NET Platform, but NET'], termsMarkdown });
  await replaceTerms(context);
  // The `NET` of the correct text is not proposed (it would become `.Net Platform`); the standalone one is.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Net', range(1, 43, 46)]]);
});

test('a replacement that ends with a non-word character shields a spelling inside it, also at the end of a line', async () => {
  const termsMarkdown = dictionary([['ver 2.', 'Ver 2.'], ['Ver', 'Version']]);
  const { context, log } = createFakeContext({ text: '', lines: ['Ver 2.', 'Ver 2. and Ver 2.5 and Ver'], termsMarkdown });
  await replaceTerms(context);
  // `Ver` in `Ver 2.5` is not inside the correct text (`2.5` goes on): `Ver 2.` there is a prefix, shielded too, as it ends in a non-word character.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Version', range(1, 23, 26)]]);
});

test('a correct row that wins a tie at one range still wins it when the second pass leaves its text out', async () => {
  // "Google" is correct for the ignore-case row, which comes first, and a wrong spelling of the match-case row: no change.
  const termsMarkdown = dictionary([['Google', 'Google'], ['Google', 'Zed', 'yes']]);
  const small = createFakeContext({ text: '', lines: ['Google'], termsMarkdown });
  await replaceTerms(small.context);
  assert.deepEqual(small.log.toasts, ['No terms to replace']);
  const big = createFakeContext({ text: '', lines: createLines(1001, 'Google'), termsMarkdown });
  await replaceTerms(big.context);
  assert.equal(big.log.reviews.length, 0);
  assert.deepEqual(big.log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

// ---- searches that grow: a small limit first, a larger one only for a truncated query ----------------------------

/** The `limit` of each search of `query`, in the order the run made them. */
function limitsOfQuery(log, query) {
  return log.findOptions.filter((_, index) => log.queries[index] === query).map((options) => options.limit);
}

test('the first search uses a small limit, so a document with few matches is searched once per query', async () => {
  const rows = Array.from({ length: 200 }, (_, index) => {
    const name = `Acme Widget Pro ${String(index).padStart(3, '0')}`;
    return [`${name.toLowerCase()}; ${name.replaceAll(' ', '')}`, name];
  });
  const { context, log } = createFakeContext({ text: 'acme widget pro 007 and Acme Widget Pro 008 and AcmeWidgetPro199', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  // 400 spellings in the ignore-case class; each replacement is matched by a spelling of its own row, so no replacement
  // entry is added and no second class: 16 queries (a few KiB of spellings), each searched once with the first limit.
  assert.ok(log.queries.length < 20, `${log.queries.length} find calls`);
  assert.equal(new Set(log.queries).size, log.queries.length);
  assert.ok(log.findOptions.every((options) => options.limit === 48 && options.caseSensitive === false));
  assert.equal(log.reviews[0].items.length, 2);
});

test('only a truncated query is searched again, with a larger limit each time; the others are searched once', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = createLines(2500, 'Marknode');
  lines[5] = 'Zeta';
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  const markNodeLimits = limitsOfQuery(log, '(Marknode)');
  assert.equal(markNodeLimits[0], 48);
  assert.ok(markNodeLimits.length >= 2 && markNodeLimits.every((limit, index) => index === 0 || limit > markNodeLimits[index - 1]), `limits ${markNodeLimits}`);
  assert.ok(markNodeLimits.every((limit) => limit <= 1000));
  assert.deepEqual(limitsOfQuery(log, '(Zeta)'), [48], 'the match-case query was not truncated: it is final after one search');
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), Array.from({ length: 1000 }, (_, index) => index));
  assert.equal(log.reviews[0].options.note, 'Showing the first 1000; run again for the rest');
});

test('a list that holds more than 1000 changes needs no second pass, though a query is still truncated', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(1000, 'Marknode'), ...createLines(1500, 'MarkNode')];
  lines.splice(0, 5, ...createLines(5, 'Marknode Zeta'));
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  // 1005 changes in the first 1000 lines, all before the last match of the ignore-case query (at its limit of 1000).
  assert.ok(log.queries.every((query) => !query.includes('(?-i:')), 'no second pass');
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.reviews[0].options.note, 'Showing the first 1000; run again for the rest');
});

test('exactly 1000 changes in front of 1500 correct matches are known to be all of them: no note', async () => {
  const lines = [...createLines(1000, 'Marknode'), ...createLines(1500, 'MarkNode')];
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  // The ignore-case query (at its limit of 1000, full of changes) is searched again without correct text to learn that nothing more remains.
  assert.ok(log.queries.some((query) => query.includes('(?-i:')), 'a second pass');
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('exactly 1000 changes with a later query that came back truncated at a small limit carry no note', async () => {
  // 1000 wrong "Marknode" lines, 1000 plain lines, then 60 correct "ZETA" lines: the match-case query is truncated at 48 and
  // its last match is after the 1000th change, but the 1001st change is not there.
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(1000, 'Marknode'), ...createLines(1000, 'plain'), ...createLines(60, 'ZETA')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.reviews[0].options.note, undefined);
  assert.equal(log.toasts.length, 0);
});

test('a document with 1000 changes in a few hundred lines is read to its 1000th change and no further', async () => {
  const lines = createLines(3000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 1000);
  // Four queries (the ignore-case spellings, the correct text of the ignore-case rows, the match-case spellings, the exact replacement), the dense one searched again at a larger limit and once more without correct text.
  assert.ok(log.queries.length <= 6, `${log.queries.length} searches for one dense query`);
  assert.ok(Math.max(...log.findOptions.map((options) => options.limit)) <= 1000);
});

test('a dictionary too big to search again starts at the largest limit; one that fits starts small', async () => {
  const fits = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(65) });
  await replaceTerms(fits.context);
  assert.equal(fits.log.queries.length, 66);
  assert.ok(fits.log.findOptions.every((options) => options.limit === 48));
  const tooBig = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(66) });
  await replaceTerms(tooBig.context);
  assert.equal(tooBig.log.queries.length, 67);
  assert.ok(tooBig.log.findOptions.every((options) => options.limit === 1000));
});

test('searches that grow still stay within 200 calls, the review and the write included', async () => {
  // 60 queries (about 900 bytes each), each with 70 wrong lines of its own: every query is truncated at the first limit.
  const count = 59;
  const words = Array.from({ length: count }, (_, index) => `${String(index).padStart(3, '0')}${'w'.repeat(900)}`);
  const termsMarkdown = dictionary(words.map((word) => [word, 'R']));
  const lines = Array.from({ length: 70 }, () => words.join('\n')).join('\n').split('\n');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.ok(log.calls <= 200);
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.replaceCalls.length, 1);
});

test('the list is cut where a query that stopped growing is truncated: later matches of other queries are not offered', async () => {
  // The ignore-case query is truncated at line 47 and not searched again (the clock is past the budget after the
  // first search of the three queries); the match-case "Zeta" at line 500 was found by a query that is not truncated, but a change of the first
  // query may lie between: it is not the next change.
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = createLines(200, 'Marknode');
  lines[500 - 300] = 'Marknode';
  lines.push(...createLines(300, 'plain'), 'Zeta');
  const log = await runReplaceWithFakeClock(1000, { termsMarkdown, lines });
  assert.equal(log.queries.length, 3);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), Array.from({ length: 48 }, (_, index) => index));
  assert.equal(log.reviews[0].options.note, stoppedEarlyNote(48, TIME_LIMIT));
});

test('a search that stops growing before it finds a change says so rather than that nothing is to replace', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const lines = [...createLines(1500, 'MarkNode'), 'Marknode'];
  const log = await runReplaceWithFakeClock(3000, { termsMarkdown, lines });
  assert.equal(log.queries.length, 1);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('growth stops starting searches past the time budget and the list is the first changes known', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(100, 'Marknode'), ...createLines(2000, 'MarkNode ZETA')];
  const log = await runReplaceWithFakeClock(800, { termsMarkdown, lines });
  // Round one: 3 searches (2400 ms); one search of the first query with a larger limit (3200 ms); no more.
  assert.equal(log.queries.length, 4);
  const lastLines = log.reviews[0].items.map((item) => item.range.start.line);
  assert.deepEqual(lastLines, Array.from({ length: 100 }, (_, index) => index));
  assert.equal(log.reviews[0].options.note, stoppedEarlyNote(100, TIME_LIMIT));
});

// ---- the replacement of a term that one of its own spellings already matches -----------------------------------------

/** The queries of a Replace terms run over a one-line document, as [caseSensitive, query]. */
async function replaceQueriesOf(rows) {
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  return log.queries.map((query, index) => [log.findOptions[index].caseSensitive, query]);
}

test('a replacement that a spelling of its own row matches without case gets no entry of its own; the exact replacement of a match-case row has one, apart from the spellings', async () => {
  assert.deepEqual(await replaceQueriesOf([['Marknode', 'MarkNode'], ['Github', 'GitHub', 'yes']]), [[false, '(Marknode)'], [true, '(Github)'], [true, '(GitHub)']]);
});

test('a replacement that only another row\'s spelling matches keeps its entry, in the class of its row', async () => {
  // Ignore case: `Docs` is the first row's spelling and the second row's replacement, entered as correct text in the query of the replacements
  // (a spelling dropped for overlapping may hide what its own query holds); the spelling wins the match at one range, being in the earlier query.
  const queries = await replaceQueriesOf([['Docs', 'documents'], ['gdocs', 'Docs']]);
  assert.deepEqual(queries, [[false, '(gdocs)|(Docs)'], [false, '(documents)|(Docs)']]);
  // Match case: the replacement stays exact in the match-case class, whatever the case class of another row's spelling.
  assert.deepEqual(await replaceQueriesOf([['Docs', 'documents'], ['gdocs', 'Docs', 'yes']]), [[false, '(Docs)'], [false, '(documents)'], [true, '(gdocs)'], [true, '(Docs)']]);
});

test('Find next term never searches replacements, so the rule does not apply to it', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode', termsMarkdown: dictionary([['Marknode', 'MarkNode']]), selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.queries, ['(Marknode)']);
});

// ---- the same result as searching with the largest limit everywhere --------------------------------------------------

/** A seeded pseudo-random generator (mulberry32), so a failing case can be reproduced. */
function createRandom(seed) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (below) => Math.floor(next() * below), pick: (array) => array[Math.floor(next() * array.length)] };
}

const WORD_STEMS = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma', 'kappa', 'theta', 'lambda', 'zeta'];

/** A random dictionary of single-word terms (no overlaps between spellings, short enough for the exclusion form) and a document of `lineCount` lines. */
function createRandomCase(random, lineCount) {
  const rows = WORD_STEMS.slice(0, 3 + random.int(6)).map((stem, index) => {
    const replacement = `${stem[0].toUpperCase()}${stem.slice(1)}${index}`;
    const matchCase = random.int(3) === 0;
    const spellings = [stem + index, replacement.toUpperCase(), `${stem}${index}x`].slice(0, 1 + random.int(3));
    if (random.int(2) === 0) {
      spellings.push(replacement);
    }
    return [spellings.join('; '), replacement, matchCase ? 'yes' : 'no'];
  });
  // Mostly wrong spellings, some correct text: a few hundred lines already hold 1000 changes.
  const choices = rows.flatMap(([spellings, replacement]) => [...spellings.split('; ').filter((spelling) => spelling !== replacement), ...spellings.split('; ').filter((spelling) => spelling !== replacement), replacement]);
  // Runs of lines dense in one kind of text (to truncate some queries and not others) mixed with sparse lines.
  const lines = [];
  while (lines.length < lineCount) {
    const runLength = 1 + random.int(Math.max(2, lineCount / 3));
    const dense = random.int(2) === 0 ? random.pick(choices) : null;
    for (let index = 0; index < runLength && lines.length < lineCount; index++) {
      const perLine = 1 + random.int(3);
      lines.push(Array.from({ length: perLine }, () => (dense !== null && random.int(4) !== 0 ? dense : random.pick(choices))).join(' and '));
    }
  }
  return { termsMarkdown: dictionary(rows), lines };
}

const RANDOM_CASE_SEEDS = Array.from({ length: 24 }, (_, index) => 1000 + index);

test('Replace terms proposes the same first 1000 changes as a search without any limit, over random dictionaries and documents', async () => {
  let casesOver1000 = 0;
  let casesGrown = 0;
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed);
    const { termsMarkdown, lines } = createRandomCase(random, 600 + random.int(2400));
    const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown, ignoreFindLimit: true });
    await replaceTerms(reference.context);
    const actual = createFakeContext({ text: '', lines: [...lines], termsMarkdown });
    await replaceTerms(actual.context);
    const toKey = (log) => (log.reviews.length === 0 ? [] : log.reviews[0].items.map((item) => `${item.range.start.line}:${item.range.start.column}:${item.replacement}`));
    const expectedKeys = toKey(reference.log).slice(0, 1000);
    assert.deepEqual(toKey(actual.log), expectedKeys, `seed ${seed}`);
    const overflowed = reference.log.reviews.length > 0 && reference.log.reviews[0].options.note !== undefined;
    casesOver1000 += overflowed ? 1 : 0;
    casesGrown += actual.log.queries.length > new Set(actual.log.queries).size ? 1 : 0;
    // The note both ways: present exactly when more than 1000 changes exist, so not for exactly 1000.
    assert.equal(actual.log.reviews[0]?.options.note, overflowed ? 'Showing the first 1000; run again for the rest' : undefined, `seed ${seed}`);
  }
  assert.ok(casesOver1000 >= 3 && casesGrown >= 3, `the random cases must exercise the growth: ${casesOver1000} over 1000 changes, ${casesGrown} grown`);
});

test('Find next term selects the same match as a search without any limit, from any selection, over random dictionaries and documents', async () => {
  let selectionsPastFirstRound = 0;
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed * 7);
    const { termsMarkdown, lines } = createRandomCase(random, 600 + random.int(2400));
    const selectionLines = [0, random.int(lines.length), random.int(lines.length), lines.length - 1];
    for (const [selectionIndex, line] of selectionLines.entries()) {
      // Half of the selections are inside the line, so some start after a match on their own line.
      const column = selectionIndex % 2 === 1 ? random.int(lines[line].length + 1) : 0;
      const selection = { range: range(line, column, column), text: '' };
      const reference = createFakeContext({ text: '', lines, termsMarkdown, selection, ignoreFindLimit: true });
      await findNextTerm(reference.context);
      const actual = createFakeContext({ text: '', lines, termsMarkdown, selection });
      await findNextTerm(actual.context);
      // The search without a limit sees every match, so it can select a match beyond the 1000th; the command looks at
      // the first 1000 only (and wraps to the first when none is at or after the selection).
      const referenceFirst1000 = createFakeContext({ text: '', lines, termsMarkdown, selection, ignoreFindLimit: true });
      referenceFirst1000.context.doc.find = ((find) => (query, options) => {
        const result = find(query, options);
        return { ...result, matches: result.matches.slice(0, 1000), truncated: result.truncated || result.matches.length > 1000 };
      })(referenceFirst1000.context.doc.find);
      await findNextTerm(referenceFirst1000.context);
      assert.deepEqual(actual.log.selects, referenceFirst1000.log.selects, `seed ${seed} line ${line} column ${column}`);
      selectionsPastFirstRound += actual.log.queries.length > new Set(actual.log.queries).size ? 1 : 0;
    }
  }
  assert.ok(selectionsPastFirstRound >= 3, `the random cases must exercise the growth: ${selectionsPastFirstRound}`);
});

test('Find next term from a selection far into a long document searches only as far as that selection', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(400, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(401, 0, 8)]);
  assert.ok(Math.max(...log.findOptions.map((options) => options.limit)) < 1000, `limits ${log.findOptions.map((options) => options.limit)}`);
});

test('Find next term past the last of the first 1000 matches wraps without searching every query to its end', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(3999, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
  assert.ok(log.calls <= 6, `${log.calls} calls`);
});

// ---- Find next term from a selection inside the first matches of a long line --------------------------------------

/** What Find next term selects from `selection`, with the real search and with a search that returns every match (limited to the first 1000 as the command sees them). */
async function findNextSelections(lines, termsMarkdown, selection) {
  const actual = createFakeContext({ text: '', lines, termsMarkdown, selection });
  await findNextTerm(actual.context);
  const reference = createFakeContext({ text: '', lines, termsMarkdown, selection, ignoreFindLimit: true });
  const findAll = reference.context.doc.find;
  reference.context.doc.find = (query, options) => {
    const result = findAll(query, options);
    return { ...result, matches: result.matches.slice(0, 1000), truncated: result.truncated || result.matches.length > 1000 };
  };
  await findNextTerm(reference.context);
  return { actual: actual.log, expected: reference.log };
}

test('Find next term selects the next match when the cursor is after the 49th of 100 matches on one line', async () => {
  // The first search returns 48 matches. A cursor on the same line after the 49th is not covered by them, and the
  // line ratio of the lines read to the cursor's line is 1: the search must still grow instead of wrapping to the start.
  const termsMarkdown = dictionary([['Github', 'GitHub']]);
  const lines = [Array.from({ length: 100 }, () => 'Github').join(' ')];
  const { actual } = await findNextSelections(lines, termsMarkdown, { range: range(0, 336, 342), text: 'Github' });
  assert.deepEqual(actual.selects, [range(0, 343, 349)]);
});

test('Find next term from each match end and the middle of a long line selects what a search without a limit selects', async () => {
  const termsMarkdown = dictionary([['Github', 'GitHub']]);
  for (const [lineCount, perLine] of [[1, 100], [1, 600], [30, 10], [3, 120]]) {
    const lines = Array.from({ length: lineCount }, () => Array.from({ length: perLine }, () => 'Github').join(' '));
    for (const line of [0, lineCount - 1]) {
      for (const matchIndex of [0, 46, 47, 48, 49, 50, 95, perLine - 1]) {
        const matchStart = matchIndex * 7;
        for (const column of [matchStart, matchStart + 6, matchStart + 3]) {
          const selection = { range: range(line, column, column), text: '' };
          const { actual, expected } = await findNextSelections(lines, termsMarkdown, selection);
          assert.deepEqual(actual.selects, expected.selects, `${lineCount} lines of ${perLine} matches, selection at ${line}:${column}`);
        }
      }
    }
  }
});

test('Find next term run again from the term it selected visits every term once before it wraps', async () => {
  const termsMarkdown = dictionary([['Marknode; Mark Node', 'MarkNode'], ['Github; Git Hub', 'GitHub']]);
  const lines = Array.from({ length: 30 }, (_, index) => `Line ${index}: Marknode, Github, Mark Node and Git Hub, then MarkNode with GitHub.`);
  const visited = [];
  let selection = null;
  for (let step = 0; step < 200; step++) {
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown, selection });
    await findNextTerm(context);
    const [selected] = log.selects;
    if (visited.length > 0 && comparePositions(selected.start, visited[0]) === 0) {
      break;
    }
    visited.push(selected.start);
    selection = { range: selected, text: '' };
  }
  assert.equal(visited.length, 30 * 6);
  assert.ok(visited.every((start, index) => index === 0 || comparePositions(visited[index - 1], start) < 0), 'in document order');
});

// ---- a search that stops early says why ------------------------------------------------------------------------------

test('a second pass that the time budget cuts leaves the list short and the note says the time stopped it', async () => {
  // 500 changes, 1100 correct matches that fill the window of the ignore-case query, 600 more changes only a second pass reaches.
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const lines = [...createLines(500, 'Marknode'), ...createLines(1100, 'MarkNode'), ...createLines(600, 'Marknode')];
  const log = await runReplaceWithFakeClock(1600, { termsMarkdown, lines });
  assert.equal(log.reviews[0].items.length, 500);
  assert.equal(log.reviews[0].options.note, stoppedEarlyNote(500, TIME_LIMIT));
  assert.ok(log.queries.every((query) => !query.includes('(?-i:')), 'no second pass');
});

test('the first search of a large dictionary stops starting searches past the time budget and finds nothing it can vouch for', async () => {
  // 67 queries start at the limit of 1000 matches, with no growth round to check the clock.
  const termsMarkdown = bigSpellingDictionary(66);
  const { context, log } = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown });
  const restoreClock = useFakeClock(context, 1500);
  try {
    await replaceTerms(context);
  } finally {
    restoreClock();
  }
  assert.equal(log.queries.length, 2);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('the time budget counts from the start of the command, not from the first search', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const { context, log } = createFakeContext({ text: '', lines: ['Marknode'], termsMarkdown });
  let nowMs = 1_000_000;
  const dateNow = mock.method(Date, 'now', () => nowMs);
  // Reading the dictionary takes 3.5 s: the clock has passed the budget before any search.
  const readTable = context.extension.readTable;
  context.extension.readTable = (path) => { nowMs += 3500; return readTable(path); };
  try {
    await replaceTerms(context);
  } finally {
    dateNow.mock.restore();
  }
  assert.equal(log.queries.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('Find next term whose search stopped before a term after the selection says so instead of wrapping', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(400, 0, 8), text: 'Marknode' } });
  const restoreClock = useFakeClock(context, 1500);
  try {
    await findNextTerm(context);
  } finally {
    restoreClock();
  }
  // Two queries searched (3000 ms), none grown: the first 48 matches end at line 47, before the selection.
  assert.equal(log.selects.length, 0);
  assert.deepEqual(log.toasts, [`The search stopped early to stay within ${TIME_LIMIT}, before finding a term after the selection`]);
});

test('Find next term whose search stopped early still selects a term after the selection that it did find', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(10, 0, 8), text: 'Marknode' } });
  const restoreClock = useFakeClock(context, 1500);
  try {
    await findNextTerm(context);
  } finally {
    restoreClock();
  }
  assert.deepEqual(log.selects, [range(11, 0, 8)]);
  assert.equal(log.toasts.length, 0);
});

test('Find next term whose first search was stopped by the time says so', async () => {
  const { context, log } = createFakeContext({ text: `000${'w'.repeat(900)}`, termsMarkdown: bigSpellingDictionary(199), selection: null });
  const restoreClock = useFakeClock(context, 1500);
  try {
    await findNextTerm(context);
  } finally {
    restoreClock();
  }
  assert.equal(log.queries.length, 2);
  assert.equal(log.selects.length, 0);
  assert.deepEqual(log.toasts, [`The search stopped early to stay within ${TIME_LIMIT}, before finding a term after the selection`]);
});

// ---- growth stops at the call budget -----------------------------------------------------------------------------------

test('growth stops when the next search would leave no calls for the review and the write', async () => {
  // 66 queries (the most that start at a small limit) whose growth needs a third round of all of them: the 198 searches
  // that leave two calls are made, and a 199th would not be.
  const padding = 'w'.repeat(440);
  const wrongSpelling = (index) => `q${String(index).padStart(2, '0')}${padding}`;
  const correctText = (index) => `p${String(index).padStart(2, '0')}${padding}`;
  const queryCount = 66;
  const termsMarkdown = dictionary(Array.from({ length: queryCount }, (_, index) => [`${correctText(index)}; ${wrongSpelling(index)}`, correctText(index)]));
  const lines = [];
  for (let line = 0; line < 48; line++) {
    lines.push(Array.from({ length: queryCount }, (_, index) => (line % 4 === 0 ? wrongSpelling(index) : correctText(index))).join(' '));
  }
  for (let line = 0; line < 100; line++) {
    lines.push(Array.from({ length: queryCount }, (_, index) => Array(5).fill(correctText(index)).join(' ')).join(' '));
  }
  lines.push(Array.from({ length: queryCount }, (_, index) => wrongSpelling(index)).join(' '));
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  // A clock that does not move: only the call budget can stop the growth.
  const dateNow = mock.method(Date, 'now', () => 1_000_000);
  try {
    await replaceTerms(context);
  } finally {
    dateNow.mock.restore();
  }
  assert.equal(new Set(log.queries).size, queryCount);
  assert.equal(log.queries.length, 198);
  assert.equal(log.calls, 200);
  assert.equal(log.reviews[0].options.note, stoppedEarlyNote(log.reviews[0].items.length, CALLS_LIMIT));
});

// ---- a replacement that begins or ends with a non-word character ------------------------------------------------------

/** Runs Replace terms, accepting everything, until a run proposes nothing; returns the lines then and the number of runs that proposed something. */
async function replaceUntilNothingIsProposed(lines, termsMarkdown, maxRuns = 8) {
  for (let run = 0; run < maxRuns; run++) {
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
    await replaceTerms(context);
    if (log.reviews.length === 0) {
      return { lines, proposingRuns: run };
    }
  }
  assert.fail(`still proposing after ${maxRuns} runs: ${JSON.stringify(lines)}`);
}

test('a replacement that starts with a non-word character is correct text where it stands alone: dotnet; NET -> .NET', async () => {
  const termsMarkdown = dictionary([['dotnet; NET', '.NET']]);
  const lines = ['Build it with .NET today, or dotnet, or ASP.NET, or NET.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown);
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Build it with .NET today, or .NET, or ASP.NET, or .NET.']);
});

test('a replacement that ends with a non-word character is correct text: Csharp; C -> C# (match case)', async () => {
  const termsMarkdown = dictionary([['Csharp; C', 'C#', 'yes']]);
  const lines = ['Written in C# and C and Csharp, not c.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown);
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Written in C# and C# and C#, not c.']);
});

test('a replacement with a non-word edge and a word edge: Yahoo; yahoo -> Yahoo!', async () => {
  const termsMarkdown = dictionary([['Yahoo; yahoo', 'Yahoo!', 'yes']]);
  const lines = ['Search with Yahoo! or yahoo.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown);
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Search with Yahoo! or Yahoo!.']);
});

test('the replacements with a non-word edge are searched in queries of their own without the whole-word option, `\\b` at the word edges only', async () => {
  const termsMarkdown = dictionary([['dotnet; NET', '.NET'], ['Csharp; C', 'C#', 'yes'], ['Yahoo', 'Yahoo!', 'yes'], ['hash', '#']]);
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown });
  await replaceTerms(context);
  const searches = log.queries.map((query, index) => [query, log.findOptions[index].caseSensitive, log.findOptions[index].wholeWord]);
  // The ignore-case rows' replacements (`.NET`, `#`) are searched without regard to case, the match-case rows' (`Yahoo!`, `C#`) exact.
  assert.deepEqual(searches.filter(([, , wholeWord]) => !wholeWord), [['(\\.NET\\b)|(\\#)', false, false], ['(\\bYahoo!)|(\\bC\\#)', true, false]]);
  assert.ok(searches.filter(([, , wholeWord]) => wholeWord).every(([query]) => !query.includes('\\b')));
});

test('Find next term searches no replacement, so none of them is searched without the whole-word option', async () => {
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary([['dotnet; NET', '.NET']]), selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.queries, ['(dotnet)|(NET)']);
  assert.ok(log.findOptions.every((options) => options.wholeWord));
});

test('a dictionary of terms with non-word edges reaches a fixed point, with the correct text left alone', async () => {
  const termsMarkdown = dictionary([
    ['dotnet; NET', '.NET'], ['Csharp; C', 'C#', 'yes'], ['Yahoo; yahoo', 'Yahoo!', 'yes'], ['cpp', 'C++', 'yes'], ['Qs', '(Q)', 'yes'], ['hello', 'Hello, world!'],
  ]);
  const lines = [
    '.NET dotnet NET C# C Csharp Yahoo! Yahoo yahoo C++ cpp (Q) Qs Hello, world! hello',
    'ASP.NET and .NET Core, C#9 and C++11, (Q)(Q) and Yahoo!!',
    ...createLines(70, 'dotnet .NET Csharp C# yahoo Yahoo! cpp C++ hello'),
  ];
  const expected = lines.map((line) => line);
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown);
  assert.equal(proposingRuns, 1, 'one run proposes every change; the next proposes nothing');
  assert.notDeepEqual(lines, expected);
  assert.ok(lines.every((line) => !line.includes('..NET') && !line.includes('C##') && !line.includes('!!!')), JSON.stringify(lines.slice(0, 2)));
});

test('a second pass leaves a replacement with a non-word edge out: 1100 of them do not fill the window', async () => {
  const termsMarkdown = dictionary([['dotnet', '.NET'], ['Github', 'GitHub']]);
  const lines = [...createLines(1100, 'Build with .NET'), 'dotnet and Github'];
  const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown, ignoreFindLimit: true });
  await replaceTerms(reference.context);
  const { context, log } = createFakeContext({ text: '', lines: [...lines], termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(reference.log.reviews[0].items.map((item) => item.range), [range(1100, 0, 6), range(1100, 11, 17)]);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range), reference.log.reviews[0].items.map((item) => item.range));
  assert.equal(log.reviews[0].options.note, undefined);
});

const EDGE_REPLACEMENTS = [(word) => `${word}#`, (word) => `.${word}`, (word) => `(${word})`, (word) => `${word}!`, (word) => `.${word}!`];

/**
 * A random dictionary whose replacements all begin or end with a non-word character (`Alpha0#`, `.Beta1`, `(Gamma2)`), in
 * documents dense in the correct text and in wrong spellings. With `withInnerSpelling` a spelling is also the replacement
 * without its edge (`Alpha0`), as `NET` is for `.NET`: it matches inside every correct text, so the documents are kept short
 * enough that no query is truncated at 1000 for that.
 */
function createRandomEdgeCase(random, lineCount, withInnerSpelling) {
  const rows = WORD_STEMS.slice(0, 3 + random.int(5)).map((stem, index) => {
    const word = `${stem[0].toUpperCase()}${stem.slice(1)}${index}`;
    const replacement = random.pick(EDGE_REPLACEMENTS)(word);
    const spellings = [`${stem}-${index}`, `${stem.toUpperCase()}-${index}`];
    if (withInnerSpelling) {
      spellings.push(word);
    }
    return [[...new Set(spellings)].join('; '), replacement, random.int(2) === 0 ? 'yes' : 'no'];
  });
  const choices = rows.flatMap(([spellings, replacement]) => [...spellings.split('; '), replacement, replacement]);
  const lines = [];
  while (lines.length < lineCount) {
    const runLength = 1 + random.int(Math.max(2, lineCount / 3));
    const dense = random.int(2) === 0 ? random.pick(choices) : null;
    for (let index = 0; index < runLength && lines.length < lineCount; index++) {
      const perLine = 1 + random.int(3);
      lines.push(Array.from({ length: perLine }, () => (dense !== null && random.int(4) !== 0 ? dense : random.pick(choices))).join(' and '));
    }
  }
  return { termsMarkdown: dictionary(rows), lines };
}

test('replacements with non-word edges: the same first 1000 changes as a search without any limit, in dense documents', async () => {
  let casesGrown = 0;
  let casesSecondPass = 0;
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed * 13);
    const { termsMarkdown, lines } = createRandomEdgeCase(random, 800 + random.int(2800), false);
    const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown, ignoreFindLimit: true });
    await replaceTerms(reference.context);
    const actual = createFakeContext({ text: '', lines: [...lines], termsMarkdown });
    await replaceTerms(actual.context);
    const toKeys = (log) => (log.reviews.length === 0 ? [] : log.reviews[0].items.map((item) => `${item.range.start.line}:${item.range.start.column}:${item.replacement}`));
    assert.deepEqual(toKeys(actual.log), toKeys(reference.log).slice(0, 1000), `seed ${seed}`);
    assert.equal(actual.log.reviews[0]?.options.note, reference.log.reviews[0]?.options.note, `seed ${seed}`);
    casesGrown += actual.log.queries.length > new Set(actual.log.queries).size ? 1 : 0;
    casesSecondPass += actual.log.queries.some((query) => query.includes('(?-i:')) || actual.log.findOptions.filter((options) => options.limit === 1000).length > 0 ? 1 : 0;
  }
  assert.ok(casesGrown >= 3 && casesSecondPass >= 3, `the random cases must exercise the growth: ${casesGrown} grown, ${casesSecondPass} at the largest limit`);
});

test('replacements with non-word edges and a spelling inside them: nothing is proposed inside correct text, and a run again finds nothing', async () => {
  for (const seed of RANDOM_CASE_SEEDS.slice(0, 12)) {
    const random = createRandom(seed * 17);
    const { termsMarkdown, lines } = createRandomEdgeCase(random, 300 + random.int(300), true);
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown, 12);
    assert.equal(proposingRuns, 1, `seed ${seed}: ${proposingRuns} runs proposed something`);
  }
});

test('the note counts the reviewed items when shielded matches fill the window of a truncated query', async () => {
  // Three changes, then 1100 lines whose `Docs` inside the correct `Google Docs` fill the 1000-match window of the `Docs` query.
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs', 'documents'], ['Marknode', 'MarkNode']]);
  const lines = ['Marknode', 'Marknode', 'Marknode', ...createLines(1100, 'Google Docs')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 3);
  assert.equal(log.reviews[0].options.note, 'Showing the first 3; run again for the rest');
});

// ---- the growth clamp is by position: a query may grow up to the last match of a query at the largest limit, on its line too --------

const SAME_LINE_CLAMP_TERMS = dictionary([['foo', 'FOO'], ['Bar', 'BAR', 'yes']]);

/**
 * Lines 0 to 4 hold 140 `foo` each (700 of the ignore-case query); line 5 holds 150 `Bar` (the match-case query, which ends
 * on this line) and then 400 `foo`, so the ignore-case query reaches its limit of 1000 on line 5 too, after the last `Bar`.
 * Both classes end on one line: a clamp by line would stop the `Bar` query's growth at its 80th or 134th match.
 */
function createSameLineClampLines() {
  return [
    ...Array.from({ length: 5 }, () => Array(140).fill('foo').join(' ')),
    [...Array(150).fill('Bar'), ...Array(400).fill('foo')].join(' '),
  ];
}

test('Find next term selects the next match when a query at the largest limit and another query end on one line', async () => {
  const lines = createSameLineClampLines();
  // The cursor is just after the 141st `Bar` of line 5; the next match is the 142nd (column 564).
  const selection = { range: range(5, 563, 563), text: '' };
  const { actual, expected } = await findNextSelections(lines, SAME_LINE_CLAMP_TERMS, selection);
  assert.deepEqual(expected.selects, [range(5, 564, 567)]);
  assert.deepEqual(actual.selects, expected.selects);
  assert.deepEqual(actual.toasts, []);
  // The `Bar` query ends on the line of the `foo` query's last match: it goes straight to the largest limit, not by steps of 16.
  const barLimits = limitsOfQuery(actual, '(Bar)');
  assert.equal(barLimits[barLimits.length - 1], 1000);
  assert.ok(actual.calls <= 10, `${actual.calls} calls, Bar limits ${barLimits}`);
});

test('Find next term from a selection after the last match of one query on the line where another ends selects what a search without a limit selects', async () => {
  for (const [lineCount, before, barCount] of [[5, 500, 150], [5, 850, 600], [8, 300, 300], [8, 700, 150]]) {
    const perLine = Math.floor(before / lineCount);
    const lines = Array.from({ length: lineCount }, (_, index) => Array(perLine + (index < before - perLine * lineCount ? 1 : 0)).fill('foo').join(' '));
    lines.push([...Array(barCount).fill('Bar'), ...Array(1100 - before).fill('foo')].join(' '));
    lines.push(...createLines(5, 'foo Bar foo Bar'));
    for (const barIndex of [20, 60, 100, barCount - 1]) {
      const column = 4 * barIndex + 3;
      const { actual, expected } = await findNextSelections(lines, SAME_LINE_CLAMP_TERMS, { range: range(lineCount, column, column), text: '' });
      assert.deepEqual(actual.selects, expected.selects, `${lineCount} lines, ${before} foo before, ${barCount} Bar, after Bar #${barIndex + 1}`);
      assert.deepEqual(actual.toasts, []);
    }
  }
});

test('Find next term run again from a selection inside the first 1000 matches visits every match of two classes once before it wraps', async () => {
  const lines = createSameLineClampLines();
  // The first 1000 of the 1250 matches in document order: lines 0 to 4 (700), the 150 `Bar` and 150 `foo` of line 5.
  const expectedStarts = [
    ...lines.slice(0, 5).flatMap((_, line) => Array.from({ length: 140 }, (_, index) => ({ line, column: 4 * index }))),
    ...Array.from({ length: 300 }, (_, index) => ({ line: 5, column: 4 * index })),
  ];
  assert.equal(expectedStarts.length, 1000);
  let selection = { range: { version: 'v1', start: expectedStarts[699], end: { line: 4, column: 4 * 139 + 3 } }, text: '' };
  for (let step = 700; step <= 1000; step++) {
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: SAME_LINE_CLAMP_TERMS, selection });
    await findNextTerm(context);
    assert.deepEqual(log.toasts, [], `step ${step}`);
    const [selected] = log.selects;
    assert.deepEqual(selected.start, expectedStarts[step % 1000], `step ${step}`);
    selection = { range: selected, text: '' };
  }
});

test('Replace terms with two classes that end on one line grows to the first 1000 changes without searching a query again at the same limit', async () => {
  // 500 `foo` on lines 0 to 4, then 300 `Bar` and 600 `foo` on line 5: the `Bar` query is truncated twice before it ends on the line where the `foo` query reaches its limit.
  const lines = [...Array.from({ length: 5 }, () => Array(100).fill('foo').join(' ')), [...Array(300).fill('Bar'), ...Array(600).fill('foo')].join(' ')];
  const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown: SAME_LINE_CLAMP_TERMS, ignoreFindLimit: true });
  await replaceTerms(reference.context);
  const { context, log } = createFakeContext({ text: '', lines: [...lines], termsMarkdown: SAME_LINE_CLAMP_TERMS });
  await replaceTerms(context);
  const toKeys = (reviewLog) => reviewLog.reviews[0].items.map((item) => `${item.range.start.line}:${item.range.start.column}:${item.replacement}`);
  assert.deepEqual(toKeys(log), toKeys(reference.log).slice(0, 1000));
  assert.deepEqual(limitsOfQuery(log, '(foo)'), [48, 1000], 'the foo query is not searched again for the same limit');
  assert.equal(log.findOptions.filter((options) => options.caseSensitive).at(-1).limit, 1000, 'the Bar query ends on the line of the foo query: it goes to the largest limit');
  assert.ok(log.queries.every((query) => !query.includes('(?-i:')), 'no second pass was needed');
});

test('a query whose last match is on the line of the clamp but after its position is not searched again: the clamp compares positions, not lines', async () => {
  // 500 `foo` on lines 0 to 4 and 600 on line 5, then 500 `Bar` after them on line 5: the `foo` query grows to the largest limit and its 1000th
  // match is on line 5; the `Bar` query ends on that line too (a limit of 264 reaches only its 264th), but after the 1000th `foo`, so a further
  // search of it can add nothing to the list that is cut at that match.
  const lines = [...Array.from({ length: 5 }, () => Array(100).fill('foo').join(' ')), [...Array(600).fill('foo'), ...Array(500).fill('Bar')].join(' ')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: SAME_LINE_CLAMP_TERMS });
  await replaceTerms(context);
  assert.deepEqual(limitsOfQuery(log, '(foo)'), [48, 1000]);
  // The search at 1000 is the second pass of the truncated query, which has nothing to leave out and so is the same query: growth stopped at 264.
  assert.deepEqual(limitsOfQuery(log, '(Bar)'), [48, 264, 1000]);
  assert.equal(log.reviews[0].items.length, 1000);
});

// ---- Find next term whose known matches end before the selection while a query was cut ------------------------------------------

test('Find next term says so, instead of wrapping, when a query at the largest limit leaves a list that ends before the selection', async () => {
  // `Node` (ignore case) and `Node Node` (match case) on 1200 lines of `Node Node`: the 1000 matches of the first query are
  // 500 lines, which are only 500 entries of the list, so the list ends at line 499 while the document goes on.
  const termsMarkdown = dictionary([['Node', 'Node.js'], ['Node Node', 'NN', 'yes']]);
  const lines = createLines(1200, 'Node Node');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown, selection: { range: range(499, 9, 9), text: '' } });
  await findNextTerm(context);
  assert.equal(log.selects.length, 0);
  assert.deepEqual(log.toasts, ['Found no term after the selection among the 500 terms the search could read before a query reached its limit of 1000 matches']);
});

// ---- Find next term: the time budget counts from the start of the command ---------------------------------------------------------

test('Find next term counts the time budget from the start of the command, not from the first search', async () => {
  const { context, log } = createFakeContext({ text: '', lines: ['Marknode'], termsMarkdown: dictionary([['Marknode', 'MarkNode']]), selection: null });
  let nowMs = 1_000_000;
  const dateNow = mock.method(Date, 'now', () => nowMs);
  // Reading the dictionary takes 3.5 s: the clock has passed the budget before any search.
  const readTable = context.extension.readTable;
  context.extension.readTable = (path) => { nowMs += 3500; return readTable(path); };
  try {
    await findNextTerm(context);
  } finally {
    dateNow.mock.restore();
  }
  assert.equal(log.queries.length, 0);
  assert.deepEqual(log.toasts, [`The search stopped early to stay within ${TIME_LIMIT}, before finding a term after the selection`]);
});

// ---- the time stops a second-pass group between its queries ----------------------------------------------------------------------

test('a time budget used up between the queries of one rebuilt second-pass group is reported as the time, and the group is not used', async () => {
  // 30 spellings that are their replacement up to case: each becomes a group of every other case variant, which together need
  // several queries. The first query of the group takes 3.1 s, so the next one is not started.
  const rows = Array.from({ length: 30 }, (_, index) => [`abcdefgh${String(index).padStart(2, '0')}`, `Abcdefgh${String(index).padStart(2, '0')}`]);
  const lines = [...createLines(1100, 'Abcdefgh00 text'), 'abcdefgh01 wrong'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  let nowMs = 1_000_000;
  const dateNow = mock.method(Date, 'now', () => nowMs);
  const find = context.doc.find;
  let secondPassSearches = 0;
  context.doc.find = (query, options) => {
    if (query.includes('(?-i:')) {
      secondPassSearches += 1;
      nowMs += 3100;
    }
    return find(query, options);
  };
  try {
    await replaceTerms(context);
  } finally {
    dateNow.mock.restore();
  }
  assert.equal(secondPassSearches, 1);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

// ---- whole-word shields at the ends of a line ----------------------------------------------------------------------------------------

test('a left-out correct text with a non-word edge is not a shield at the start or end of a line, where a whole-word search does not match it', async () => {
  // A spelling that is its own replacement and begins or ends with punctuation (`.` and `!`, different so that neither can start inside the other) matches only glued to a word character, so
  // at the start or end of a line it matches nothing, and a spelling inside it is proposed there. Its group is too long to
  // get the entry without the whole-word option (which would match it standing alone), so it is a whole-word text.
  const startText = `.${'p'.repeat(1020)}`;
  const endText = `${'q'.repeat(1020)}!`;
  const termsMarkdown = dictionary([[startText, startText, 'yes'], ['p'.repeat(1020), 'P', 'yes'], [endText, endText, 'yes'], ['q'.repeat(1020), 'Q', 'yes']]);
  // The two lines come first: the spellings inside the texts match inside every one of the 1100 lines after them (a limit of the README).
  const lines = [startText, endText, ...createLines(1100, `a${startText} ${endText}x`)];
  const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown, ignoreFindLimit: true });
  await replaceTerms(reference.context);
  const { context, log } = createFakeContext({ text: '', lines: [...lines], termsMarkdown });
  await replaceTerms(context);
  const firstItems = (reviewLog) => reviewLog.reviews[0].items.slice(0, 2).map((item) => [item.range.start.line, item.range.start.column, item.replacement]);
  assert.deepEqual(firstItems(reference.log), [[0, 1, 'P'], [1, 0, 'Q']]);
  assert.deepEqual(firstItems(log), firstItems(reference.log));
});

// ---- the order of the queries of replacements with a non-word edge --------------------------------------------------------------------

test('a replacement with a non-word edge is searched after every spelling, so at one range the spelling wins', async () => {
  // `.net` is a spelling of the first row and the (ignore-case) replacement of the second: both match `.NET` of `ASP.NET`.
  const termsMarkdown = dictionary([['.net', 'dotNET'], ['dotnet', '.NET']]);
  const { context, log } = createFakeContext({ text: 'Built on ASP.NET today.', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.findOptions.map((options) => options.wholeWord), [true, true, false], 'the whole-word queries first, then the one without the whole-word option');
  assert.deepEqual(log.queries, ['(dotnet)|(\\.net)', '(dotNET)', '(\\.NET\\b)']);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range.start.column, item.range.end.column, item.replacement]), [[12, 16, 'dotNET']]);
});

test('the queries of ignore-case rows come before those of match-case rows, the replacements with a non-word edge of each class last in it', async () => {
  const termsMarkdown = dictionary([['Csharp', 'C#', 'yes'], ['dotnet', '.NET']]);
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.queries.slice(-3), ['(\\.NET\\b)', '(Csharp)', '(\\bC\\#)']);
  assert.deepEqual(log.findOptions.slice(-3).map((options) => options.caseSensitive), [false, true, true]);
});

// ---- a replacement of an ignore-case row is an implicit spelling of that row ---------------------------------------------------------------

/** Replaces until nothing is proposed; returns the lines as they ended, with the number of runs that proposed something. */
async function replaceTextToFixedPoint(rows, text) {
  const lines = [text];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  return { text: lines[0], proposingRuns };
}

test('a case variant of the replacement of an ignore-case row is replaced whole: NET -> .NET', async () => {
  const { text, proposingRuns } = await replaceTextToFixedPoint([['NET', '.NET']], 'Built on ASP.net and .Net, now .NET.');
  assert.equal(text, 'Built on ASP.NET and .NET, now .NET.');
  assert.equal(proposingRuns, 1);
});

test('a case variant of a replacement that contains a spelling: Node; NodeJS; node js -> Node.js', async () => {
  const { text, proposingRuns } = await replaceTextToFixedPoint([['Node; NodeJS; node js', 'Node.js']], 'Install node.js, then Node.js.');
  assert.equal(text, 'Install Node.js, then Node.js.');
  assert.equal(proposingRuns, 1);
});

test('a case variant of a replacement that ends with a non-word character: yahoo -> Yahoo!', async () => {
  const { text, proposingRuns } = await replaceTextToFixedPoint([['yahoo', 'Yahoo!']], 'Search YAHOO! and yahoo and Yahoo! and YAHOO.');
  assert.equal(text, 'Search Yahoo! and Yahoo! and Yahoo! and Yahoo!.');
  assert.equal(proposingRuns, 1);
});

test('the replacement of a match-case row stays exact: its case variants are not replaced whole', async () => {
  const { text } = await replaceTextToFixedPoint([['NET', '.NET', 'yes']], 'Built on ASP.net and .Net, now .NET and NET.');
  assert.equal(text, 'Built on ASP.net and .Net, now .NET and .NET.');
});

test('the replacement of an ignore-case row is searched without regard to case, in the ignore-case class', async () => {
  assert.deepEqual(await replaceQueriesOf([['NET', '.NET'], ['Github', 'GitHub', 'yes']]), [[false, '(NET)'], [false, '(\\.NET\\b)'], [true, '(Github)'], [true, '(GitHub)']]);
  // The replacement is an implicit spelling in a query of its own, with no spelling in it.
  assert.deepEqual(await replaceQueriesOf([['node js', 'Node.js']]), [[false, '(node js)'], [false, '(Node\\.js)']]);
});

test('two ignore-case rows with replacements that differ only by case: the first row wins the text of both', async () => {
  // Like a spelling, the replacement of the second row belongs to the first row, so `.net` and `.NET` are the first row's correct text up to case:
  // no spelling of that row lies inside them, so they are left alone (each row's own spellings give each its replacement) and one run is enough.
  const { text, proposingRuns } = await replaceTextToFixedPoint([['aa', '.Net'], ['bb', '.NET']], 'x .net and .NET and aa and bb');
  assert.equal(text, 'x .net and .NET and .Net and .NET');
  assert.equal(proposingRuns, 1);
});

test('a case variant of a replacement that no spelling of its row lies inside is left alone in a truncated search too', async () => {
  // 1100 correct `.NET` fill the window of the first row's query (a spelling `NET` would match inside each, a limit documented in
  // the README, so the row has none that lies inside the variants).
  const termsMarkdown = dictionary([['dotnet', '.NET'], ['Golang', 'Go']]);
  const lines = [...createLines(1100, 'ASP.NET'), 'Built on .Net and help@example.net and dotnet, go and Golang.'];
  const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown, ignoreFindLimit: true });
  await replaceTerms(reference.context);
  const { context, log } = createFakeContext({ text: '', lines: [...lines], termsMarkdown });
  await replaceTerms(context);
  const lastItems = (reviewLog) => reviewLog.reviews[0].items.map((item) => [item.range.start.line, item.range.start.column, item.range.end.column, item.replacement]);
  // `.Net`, `.net` of the e-mail address and `go` are correct up to case, as the correct text they are; `dotnet` and `Golang` are the changes.
  assert.deepEqual(lastItems(reference.log), [[1100, 39, 45, '.NET'], [1100, 54, 60, 'Go']]);
  assert.deepEqual(lastItems(log), lastItems(reference.log));
  assert.ok(log.queries.some((query) => query.includes('(\\b') || query.includes('(?-i:')), 'a second pass ran');
});

test('correct text up to case that fills the window of a truncated query is counted as no change: the run says so, and proposes no wrong change', async () => {
  const termsMarkdown = dictionary([['dotnet', '.NET']]);
  const lines = [...createLines(1100, 'help@example.net'), 'Now dotnet.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
  assert.equal(log.reviews.length, 0);
});

/** A random word in random case: each ASCII letter upper or lower. */
function randomCase(random, word) {
  return [...word].map((character) => (random.int(2) === 0 ? character.toLowerCase() : character.toUpperCase())).join('');
}

test('case variants of replacements, with and without a non-word edge, are replaced whole and a run again proposes nothing', async () => {
  const stems = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma'];
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed * 31);
    // One kind of row per stem: a replacement with a word at both edges that contains a spelling, one that begins with
    // punctuation, one that ends with punctuation, or an exact (match case) one that begins with punctuation.
    const kinds = stems.map((stem, index) => {
      const kind = random.int(4);
      const capitalised = stem[0].toUpperCase() + stem.slice(1);
      return [
        { rows: [[`${stem}; ${stem} js`, `${capitalised}.js`]], replacement: `${capitalised}.js`, glue: false, matchCase: false },
        { rows: [[stem, `.${stem.toUpperCase()}`]], replacement: `.${stem.toUpperCase()}`, glue: true, matchCase: false },
        { rows: [[stem, `${capitalised}!`]], replacement: `${capitalised}!`, glue: false, matchCase: false },
        { rows: [[stem.toUpperCase(), `.${stem.toUpperCase()}`, 'yes']], replacement: `.${stem.toUpperCase()}`, glue: true, matchCase: true },
      ][kind];
    }).map((kind, index) => ({ ...kind, stem: stems[index] }));
    const lines = [];
    const expected = [];
    for (let lineIndex = 0; lineIndex < 40; lineIndex++) {
      const tokens = [];
      const wanted = [];
      for (let tokenIndex = 0; tokenIndex < 1 + random.int(5); tokenIndex++) {
        const kind = random.pick(kinds);
        const choice = random.int(4);
        if (choice === 0 && kind.matchCase) {
          const variant = randomCase(random, kind.replacement);
          tokens.push(variant);
          wanted.push(variant);
        } else if (choice === 1) {
          const variant = randomCase(random, kind.replacement);
          tokens.push(kind.glue ? `ASP${variant}` : variant);
          wanted.push(kind.matchCase ? (kind.glue ? `ASP${variant}` : variant) : (kind.glue ? `ASP${kind.replacement}` : kind.replacement));
        } else {
          const spelling = kind.matchCase ? kind.stem.toUpperCase() : randomCase(random, kind.stem);
          tokens.push(spelling);
          wanted.push(kind.replacement);
        }
      }
      lines.push(tokens.join(' and '));
      expected.push(wanted.join(' and '));
    }
    const rows = kinds.flatMap((kind) => kind.rows);
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
    assert.ok(proposingRuns <= 1, `seed ${seed}: ${proposingRuns} runs proposed something`);
    assert.deepEqual(lines, expected, `seed ${seed}: ${JSON.stringify(rows)}`);
  }
});

// ---- the replacement of an ignore-case row is proposed only where a spelling of the row lies inside it --------------------------

test('the replacement of an ignore-case row in another case is left alone when no spelling of its row lies inside it: Golang -> Go', async () => {
  const lines = ["Let's go: write Golang code, GO home and Go."];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['Golang', 'Go']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ["Let's go: write Go code, GO home and Go."]);
});

test('a match-case row still applies to a case variant of another row\'s replacement that it matches at the same range: WI-FI -> Wi-Fi', async () => {
  // The variant `WI-FI` is correct up to case (no spelling of the first row is inside it) and would keep the explicit match-case row from applying.
  const lines = ['Use WI-FI or WiFi.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['WiFi; wi fi', 'Wi-Fi'], ['WI-FI', 'Wi-Fi', 'yes']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Use Wi-Fi or Wi-Fi.']);
});

test('at one range the ignore-case row wins over a match-case row when its match is the replacement itself, whichever the query', async () => {
  // `Docs` is the replacement of `foo`: it stays, though the match-case row would replace it. `.NET` is one with a non-word edge.
  const docs = ['Read the Docs today.'];
  await replaceUntilNothingIsProposed(docs, dictionary([['foo', 'Docs'], ['Docs', 'documents', 'yes']]));
  assert.deepEqual(docs, ['Read the Docs today.']);
  const dotnet = ['Built on ASP.NET today.'];
  await replaceUntilNothingIsProposed(dotnet, dictionary([['dotnet', '.NET'], ['.NET', '.Network', 'yes']]));
  assert.deepEqual(dotnet, ['Built on ASP.NET today.']);
});

test('Email and EMAIL are left alone for E-mail; e-mail -> email (Match case no), the spellings are replaced', async () => {
  const lines = ['Email me: EMAIL, E-mail or e-mail, then email.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['E-mail; e-mail', 'email']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Email me: EMAIL, email or email, then email.']);
});

test('a sentence-initial Website is left alone for Web site; web-site -> website', async () => {
  const lines = ['Website news. Our Web site and the web-site, a website.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['Web site; web-site', 'website']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Website news. Our website and the website, a website.']);
});

test('the end of an e-mail address is left alone for dotnet -> .NET: its case variant has no spelling inside', async () => {
  const lines = ['Write help@example.net about dotnet, .NET and .Net.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['dotnet', '.NET']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Write help@example.net about .NET, .NET and .Net.']);
});

test('a case variant that a spelling of the row lies inside is still replaced whole; the spelling is matched at word boundaries only', async () => {
  // `Node` lies inside `node.js` and `NODE.JS`; `YAHOO!` has `yahoo`; `.Net` has `NET`. `Nodes.js` is no case variant of `Node.js`: nothing is matched in it.
  const lines = ['node.js, NODE.JS and Nodes.js; YAHOO! and .Net'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['Node; NodeJS', 'Node.js'], ['yahoo', 'Yahoo!'], ['NET', '.NET']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Node.js, Node.js and Nodes.js; Yahoo! and .NET']);
});

test('a case variant is replaced whole only where a spelling of the row lies inside it at word boundaries: git hub; hub -> GitHub', async () => {
  // `hub` lies inside `github` and `GITHUB`, but not at a word boundary: they are correct up to case and stay. `git hub` and a `hub` on its own are replaced.
  const lines = ['Use github, GITHUB and git hub and hub.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['git hub; hub', 'GitHub']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Use github, GITHUB and GitHub and GitHub.']);
});

test('a case variant correct up to case still shields a spelling of another row inside it, also in another query', async () => {
  // `go tools` is not changed (no spelling of its row, `Gopher`, lies inside it), and neither is the `tools` of another row inside it,
  // a match-case row whose spelling is in a query of its own.
  const lines = ['go tools, Gopher and tools'];
  await replaceUntilNothingIsProposed(lines, dictionary([['Gopher', 'Go Tools'], ['tools', 'utilities', 'yes']]));
  assert.deepEqual(lines, ['go tools, Go Tools and utilities']);
});

test('case variants with no spelling inside are left alone and a run again proposes nothing, over random documents', async () => {
  const stems = ['alpha', 'beta', 'gamma', 'delta', 'omega', 'sigma'];
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed * 17);
    const kinds = stems.map((stem) => {
      const capitalised = stem[0].toUpperCase() + stem.slice(1);
      return random.pick([
        { rows: [[`${stem}lang`, capitalised]], replacement: capitalised, spelling: `${stem}lang` },
        { rows: [[`${stem}net; ${stem}-net`, `.${stem.toUpperCase()}`]], replacement: `.${stem.toUpperCase()}`, spelling: `${stem}net` },
        { rows: [[`${stem}mail`, `${capitalised}!`]], replacement: `${capitalised}!`, spelling: `${stem}mail` },
      ]);
    });
    const lines = [];
    const expected = [];
    for (let lineIndex = 0; lineIndex < 40; lineIndex++) {
      const tokens = [];
      const wanted = [];
      for (let tokenIndex = 0; tokenIndex < 1 + random.int(5); tokenIndex++) {
        const kind = random.pick(kinds);
        if (random.int(2) === 0) {
          const variant = randomCase(random, kind.replacement);
          tokens.push(variant);
          wanted.push(variant);
        } else {
          tokens.push(randomCase(random, kind.spelling));
          wanted.push(kind.replacement);
        }
      }
      lines.push(tokens.join(' and '));
      expected.push(wanted.join(' and '));
    }
    const rows = kinds.flatMap((kind) => kind.rows);
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
    assert.ok(proposingRuns <= 1, `seed ${seed}: ${proposingRuns} runs proposed something`);
    assert.deepEqual(lines, expected, `seed ${seed}: ${JSON.stringify(rows)}`);
  }
});

test('rows whose replacements differ only by case converge in one run: the first row owns the text of both, as correct text', async () => {
  const lines = ['foo baz BAR bar'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['foo', 'Bar'], ['baz', 'BAR']]));
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Bar BAR BAR bar']);
  const matchCaseSecond = ['foo baz'];
  assert.equal((await replaceUntilNothingIsProposed(matchCaseSecond, dictionary([['foo', 'Bar'], ['baz', 'BAR', 'yes']]))).proposingRuns, 1);
  assert.deepEqual(matchCaseSecond, ['Bar BAR']);
});

// ---- the replacement of an ignore-case row is searched where no spelling can consume it ----------------------------------------

/** The Replace terms run on `text` repeated until nothing is proposed: the text it ended with and the runs that proposed something. */
async function replaceTextUntilNothingIsProposed(rows, text) {
  const lines = [text];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  return { text: lines[0], proposingRuns };
}

test('a spelling dropped for overlapping an earlier match does not hide the replacement of an ignore-case row, so a spelling inside it is not changed', async () => {
  // `docs editor` starts inside the correct `Google Docs` (dropped) and consumes the `Editor` that the correct `Editor Pro` begins with;
  // `Pro` (match case) lies inside `Editor Pro`, which is searched in a query without any spelling.
  const rows = [['GDocs', 'Google Docs', 'yes'], ['docs editor', 'Docs-Editor'], ['editorpro', 'Editor Pro'], ['Pro', 'PRO', 'yes']];
  const { context, log } = createFakeContext({ text: 'Open Google Docs Editor Pro today.', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
});

test('the same with an ignore-case spelling inside the replacement, and the first replacement an implicit spelling of an ignore-case row', async () => {
  const rows = [['gdocs', 'Google Docs'], ['docs editor', 'DocsEditor'], ['editorpro', 'Editor Pro'], ['Pro', 'PRO', 'yes']];
  const { context, log } = createFakeContext({ text: 'Open Google Docs Editor Pro today.', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
});

test('a replacement with a non-word edge that a spelling dropped for overlapping hides is shielded too: -eDiTOR, Pro Node', async () => {
  // `Editor Pro` (ignore case) starts inside the correct `-eDiTOR` (match case), is dropped there, and has consumed the ` Pro` of the
  // correct `Pro Node` (a replacement of an ignore-case row), so `Node` inside it would be changed.
  const rows = [['Google Docs', '-eDiTOR', 'yes'], ['Editor Pro', 'Run Mark'], ['Node; Docs', 'Pro Node']];
  const lines = ['-eDiTOR Pro Node today'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  assert.equal(proposingRuns, 0);
  assert.deepEqual(lines, ['-eDiTOR Pro Node today']);
});

test('the replacement of a row is not consumed by a dropped spelling: the lowercase editor pro becomes Editor Pro once, not Editor Editor Pro', async () => {
  // README rows: `Google Docs` (match case) wins `Google Docs editor pro.`; `docs editor` starts inside it and is dropped, and consumes `editor`
  // in its query, so the `pro` that follows used to be proposed beside the correct-up-to-case `editor pro` of the implicit replacement.
  const rows = [['Google Docs', 'GDocs', 'yes'], ['docs editor', 'DE'], ['pro', 'Editor Pro']];
  for (const [text, expected] of [
    ['Open Google Docs editor pro.', 'Open GDocs Editor Pro.'],
    ['Open Google Docs EDITOR PRO.', 'Open GDocs Editor Pro.'],
    ['Open Google Docs Editor Pro.', 'Open GDocs Editor Pro.'],
  ]) {
    assert.deepEqual(await replaceTextUntilNothingIsProposed(rows, text), { text: expected, proposingRuns: 1 }, text);
  }
});

test('the same when the ignore-case spellings fill queries of their own, so the dropped spelling and `pro` are in different queries', async () => {
  const padding = Array.from({ length: 70 }, (_, index) => [`qzpad${String(index).padStart(3, '0')}xxxxxxxx`, 'X']);
  const rows = [['we stopped at the big', 'We stopped at the Big'], ['big acme', 'BigAcme'], ['widget5', 'Acme Widget5'], ...padding];
  for (const text of ['We stopped at the big ACME WIDGET5 now.', 'We stopped at the big acme widget5 now.']) {
    const { text: ended, proposingRuns } = await replaceTextUntilNothingIsProposed(rows, text);
    assert.equal(ended, 'We stopped at the Big Acme Widget5 now.', text);
    assert.equal(proposingRuns, 1);
  }
});

test('the replacement of an ignore-case row is a query without spellings, and so is a spelling that is its replacement up to case', async () => {
  // Ignore-case spellings; the correct text of the ignore-case rows (the implicit replacements and the spellings that are their replacement up to case, `Marknode`); the match-case spellings; the exact replacements.
  assert.deepEqual(await replaceQueriesOf([['editorpro', 'Editor Pro'], ['Pro', 'PRO', 'yes']]), [[false, '(editorpro)'], [false, '(Editor Pro)'], [true, '(Pro)'], [true, '(PRO)']]);
  assert.deepEqual(await replaceQueriesOf([['editorpro', 'Editor Pro'], ['pro', 'PRO']]), [[false, '(editorpro)'], [false, '(Editor Pro)'], [false, '(pro)']]);
  assert.deepEqual(await replaceQueriesOf([['Marknode', 'MarkNode'], ['mark', 'Mark Node']]), [[false, '(mark)'], [false, '(Mark Node)|(Marknode)']]);
});

test('a dropped spelling that is a replacement up to case does not hide the implicit replacement of another row: install node, Node.js', async () => {
  // `install node` (its own replacement up to case) starts inside the match-case `To install` and is dropped; it has consumed the `NODE` that `Node.js` begins with
  // if both are in one query, and the `Node` spelling inside the variant `NODE.JS` would be proposed alone (`Node.js.JS`).
  const rows = [['Node; NodeJS; node js', 'Node.js'], ['install node', 'install Node'], ['To install', 'To set up', 'yes']];
  assert.deepEqual(await replaceTextUntilNothingIsProposed(rows, 'To install NODE.JS now'), { text: 'To set up Node.js now', proposingRuns: 1 });
});

test('a spelling that is its replacement up to case is not hidden by a dropped spelling either: Docs Editor beside Google Docs', async () => {
  // `Editor Pro` is both the row's spelling and its replacement up to case. `docs editor` (dropped inside the correct `Google Docs`) must not consume its start,
  // or `Pro` of another row, a spelling inside it, would be changed.
  const rows = [['Google Docs', 'Google Docs', 'yes'], ['docs editor', 'DocsEditor'], ['Editor Pro', 'Editor Pro'], ['Pro', 'Professional']];
  const lines = ['Open Google Docs Editor Pro today.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  assert.equal(proposingRuns, 0);
  assert.deepEqual(lines, ['Open Google Docs Editor Pro today.']);
});

// ---- the word character and the case-insensitive edge entries that decide a shielding rule --------------------------------------

test('a joiner (a Join_Control character) is a word character: a replacement ending with it has no non-word edge, so it is searched whole-word', async () => {
  // U+200D is a word character in Rust's `\b`: with it counted, `A` + joiner needs no edge query of its own.
  const queries = await replaceQueriesOf([['aa', 'A\u200D']]);
  assert.deepEqual(queries, [[false, '(aa)'], [false, '(A\u200D)']]);
  assert.deepEqual(await replaceQueriesOf([['aa', '\u200DA']]), [[false, '(aa)'], [false, '(\u200DA)']]);
});

test('the replacement of an ignore-case row with a non-word edge is searched once, in the ignore-case edge query', async () => {
  assert.deepEqual(await replaceQueriesOf([['NET', '.NET']]), [[false, '(NET)'], [false, '(\\.NET\\b)']]);
  assert.deepEqual(await replaceQueriesOf([['dotnet', '.NET']]), [[false, '(dotnet)'], [false, '(\\.NET\\b)']]);
});

test('the exact replacement of a match-case row is in a query of its own: a dropped match-case spelling does not consume it', async () => {
  // `Docs Editor` (match case) is dropped for overlapping the correct `Google Docs`. Next to the exact `Editor Pro` it consumed the `Editor` of it, so the spelling `Pro` (or `pro`) inside
  // `Editor Pro` was proposed beside it: `Editor Editor Pro`, `Editor PRO`. Nothing is to change on `Open Google Docs Editor Pro.` in any of these dictionaries.
  const line = 'Open Google Docs Editor Pro.';
  const dictionaries = {
    'an identity row for Google Docs': [['Google Docs', 'Google Docs'], ['Docs Editor', 'DE', 'yes'], ['Pro', 'Editor Pro', 'yes']],
    'a row whose replacement is Google Docs': [['gdocs', 'Google Docs'], ['Docs Editor', 'DE', 'yes'], ['Pro', 'Editor Pro', 'yes']],
    'an ignore-case spelling inside the exact replacement': [['GDocs', 'Google Docs'], ['Docs Editor', 'DE', 'yes'], ['EdPro', 'Editor Pro', 'yes'], ['pro', 'PRO']],
  };
  for (const [name, rows] of Object.entries(dictionaries)) {
    const lines = [line];
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 3);
    assert.equal(proposingRuns, 0, name);
    assert.deepEqual(lines, [line], name);
  }
});

test('the exact replacements of the match-case rows are searched after their spellings, apart from them', async () => {
  const queries = await replaceQueriesOf([['Docs Editor', 'DE', 'yes'], ['Pro', 'Editor Pro', 'yes'], ['Marknode', 'MarkNode']]);
  assert.deepEqual(queries, [[false, '(Marknode)'], [true, '(Docs Editor)|(Pro)'], [true, '(Editor Pro)|(DE)']]);
});

test('a dropped spelling hides no spelling of its own query: `node editor` beside the correct `mark node` leaves `editor pro max` to be found', async () => {
  // `mark node` (a spelling that is its replacement up to case) drops `node editor`, which in one query with `editor pro max` consumed its `editor`.
  const rows = [['mark node', 'Mark Node'], ['node editor', 'NodeEditor'], ['editor pro max', 'EPM'], ['pro max', 'ProMax']];
  const lines = ['Use mark node editor pro max.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Mark Node', range(0, 4, 13)], ['EPM', range(0, 14, 28)]]);
  // The spellings that can overlap are in queries of their own, those that cannot share one.
  assert.ok(log.queries.every((query) => !(query.includes('(node editor)') && query.includes('(editor pro max)'))), log.queries.join('  '));
  assert.ok(log.queries.every((query) => !(query.includes('(editor pro max)') && query.includes('(pro max)'))), log.queries.join('  '));
});

test('correct texts that overlap are in different queries, so the first one dropped does not consume the second: Editor Pro, Pro Node', async () => {
  // `Docs Editor` is kept and drops the correct `Editor Pro` that starts inside it. In one query `Editor Pro` had consumed the `Pro` that the correct `Pro Node` begins with, and the `Node` inside it was changed.
  const rows = [['Docs Editor', 'DE'], ['ep', 'Editor Pro'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  const lines = ['Docs Editor Pro Node'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['DE', range(0, 0, 11)]]);
  const queries = log.queries.filter((query) => query.includes('Editor Pro') || query.includes('Pro Node'));
  assert.equal(queries.length, 2);
  assert.ok(queries.every((query) => !(query.includes('(Editor Pro)') && query.includes('(Pro Node)'))), queries.join('  '));
});

test('correct texts that overlap at their ends are apart when a spelling drops the first: `pro node` and `NODE JS` after `Editor Pro`', async () => {
  // The spelling `Editor Pro` is kept and drops the correct `Pro NODE` (the implicit `pro node`) that starts inside it. In one query it had consumed the
  // `NODE` that the correct `NODE JS` begins with, so `Node` became `NODE JS` and the `JS` of the correct text became `Google`.
  const rows = [['Editor Pro', 'pro node'], ['Node', 'NODE JS'], ['js', 'Google']];
  const lines = ['Editor Pro NODE JS'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['pro node', range(0, 0, 10)]]);
});

test('correct text that contains another correct text is in a query of its own too: the longer one dropped consumes nothing', async () => {
  // `Docs Editor` is kept and drops the correct `Editor Pro Node` that starts inside it. In one query it had consumed the correct `Pro Node` inside it, and the `Node` of that was changed.
  const rows = [['Docs Editor', 'DE'], ['epn', 'Editor Pro Node'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  const lines = ['Docs Editor Pro Node'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['DE', range(0, 0, 11)]]);
  assert.ok(log.queries.every((query) => !(query.includes('(Editor Pro Node)') && query.includes('(Pro Node)'))), log.queries.join('  '));
});

/** The rows of a chain of `count` spellings that each hold the first word of the next one (`alpha11 alpha12` holds `alpha12`). */
const chainRows = (count, matchCase = 'no') => Array.from({ length: count }, (_, index) => [`alpha${index} alpha${index + 1}`, `R${index}`, matchCase]);
const hasQueryWithBoth = (queries, first, second) => queries.some(([, query]) => query.includes(`(${first})`) && query.includes(`(${second})`));

test('spellings that overlap by a word share no query, up to the work budget; the texts beyond it are packed as they fill', async () => {
  // 12 rows: 11 spellings hold the first word of the next one (`alpha3 alpha4` holds `alpha4`), well within the work budget (far under `MIN_SPELLING_OVERLAP_CHECK_WORK`).
  const small = await replaceQueriesOf(chainRows(12));
  assert.ok(small.length > 2, 'the chain needs more than the 2 queries its size alone would');
  assert.ok(!hasQueryWithBoth(small, 'alpha3 alpha4', 'alpha4 alpha5'));
  assert.ok(!hasQueryWithBoth(small, 'alpha9 alpha10', 'alpha10 alpha11'));
  // 600 rows cost about 20,000 units of the check (a spelling is a start of the next one: about 33 units for each), so they are looked at whole: 600 rows are well within what a spelling dictionary of ordinary spellings needs.
  const whole = await replaceQueriesOf(chainRows(600));
  assert.ok(!hasQueryWithBoth(whole, 'alpha11 alpha12', 'alpha12 alpha13'));
  assert.ok(!hasQueryWithBoth(whole, 'alpha590 alpha591', 'alpha591 alpha592'));
  // 1500 rows cost about 50,000 units: the spelling budget (`MIN_SPELLING_OVERLAP_CHECK_WORK` or `SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY` for each spelling) covers the first part of the chain, in dictionary order, and not the rest.
  const big = await replaceQueriesOf(chainRows(1500));
  assert.ok(!hasQueryWithBoth(big, 'alpha11 alpha12', 'alpha12 alpha13'));
  assert.ok(hasQueryWithBoth(big, 'alpha1490 alpha1491', 'alpha1491 alpha1492'));
});

/** Real Microsoft and Azure product names, many of which hold the start of another (`Microsoft Azure`, `Azure Storage`, `Storage Explorer`). */
const MICROSOFT_PRODUCT_NAMES = [
  'Microsoft Teams', 'Microsoft Office', 'Microsoft Azure', 'Microsoft Edge',
  'Microsoft Word', 'Microsoft Excel', 'Microsoft Outlook', 'Microsoft Intune',
  'Microsoft Entra', 'Microsoft Defender', 'Microsoft Purview', 'Microsoft Sentinel',
  'Microsoft Fabric', 'Microsoft Dynamics', 'Microsoft Copilot', 'Microsoft Store',
  'Microsoft Loop', 'Microsoft Planner', 'Microsoft Visio', 'Microsoft Project',
  'Teams Rooms', 'Teams Phone', 'Teams Premium', 'Office Online',
  'Office Scripts', 'Azure DevOps', 'Azure Functions', 'Azure Monitor',
  'Azure Storage', 'Azure Cosmos DB', 'Azure Kubernetes Service', 'Azure Active Directory',
  'Azure Data Factory', 'Azure Synapse', 'Azure Arc', 'Azure Policy',
  'Azure Firewall', 'Azure Front Door', 'Azure Bastion', 'Azure Backup',
  'Azure Files', 'Azure Blob Storage', 'Azure Key Vault', 'Azure Logic Apps',
  'Azure App Service', 'Azure Static Web Apps', 'Azure Machine Learning', 'Azure OpenAI',
  'Azure Container Apps', 'Azure Virtual Desktop', 'DevOps Server', 'Storage Explorer',
  'Edge DevTools', 'Word Online', 'Excel Online', 'Outlook Mobile',
  'Intune Suite', 'Entra ID', 'Defender XDR', 'Purview Audit',
  'Dynamics 365', 'Copilot Studio', 'Store Kit', 'Loop Components',
  'Planner Premium', 'Project Online', 'Visio Viewer', 'Data Factory',
  'Key Vault', 'Logic Apps', 'App Service', 'Front Door',
];

test('correct texts that overlap are never packed together: 72 real product names beside `explorer`', async () => {
  // Each name has one lower-case spelling, so the replacement is the correct text of its row. `Microsoft Azure`, `Azure Storage` and `Storage Explorer` hold each other's starts, and so do dozens of other names; in one query the match of `Microsoft Azure` would consume `Azure`, and `Explorer` would be proposed as `File Explorer` inside the correct `Storage Explorer`.
  const rows = [...MICROSOFT_PRODUCT_NAMES.map((name) => [name.toLowerCase(), name]), ['explorer', 'File Explorer']];
  const lines = ['Open Microsoft Azure Storage Explorer to browse blobs.', 'Open Storage Explorer to browse blobs.', 'Install Microsoft Azure DevOps Server today.', 'Open explorer to browse files.'];
  assert.deepEqual(await proposalsOf(rows, lines), [['File Explorer', 'explorer']]);
  const queries = await replaceQueriesOf(rows);
  assert.ok(!hasQueryWithBoth(queries, 'Microsoft Azure', 'Azure Storage'));
  assert.ok(!hasQueryWithBoth(queries, 'Azure Storage', 'Storage Explorer'));
});

test('correct texts that overlap stay apart at the scale of a large dictionary: 2,000 rows `Pro Xn` and `Xn Pro` (about 65,000 units of work)', async () => {
  // `Pro X5` ends with the `X5` that `X5 Pro` begins with: the 2,000 pairs are 2,000 overlaps, found only by looking at all 4,000 correct texts. The safety bound of
  // `MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK` (150,000 units) must not be reached by them: with it at 5,000, 10,000 or 50,000 units the later pairs would share a query.
  const pairCount = 2000;
  const rows = Array.from({ length: pairCount }, (_, index) => [[`proxspell${index}`, `Pro X${index}`], [`xproSpell${index}`, `X${index} Pro`]]).flat();
  const queries = await replaceQueriesOf(rows);
  const queryIndexByText = new Map();
  queries.forEach(([, query], queryIndex) => {
    for (const [, text] of query.matchAll(/\(([^()]*)\)/g)) {
      if (/^(Pro X|X\d+ Pro)/.test(text)) queryIndexByText.set(text, queryIndex);
    }
  });
  assert.equal(queryIndexByText.size, 2 * pairCount);
  const sharedPairs = [];
  for (let index = 0; index < pairCount; index++) {
    if (queryIndexByText.get(`Pro X${index}`) === queryIndexByText.get(`X${index} Pro`)) sharedPairs.push(index);
  }
  assert.deepEqual(sharedPairs, []);
});

test('spellings that overlap are looked at in full with the budget for each spelling, above the 20,000 units of the least budget: 1,300 other spellings and a chain of 700 rows', async () => {
  // The chain of 700 rows needs more than 20,000 units (a chain of 550 rows already does here), over `MIN_SPELLING_OVERLAP_CHECK_WORK` (20,000), and under what `SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY` gives for each of the 2,000 spellings (32,000). The 1,300 others are not their row's replacement up to case, so they are spellings.
  // With no budget for each spelling the tail of the chain would be packed as the queries fill, `alpha690 alpha691` beside `alpha691 alpha692`.
  const soloRows = Array.from({ length: 1300 }, (_, index) => [`solo${index}`, `Unit${index}`, 'no']);
  const queries = await replaceQueriesOf([...soloRows, ...chainRows(700)]);
  const shared = [];
  for (let index = 0; index < 699; index++) {
    if (hasQueryWithBoth(queries, `alpha${index} alpha${index + 1}`, `alpha${index + 1} alpha${index + 2}`)) shared.push(index);
  }
  assert.deepEqual(shared, []);
});

test('the characters of the spellings are charged to the overlap check: 150 spellings of 900 characters use up the budget that a chain of 500 rows alone leaves unspent', async () => {
  // Each long spelling is a query of its own (a query holds 1 KiB), so 150 of them are 135,000 characters, a scan charge of about 4,200 units (`CHARACTERS_SCANNED_PER_WORK`: 32 characters for each unit).
  // The chain of 500 rows needs most of the 20,000 units of `MIN_SPELLING_OVERLAP_CHECK_WORK` (alone it is looked at in full), so with the charge the tail of the chain is packed as the queries fill.
  const sharedPairsOf = (queries) => Array.from({ length: 499 }, (_, index) => index).filter((index) => hasQueryWithBoth(queries, `alpha${index} alpha${index + 1}`, `alpha${index + 1} alpha${index + 2}`));
  assert.deepEqual(sharedPairsOf(await replaceQueriesOf(chainRows(500))), []);
  const longRows = Array.from({ length: 150 }, (_, index) => [`long${index}${'x'.repeat(900)}`, `Replacement${index}`, 'no']);
  assert.ok(sharedPairsOf(await replaceQueriesOf([...longRows, ...chainRows(500)])).length > 0);
});

test('correct texts that overlap stay apart behind many pairs: 10 `Microsoft ProductN` and `ProductN Online` pairs, then `Docs Editor`, `Editor Pro Node`, `Pro Node` and `Node`', async () => {
  const pairs = Array.from({ length: 10 }, (_, index) => [[`ms${index}`, `Microsoft Product${index}`], [`po${index}`, `Product${index} Online`]]).flat();
  const rows = [...pairs, ['Docs Editor', 'DE'], ['epn', 'Editor Pro Node'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(rows, ['Docs Editor Pro Node']), [['DE', 'Docs Editor']]);
});

for (const fillerCount of [40, 80, 140]) {
  test(`a replacement with a non-word edge beside correct texts that overlap, behind ${fillerCount} multi-word spellings: \`.NET\`, \`mark node\`, \`node editor\`, \`editor pro max\``, async () => {
    // Fewer than 150 texts: no prefilter for the non-word start is built, and the texts are looked at one by one; the correct texts are all looked at whatever the spellings cost.
    const fillers = Array.from({ length: fillerCount }, (_, index) => [`visual studio code tool ${index} x`, `VisualTool${index}`]);
    const rows = [['.net', '.NET'], ...fillers, ['mark node', 'Mark Node'], ['node editor', 'NodeEditor'], ['editor pro max', 'EPM'], ['pro max', 'ProMax']];
    assert.deepEqual(await proposalsOf(rows, ['Use mark node editor pro max.']), [['Mark Node', 'mark node'], ['EPM', 'editor pro max']]);
  });
}

test('letters outside the BMP split the texts into words at the right offsets: `Editor 𝒜ro Node` and `𝒜ro Node` beside `Docs Editor`', async () => {
  // `𝒜` (U+1D49C) is a letter of two code units. With the split off by one unit for each, or the letter not a word character, `Node` is found beside the correct `Editor 𝒜ro Node`.
  const rows = [['Docs Editor', 'DE'], ['ep', 'Editor 𝒜ro Node'], ['pn', '𝒜ro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(rows, ['Docs Editor 𝒜ro Node']), [['DE', 'Docs Editor']]);
  // `😀` is no word character: `Editor😀Pro Node` holds `Pro Node` after a non-word character of two units.
  const emojiRows = [['Docs Editor', 'DE'], ['ep', 'Editor😀Pro Node'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(emojiRows, ['Docs Editor😀Pro Node']), [['DE', 'Docs Editor']]);
});

/** The changes one run of Replace terms proposes over `lines`: [replacement, matched text]. The document is not edited. */
async function proposalsOf(rows, lines) {
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows), review: () => [] });
  await replaceTerms(context);
  return (log.reviews[0]?.items ?? []).map((item) => [item.replacement, lines[item.range.start.line].slice(item.range.start.column, item.range.end.column)]);
}

/** One ASCII letter for each letter beyond ASCII that the tests below use (a code unit each, of the same case), so a text can be compared with its ASCII analogue. */
const ASCII_ANALOGUE = Object.fromEntries([...'ÉéÜüÄäÖö'].map((letter, index) => [letter, 'EeUuAaOo'[index]])
  .concat([...'абвгдежзийклмнопрстуфхцчшщыъьэюя'].map((letter, index) => [letter, 'abvgdejziyklmnoprstufhcqwxYJKEQR'[index]]))
  .concat([...'АБВГДЕЖЗИЙКЛМНОПРСТУФХЦЧШЩЫЪЬЭЮЯ'].map((letter, index) => [letter, 'ABVGDEJZIYKLMNOPRSTUFHCQWXYJKEQR'[index]])));
const toAsciiAnalogue = (text) => [...text].map((character) => ASCII_ANALOGUE[character] ?? character).join('');

test('texts that begin or end with a letter beyond ASCII overlap like their ASCII analogue: the correct texts stay apart and nothing inside them is changed', async () => {
  const cases = [
    // The second text begins with `é`, and the correct `Big Élan` holds it.
    { rows: [['the big', 'The Big'], ['oldbig', 'Big Élan'], ['Pro', 'Élan Pro']], line: 'Read the Big élan pro now.', expected: [['The Big', 'the Big'], ['Élan Pro', 'élan pro']] },
    // Cyrillic: the `Про` inside the correct `Офис Про` is not changed.
    { rows: [['это большой', 'этот большой'], ['старбол', 'Большой Офис'], ['офиспро', 'Офис Про'], ['Про', 'Профессионал']], line: 'Читай это Большой Офис Про сейчас.', expected: [['этот большой', 'это Большой']] },
    // `hü` and `ün` are two correct texts that hold each other's start, beginning and ending with letters beyond ASCII.
    { rows: [['Docs Handbuch', 'DH'], ['hü', 'Handbuch Über'], ['ün', 'Über Node'], ['node', 'Node.js']], line: 'Docs Handbuch Über Node', expected: [['DH', 'Docs Handbuch']] },
    { rows: [['mark node', 'Mark Node'], ['node éditeur', 'NodeEditor'], ['éditeur pro max', 'EPM'], ['pro max', 'ProMax']], line: 'Use mark node éditeur pro max.', expected: [['Mark Node', 'mark node'], ['EPM', 'éditeur pro max']] },
    // Match case: the exact `Über Pro` is a correct text that the dropped `Docs Über` (inside `Google Docs`) must not consume.
    { rows: [['Google Docs', 'Google Docs'], ['Docs Über', 'DÜ', 'yes'], ['Über Pro', 'Über Pro', 'yes'], ['Pro', 'Professional', 'yes']], line: 'Open Google Docs Über Pro.', expected: [] },
    // A text that ends with a letter beyond ASCII (the earlier `Docs Café` wins over the correct `Café Pro`, so `Pro` is proposed, as one scan of the text would), and one that begins with it.
    { rows: [['Docs Café', 'DC'], ['cp', 'Café Pro'], ['Pro', 'Professional']], line: 'Docs Café Pro', expected: [['DC', 'Docs Café'], ['Professional', 'Pro']] },
    { rows: [['Docs Editor', 'DE'], ['ep', 'Editor Über'], ['un', 'Über Node'], ['Node', 'NODEX']], line: 'Docs Editor Über Node', expected: [['DE', 'Docs Editor']] },
  ];
  for (const { rows, line, expected } of cases) {
    const analogue = await proposalsOf(rows.map((row) => row.map(toAsciiAnalogue)), [toAsciiAnalogue(line)]);
    const proposals = await proposalsOf(rows, [line]);
    assert.deepEqual(proposals, expected, line);
    assert.deepEqual(proposals.map((proposal) => proposal.map(toAsciiAnalogue)), analogue, line);
  }
});

test('letters outside the BMP count as word characters when texts are split into words: Docs 𝒜ditor and 𝒜ditor Pro overlap', async () => {
  // `𝒜` (U+1D49C) is a letter of two code units; the split of the texts into words must keep their offsets. The earlier `Docs 𝒜ditor` wins over the correct `𝒜ditor Pro`, so `Pro` is proposed.
  const proposals = await proposalsOf([['Docs 𝒜ditor', 'DE'], ['ep', '𝒜ditor Pro'], ['Pro', 'Professional']], ['Docs 𝒜ditor Pro']);
  const analogue = await proposalsOf([['Docs Aditor', 'DE'], ['ep', 'Aditor Pro'], ['Pro', 'Professional']], ['Docs Aditor Pro']);
  assert.deepEqual(proposals, [['DE', 'Docs 𝒜ditor'], ['Professional', 'Pro']]);
  assert.deepEqual(proposals.map((proposal) => proposal.map((text) => text.replaceAll('𝒜', 'A'))), analogue);
});

test('a match-case spelling that is its replacement is correct text: it is searched apart from the spellings', async () => {
  // `Docs` -> `Docs` (Match case yes) shields; it must not share a query with the spelling `Pro`, or a dropped match of one consumes the other.
  assert.deepEqual(await replaceQueriesOf([['Pro', 'Professional', 'yes'], ['Docs', 'Docs', 'yes']]), [[true, '(Pro)'], [true, '(Professional)|(Docs)']]);
  // Run on the text: the `Docs` of `Google Docs` (identity row, exact) is not replaced, and `Docs Pro` stays.
  const rows = [['Google Docs', 'Google Docs', 'yes'], ['Docs', 'documents', 'yes'], ['Zed', 'Docs Pro', 'yes']];
  assert.deepEqual(await proposalsOf(rows, ['Open Google Docs now.']), []);
});

test('a spelling the interior of a longer correct text contains: Pro Node inside Editor Pro Node Ultra is searched apart from it', async () => {
  // `Docs Editor` is kept and drops the correct `Editor Pro Node Ultra` that starts inside it; `Pro Node` lies in the middle of that text, not at its end, and must not share a query with it
  // (in one query it would have consumed the `Node` that the dropped text needed, and `Node` would be changed).
  const rows = [['Docs Editor', 'DE'], ['epnu', 'Editor Pro Node Ultra'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(rows, ['Docs Editor Pro Node Ultra']), [['DE', 'Docs Editor']]);
});

test('a text within the rest of another is found when many texts begin with the same word, and when few do', async () => {
  // `pro max` lies within `a pro max plus` from its second word, and `pro` ends it from its third; eight texts begin with `pro` (more than `a pro max plus` has places where a text can end after it),
  // so they are looked up by slice, and with two texts they are tried one by one. Either way the texts that overlap are in queries apart.
  const crowd = ['pro a', 'pro b', 'pro c', 'pro d', 'pro e', 'pro f'].map((spelling, index) => [spelling, `Crowd${index}`]);
  const crowded = await replaceQueriesOf([['a pro max plus', 'A'], ['pro max', 'B'], ['pro', 'C'], ...crowd]);
  assert.ok(!hasQueryWithBoth(crowded, 'a pro max plus', 'pro max'));
  assert.ok(!hasQueryWithBoth(crowded, 'a pro max plus', 'pro'));
  const few = await replaceQueriesOf([['a pro max plus', 'A'], ['pro max', 'B'], ['pro', 'C']]);
  assert.ok(!hasQueryWithBoth(few, 'a pro max plus', 'pro max'));
  assert.ok(!hasQueryWithBoth(few, 'a pro max plus', 'pro'));
  // A text that ends where the other ends, found by slice among eight texts that begin with `pro`: `pro max` ends `x pro max`.
  const atEnd = await replaceQueriesOf([['x pro max', 'A'], ['pro max', 'C'], ...crowd, ['pro g', 'G'], ['pro h', 'H']]);
  assert.ok(!hasQueryWithBoth(atEnd, 'x pro max', 'pro max'));
});

test('texts that begin with a non-word character overlap a text that holds it after a word: docs.net pro and .net pro max', async () => {
  // `.net pro max` starts at the `.` inside `docs.net pro` (a word boundary: `s` and `.`) and continues beyond it.
  const queries = await replaceQueriesOf([['docs.net pro', 'A'], ['.net pro max', 'B']]);
  assert.ok(!hasQueryWithBoth(queries, 'docs\\.net pro', '\\.net pro max'));
});

test('replacements with a non-word edge: a text that ends in a word character is no overlap for one that goes on with a word character, and one ending in a non-word character is one inside a run of them', async () => {
  // `#pro` ends in a word character and carries `\b` there, so `property!` cannot start inside it and go on: one query holds both.
  const together = await replaceQueriesOf([['a', '#pro'], ['b', 'property!']]);
  assert.ok(hasQueryWithBoth(together, '\\#pro\\b', '\\bproperty!'), together.join('  '));
  // `a.` ends in a non-word character, so it can end inside the run `.-` of `#a.-b!` (no word boundary there): two queries.
  const apart = await replaceQueriesOf([['x', '#a.-b!'], ['y', 'a.']]);
  assert.ok(apart.some(([, query]) => query.includes('\\ba\\.')) && !hasQueryWithBoth(apart, '\\#a\\.\\-b!', '\\ba\\.'), apart.join('  '));
});

test('one spelling that begins with a punctuation character does not spend the spelling work budget of the texts that cannot begin with it', async () => {
  // `.net` makes the spellings that hold a `.` candidates, and none of the 300 six-word spellings holds one: they are not walked, and the spelling work budget is left for the four rows after them,
  // whose `node editor` is dropped inside `mark node` and must not consume the `editor` of the `editor pro max` after it.
  const filler = Array.from({ length: 300 }, (_, index) => [`visual studio code tool ${index} x`, `VisualTool${index}`]);
  const rows = [['.net', '.NET'], ...filler, ['mark node', 'Mark Node'], ['node editor', 'NodeEditor'], ['editor pro max', 'EPM'], ['pro max', 'ProMax']];
  assert.deepEqual(await proposalsOf(rows, ['Use mark node editor pro max.']), [['Mark Node', 'mark node'], ['EPM', 'editor pro max']]);
});

test('the spelling budget does not touch the correct text: a long chain of spellings does not cut the check of correct texts that overlap', async () => {
  // `Editor Pro Node` and `Pro Node` (the replacements of `epn` and `pn`) must be in queries apart, or the dropped `Editor Pro Node` (it starts inside the kept `Docs Editor`) has consumed `Pro Node`, and `Node` is changed.
  const rows = [...chainRows(1500), ['Docs Editor', 'DE'], ['epn', 'Editor Pro Node'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(rows, ['Docs Editor Pro Node']), [['DE', 'Docs Editor']]);
});

test('the work of looking for overlaps is bounded: the texts a dictionary can hold the start of are tried a bounded number of times', async () => {
  // 300 texts `pro x<i>` and 300 texts `y<j> pro x<j>`: each of the second kind holds a different rest (`pro x<j>`) that every one of the first kind could begin with. Without the spelling work budget the search makes
  // about 21,500 `startsWith` calls before the first search; with it about 5,300 (a call is about 3 to 40 µs in the script host).
  const rows = [
    ...Array.from({ length: 300 }, (_, index) => [`pro x${index}`, `Item${index}`]),
    ...Array.from({ length: 300 }, (_, index) => [`y${index} pro x${index}`, `Y${index}`]),
  ];
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary(rows) });
  const startsWith = String.prototype.startsWith;
  let callsBeforeFirstSearch = 0;
  let isCounting = true;
  const counting = mock.method(String.prototype, 'startsWith', function (...args) {
    callsBeforeFirstSearch += isCounting ? 1 : 0;
    return startsWith.apply(this, args);
  });
  const find = context.doc.find;
  context.doc.find = (...args) => {
    isCounting = false;
    return find(...args);
  };
  try {
    await replaceTerms(context);
  } finally {
    counting.mock.restore();
  }
  assert.ok(log.queries.length > 0);
  assert.ok(callsBeforeFirstSearch < 10000, `${callsBeforeFirstSearch} startsWith calls before the first search`);
});

test('a spelling of many repeated words is looked up once, not once for each word', async () => {
  // The 340 words `a0` of one spelling begin only that spelling: they are not looked up one by one (over 340 `Map.get` calls if they were).
  const spelling = Array(340).fill('a0').join(' ');
  const { context } = createFakeContext({ text: 'x', termsMarkdown: dictionary([[spelling, 'B0']]) });
  const mapGet = Map.prototype.get;
  let callsBeforeFirstSearch = 0;
  let isCounting = true;
  const counting = mock.method(Map.prototype, 'get', function (...args) {
    callsBeforeFirstSearch += isCounting ? 1 : 0;
    return mapGet.apply(this, args);
  });
  const find = context.doc.find;
  context.doc.find = (...args) => {
    isCounting = false;
    return find(...args);
  };
  try {
    await replaceTerms(context);
  } finally {
    counting.mock.restore();
  }
  assert.ok(callsBeforeFirstSearch < 100, `${callsBeforeFirstSearch} Map.get calls before the first search`);
});

test('a truncated query with nothing to leave out and the largest limit is not searched again in the second pass', async () => {
  // `Pro` -> `Pro Max` (Match case yes) over 1500 lines of `Pro Max`: every `Pro` is inside the correct `Pro Max` and dropped, so the first 1000 matches of `(Pro)` are no change. Nothing can be left out of that query
  // (its spelling is not its replacement), and it was already searched with the limit 1000 while the search grew: the second pass would only repeat it.
  const lines = [...createLines(1500, 'Pro Max here'), ...createLines(5, 'Pro alone')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary([['Pro', 'Pro Max', 'yes']]) });
  await replaceTerms(context);
  assert.deepEqual(log.queries.map((query, index) => [query, log.findOptions[index].limit]), [['(Pro)', 48], ['(Pro Max)', 48], ['(Pro)', 1000], ['(Pro Max)', 1000]]);
  assert.deepEqual(log.toasts, [TOO_MANY_CORRECT_MESSAGE]);
});

test('a spelling is dropped as inside its own replacement only where the replacement stands whole-word and exactly as written', async () => {
  // `MyGoogle Docs`: the replacement `Google Docs` is there, but not at a word boundary: `Docs` is still proposed.
  assert.deepEqual(await proposalsOf([['Docs', 'Google Docs', 'yes']], ['MyGoogle Docs here']), [['Google Docs', 'Docs']]);
  // `Docs Professional`: the replacement `Docs Pro` is there, but its end is not at a word boundary.
  assert.deepEqual(await proposalsOf([['Docs', 'Docs Pro', 'yes']], ['Docs Professional']), [['Docs Pro', 'Docs']]);
  // A lowercase variant of the replacement is no reason to leave the spelling: `max pro` of `gold max pro` is a variant of `Max Pro` that the earlier `gold max` overlaps and drops.
  assert.deepEqual(await proposalsOf([['gold max', 'GM'], ['Pro', 'Max Pro']], ['gold max pro']), [['GM', 'gold max'], ['Max Pro', 'pro']]);
});

test('a spelling inside its own row\'s correct text is not proposed even when the correct text was lost to its own overlap: Pro Pro -> Pro Pro Pro reaches a fixed point', async () => {
  // The correct `.NET .NET js Pro` drops the correct `Pro Pro Pro` that starts inside it, which consumed the next one: `Pro Pro` would be changed, again and again.
  for (const matchCase of ['yes', 'no']) {
    const rows = [['.NET .NET js', '.NET .NET js Pro'], ['Pro Pro', 'Pro Pro Pro', matchCase]];
    const lines = ['.NET .NET js Pro Pro Pro Pro Pro Pro'];
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 4);
    assert.equal(proposingRuns, 0, matchCase);
    assert.deepEqual(lines, ['.NET .NET js Pro Pro Pro Pro Pro Pro'], matchCase);
  }
});

test('a spelling is dropped only where its own row\'s replacement covers it whole-word in the context: Docs in Google Docs stays, Docs in Google-Docs does not', async () => {
  const rows = [['Docs', 'Google Docs', 'yes']];
  const { context, log } = createFakeContext({ text: 'Google Docs, Google-Docs and Docs.', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.column), [20, 29]);
});

test('limit (README): a text that overlaps itself consumes its own next occurrence, so the spelling inside it is proposed', async () => {
  // `Bora Bora` starting inside `Docs Bora` is dropped and has consumed the `Bora Bora` that follows it.
  const rows = [['Docs Bora', 'DB'], ['Bora Bora', 'Bora Bora'], ['Bora', 'BORAX']];
  const { context, log } = createFakeContext({ text: 'Docs Bora Bora Bora', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['DB', 0], ['BORAX', 10], ['BORAX', 15]]);
});

test('limit (README): where the work budget runs out, a dropped spelling hides the next one of its query again', async () => {
  // 1500 match-case spellings that each hold the first word of the next use up the spelling budget before the three rows after them are looked at: they are packed as they fill.
  const rows = [...chainRows(1500, 'yes'), ['Google Docs', 'GDocs'], ['Docs Editor', 'DE', 'yes'], ['Editor Pro', 'EP', 'yes']];
  const lines = ['Open Google Docs Editor Pro.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  // `Docs Editor` is dropped inside `Google Docs` and has consumed the `Editor` that `Editor Pro` needs: only `Google Docs` is proposed, and the next run proposes `Editor Pro`.
  assert.deepEqual(log.reviews[0].items.map((item) => item.replacement), ['GDocs']);
  const second = createFakeContext({ text: '', lines: ['Open GDocs Editor Pro.'], termsMarkdown: dictionary(rows) });
  await replaceTerms(second.context);
  assert.deepEqual(second.log.reviews[0].items.map((item) => item.replacement), ['EP']);
  // The same three rows first in the dictionary are looked at before the chain, and nothing is hidden: both are proposed at once.
  const first = createFakeContext({ text: '', lines: ['Open Google Docs Editor Pro.'], termsMarkdown: dictionary([...rows.slice(1500), ...rows.slice(0, 1500)]) });
  await replaceTerms(first.context);
  assert.deepEqual(first.log.reviews[0].items.map((item) => item.replacement), ['GDocs', 'EP']);
});

test('texts that cannot overlap share a query as before: words that begin no other text, or texts that only begin alike', async () => {
  const rows = [['Docs', 'documents'], ['Docs Editor', 'DE'], ['Pro Editor', 'PE'], ['Editorial', 'E']];
  // `Docs` begins `Docs Editor` and `Editorial` has the word `Editor` only as a prefix: nothing starts inside anything else.
  assert.deepEqual(await replaceQueriesOf(rows), [[false, '(Docs Editor)|(Pro Editor)|(Editorial)|(Docs)'], [false, '(documents)|(DE)|(PE)|(E)']]);
});

test('replacements with a non-word edge that overlap are in queries of their own too: `.Net` and `Net!`', async () => {
  const queries = await replaceQueriesOf([['dotnet', '.Net'], ['nett', 'Net!'], ['other', '.Other']]);
  const edgeQueries = queries.filter(([, query]) => query.includes('\\b'));
  assert.equal(edgeQueries.length, 2);
  assert.ok(edgeQueries.every(([, query]) => !(query.includes('Net\\b') && query.includes('Net!'))), edgeQueries.join('  '));
  // Where the one dropped for overlapping an earlier match would consume the other: `Docs.` is kept and drops `.Net`, which holds the start of `Net!`: the spelling `net` inside `Net!` is not proposed.
  const lines = ['Docs.Net!'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary([['Docs.', 'D'], ['dotnet', '.Net'], ['nett', 'Net!'], ['net', 'NETX']]) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['D', range(0, 0, 5)]]);
});

test('an exact replacement with a non-word edge beside a correct text it overlaps: `-js Cloud` and `Cloud Run`, and a spelling `Run` inside them', async () => {
  const rows = [['Run', '-js Cloud', 'yes'], ['Net; Run Mark', 'Net', 'no'], ['Cloud Run; Editor', 'Pro', 'no'], ['Docs Editor; Pro Node', 'Cloud Run', 'no']];
  const lines = ['-js Cloud Run Mark Net Run.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  // `Run Mark` follows the correct `-js Cloud` (the `Run` of `Cloud Run` inside it is not proposed); the last `Run` is a change.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['Net', 10], ['-js Cloud', 23]]);
});

test('a spelling inside a case variant is found at the right place when a character before it has a longer lower case (İ)', async () => {
  // `İ` lower-cases to two code units: indexes in the lower-cased line must still be indexes in the line.
  const lines = ['mr İzmir tour, MR İzmir TOUR and Mr İzmir Tourist'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['tour', 'Mr İzmir Tour']]), 6);
  assert.equal(proposingRuns, 1);
  assert.deepEqual(lines, ['Mr İzmir Tour, Mr İzmir Tour and Mr İzmir Tourist']);
});
