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

/** Word characters as the contract names them for `wholeWord` (the app's `\w`): alphabetic characters, marks, decimal digits, connector punctuation and joiners. */
const WORD_CHARACTER = /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u;
const isWordCharacter = (character) => character !== undefined && WORD_CHARACTER.test(character);

function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

/** `text` with every character in lower case where that keeps one UTF-16 unit count, so a column in it is a column in `text`. */
function foldCase(text) {
  return [...text].map((character) => {
    const lowered = character.toLowerCase();
    return lowered.length === character.length ? lowered : character;
  }).join('');
}

/** The code point that ends at `index` of `text`, or undefined at its start. */
function characterBefore(text, index) {
  return index <= 0 ? undefined : [...text.slice(Math.max(0, index - 2), index)].at(-1);
}

function characterAt(text, index) {
  return index >= text.length ? undefined : String.fromCodePoint(text.codePointAt(index));
}

/** Every term occurrence (start, end, term index) of `line`, literal, with the whole-word half-boundaries of the contract. */
function listCandidates(line, terms) {
  const foldedLine = foldCase(line);
  const candidates = [];
  terms.forEach((term, termIndex) => {
    const haystack = term.matchCase === true ? line : foldedLine;
    const needle = term.matchCase === true ? term.text : foldCase(term.text);
    const needleCharacters = [...term.text];
    for (let start = haystack.indexOf(needle); start >= 0; start = haystack.indexOf(needle, start + 1)) {
      const end = start + term.text.length;
      if (term.wholeWord === true) {
        if (isWordCharacter(needleCharacters[0]) && isWordCharacter(characterBefore(line, start))) continue;
        if (isWordCharacter(needleCharacters.at(-1)) && isWordCharacter(characterAt(line, end))) continue;
      }
      candidates.push({ start, end, termIndex, bytes: Buffer.byteLength(term.text, 'utf8') });
    }
  });
  return candidates;
}

/** The leftmost greedy selection of the contract: the earliest start, then the longest text (bytes), then the earliest term; the scan goes on at the end of the match. */
function selectMatches(candidates, fromColumn) {
  const sorted = candidates.filter((candidate) => candidate.start >= fromColumn).sort((a, b) => a.start - b.start || b.bytes - a.bytes || a.termIndex - b.termIndex);
  const selected = [];
  let cursor = 0;
  for (const candidate of sorted) {
    if (candidate.start >= cursor) {
      selected.push(candidate);
      cursor = candidate.end;
    }
  }
  return selected;
}

const FIND_TERMS_OPTION_KEYS = ['node', 'skip', 'from', 'limit'];

/**
 * A document of `text` with `doc.findTerms` behaving as the contract says: literal terms, per line, case-insensitive
 * unless `matchCase`, `wholeWord` as half-boundaries at word-character edges, `skip: 'code'` (fenced blocks), a node's
 * section (sections: indexPath -> [first, last line]), `from`, `limit` (1 to 1000) with `truncated`, and the 40 units of
 * line context before and after each match; `lines` (default: `text` split) is the document, which `replaceText` edits.
 * `ignoreFindLimit` returns every match with no `truncated`, as the oracle of what a search without a limit finds.
 * It counts every call the host counts (`findTerms`, every `ui.*`, `replaceText`; not `readTable`) in `log.calls`, enforces
 * the 200-call limit and the input limits of the operation (10,000 terms, 1,024 bytes a text, 1 MiB in all), and records
 * each `findTerms` call in `log.findTermsCalls`.
 * The case folding is `toLowerCase` per character, which is simple case folding for the texts the tests use.
 */
function createFakeContext({ text, lines = text.split('\n'), termsMarkdown = shippedTermsMarkdown, sections = {}, target = null, selection = null, review = (items) => items, ignoreFindLimit = false }) {
  const log = { findTermsCalls: [], reviews: [], replaceCalls: [], toasts: [], selects: [], calls: 0 };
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
      findTerms(terms, options = {}) {
        countCall();
        log.findTermsCalls.push({ terms, options });
        assert.ok(terms.length >= 1 && terms.length <= 10000, `${terms.length} terms`);
        let totalBytes = 0;
        for (const term of terms) {
          const bytes = Buffer.byteLength(term.text, 'utf8');
          totalBytes += bytes;
          assert.ok(bytes >= 1 && bytes <= 1024, `term text of ${bytes} bytes`);
          assert.ok(!/[\r\n]/.test(term.text) && term.text.trim() !== '', 'term text with a line break or blank');
          assert.ok(typeof term.id === 'string' && Buffer.byteLength(term.id, 'utf8') >= 1 && Buffer.byteLength(term.id, 'utf8') <= 256, 'term id');
        }
        assert.ok(totalBytes <= 1048576, 'terms over 1 MiB');
        assert.ok(Object.keys(options).every((key) => FIND_TERMS_OPTION_KEYS.includes(key)), `unknown option in ${Object.keys(options)}`);
        assert.equal(options.skip, 'code');
        assert.ok(options.limit === undefined || (Number.isInteger(options.limit) && options.limit >= 1 && options.limit <= 1000), `limit ${options.limit} is refused by doc.findTerms`);
        if (options.from !== undefined) {
          assert.ok(options.from.line < lines.length && options.from.column >= 0, 'from is not in the document');
        }
        const limit = ignoreFindLimit ? Infinity : options.limit ?? 1000;
        const handle = options.node;
        const indexPath = handle === undefined ? undefined : (handle.node ?? handle).indexPath;
        const [firstLine, lastLine] = indexPath === undefined ? [0, lines.length - 1] : sections[indexPath];
        const matches = [];
        let inFence = false;
        for (const [lineIndex, line] of lines.entries()) {
          if (matches.length > limit) break;
          if (line.startsWith('```')) { inFence = !inFence; continue; }
          if (inFence || lineIndex < firstLine || lineIndex > lastLine) continue;
          if (options.from !== undefined && lineIndex < options.from.line) continue;
          const fromColumn = options.from !== undefined && lineIndex === options.from.line ? options.from.column : 0;
          for (const { start, end, termIndex } of selectMatches(listCandidates(line, terms), fromColumn)) {
            matches.push({
              text: line.slice(start, end),
              before: line.slice(Math.max(0, start - 40), start), after: line.slice(end, end + 40), node: indexPath ?? null,
              termId: terms[termIndex].id,
              range: { version: 'v1', start: { line: lineIndex, column: start }, end: { line: lineIndex, column: end } },
            });
          }
        }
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
  // One call searches the spellings of the ignore-case rows, those of them that are their replacement up to case (`Marknode`, `Github`), the match-case spellings and the exact replacement `email`.
  assert.equal(log.findTermsCalls.length, 1);
  assert.deepEqual([...new Set(log.findTermsCalls[0].terms.map((term) => term.matchCase))].sort(), [false, true]);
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

test('400 spellings of both case classes are searched by one call, each reaching its own term', async () => {
  const rows = Array.from({ length: 400 }, (_, index) => `| Spelling-${index}.x | Fixed-${index} | ${index % 2 === 0 ? 'no' : 'yes'} |`);
  const termsMarkdown = ['| Find | Replace with | Match case |', '| --- | --- | --- |', ...rows].join('\n');
  const { context, log } = createFakeContext({ text: 'See Spelling-399.x and spelling-0.X and spelling-398.X and Spelling-1.x here.', termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 1);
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
  assert.ok(log.findTermsCalls.every((call) => call.options.node === target));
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
  assert.equal(log.findTermsCalls.length, 0, 'doc.findTerms refuses an empty list, so it is not called');
  const next = createFakeContext({ text: 'Marknode', termsMarkdown });
  await findNextTerm(next.context);
  assert.deepEqual(next.log.toasts, ['No terms found']);
  assert.equal(next.log.findTermsCalls.length, 0);
});

test('spellings with regex metacharacters are searched as literal text', async () => {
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
  assert.equal(log.findTermsCalls.length, 2, 'the first call is truncated, the second starts after its last match');
  assert.deepEqual(log.findTermsCalls[1].options.from, { line: 999, column: 8 });
});

test('a spelling that is its replacement up to case matches every case variant except the replacement', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode marknode MARKNODE markNode Marknode MarkNodes GitHub github GITHUB' });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [
    ['MarkNode', 9], ['MarkNode', 18], ['MarkNode', 27], ['MarkNode', 36], ['GitHub', 62], ['GitHub', 69],
  ]);
});

test('Find next term past the 1000th match selects the term on or after the selection in one search', async () => {
  const { context, log } = createFakeContext({ text: createLines(1200, 'Marknode').join('\n'), selection: { range: range(1100, 0, 0), text: '' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(1100, 0, 8)]);
  assert.equal(log.findTermsCalls.length, 1);
  assert.deepEqual(log.findTermsCalls[0].options, { skip: 'code', limit: 1, from: { line: 1100, column: 0 } });
});

test('Find next term after the last term wraps with a second search', async () => {
  const { context, log } = createFakeContext({ text: createLines(1200, 'Marknode').join('\n'), selection: { range: range(1199, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
  assert.equal(log.findTermsCalls.length, 2);
  assert.equal(log.findTermsCalls[1].options.from, undefined);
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
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['MN', range(0, 0, 9)]]);
});

test('a too-long spelling is reported by name with its size and the limit', async () => {
  const longSpelling = `Long.${'x.'.repeat(600)}end`;
  const termsMarkdown = ['| Find | Replace with |', '| --- | --- |', '| short | S |', `| other; ${longSpelling} | L |`].join('\n');
  const { context } = createFakeContext({ text: 'x', termsMarkdown });
  await assert.rejects(replaceTerms(context), (error) => {
    assert.match(error.message, /The spelling "Long\.x\.x\./);
    assert.match(error.message, /it is 1208 bytes, over the 1024 byte limit/);
    assert.ok(!error.message.includes('other'));
    return true;
  });
});

/** A dictionary table from rows of [find, replace with, match case, note?]. */
function dictionary(rows) {
  return ['| Find | Replace with | Match case | Note |', '| --- | --- | --- | --- |', ...rows.map(([find, replacement, matchCase = 'no', note = '']) => `| ${find} | ${replacement} | ${matchCase} | ${note} |`)].join('\n');
}

const TIME_LIMIT = 'the time a command may take';
const CALLS_LIMIT = 'the number of operation calls a command may make';
const stoppedEarlyToast = (limit) => `The search stopped early to stay within ${limit}, before finding a change; run Replace terms on a smaller section`;
const stoppedEarlyNote = (shown, limit) => `Showing the first ${shown}; the search stopped early to stay within ${limit}. Run again for the rest`;

test('a spelling equal to its replacement is searched too, and nothing is proposed for it', async () => {
  const termsMarkdown = dictionary([['Marknode; MarkNode', 'MarkNode'], ['email; e-mail', 'email', 'yes']]);
  const { context, log } = createFakeContext({ text: 'MarkNode email', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
  assert.equal(log.findTermsCalls.length, 1);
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

test('400 spellings in the shape of the shipped dictionary are searched by one call', async () => {
  const rows = Array.from({ length: 200 }, (_, index) => {
    const name = `Acme Widget Pro ${String(index).padStart(3, '0')}`;
    return [`${name.toLowerCase()}; ${name.replaceAll(' ', '')}`, name];
  });
  const text = 'acme widget pro 007 and Acme Widget Pro 008 and AcmeWidgetPro199';
  const { context, log } = createFakeContext({ text, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 1);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['Acme Widget Pro 007', 0], ['Acme Widget Pro 199', 48]]);
});

test('correct text shields a spelling inside it also in a document of more than 1000 matches', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['google docs; Google docs', 'Google Docs'], ['Docs', 'documents']]);
  const lines = ['Open Google Docs and the Docs folder.', ...createLines(1001, 'Marknode')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  const { items, options } = log.reviews[0];
  // "Docs" inside the correct "Google Docs" is not proposed, "Docs" on its own is.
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

test('1000 correct 40-letter spellings then 5 wrong ones review exactly the 5', async () => {
  const termsMarkdown = dictionary([['A'.repeat(40), 'a'.repeat(40)]]);
  const lines = [...createLines(1000, 'a'.repeat(40)), ...createLines(5, 'A'.repeat(40))];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [1000, 1001, 1002, 1003, 1004]);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('changes of both case classes beyond 1000 correct matches are all proposed, in document order', async () => {
  const termsMarkdown = dictionary([['A'.repeat(40), 'a'.repeat(40)], ['Zeta', 'ZETA', 'yes']]);
  const lines = createLines(1400, 'a'.repeat(40));
  lines.splice(500, 5, ...createLines(5, 'A'.repeat(40)));
  lines[1200] = 'A'.repeat(40);
  lines[1300] = 'Zeta';
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [500, 501, 502, 503, 504, 1200, 1300]);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('a spelling whose upper case differs from its replacement (dotless i) is searched and proposed', async () => {
  const termsMarkdown = dictionary([['xıx', 'xıx']]);
  const lines = [...createLines(1000, 'xıx'), 'xıX'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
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

test('Find next term finds a match beyond the first 1000 of any case class', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(1200, 'Marknode'), 'Zeta'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown, selection: { range: range(1199, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(1200, 0, 4)]);
});

test('a dictionary whose every spelling is its replacement searches and finds nothing to replace', async () => {
  const termsMarkdown = dictionary([['email', 'email', 'yes'], ['42', '42']]);
  const { context, log } = createFakeContext({ text: 'email 42', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.toasts, ['No terms to replace']);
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
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['GDocs']);
  assert.deepEqual(log.selects, [range(0, 16, 21)]);
});

test('a replacement longer than the term limit is not searched as correct text and does not fail the run', async () => {
  const longReplacement = `Long.${'x.'.repeat(600)}end`;
  const termsMarkdown = dictionary([['short', longReplacement]]);
  const { context, log } = createFakeContext({ text: 'a short b', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['short']);
  assert.equal(log.reviews[0].items.length, 1);
});

test('a spelling repeated in two rows belongs to the first row in every run, so run again does not swap it back', async () => {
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
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['Marknode', 'marknode', 'Github', 'GitHub', 'Git Hub']);
  assert.deepEqual(log.reviews[0].items.map((item) => item.replacement), ['MarkNode', 'MarkNode', 'GitHub']);
});

test('two rows matching one range pick the same row in a small and in a large document', async () => {
  // "github" (ignore case) and "Github" (match case, already correct) both match "Github": the ignore-case row comes first.
  const termsMarkdown = dictionary([['github', 'GitHub'], ['Github', 'Github', 'yes']]);
  const small = createFakeContext({ text: '', lines: ['Github'], termsMarkdown });
  await replaceTerms(small.context);
  const big = createFakeContext({ text: '', lines: ['Github', ...createLines(600, 'GitHub'), ...createLines(1001, 'GITHUB')], termsMarkdown });
  await replaceTerms(big.context);
  assert.deepEqual(small.log.reviews[0].items.map((item) => [item.replacement, item.range.start.line]), [['GitHub', 0]]);
  assert.deepEqual(big.log.reviews[0].items.slice(0, 2).map((item) => [item.replacement, item.range.start.line]), [['GitHub', 0], ['GitHub', 601]]);
});

test('correct text that a spelling can start inside and end beyond shields it, also in a large document', async () => {
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs Editor', 'Docs editor'], ['Editor Pro', 'EditorPro']]);
  for (const count of COUNTS_BELOW_AND_ABOVE_WINDOW) {
    const lines = repeatedTextThenLine(count, 'Google Docs', 'Open it in Google Docs Editor Pro today.');
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
    await replaceTerms(context);
    // "Docs Editor" starts inside the correct "Google Docs" and is not proposed; "Editor Pro" after it is.
    assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['EditorPro', 23]], `${count} lines`);
  }
});

test('the spelling after correct text is found among hundreds of spellings that begin like the one inside it', async () => {
  const filler = Array.from({ length: 300 }, (_, index) => [`Dock ${String(index).padStart(3, '0')}`, `Dock${index}`]);
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs Editor', 'Docs editor'], ['Editor Pro', 'EditorPro'], ...filler, ['Doc', 'Document'], ['Docz 1', 'Docz1']]);
  const [, above] = COUNTS_BELOW_AND_ABOVE_WINDOW.map((count) => repeatedTextThenLine(count, 'Google Docs', 'Open it in Google Docs Editor Pro today.'));
  const big = createFakeContext({ text: '', lines: above, termsMarkdown });
  await replaceTerms(big.context);
  assert.deepEqual(big.log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['EditorPro', 23]]);
});

test('the spelling after 1100 lines of the correct replacement is reached', async () => {
  const termsMarkdown = dictionary([['gdocs', 'Google Docs']]);
  const lines = [...createLines(1100, 'Google Docs'), 'Use gdocs now.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Google Docs', range(1100, 4, 9)]]);
  assert.equal(log.reviews[0].options.note, undefined);
  assert.equal(log.findTermsCalls.length, 2, 'the first call is truncated, the second starts after its last match');
});

test('correct text that overlaps another correct text at its end shields what it covers, also in a large document', async () => {
  const termsMarkdown = dictionary([['Visual Studio', 'Visual Studio'], ['Studio Code', 'VS Code'], ['Code Review', 'code review'], ['Review Board', 'ReviewBoard']]);
  for (const count of COUNTS_BELOW_AND_ABOVE_WINDOW) {
    const lines = repeatedTextThenLine(count, 'Visual Studio', 'Use Visual Studio Code Review Board.');
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
    await replaceTerms(context);
    assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['code review', 18]], `${count} lines`);
  }
});

test('a correct text that repeats itself ("Bora Bora Bora"): the leftmost match wins and the correct text beside it is kept', async () => {
  const termsMarkdown = dictionary([['Docs Bora', 'DB'], ['Bora Bora', 'Bora Bora'], ['Bora', 'BORAX']]);
  const { context, log } = createFakeContext({ text: 'Docs Bora Bora Bora', termsMarkdown });
  await replaceTerms(context);
  // `Docs Bora` takes the first `Bora`; the `Bora Bora` after it is correct text, so neither `Bora` inside it is proposed.
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['DB', 0]]);
});

test('1100 lines of correct text shield the spelling inside each; the spelling on its own after them is proposed', async () => {
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs', 'documents']]);
  const lines = repeatedTextThenLine(1100, 'Google Docs', 'Share the Docs.');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.line, item.range.start.column]), [['documents', 110, 10]]);
});

/**
 * Makes `Date.now` a clock that each `doc.find` of `context` advances by `findDurationMs`, for the time budget. Returns the function that restores the real clock.
 */
function useFakeClock(context, findDurationMs) {
  let nowMs = 1_000_000;
  const dateNow = mock.method(Date, 'now', () => nowMs);
  const findTerms = context.doc.findTerms;
  context.doc.findTerms = (terms, options) => {
    nowMs += findDurationMs;
    return findTerms(terms, options);
  };
  return () => dateNow.mock.restore();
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

test('a spelling equal to its replacement only by Unicode lowercasing is not taken for it: it is searched and proposed', async () => {
  // "Straẞe" (capital sharp s) lowercases to "straße", but "ß" has no single-character other case, so the spelling is no correct text of the row.
  const termsMarkdown = dictionary([['Straẞe', 'Straße']]);
  const lines = [...createLines(1001, 'Straße'), 'Straẞe'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range.start.line, item.replacement]), [[1001, 'Straße']]);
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

test('a correct row that wins a tie at one range still wins it in a large document', async () => {
  // "Google" is correct for the ignore-case row, which comes first, and a wrong spelling of the match-case row: no change.
  const termsMarkdown = dictionary([['Google', 'Google'], ['Google', 'Zed', 'yes']]);
  const small = createFakeContext({ text: '', lines: ['Google'], termsMarkdown });
  await replaceTerms(small.context);
  assert.deepEqual(small.log.toasts, ['No terms to replace']);
  const big = createFakeContext({ text: '', lines: createLines(1001, 'Google'), termsMarkdown });
  await replaceTerms(big.context);
  assert.deepEqual(big.log.toasts, ['No terms to replace']);
});

// ---- paging: one call returns up to 1000 matches, a truncated one continues after its last match ----------------

test('exactly 1000 changes in front of 1500 correct matches are known to be all of them: no note', async () => {
  const lines = [...createLines(1000, 'Marknode'), ...createLines(1500, 'MarkNode')];
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 3, 'two truncated calls, then the one that ends the document');
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.reviews[0].options.note, undefined);
});

test('exactly 1000 changes with a later truncated call that came back before the 1001st change carry no note', async () => {
  // 1000 wrong "Marknode" lines, 1000 plain lines, then 60 correct "ZETA" lines: no 1001st change follows the 1000th.
  const termsMarkdown = dictionary([['Marknode', 'MarkNode'], ['Zeta', 'ZETA', 'yes']]);
  const lines = [...createLines(1000, 'Marknode'), ...createLines(1000, 'plain'), ...createLines(60, 'ZETA')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.reviews[0].options.note, undefined);
  assert.equal(log.toasts.length, 0);
});

test('a document with more than 1000 changes is read until the 1001st change and no further', async () => {
  const lines = createLines(3000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 1000);
  assert.equal(log.findTermsCalls.length, 2);
  assert.deepEqual(log.findTermsCalls[1].options.from, range(999, 0, 8).end, 'the second call continues after the last match of the first');
});

test('paging stays within 200 calls, the review and the write included', async () => {
  // 59 terms (about 900 bytes each), each with 70 wrong lines of its own: far more than 1000 matches, so the search pages.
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

test('a search that stops paging before it finds a change says so rather than that nothing is to replace', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const lines = [...createLines(1500, 'MarkNode'), 'Marknode'];
  const log = await runReplaceWithFakeClock(3000, { termsMarkdown, lines });
  assert.equal(log.findTermsCalls.length, 1);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
});

test('paging stops starting calls past the time budget and the list is the first changes known', async () => {
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const lines = [...createLines(100, 'Marknode'), ...createLines(5000, 'MarkNode')];
  const log = await runReplaceWithFakeClock(800, { termsMarkdown, lines });
  // Four calls start (at 0, 800, 1600 and 2400 ms); at 3200 ms the fifth does not.
  assert.equal(log.findTermsCalls.length, 4);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), Array.from({ length: 100 }, (_, index) => index));
  assert.equal(log.reviews[0].options.note, stoppedEarlyNote(100, TIME_LIMIT));
});

test('paging stops before a call that would leave no calls for the review and the write', async () => {
  // 198 calls of 1000 matches each leave two of the 200 operation calls: the 199th is not made.
  const termsMarkdown = dictionary([['Marknode', 'MarkNode']]);
  const lines = [...createLines(198 * 1000 + 5, 'MarkNode'), 'Marknode'];
  const log = await runReplaceWithFakeClock(0, { termsMarkdown, lines });
  assert.equal(log.findTermsCalls.length, 198);
  assert.equal(log.reviews.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(CALLS_LIMIT)]);
  assert.equal(log.calls, 199);
});

test('one call searches a dictionary of 2,400 terms', async () => {
  const rows = Array.from({ length: 1200 }, (_, index) => [`widget${index}; Widget ${index}`, `Acme Widget${index}`]);
  const { context, log } = createFakeContext({ text: 'Our widget7 and Widget 1199 and Acme Widget3.', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 1);
  assert.ok(log.findTermsCalls[0].terms.length >= 2400);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['Acme Widget7', 4], ['Acme Widget1199', 16]]);
  assert.equal(log.calls, 3);
});

test('a dictionary over the 10,000-term limit is refused by file name and counts, before any search; Find next term needs spellings only', async () => {
  const rows = Array.from({ length: 6000 }, (_, index) => [`spelling${index}`, `Replacement${index}`]);
  const replace = createFakeContext({ text: 'x', termsMarkdown: dictionary(rows) });
  await assert.rejects(replaceTerms(replace.context), { message: 'The dictionary data/terms.md needs 12000 search terms (spellings and replacements), over the 10000 limit; remove some rows' });
  assert.equal(replace.log.findTermsCalls.length, 0);
  const findNext = createFakeContext({ text: 'x spelling5999', termsMarkdown: dictionary(rows) });
  await findNextTerm(findNext.context);
  assert.deepEqual(findNext.log.selects, [range(0, 2, 14)]);
});

test('a dictionary over the 1 MiB limit of search terms is refused by file name and size, before any search', async () => {
  const rows = Array.from({ length: 600 }, (_, index) => [`${'a'.repeat(900)}${index}`, `${'b'.repeat(900)}${index}`]);
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary(rows) });
  await assert.rejects(replaceTerms(context), { message: 'The dictionary data/terms.md needs 1083380 bytes of search terms (spellings and replacements), over the 1048576 byte limit; remove some rows' });
  assert.equal(log.findTermsCalls.length, 0);
});

test('a letter beyond ASCII that is no word character does not join a term: Net² and Net½ match Net, Net followed by a joiner does not', async () => {
  assert.deepEqual(await proposalsOf([['Net', 'Network']], ['Net² Net½ Net\u200d Net.']), [['Network', 'Net'], ['Network', 'Net'], ['Network', 'Net']]);
  assert.deepEqual((await proposalsOf([['Net', 'Network']], ['Net\u200dx ²Net Net\u200d'])).length, 1, 'only the ²Net');
});

test('Find next term with the cursor inside a longer term can select a shorter term inside it', async () => {
  const termsMarkdown = dictionary([['Mark Node', 'MarkNode'], ['Node', 'Node.js']]);
  const selection = { range: range(0, 3, 3), version: 'v1' };
  const { context, log } = createFakeContext({ text: 'Mark Node', termsMarkdown, selection });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 5, 9)]);
});

test('Find next term without a selection and no match searches once; with a selection it wraps with a second search', async () => {
  const none = createFakeContext({ text: 'nothing here', selection: null });
  await findNextTerm(none.context);
  assert.equal(none.log.findTermsCalls.length, 1);
  const selected = createFakeContext({ text: 'nothing here', selection: { range: range(0, 0, 3), version: 'v1' } });
  await findNextTerm(selected.context);
  assert.equal(selected.log.findTermsCalls.length, 2);
});

// ---- the replacement of a term that one of its own spellings already matches -----------------------------------------

/** The list a Replace terms run passes to `doc.findTerms`, as [matchCase, text] pairs in order. */
async function replaceTermListOf(rows) {
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 1);
  assert.ok(log.findTermsCalls[0].terms.every((term) => term.wholeWord === true));
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.id), log.findTermsCalls[0].terms.map((_, index) => String(index)));
  return log.findTermsCalls[0].terms.map((term) => [term.matchCase, term.text]);
}

test('a replacement that a spelling of its own row matches without case gets no entry of its own; the exact replacement of a match-case row has one', async () => {
  assert.deepEqual(await replaceTermListOf([['Marknode', 'MarkNode'], ['Github', 'GitHub', 'yes']]), [[false, 'Marknode'], [true, 'Github'], [true, 'GitHub']]);
});

test('a replacement that only another row\'s spelling matches keeps its entry, in the class of its row', async () => {
  // Ignore case: `Docs` is the first row's spelling and the second row's replacement, entered as correct text after the spellings; the spelling wins the match at one range, being earlier in the list.
  assert.deepEqual(await replaceTermListOf([['Docs', 'documents'], ['gdocs', 'Docs']]), [[false, 'Docs'], [false, 'gdocs'], [false, 'documents'], [false, 'Docs']]);
  // Match case: the replacement stays exact in the match-case class, whatever the case class of another row's spelling.
  assert.deepEqual(await replaceTermListOf([['Docs', 'documents'], ['gdocs', 'Docs', 'yes']]), [[false, 'Docs'], [false, 'documents'], [true, 'gdocs'], [true, 'Docs']]);
});

test('Find next term never searches replacements, so the rule does not apply to it', async () => {
  const { context, log } = createFakeContext({ text: 'MarkNode', termsMarkdown: dictionary([['Marknode', 'MarkNode']]), selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['Marknode']);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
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

/** A random dictionary of single-word terms (no overlaps between spellings, each a single word) and a document of `lineCount` lines. */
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
  // Runs of lines dense in one kind of text (to make some calls truncated and not others) mixed with sparse lines.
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
  let casesPaged = 0;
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
    casesPaged += actual.log.findTermsCalls.length > 1 ? 1 : 0;
    // The note both ways: present exactly when more than 1000 changes exist, so not for exactly 1000.
    assert.equal(actual.log.reviews[0]?.options.note, overflowed ? 'Showing the first 1000; run again for the rest' : undefined, `seed ${seed}`);
  }
  assert.ok(casesOver1000 >= 3 && casesPaged >= 3, `the random cases must exercise the paging: ${casesOver1000} over 1000 changes, ${casesPaged} paged`);
});

test('Find next term selects the same match as a search without any limit, from any selection, over random dictionaries and documents', async () => {
  let casesOver1000 = 0;
  for (const seed of RANDOM_CASE_SEEDS) {
    const random = createRandom(seed * 7);
    const { termsMarkdown, lines } = createRandomCase(random, 600 + random.int(2400));
    const selectionLines = [0, random.int(lines.length), random.int(lines.length), lines.length - 1];
    for (const [selectionIndex, line] of selectionLines.entries()) {
      // Half of the selections are inside the line, so some start after a match on their own line.
      const column = selectionIndex % 2 === 1 ? random.int(lines[line].length + 1) : 0;
      const selection = { range: range(line, column, column), text: '' };
      const actual = createFakeContext({ text: '', lines, termsMarkdown, selection });
      await findNextTerm(actual.context);
      const expected = await expectedFindNext(lines, termsMarkdown, selection, actual.log);
      assert.deepEqual(actual.log.selects, expected.selects, `seed ${seed} line ${line} column ${column}`);
      assert.equal(actual.log.toasts.length, expected.hasMessage ? 1 : 0, `seed ${seed} line ${line} column ${column}`);
      casesOver1000 += expected.matchCount > 1000 ? 1 : 0;
    }
  }
  assert.ok(casesOver1000 >= 3, `the random cases must hold more than 1000 matches: ${casesOver1000}`);
});

test('Find next term from a selection far into a long document selects the next match', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(400, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(401, 0, 8)]);
  assert.equal(log.calls, 2, 'one search and the selection');
});

test('Find next term after the last match of a long document wraps to the first in two searches', async () => {
  const lines = createLines(4000, 'Marknode');
  const { context, log } = createFakeContext({ text: '', lines, selection: { range: range(3999, 0, 8), text: 'Marknode' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(0, 0, 8)]);
  assert.equal(log.calls, 3, 'two searches and the selection');
});

// ---- Find next term from a selection among many matches of a long line --------------------------------------

/**
 * What Find next term should select from `selection`, from a search that returns every match (`ignoreFindLimit`): the first
 * one at or after the selection, else the first one (wrap), else a "No terms found" message.
 */
async function expectedFindNext(lines, termsMarkdown, selection, actualLog) {
  const reference = createFakeContext({ text: '', lines, termsMarkdown, selection, ignoreFindLimit: true });
  const { matches } = reference.context.doc.findTerms(actualLog.findTermsCalls[0].terms, { skip: 'code' });
  const after = matches.find(({ range: { start } }) => comparePositions(start, selection.range.end) >= 0);
  const selected = after ?? matches[0];
  return { selects: selected === undefined ? [] : [selected.range], hasMessage: selected === undefined, matchCount: matches.length };
}

/** What Find next term selects from `selection`, with the real search and what `expectedFindNext` says. */
async function findNextSelections(lines, termsMarkdown, selection) {
  const actual = createFakeContext({ text: '', lines, termsMarkdown, selection });
  await findNextTerm(actual.context);
  const expected = await expectedFindNext(lines, termsMarkdown, selection, actual.log);
  return { actual: actual.log, expected: { selects: expected.selects } };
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
  assert.equal(log.findTermsCalls.length, 0);
  assert.deepEqual(log.toasts, [stoppedEarlyToast(TIME_LIMIT)]);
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

test('the replacements with a non-word edge are whole-word terms of the same list: the app applies the boundary at a word-character edge only', async () => {
  const termsMarkdown = dictionary([['dotnet; NET', '.NET'], ['Csharp; C', 'C#', 'yes'], ['Yahoo', 'Yahoo!', 'yes'], ['hash', '#']]);
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.findTermsCalls.length, 1);
  const { terms } = log.findTermsCalls[0];
  assert.ok(terms.every((term) => term.wholeWord === true));
  // The ignore-case rows' replacements (`.NET`, `#`) come after their spellings without regard to case, the match-case rows' (`C#`, `Yahoo!`) exact after theirs.
  assert.deepEqual(terms.map((term) => [term.matchCase, term.text]), [
    [false, 'dotnet'], [false, 'NET'], [false, 'hash'], [false, '.NET'], [false, '#'],
    [true, 'Csharp'], [true, 'C'], [true, 'Yahoo'], [true, 'C#'], [true, 'Yahoo!'],
  ]);
});

test('Find next term searches no replacement', async () => {
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown: dictionary([['dotnet; NET', '.NET']]), selection: null });
  await findNextTerm(context);
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['dotnet', 'NET']);
  assert.ok(log.findTermsCalls[0].terms.every((term) => term.wholeWord === true));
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

test('1100 lines of a replacement with a non-word edge are correct text: the spellings after them are proposed', async () => {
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
 * enough that no search is truncated at 1000 matches for that.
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
  let casesPaged = 0;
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
    casesPaged += actual.log.findTermsCalls.length > 1 ? 1 : 0;
  }
  assert.ok(casesPaged >= 3, `the random cases must exercise the paging: ${casesPaged}`);
});

test('replacements with non-word edges and a spelling inside them: nothing is proposed inside correct text, and a run again finds nothing', async () => {
  for (const seed of RANDOM_CASE_SEEDS.slice(0, 12)) {
    const random = createRandom(seed * 17);
    const { termsMarkdown, lines } = createRandomEdgeCase(random, 300 + random.int(300), true);
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, termsMarkdown, 12);
    assert.equal(proposingRuns, 1, `seed ${seed}: ${proposingRuns} runs proposed something`);
  }
});

test('correct text that shields a spelling in 1100 lines is no change: three changes carry no note', async () => {
  // Three changes, then 1100 lines whose `Docs` inside the correct `Google Docs` is shielded.
  const termsMarkdown = dictionary([['Google Docs', 'Google Docs'], ['Docs', 'documents'], ['Marknode', 'MarkNode']]);
  const lines = ['Marknode', 'Marknode', 'Marknode', ...createLines(1100, 'Google Docs')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.equal(log.reviews[0].items.length, 3);
  assert.equal(log.reviews[0].options.note, undefined);
});

// ---- many matches of two case classes on one line --------

const SAME_LINE_CLAMP_TERMS = dictionary([['foo', 'FOO'], ['Bar', 'BAR', 'yes']]);

/**
 * Lines 0 to 4 hold 140 `foo` each (700 matches); line 5 holds 150 `Bar` (match-case) and then 400 `foo`, so the
 * first 1000 matches end on line 5, after the last `Bar`: both case classes have matches on that one line.
 */
function createSameLineClampLines() {
  return [
    ...Array.from({ length: 5 }, () => Array(140).fill('foo').join(' ')),
    [...Array(150).fill('Bar'), ...Array(400).fill('foo')].join(' '),
  ];
}

test('Find next term selects the next match when two case classes both hold many matches on one line', async () => {
  const lines = createSameLineClampLines();
  // The cursor is just after the 141st `Bar` of line 5; the next match is the 142nd (column 564).
  const selection = { range: range(5, 563, 563), text: '' };
  const { actual, expected } = await findNextSelections(lines, SAME_LINE_CLAMP_TERMS, selection);
  assert.deepEqual(expected.selects, [range(5, 564, 567)]);
  assert.deepEqual(actual.selects, expected.selects);
  assert.deepEqual(actual.toasts, []);
  assert.equal(actual.calls, 2, 'one search and the selection');
});

test('Find next term from a selection after the last match of one case class on the line where another ends selects what a search without a limit selects', async () => {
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

test('Find next term run again from a selection inside the first 1000 matches visits every match of two classes once', async () => {
  const lines = createSameLineClampLines();
  // The first 1000 of the 1250 matches in document order: lines 0 to 4 (700), the 150 `Bar` and 150 `foo` of line 5.
  const expectedStarts = [
    ...lines.slice(0, 5).flatMap((_, line) => Array.from({ length: 140 }, (_, index) => ({ line, column: 4 * index }))),
    ...Array.from({ length: 300 }, (_, index) => ({ line: 5, column: 4 * index })),
  ];
  assert.equal(expectedStarts.length, 1000);
  let selection = { range: { version: 'v1', start: expectedStarts[699], end: { line: 4, column: 4 * 139 + 3 } }, text: '' };
  for (let step = 700; step < 1000; step++) {
    const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: SAME_LINE_CLAMP_TERMS, selection });
    await findNextTerm(context);
    assert.deepEqual(log.toasts, [], `step ${step}`);
    const [selected] = log.selects;
    assert.deepEqual(selected.start, expectedStarts[step], `step ${step}`);
    selection = { range: selected, text: '' };
  }
  // The 1001st match is found too: the search restarts at the end of the selection.
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: SAME_LINE_CLAMP_TERMS, selection });
  await findNextTerm(context);
  assert.deepEqual(log.toasts, []);
  assert.equal(log.selects.length, 1);
  assert.deepEqual(log.selects[0].start, { line: 5, column: 4 * 300 });
});

test('Replace terms with two classes that end on one line proposes the first 1000 changes', async () => {
  // 500 `foo` on lines 0 to 4, then 300 `Bar` and 600 `foo` on line 5.
  const lines = [...Array.from({ length: 5 }, () => Array(100).fill('foo').join(' ')), [...Array(300).fill('Bar'), ...Array(600).fill('foo')].join(' ')];
  const reference = createFakeContext({ text: '', lines: [...lines], termsMarkdown: SAME_LINE_CLAMP_TERMS, ignoreFindLimit: true });
  await replaceTerms(reference.context);
  const { context, log } = createFakeContext({ text: '', lines: [...lines], termsMarkdown: SAME_LINE_CLAMP_TERMS });
  await replaceTerms(context);
  const toKeys = (reviewLog) => reviewLog.reviews[0].items.map((item) => `${item.range.start.line}:${item.range.start.column}:${item.replacement}`);
  assert.deepEqual(toKeys(log), toKeys(reference.log).slice(0, 1000));
  assert.equal(log.findTermsCalls.length, 2, 'the second call finds out that no 1001st change follows');
});

test('Find next term selects past the 500th line of 1200 lines of `Node Node` whichever term it matches', async () => {
  // `Node` (ignore case) and `Node Node` (match case): the longer match wins on each line, so the first 1000 matches are lines 0 to 999.
  const termsMarkdown = dictionary([['Node', 'Node.js'], ['Node Node', 'NN', 'yes']]);
  const lines = createLines(1200, 'Node Node');
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown, selection: { range: range(499, 9, 9), text: '' } });
  await findNextTerm(context);
  assert.deepEqual(log.selects, [range(500, 0, 9)]);
  assert.deepEqual(log.toasts, []);
});

// ---- the order of the list: replacements with a non-word edge ---------------------------------------------------------

test('a replacement with a non-word edge is listed after every spelling, so at one range the spelling wins', async () => {
  // `.net` is a spelling of the first row and the (ignore-case) replacement of the second: both match `.NET` of `ASP.NET`.
  const termsMarkdown = dictionary([['.net', 'dotNET'], ['dotnet', '.NET']]);
  const { context, log } = createFakeContext({ text: 'Built on ASP.NET today.', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.findTermsCalls[0].terms.map((term) => term.text), ['.net', 'dotnet', 'dotNET', '.NET']);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range.start.column, item.range.end.column, item.replacement]), [[12, 16, 'dotNET']]);
});

test('the terms of ignore-case rows come before those of match-case rows, the replacements with a non-word edge of each class last in it', async () => {
  const termsMarkdown = dictionary([['Csharp', 'C#', 'yes'], ['dotnet', '.NET']]);
  const { context, log } = createFakeContext({ text: 'x', termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.findTermsCalls[0].terms.slice(-3).map((term) => [term.matchCase, term.text]), [[false, '.NET'], [true, 'Csharp'], [true, 'C#']]);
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
  assert.deepEqual(await replaceTermListOf([['NET', '.NET'], ['Github', 'GitHub', 'yes']]), [[false, 'NET'], [false, '.NET'], [true, 'Github'], [true, 'GitHub']]);
  // The replacement is an implicit spelling after the spellings.
  assert.deepEqual(await replaceTermListOf([['node js', 'Node.js']]), [[false, 'node js'], [false, 'Node.js']]);
});

test('two ignore-case rows with replacements that differ only by case: the first row wins the text of both', async () => {
  // Like a spelling, the replacement of the second row belongs to the first row, so `.net` and `.NET` are the first row's correct text up to case:
  // no spelling of that row lies inside them, so they are left alone (each row's own spellings give each its replacement) and one run is enough.
  const { text, proposingRuns } = await replaceTextToFixedPoint([['aa', '.Net'], ['bb', '.NET']], 'x .net and .NET and aa and bb');
  assert.equal(text, 'x .net and .NET and .Net and .NET');
  assert.equal(proposingRuns, 1);
});

test('a case variant of a replacement that no spelling of its row lies inside is left alone in a document of more than 1000 matches too', async () => {
  const termsMarkdown = dictionary([['dotnet', '.NET'], ['Golang', 'Go']]);
  const lines = [...createLines(1100, 'ASP.NET'), 'Built on .Net and help@example.net and dotnet, go and Golang.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  const lastItems = log.reviews[0].items.map((item) => [item.range.start.line, item.range.start.column, item.range.end.column, item.replacement]);
  // `.Net`, `.net` of the e-mail address and `go` are correct up to case, as the correct text they are; `dotnet` and `Golang` are the changes.
  assert.deepEqual(lastItems, [[1100, 39, 45, '.NET'], [1100, 54, 60, 'Go']]);
});

test('correct text up to case in 1100 lines is no change, and the spelling after it is proposed', async () => {
  const termsMarkdown = dictionary([['dotnet', '.NET']]);
  const lines = [...createLines(1100, 'help@example.net'), 'Now dotnet.'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.range.start.line, item.replacement]), [[1100, '.NET']]);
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

test('at one range the ignore-case row wins over a match-case row when its match is the replacement itself', async () => {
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

test('a case variant correct up to case still shields a spelling of another row inside it, also when the other row is match-case', async () => {
  // `go tools` is not changed (no spelling of its row, `Gopher`, lies inside it), and neither is the `tools` of another row inside it,
  // a match-case row.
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

// ---- a dropped spelling does not hide the replacement of an ignore-case row ----------------------------------------

/** The Replace terms run on `text` repeated until nothing is proposed: the text it ended with and the runs that proposed something. */
async function replaceTextUntilNothingIsProposed(rows, text) {
  const lines = [text];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  return { text: lines[0], proposingRuns };
}

test('a spelling dropped for overlapping an earlier match does not hide the replacement of an ignore-case row, so a spelling inside it is not changed', async () => {
  // `docs editor` starts inside the correct `Google Docs` (dropped) and overlaps the `Editor` that the correct `Editor Pro` begins with;
  // `Pro` (match case) lies inside the correct `Editor Pro`.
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
  // `Editor Pro` (ignore case) starts inside the correct `-eDiTOR` (match case), is dropped there, and overlaps the ` Pro` of the
  // correct `Pro Node` (a replacement of an ignore-case row), so `Node` inside it would be changed.
  const rows = [['Google Docs', '-eDiTOR', 'yes'], ['Editor Pro', 'Run Mark'], ['Node; Docs', 'Pro Node']];
  const lines = ['-eDiTOR Pro Node today'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  assert.equal(proposingRuns, 0);
  assert.deepEqual(lines, ['-eDiTOR Pro Node today']);
});

test('the replacement of a row is not hidden by a dropped spelling: the lowercase editor pro becomes Editor Pro once, not Editor Editor Pro', async () => {
  // README rows: `Google Docs` (match case) wins `Google Docs editor pro.`; `docs editor` starts inside it and is dropped, and drops `editor`
  // `editor`: the `pro` after it must still be left inside the correct-up-to-case `editor pro` of the implicit replacement.
  const rows = [['Google Docs', 'GDocs', 'yes'], ['docs editor', 'DE'], ['pro', 'Editor Pro']];
  for (const [text, expected] of [
    ['Open Google Docs editor pro.', 'Open GDocs Editor Pro.'],
    ['Open Google Docs EDITOR PRO.', 'Open GDocs Editor Pro.'],
    ['Open Google Docs Editor Pro.', 'Open GDocs Editor Pro.'],
  ]) {
    assert.deepEqual(await replaceTextUntilNothingIsProposed(rows, text), { text: expected, proposingRuns: 1 }, text);
  }
});

test('the same with 70 more rows in the dictionary: the dropped spelling and `pro` are far apart in the list', async () => {
  const padding = Array.from({ length: 70 }, (_, index) => [`qzpad${String(index).padStart(3, '0')}xxxxxxxx`, 'X']);
  const rows = [['we stopped at the big', 'We stopped at the Big'], ['big acme', 'BigAcme'], ['widget5', 'Acme Widget5'], ...padding];
  for (const text of ['We stopped at the big ACME WIDGET5 now.', 'We stopped at the big acme widget5 now.']) {
    const { text: ended, proposingRuns } = await replaceTextUntilNothingIsProposed(rows, text);
    assert.equal(ended, 'We stopped at the Big Acme Widget5 now.', text);
    assert.equal(proposingRuns, 1);
  }
});

test('the replacement of an ignore-case row is listed after the spellings, and so is a spelling that is its replacement up to case', async () => {
  // Ignore-case spellings; the correct text of the ignore-case rows (the spellings that are their replacement up to case, `Marknode`, then the implicit replacements); the match-case spellings; the exact replacements.
  assert.deepEqual(await replaceTermListOf([['editorpro', 'Editor Pro'], ['Pro', 'PRO', 'yes']]), [[false, 'editorpro'], [false, 'Editor Pro'], [true, 'Pro'], [true, 'PRO']]);
  assert.deepEqual(await replaceTermListOf([['editorpro', 'Editor Pro'], ['pro', 'PRO']]), [[false, 'editorpro'], [false, 'pro'], [false, 'Editor Pro']]);
  assert.deepEqual(await replaceTermListOf([['Marknode', 'MarkNode'], ['mark', 'Mark Node']]), [[false, 'mark'], [false, 'Marknode'], [false, 'Mark Node']]);
});

test('a dropped spelling that is a replacement up to case does not hide the implicit replacement of another row: install node, Node.js', async () => {
  // `install node` (its own replacement up to case) starts inside the match-case `To install` and is dropped; it must not hide the `NODE` that `Node.js` begins with:
  // the `Node` spelling inside the variant `NODE.JS` must not be proposed alone (`Node.js.JS`).
  const rows = [['Node; NodeJS; node js', 'Node.js'], ['install node', 'install Node'], ['To install', 'To set up', 'yes']];
  assert.deepEqual(await replaceTextUntilNothingIsProposed(rows, 'To install NODE.JS now'), { text: 'To set up Node.js now', proposingRuns: 1 });
});

test('a spelling that is its replacement up to case is not hidden by a dropped spelling either: Docs Editor beside Google Docs', async () => {
  // `Editor Pro` is both the row's spelling and its replacement up to case. `docs editor` (dropped inside the correct `Google Docs`) must not hide its start,
  // or `Pro` of another row, a spelling inside it, would be changed.
  const rows = [['Google Docs', 'Google Docs', 'yes'], ['docs editor', 'DocsEditor'], ['Editor Pro', 'Editor Pro'], ['Pro', 'Professional']];
  const lines = ['Open Google Docs Editor Pro today.'];
  const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 6);
  assert.equal(proposingRuns, 0);
  assert.deepEqual(lines, ['Open Google Docs Editor Pro today.']);
});

// ---- the word character and the case-insensitive edge entries that decide a shielding rule --------------------------------------

test('a joiner (a Join_Control character) is a word character: a replacement ending with it has no non-word edge, so it is an ordinary entry', async () => {
  // U+200D is a word character: with it counted, `A` + joiner needs no edge entry of its own and sits with the other correct text.
  assert.deepEqual(await replaceTermListOf([['aa', 'A‍']]), [[false, 'aa'], [false, 'A‍']]);
  assert.deepEqual(await replaceTermListOf([['aa', '‍A']]), [[false, 'aa'], [false, '‍A']]);
});

test('the replacement of an ignore-case row with a non-word edge is listed once, after the correct text', async () => {
  assert.deepEqual(await replaceTermListOf([['NET', '.NET']]), [[false, 'NET'], [false, '.NET']]);
  assert.deepEqual(await replaceTermListOf([['dotnet', '.NET']]), [[false, 'dotnet'], [false, '.NET']]);
});

test('the exact replacement of a match-case row stays correct text when a match-case spelling is dropped beside it', async () => {
  // `Docs Editor` (match case) is dropped for overlapping the correct `Google Docs`. The spelling `Pro` (or `pro`) inside the exact `Editor Pro` must not be proposed beside it (`Editor Editor Pro`, `Editor PRO`). Nothing is to change on `Open Google Docs Editor Pro.` in any of these dictionaries.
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

test('the exact replacements of the match-case rows are listed after their spellings', async () => {
  const terms = await replaceTermListOf([['Docs Editor', 'DE', 'yes'], ['Pro', 'Editor Pro', 'yes'], ['Marknode', 'MarkNode']]);
  assert.deepEqual(terms, [[false, 'Marknode'], [true, 'Docs Editor'], [true, 'Pro'], [true, 'DE'], [true, 'Editor Pro']]);
});

test('a dropped spelling hides no other spelling: `node editor` beside the correct `mark node` leaves `editor pro max` to be found', async () => {
  const rows = [['mark node', 'Mark Node'], ['node editor', 'NodeEditor'], ['editor pro max', 'EPM'], ['pro max', 'ProMax']];
  const { context, log } = createFakeContext({ text: '', lines: ['Use mark node editor pro max.'], termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['Mark Node', range(0, 4, 13)], ['EPM', range(0, 14, 28)]]);
});

test('correct texts that overlap shield each other: Docs Editor drops the correct Editor Pro, and nothing inside Pro Node is changed', async () => {
  const rows = [['Docs Editor', 'DE'], ['ep', 'Editor Pro'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  const { context, log } = createFakeContext({ text: '', lines: ['Docs Editor Pro Node'], termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['DE', range(0, 0, 11)]]);
});

test('correct texts that overlap at their ends are apart when a spelling drops the first: `pro node` and `NODE JS` after `Editor Pro`', async () => {
  // The spelling `Editor Pro` is kept and drops the correct `Pro NODE` (the implicit `pro node`) that starts inside it. The `NODE` that the correct `NODE JS`
  // begins with must stay: `Node` must not become `NODE JS`, nor the `JS` of the correct text `Google`.
  const rows = [['Editor Pro', 'pro node'], ['Node', 'NODE JS'], ['js', 'Google']];
  const lines = ['Editor Pro NODE JS'];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['pro node', range(0, 0, 10)]]);
});

test('correct text that contains another correct text shields it: Docs Editor, then Editor Pro Node holding Pro Node', async () => {
  const rows = [['Docs Editor', 'DE'], ['epn', 'Editor Pro Node'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  const { context, log } = createFakeContext({ text: '', lines: ['Docs Editor Pro Node'], termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range]), [['DE', range(0, 0, 11)]]);
});

/** The rows of a chain of `count` spellings that each hold the first word of the next one (`alpha11 alpha12` holds `alpha12`). */
const chainRows = (count, matchCase = 'no') => Array.from({ length: count }, (_, index) => [`alpha${index} alpha${index + 1}`, `R${index}`, matchCase]);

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

test('correct texts that overlap shield what they cover: 72 real product names beside `explorer`', async () => {
  const rows = [...MICROSOFT_PRODUCT_NAMES.map((name) => [name.toLowerCase(), name]), ['explorer', 'File Explorer']];
  const lines = ['Open Microsoft Azure Storage Explorer to browse blobs.', 'Open Storage Explorer to browse blobs.', 'Install Microsoft Azure DevOps Server today.', 'Open explorer to browse files.'];
  assert.deepEqual(await proposalsOf(rows, lines), [['File Explorer', 'explorer']]);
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
    // Match case: the exact `Über Pro` is a correct text that the dropped `Docs Über` (inside `Google Docs`) must not hide.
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

test('a match-case spelling that is its replacement is correct text: it is listed after the spellings', async () => {
  // `Docs` -> `Docs` (Match case yes) shields; a dropped match of one must not hide the other.
  assert.deepEqual(await replaceTermListOf([['Pro', 'Professional', 'yes'], ['Docs', 'Docs', 'yes']]), [[true, 'Pro'], [true, 'Docs'], [true, 'Professional']]);
  // Run on the text: the `Docs` of `Google Docs` (identity row, exact) is not replaced, and `Docs Pro` stays.
  const rows = [['Google Docs', 'Google Docs', 'yes'], ['Docs', 'documents', 'yes'], ['Zed', 'Docs Pro', 'yes']];
  assert.deepEqual(await proposalsOf(rows, ['Open Google Docs now.']), []);
});

test('a spelling inside the interior of a longer correct text: Pro Node inside Editor Pro Node Ultra changes nothing', async () => {
  // `Docs Editor` is kept and drops the correct `Editor Pro Node Ultra` that starts inside it; `Pro Node` lies in the middle of that text, not at its end, and the `Node` after
  // it must not be changed.
  const rows = [['Docs Editor', 'DE'], ['epnu', 'Editor Pro Node Ultra'], ['pn', 'Pro Node'], ['Node', 'NODEX']];
  assert.deepEqual(await proposalsOf(rows, ['Docs Editor Pro Node Ultra']), [['DE', 'Docs Editor']]);
});

test('a spelling inside the correct replacement is no change in 1500 lines; the 5 lines after them are proposed', async () => {
  // `Pro` -> `Pro Max` (Match case yes) over 1500 lines of `Pro Max`: the correct text wins each of them over the `Pro` inside it.
  const lines = [...createLines(1500, 'Pro Max here'), ...createLines(5, 'Pro alone')];
  const { context, log } = createFakeContext({ text: '', lines, termsMarkdown: dictionary([['Pro', 'Pro Max', 'yes']]) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.line), [1500, 1501, 1502, 1503, 1504]);
  assert.equal(log.findTermsCalls.length, 2);
});

test('a spelling is dropped as inside its own replacement only where the replacement stands whole-word and exactly as written', async () => {
  // `MyGoogle Docs`: the replacement `Google Docs` is there, but not at a word boundary: `Docs` is still proposed.
  assert.deepEqual(await proposalsOf([['Docs', 'Google Docs', 'yes']], ['MyGoogle Docs here']), [['Google Docs', 'Docs']]);
  // `Docs Professional`: the replacement `Docs Pro` is there, but its end is not at a word boundary.
  assert.deepEqual(await proposalsOf([['Docs', 'Docs Pro', 'yes']], ['Docs Professional']), [['Docs Pro', 'Docs']]);
  // A lowercase variant of the replacement is no reason to leave the spelling: `max pro` of `gold max pro` is a variant of `Max Pro` that the earlier `gold max` overlaps and drops.
  assert.deepEqual(await proposalsOf([['gold max', 'GM'], ['Pro', 'Max Pro']], ['gold max pro']), [['GM', 'gold max'], ['Max Pro', 'pro']]);
});

test('a spelling inside its own row\'s correct text is not proposed even when the correct text was lost to its own overlap: Pro Pro -> Pro Pro Pro stays at a fixed point', async () => {
  // The correct `.NET .NET js Pro` takes the first `Pro`, so the `Pro Pro Pro` after it cannot be found whole; the `Pro Pro` that remains stands inside its own replacement and is not proposed.
  for (const matchCase of ['yes', 'no']) {
    const rows = [['.NET .NET js', '.NET .NET js Pro'], ['Pro Pro', 'Pro Pro Pro', matchCase]];
    const lines = ['.NET .NET js Pro Pro Pro Pro Pro Pro'];
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary(rows), 4);
    assert.equal(proposingRuns, 0, matchCase);
    assert.deepEqual(lines, ['.NET .NET js Pro Pro Pro Pro Pro Pro'], matchCase);
  }
});

test('a spelling whose own replacement stands over it is not proposed when an earlier overlapping match took the replacement\'s start', async () => {
  // Each shape is correct text that a longer match to its left overlaps; none of the rows may change it.
  assert.deepEqual(await proposalsOf([['Bora Bora', 'Bora Bora'], ['Bora island', 'Bora Bora island', 'yes']], ['Fly to Bora Bora Bora island now.']), [], 'Bora Bora before Bora island');
  assert.deepEqual(await proposalsOf([['Microsoft Teams', 'Microsoft Teams'], ['Rooms', 'Teams Rooms']], ['Open Microsoft Teams Rooms now.']), [], 'Microsoft Teams Rooms');
  assert.deepEqual(await proposalsOf([['dotnetx', '.NET Core'], ['Apps', 'Core Apps']], ['Use .NET Core Apps now.']), [], '.NET Core Apps');
  assert.deepEqual(await proposalsOf([['Pro Pro', 'Pro Pro Pro']], ['Pro Pro Pro Pro Pro']), [], 'Pro Pro self-overlap');
});

test('a spelling is dropped as inside its own replacement only where the replacement stands whole-word: Teams is proposed in Microsoft-Teams Rooms', async () => {
  assert.deepEqual(await proposalsOf([['Microsoft Teams', 'Microsoft Teams'], ['Rooms', 'Teams Rooms']], ['Open Microsoft Teams Rooms and MyTeams Rooms now.']), [['Teams Rooms', 'Rooms']]);
});

test('a spelling that is a variant of its longer replacement settles in one run: MAX -> max max MAX', async () => {
  for (const matchCase of ['no', 'yes']) {
    const lines = ['MAX'];
    const { proposingRuns } = await replaceUntilNothingIsProposed(lines, dictionary([['MAX', 'max max MAX', matchCase]]), 5);
    assert.equal(proposingRuns, 1, matchCase);
    assert.deepEqual(lines, ['max max MAX'], matchCase);
  }
});

test('a spelling is dropped only where its own row\'s replacement covers it whole-word in the context: Docs in Google Docs stays, Docs in Google-Docs does not', async () => {
  const rows = [['Docs', 'Google Docs', 'yes']];
  const { context, log } = createFakeContext({ text: 'Google Docs, Google-Docs and Docs.', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => item.range.start.column), [20, 29]);
});

test('a text that overlaps itself: `Docs Bora` takes the first Bora and the Bora Bora after it is correct text', async () => {
  const rows = [['Docs Bora', 'DB'], ['Bora Bora', 'Bora Bora'], ['Bora', 'BORAX']];
  const { context, log } = createFakeContext({ text: 'Docs Bora Bora Bora', termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  assert.deepEqual(log.reviews[0].items.map((item) => [item.replacement, item.range.start.column]), [['DB', 0]]);
});

test('a long chain of spellings does not hide the next ones: `Google Docs`, `Docs Editor` and `Editor Pro` are all found', async () => {
  const rows = [...chainRows(1500, 'yes'), ['Google Docs', 'GDocs'], ['Docs Editor', 'DE', 'yes'], ['Editor Pro', 'EP', 'yes']];
  const { context, log } = createFakeContext({ text: '', lines: ['Open Google Docs Editor Pro.'], termsMarkdown: dictionary(rows) });
  await replaceTerms(context);
  // `Docs Editor` starts inside `Google Docs`, which is taken first, so `Editor Pro` after it is proposed in the same run.
  assert.deepEqual(log.reviews[0].items.map((item) => item.replacement), ['GDocs', 'EP']);
});

test('replacements with a non-word edge that overlap: `Docs.` is taken first, and the spelling inside the correct `Net!` is not proposed', async () => {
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


test('a replacement with a non-word edge stands alone as correct text and shields the spelling inside it: .NET, C#, Yahoo!', async () => {
  const rows = [['dotnet; NET', '.NET'], ['Csharp; C', 'C#', 'yes'], ['Yahoo', 'Yahoo!', 'yes']];
  assert.deepEqual(await proposalsOf(rows, ['Build it with .NET.', 'Written in C# today', 'Search Yahoo! now', 'Use dotnet and Csharp and Yahoo']), [['.NET', 'dotnet'], ['C#', 'Csharp'], ['Yahoo!', 'Yahoo']]);
});

test('nested correct text shields the spelling contained in it, which is proposed on its own', async () => {
  const rows = [['gdocs', 'Google Docs'], ['Docs', 'documents'], ['Docs Pro', 'Docs Professional']];
  assert.deepEqual(await proposalsOf(rows, ['Open Google Docs Professional and Docs.']), [['documents', 'Docs']]);
});

test('Bora Bora style self-overlap: the leftmost correct text is kept and the one overlapping it does not hide what follows', async () => {
  const rows = [['Bora Bora', 'Bora Bora'], ['Bora', 'BORAX']];
  assert.deepEqual(await proposalsOf(rows, ['Fly to Bora Bora Bora Bora now, or Bora.']), [['BORAX', 'Bora']]);
});
