import type { Doc, Extension, NodeHandle, TextPosition, TextRange } from 'marknode';

/** One row of data/terms.md. */
export interface Term {
  /** The spellings to find, in the order of the Find cell. */
  spellings: string[];
  replacement: string;
  /** True when only the exact capitalisation of a spelling matches. */
  matchCase: boolean;
  note: string;
}

/** One spelling of a term inside a query, as one capture group. */
export interface QueryEntry {
  term: Term;
  spelling: string;
  /** The regex group (exactly one capture group) that matches this spelling. */
  group: string;
  /** UTF-8 bytes of the plain escaped spelling: orders the alternation longest spelling first. */
  plainBytes: number;
  /** UTF-8 bytes of `group`. */
  groupBytes: number;
  /** The spelling in the case of its query: as it is for a match-case query, in lower case for an ignore-case one. */
  foldedSpelling: string;
  /**
   * True for the replacement of an ignore-case row searched as an implicit spelling of that row (Replace terms): its
   * match is proposed only where a spelling of the row lies inside it, else it is correct text up to case.
   */
  isImplicitReplacement: boolean;
}

/** One `find` query: the spellings of several terms combined, one capture group per spelling. */
export interface TermQuery {
  query: string;
  caseSensitive: boolean;
  /**
   * True for `doc.find`'s whole-word option, which wraps the query as `\b(?:query)\b`. False for the queries of
   * replacements that begin or end with a non-word character, which carry their own `\b` at the word-character edges.
   */
  wholeWord: boolean;
  /** `entries[i]` is the spelling of capture group `i + 1`. */
  entries: QueryEntry[];
}

export interface TermMatch {
  range: TextRange;
  /** The matched text. */
  text: string;
  term: Term;
}

/** The longest query `doc.find` accepts, in UTF-8 bytes. */
export const MAX_QUERY_BYTES = 1024;
/** The most matches `doc.find` returns, and the most items `ui.review` takes: the most a command works on. */
export const MAX_MATCHES = 1000;
/**
 * The most operation calls one run may make. The host counts every operation except `extension.readData` and
 * `extension.readTable`: each `doc.*` and `ui.*` call (`find`, `replaceText`, `ui.review`, `ui.select`, `ui.toast`).
 */
export const MAX_OPERATION_CALLS = 200;
/** Replace terms makes these calls besides its searches: `ui.review` and `doc.replaceText`. */
export const REPLACE_CALLS_BESIDES_SEARCHES = 2;
/** Find next term makes this call besides its searches: `ui.select`. */
export const FIND_NEXT_CALLS_BESIDES_SEARCHES = 1;
/** How much of the line `doc.find` returns before and after a match, in UTF-16 code units. */
export const MATCH_CONTEXT_UNITS = 40;
/**
 * A run may use 5 s of script time, and the time spent waiting for `doc.find` counts. Measured in the real script host
 * (wasmtime with QuickJS, the app's `doc.find` over a 3000-line document, 11 queries of about 25 capture groups): a
 * search costs about 0.02 s with 48 matches and about 0.35 s with 1000, so about 0.33 ms for each match it returns,
 * almost all of it carrying the match from the host to the script; merging 4500 matches takes about 0.2 s, and the
 * review's items and the write about 0.3 s. Reading the dictionary and building the queries cost about 1.1 to 1.5 ms for
 * each row (two spellings and a replacement), the host being two orders of magnitude slower than Node: 0.33 s for the
 * shipped-shape 200 rows (400 spellings), 0.8 s for 600 rows, 1.3 to 1.4 s for 1200 rows of random words, 2.6 to 2.8 s for 2400
 * rows, which leaves 0.2 to 0.4 s of the deadline below for their searches. Keeping overlapping texts apart
 * costs about 0.03 ms for each entry of a dictionary in which no text holds the start of another; correct text that holds
 * the start of other correct text costs about 0.5 to 1.4 ms for each such row (600 chain rows `alphaN alphaN+1` take 0.5 s more:
 * 0.96 s with the old cut-off, 1.44 s), and the spellings at most the 20,000 units (about 0.26 s) of `MIN_SPELLING_OVERLAP_CHECK_WORK`
 * unless there are more than 1,250 of them.
 * No further search is started once this many milliseconds have passed since the command started (not since its first
 * search: reading the dictionary and building the queries count): the largest search (1000 matches) started just before
 * this limit still ends before 3.5 s, and what follows stays under 1 s. It applies to every search of the first round,
 * to a search that grows a truncated query (`searchAdaptively`) and to the second pass. Past it the matches already seen
 * are used, as far as they are known to be the first ones.
 */
export const NEW_SEARCH_START_DEADLINE_MS = 3000;
/**
 * The `limit` of every query in a first search. Returning a match costs time (see `NEW_SEARCH_START_DEADLINE_MS`), and
 * dense queries are the usual case of a large document: the 17 queries of the old first search (the spellings and the
 * replacements as correct text) at the limit of 1000 returned up to 17000 matches, about 5.5 s, over the whole run's
 * budget. 11 queries at 48 return at most 528 matches (0.2 s), enough changes to extrapolate how far the document
 * must be read; a larger first limit only returns more of what a second search returns again. Measured at 3000 lines
 * with the margin below: 32 took three rounds (3.9 s), 48 two (3.1 s), 64 two (3.2 s).
 */
export const FIRST_SEARCH_LIMIT = 48;
/** A truncated query's `limit` grows by at least this many matches when it is searched again, so every round makes progress. */
export const SEARCH_LIMIT_MIN_STEP = 16;
/**
 * How much further than the extrapolated line a round searches. A search again returns every match from the start of
 * the document, so a round that stops just short costs another full round of calls and matches, and the matches of a
 * query are not spread evenly (the first 48 of a query are a poor sample of its density). Measured with the first limit
 * of 48 at 3000 lines of 3 matches each (2 of them correct text): 1.1 and 1.25 took three rounds (5300 and 5700
 * matches, 3.3 and 3.5 s), 1.5 took two (5000 matches, 3.1 s) and 2.0 took two with more matches (6200, 3.6 s).
 */
export const SEARCH_TARGET_MARGIN = 1.5;
/**
 * The number of times the queries may all be searched again that a run keeps calls for: the first search uses a small
 * `limit` only when the budget has room for this many more rounds of all queries, otherwise every query starts at
 * `MAX_MATCHES`, as a run that cannot grow its searches must. A dictionary of up to 66 queries is searched in small
 * steps: measured, 2300 spellings of 25 bytes (one row each, a one-letter replacement) make 65 queries, and 1500 rows
 * of `widgetN; widget N` → `Acme WidgetN` make 64. The replacements are searched in queries of their own, so ones as
 * long as the spellings take as many queries again.
 */
export const RESERVED_SEARCH_ROUNDS = 2;

/**
 * The work that `buildQueries` may spend on keeping overlapping texts apart (`listOverlappingTexts`), in units (the
 * weights are below). Measured in the script host (QuickJS in a wasm interpreter, 3 to 40 µs for an operation, about
 * 10 µs for each array made), a unit costs 9 to 21 µs, about 13 µs, for every shape of dictionary tried.
 * The correct text (the replacements, the spellings that are their row's replacement, and the replacements with a
 * non-word edge) is looked at in full, and only this safety bound stops it: a pair of correct texts in one query changes
 * correct text, so no realistic dictionary may reach the bound. A replacement of a few words costs 12 to 35 units and about 3 more for each further word (800 rows of phrases that
 * share words, 10,000; 2,000 rows `Pro Xn` and `Xn Pro`, 65,000; 300 rows with replacements of 100 words drawn from 40
 * common ones, 90,000), and replacements of hundreds of repeated words cost millions (249 replacements of `a a ... a`
 * of 2 to 250 words, 14 million units, about 3 minutes in the script host), which is what the bound is for: it is
 * 150,000 units, about 2 s.
 * The spellings have a budget of their own, because a pair of spellings missed only loses a change:
 * `SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY` for each spelling, but at least `MIN_SPELLING_OVERLAP_CHECK_WORK` (about 0.26 s).
 * It covers the 282 real product names tried (a few units), 100 rows of two to three words drawn from 30 words (10,000
 * units) and a chain of 600 rows that each hold the first word of the next (20,000); 300 such rows from 30 words need
 * 63,000 and are packed past the budget. A dictionary that needs more is packed without the rule for the texts not yet
 * looked at, as `packEntries` does.
 */
export const MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK = 150000;
export const SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY = 16;
export const MIN_SPELLING_OVERLAP_CHECK_WORK = 20000;
/** The units for each entry of the dictionary for the pass over all its texts that finds the words that begin a text and stand inside another (a few operations, each a few microseconds, on each text). */
const ENTRY_SCAN_WORK = 2;
/** A native scan of a text (a regular expression over it) takes about half a microsecond for each character: this many of them are a unit. */
const CHARACTERS_SCANNED_PER_WORK = 32;
/** The units for each word of a text that is split into words and looked up. */
const WORD_WORK = 1;
/** The units for each word of a text walked word by word (about ten operations). */
const WALK_WORK = 4;
/** The units for each place in a text where a word begins another text (a slice of the rest of the text, looked up by that string). */
const START_WORK = 8;
/** The units for each text looked at where a word begins another text. */
const PROBE_WORK = 3;
/** The units for each pair, or each side, recorded. */
const LINK_WORK = 4;
/** A line is tested against this many words that begin texts at most in one regular expression; with more, it is split and its words are looked up. */
const MAX_WORDS_IN_HIT_PATTERN = 24;
/** With fewer texts than this that can hold the start of another, no regular expression is built to test them (compiling one takes about 4 ms in the script host). */
const MIN_TEXTS_FOR_PATTERNS = 150;

const MISSING_TABLE_MESSAGE = 'The dictionary data/terms.md has no table with Find and Replace with columns';

/** The key of `row` that is the column `columnName` (compared trimmed, without regard to case), or undefined. */
function findColumnKey(row: Record<string, string>, columnName: string): string | undefined {
  return Object.keys(row).find((header) => header.trim().toLowerCase() === columnName.toLowerCase());
}

/** Reads the dictionary; throws the FR-18 message when data/terms.md has no Find / Replace with table. */
export function loadTerms(extension: Extension): Term[] {
  let rows: Record<string, string>[];
  try {
    rows = extension.readTable('terms.md');
  } catch (error) {
    if ((error as { code?: string }).code === 'not-found') {
      throw new Error(MISSING_TABLE_MESSAGE);
    }
    throw error;
  }
  if (rows.length > 0 && (findColumnKey(rows[0], 'Find') === undefined || findColumnKey(rows[0], 'Replace with') === undefined)) {
    throw new Error(MISSING_TABLE_MESSAGE);
  }
  // Every row of a table has the keys of its header: the script host is slow at searching a row's keys for each cell.
  const [findKey, replacementKey, matchCaseKey, noteKey] = ['Find', 'Replace with', 'Match case', 'Note'].map((columnName) => (rows.length === 0 ? undefined : findColumnKey(rows[0], columnName)));
  const readCell = (row: Record<string, string>, key: string | undefined): string => (key === undefined ? undefined : row[key]) ?? '';
  const terms: Term[] = [];
  for (const row of rows) {
    const spellings = readCell(row, findKey).split(';').map((spelling) => spelling.trim()).filter((spelling) => spelling !== '');
    const replacement = readCell(row, replacementKey);
    if (spellings.length === 0 || replacement === '') {
      continue;
    }
    terms.push({
      spellings,
      replacement,
      matchCase: readCell(row, matchCaseKey).trim().toLowerCase() === 'yes',
      note: readCell(row, noteKey),
    });
  }
  return terms;
}

/**
 * Escapes `text` as a literal for the Rust `regex` crate (the syntax of `doc.find`'s regex mode):
 * the same characters as `regex::escape`. Each is a punctuation character, so the backslash form
 * is valid in Rust; do not reuse this for JavaScript RegExp in unicode mode, which refuses `\-`.
 */
export function escapeForRustRegex(text: string): string {
  return text.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, '\\$&');
}

function utf8Length(text: string): number {
  if (/^[\x00-\x7f]*$/.test(text)) {
    return text.length;
  }
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0) as number;
    bytes += codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
  }
  return bytes;
}

function describeSpelling(spelling: string): string {
  const characters = [...spelling];
  return characters.length > 60 ? `${characters.slice(0, 60).join('')}...` : spelling;
}

/** The plain entry of a spelling: its escaped text as one capture group. */
function buildPlainEntry(term: Term, spelling: string, foldedSpelling: string, isImplicitReplacement: boolean): QueryEntry {
  const group = `(${escapeForRustRegex(spelling)})`;
  const groupBytes = utf8Length(group);
  return { term, spelling, group, plainBytes: groupBytes, groupBytes, foldedSpelling, isImplicitReplacement };
}

/** True when `text` begins or ends with a character that is not a word character: `doc.find`'s whole-word option never matches it standing alone. */
function hasNonWordEdge(text: string): boolean {
  const characters = [...text];
  return !isWordCharacter(characters[0]) || !isWordCharacter(characters[characters.length - 1]);
}

/**
 * The entry of a replacement with a non-word edge (`.NET`, `C#`, `Yahoo!`), searched without `doc.find`'s whole-word
 * option, which would require a word character beside that edge. The group keeps one capture group and holds a `\b`
 * only at an edge that is a word character: `(\.NET\b)`, `(\bYahoo!)`, `(\bC\#)`. `plainBytes` leaves the `\b` out, so
 * the alternation orders these as it orders plain spellings.
 */
function buildEdgeReplacementEntry(term: Term, foldedSpelling: string, isImplicitReplacement: boolean): QueryEntry {
  const characters = [...term.replacement];
  const escaped = escapeForRustRegex(term.replacement);
  const group = `(${isWordCharacter(characters[0]) ? '\\b' : ''}${escaped}${isWordCharacter(characters[characters.length - 1]) ? '\\b' : ''})`;
  return { term, spelling: term.replacement, group, plainBytes: utf8Length(`(${escaped})`), groupBytes: utf8Length(group), foldedSpelling, isImplicitReplacement };
}

/**
 * The entries of the replacements with a non-word edge of the rows of one case class (`caseSensitive` is the rows' Match
 * case), one per distinct text (in the ignore-case class, per text without regard to case: the first row wins, as for
 * spellings), when the group fits the query limit. Such a replacement is correct text like any other, but it only
 * shields (and is only recognised) with these entries: a whole-word search of it matches nowhere but glued to a word
 * character, so `NET` → `.NET` would be proposed again in every `.NET` it has produced (`..NET`). Never for a spelling:
 * a spelling is searched whole-word. In the ignore-case class the entry is an implicit spelling of its row (`.Net` is
 * matched and proposed as `.NET`, as `NET` of `ASP.NET` would be, but only where a spelling of the row lies inside it: see
 * `isCorrectUpToCase`), searched without regard to case like the row's spellings.
 */
function buildEdgeReplacementEntries(terms: readonly Term[], caseSensitive: boolean): QueryEntry[] {
  const entries: QueryEntry[] = [];
  const keysSeen = new Set<string>();
  for (const term of terms) {
    const key = caseSensitive ? term.replacement : term.replacement.toLowerCase();
    if (term.matchCase === caseSensitive && hasNonWordEdge(term.replacement) && !keysSeen.has(key)) {
      keysSeen.add(key);
      const entry = buildEdgeReplacementEntry(term, key, !caseSensitive);
      if (entry.groupBytes <= MAX_QUERY_BYTES) {
        entries.push(entry);
      }
    }
  }
  return entries;
}

/**
 * Packs entries into as few queries of one case class as the 1 KiB limit allows: longest spelling first (so the
 * regex's leftmost-first alternation prefers the longer spelling at one position), joined as `(s1)|(s2)|...`.
 */
function packEntries(entries: readonly QueryEntry[], caseSensitive: boolean, wholeWord: boolean): TermQuery[] {
  const queries: TermQuery[] = [];
  const sorted = [...entries].sort((a, b) => b.plainBytes - a.plainBytes);
  let current: QueryEntry[] = [];
  let currentBytes = 0;
  const flush = (): void => {
    if (current.length > 0) {
      queries.push({ query: current.map(({ group }) => group).join('|'), caseSensitive, wholeWord, entries: current });
    }
    current = [];
    currentBytes = 0;
  };
  for (const entry of sorted) {
    const { groupBytes } = entry;
    if (current.length > 0 && currentBytes + 1 + groupBytes > MAX_QUERY_BYTES) {
      flush();
    }
    currentBytes += (current.length === 0 ? 0 : 1) + groupBytes;
    current.push(entry);
  }
  flush();
  return queries;
}

/** The ASCII word characters (a letter, a digit or `_`) as a regular expression class body; `isAsciiWordCharacterCode` tests the same set by code. */
const ASCII_WORD_CHARACTER_CLASS = 'A-Za-z0-9_';
/** The characters of a text that `isWordCharacter` knows as word characters, as the Unicode classes of its expression. */
const WORD_CHARACTER_CLASSES = '\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}';

/**
 * The expressions are built when first needed: the script host compiles every expression literal with Unicode classes
 * (about 4 ms each) whenever it loads the script, and an ASCII dictionary needs none of them.
 */
let asciiNonWordCharacterPattern: RegExp | undefined;
let wordCharacterPattern: RegExp | undefined;
let nonWordBmpCharacterPattern: RegExp | undefined;
let nonWordAstralCharacterPattern: RegExp | undefined;

/** One word character, as `isWordCharacter` decides for a character beyond ASCII. */
function getWordCharacterPattern(): RegExp {
  wordCharacterPattern ??= new RegExp(`[${WORD_CHARACTER_CLASSES}]`, 'u');
  return wordCharacterPattern;
}

/**
 * `text` with every character that is no word character (`isWordCharacter`), space or newline turned into spaces, as
 * long as `text`: a character outside the BMP becomes two spaces and any other one space (in unicode mode a surrogate
 * pair is one character, so two expressions). An ASCII text takes one expression without Unicode classes.
 * It agrees with `isWordCharacter` for every code point, checked in Node 24 and in the script host; both follow the host's
 * Unicode tables, which are newer than the app's regex (about 4,700 code points assigned in Unicode 17 are word
 * characters here and not yet for the app's `\b`: README, limit 5).
 */
function replaceNonWordCharactersWithSpaces(text: string): string {
  if (/^[\x00-\x7f]*$/.test(text)) {
    asciiNonWordCharacterPattern ??= new RegExp(`[^${ASCII_WORD_CHARACTER_CLASS} \\n]`, 'g');
    return text.replace(asciiNonWordCharacterPattern, ' ');
  }
  nonWordBmpCharacterPattern ??= new RegExp(`[^${WORD_CHARACTER_CLASSES} \\n\\u{10000}-\\u{10FFFF}]`, 'gu');
  nonWordAstralCharacterPattern ??= new RegExp(`[^${WORD_CHARACTER_CLASSES} \\n\\u{0}-\\u{FFFF}]`, 'gu');
  return text.replace(nonWordBmpCharacterPattern, ' ').replace(nonWordAstralCharacterPattern, '  ');
}

/** What is left of the work the overlap checks of the queries that share it may do (the correct text, or the spellings: see `MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK`). */
interface OverlapCheckBudget {
  workLeft: number;
}

/**
 * Entries that all overlap the same other entries, kept once instead of as a pair for each of them (a pair-heavy
 * dictionary has millions): the packing marks the queries that hold a member of the side, and an entry that overlaps the
 * side is kept out of them.
 */
interface OverlapSide {
  /** The entries of the side, by index. */
  indexes: number[];
  /** The queries that hold a member, by query index (`hasMemberInQuery`) and as a list. */
  queryIndexes: number[];
  hasMemberInQuery: boolean[];
}

/**
 * The overlaps of the entries of one group, by entry index (arrays with holes: none for an entry without any).
 * `overlappingIndexes[i]` lists the entries that overlap entry `i` one by one. `ownSides[i]` are the sides entry `i`
 * is a member of, and `facingSides[i]` the sides each of whose members overlaps entry `i`: a side and its facing side
 * make a pair of every member of the one with every member of the other.
 */
interface OverlapConflicts {
  hasOverlaps: boolean;
  overlappingIndexes: number[][];
  ownSides: OverlapSide[][];
  facingSides: OverlapSide[][];
}

/** A place in a text where other texts can start, with the entries whose texts can start there. */
interface StartInText {
  offset: number;
  entriesThere: readonly number[];
  /** The index in the `boundaries` of the text of the first place where a text can end beyond `offset`. */
  firstEndIndex: number;
}

/** A text looked at closely: where other texts can start in it, and where a text can end in it. */
interface TextPlaces {
  starts: StartInText[];
  /** The offsets in ascending order where a text found inside it can end, as in `canTextEndAt` for a whole-word one; null when every text must be looked at for each start. */
  boundaries: number[] | null;
}

/** The entries of a group by what their texts begin with: the first word, or the first character when that is no word character. */
interface EntriesByStart {
  entriesByKey: Map<string, number[]>;
  /** The entries whose text has more than one word (or, without the whole-word option, all of them): the ones that can hold the start of another text. */
  entriesThatMayHoldStarts: number[];
  /** True when some text begins with a non-word character: a text can then hold its start after any word. */
  hasNonWordStart: boolean;
  /** Tests whether a text holds a non-word character that begins some text; null when no text does, or when there are few texts (`MIN_TEXTS_FOR_PATTERNS`: building the pattern costs more than it saves). */
  nonWordStartPattern: RegExp | null;
  /** Tests whether a line holds, after its first word, one of a few words that begin texts; null when there are more of them than `MAX_WORDS_IN_HIT_PATTERN`, or few texts. */
  hitWordPattern: RegExp | null;
}

/** The words that begin some text and also stand inside another text (or inside the same one), and whether some text begins with a non-word character. */
interface WordsBeginningAndInsideTexts {
  words: string[];
  hasNonWordStart: boolean;
}

/** The state of the search for the overlaps of the entries of one group. */
interface OverlapSearch {
  foldedTexts: readonly string[];
  wholeWord: boolean;
  conflicts: OverlapConflicts;
  overlapCheckBudget: OverlapCheckBudget;
  /** The texts that begin with a rest of a text and continue beyond it, by that rest; null for a rest with none. */
  extendingSidesByRest: Map<string, ExtendingSides | null>;
  /** By entry index: the last entry that was linked to it, so that a pair found again is not recorded again. */
  lastLinkedFrom: number[];
  /** The entries by text, built when first needed. */
  entriesByText: Map<string, number[]> | null;
}

/** The texts that end with a rest of text (`owners`) and the texts that begin with that rest and continue beyond it (`extending`). */
interface ExtendingSides {
  owners: OverlapSide;
  extending: OverlapSide;
}

/** The offsets (UTF-16 units) strictly inside `text` where a text can start: at a word boundary, and unless `wholeWord` also before any non-word character (a text with a non-word edge carries a `\b` only at a word-character edge). */
function listStartOffsetsInside(text: string, wholeWord: boolean): number[] {
  const offsets: number[] = [];
  let offset = 0;
  let previousIsWord = false;
  for (const character of text) {
    const isWord = isWordCharacter(character);
    if (offset > 0 && (isWord !== previousIsWord || (!wholeWord && !isWord))) {
      offsets.push(offset);
    }
    previousIsWord = isWord;
    offset += character.length;
  }
  return offsets;
}

/** True when a text that is found from some offset of `text` can end at `end`: at the end of `text`, at a word boundary, and unless `wholeWord` also after a non-word character. */
function canTextEndAt(text: string, end: number, wholeWord: boolean): boolean {
  if (end >= text.length) {
    return true;
  }
  const isWordBefore = isWordCharacter(characterBefore(text, end));
  return isWordBefore !== isWordCharacterAt(text, end) || (!wholeWord && !isWordBefore);
}

/** The lines of `wordText` (`textCount` texts joined by newlines, each non-word character turned into a space by `replaceNonWordCharactersWithSpaces`); null when a text held a newline. */
function splitIntoWordLines(wordText: string, textCount: number): string[] | null {
  const lines = wordText.split('\n');
  return lines.length === textCount ? lines : null;
}

/** A pattern for a character of `characters`, when there is one. */
function createCharacterClassPattern(characters: readonly string[]): RegExp | null {
  return characters.length === 0 ? null : new RegExp(`[${characters.map((character) => character.replace(/[\\\]^-]/g, '\\$&')).join('')}]`, 'u');
}

/**
 * The words of `lines` (texts as `splitIntoWordLines` gives them) that begin a text and also stand after the first word of a
 * text: where none does, and no text begins with a non-word character, no text can hold the start of another and the texts
 * need no further look. One pass over the lines, then native splits and filters of all the words at once.
 */
function findWordsBeginningAndInsideTexts(lines: readonly string[]): WordsBeginningAndInsideTexts {
  const firstWords = new Set<string>();
  const partsAfterFirstWord: string[] = [];
  let hasNonWordStart = false;
  for (const line of lines) {
    const space = line.indexOf(' ');
    firstWords.add(space < 0 ? line : line.slice(0, space));
    if (space >= 0) {
      partsAfterFirstWord.push(line.slice(space + 1));
      hasNonWordStart = hasNonWordStart || space === 0;
    }
  }
  firstWords.delete('');
  const wordsAfterFirstWord = partsAfterFirstWord.join(' ').split(' ');
  return { words: [...new Set(wordsAfterFirstWord.filter(firstWords.has, firstWords))], hasNonWordStart };
}

/** The entries of `foldedTexts` by what the texts begin with (`lines`, the texts as `splitIntoWordLines` gives them, are null when the whole-word rule does not apply: every entry is then a candidate). */
function groupEntriesByStart(foldedTexts: readonly string[], lines: readonly string[] | null, hitWords: readonly string[]): EntriesByStart {
  const entriesByKey = new Map<string, number[]>();
  const entriesThatMayHoldStarts: number[] = [];
  const nonWordStartCharacters: string[] = [];
  for (let index = 0; index < foldedTexts.length; index++) {
    if (lines === null) {
      entriesThatMayHoldStarts.push(index);
      continue;
    }
    const line = lines[index];
    const space = line.indexOf(' ');
    const key = space < 0 ? line : space > 0 ? line.slice(0, space) : (characterAt(foldedTexts[index], 0) as string);
    if (space >= 0) {
      entriesThatMayHoldStarts.push(index);
    }
    if (space === 0 && !nonWordStartCharacters.includes(key)) {
      nonWordStartCharacters.push(key);
    }
    const entries = entriesByKey.get(key);
    if (entries === undefined) {
      entriesByKey.set(key, [index]);
    } else {
      entries.push(index);
    }
  }
  const hasPatterns = entriesThatMayHoldStarts.length >= MIN_TEXTS_FOR_PATTERNS;
  return {
    entriesByKey,
    entriesThatMayHoldStarts,
    hasNonWordStart: nonWordStartCharacters.length > 0,
    nonWordStartPattern: hasPatterns ? createCharacterClassPattern(nonWordStartCharacters) : null,
    hitWordPattern: hasPatterns && hitWords.length > 0 && hitWords.length <= MAX_WORDS_IN_HIT_PATTERN ? new RegExp(` (?:${hitWords.join('|')})(?= |$)`) : null,
  };
}

/** Adds a start at `offset` to `starts` when `entriesThere` (the entries whose texts begin there, if any) holds an entry of another text than `index`'s. */
function addStartIfAnotherTextBeginsThere(starts: StartInText[], firstEndIndex: number, offset: number, entriesThere: number[] | undefined, index: number): void {
  if (entriesThere !== undefined && (entriesThere.length > 1 || entriesThere[0] !== index)) {
    starts.push({ offset, entriesThere, firstEndIndex });
  }
}

/**
 * The places of a whole-word text where another text can start strictly inside it: where a word begins that is the
 * first word of another text, and where a non-word character follows a word and begins another text. The words are
 * those of `line`, the text with every non-word character a space. Splitting and filtering the words of a text take
 * a unit of work for each, and the text is walked word by word, at `WALK_WORK` for each, only when one of them can begin another text.
 */
function findWordPlaces(index: number, text: string, line: string, entriesByStart: EntriesByStart, overlapCheckBudget: OverlapCheckBudget): TextPlaces | null {
  const { entriesByKey, hasNonWordStart, nonWordStartPattern, hitWordPattern } = entriesByStart;
  const mayHoldNonWordStart = hasNonWordStart && (nonWordStartPattern === null || nonWordStartPattern.test(text));
  overlapCheckBudget.workLeft -= 1;
  if (hitWordPattern !== null && !hitWordPattern.test(line.slice(line.indexOf(' '))) && !mayHoldNonWordStart) {
    return null;
  }
  const words = line.split(' ');
  overlapCheckBudget.workLeft -= WORD_WORK * words.length;
  if (!hasWordThatBeginsAnotherText(index, words, entriesByKey) && !mayHoldNonWordStart) {
    return null;
  }
  overlapCheckBudget.workLeft -= WALK_WORK * words.length;
  return walkWords(index, text, words, entriesByStart);
}

/**
 * Whether one of `words` of the text of entry `index` begins a text other than that entry's: the first word of the text,
 * unless the text begins with a non-word character, is one of the words that begin a text, so another one, or the same
 * again, is what the text is walked for.
 */
function hasWordThatBeginsAnotherText(index: number, words: readonly string[], entriesByKey: ReadonlyMap<string, number[]>): boolean {
  const wordsThatBeginTexts = words.filter(entriesByKey.has, entriesByKey);
  return wordsThatBeginTexts.length > (words[0] === '' ? 0 : 1) && [...new Set(wordsThatBeginTexts)].some((word) => {
    const entriesThere = entriesByKey.get(word) as number[];
    return entriesThere.length > 1 || entriesThere[0] !== index;
  });
}

/** The places where other texts can start in a text, from its `words` (the text with every non-word character a space, split), and the places where a text found inside it can end. */
function walkWords(index: number, text: string, words: readonly string[], { entriesByKey, hasNonWordStart }: EntriesByStart): TextPlaces {
  const starts: StartInText[] = [];
  const boundaries: number[] = [];
  let offset = 0;
  for (const word of words) {
    if (word.length > 0) {
      const end = offset + word.length;
      if (offset > 0) {
        boundaries.push(offset);
        addStartIfAnotherTextBeginsThere(starts, boundaries.length, offset, entriesByKey.get(word), index);
      }
      boundaries.push(end);
      if (hasNonWordStart && end < text.length) {
        addStartIfAnotherTextBeginsThere(starts, boundaries.length, end, entriesByKey.get(characterAt(text, end) as string), index);
      }
    }
    offset += word.length + 1;
  }
  if (boundaries[boundaries.length - 1] !== text.length) {
    boundaries.push(text.length);
  }
  return { starts, boundaries };
}

/** Records that entry `first` and entry `second` overlap, both ways, unless they hold one text. */
function linkEntries(search: OverlapSearch, first: number, second: number): void {
  const { foldedTexts, conflicts, lastLinkedFrom } = search;
  if (lastLinkedFrom[second] === first || foldedTexts[first] === foldedTexts[second]) {
    return;
  }
  lastLinkedFrom[second] = first;
  search.overlapCheckBudget.workLeft -= LINK_WORK;
  conflicts.hasOverlaps = true;
  (conflicts.overlappingIndexes[first] ??= []).push(second);
  (conflicts.overlappingIndexes[second] ??= []).push(first);
}

/** The entries by text. */
function getEntriesByText(search: OverlapSearch): Map<string, number[]> {
  if (search.entriesByText === null) {
    const entriesByText = new Map<string, number[]>();
    search.foldedTexts.forEach((text, index) => {
      const entries = entriesByText.get(text);
      if (entries === undefined) {
        entriesByText.set(text, [index]);
      } else {
        entries.push(index);
      }
    });
    search.entriesByText = entriesByText;
  }
  return search.entriesByText;
}

/**
 * The entries whose texts lie within the rest of the text of entry `index` from `start.offset`, and end where a text can
 * end (`canTextEndAt`). Looked for by trying each entry that begins there, or, when those outnumber the places where a text
 * can end in the rest, by looking up the slice up to each of those places. Each try or lookup takes `PROBE_WORK` units.
 */
function listEntriesWithinRest(index: number, start: StartInText, boundaries: readonly number[] | null, search: OverlapSearch): number[] {
  const { foldedTexts, overlapCheckBudget } = search;
  const text = foldedTexts[index];
  const { offset, entriesThere } = start;
  if (boundaries !== null && entriesThere.length > boundaries.length - start.firstEndIndex) {
    const found: number[] = [];
    overlapCheckBudget.workLeft -= PROBE_WORK * (boundaries.length - start.firstEndIndex);
    for (let boundaryIndex = start.firstEndIndex; boundaryIndex < boundaries.length; boundaryIndex++) {
      found.push(...(getEntriesByText(search).get(text.slice(offset, boundaries[boundaryIndex])) ?? []));
    }
    return found;
  }
  overlapCheckBudget.workLeft -= PROBE_WORK * entriesThere.length;
  const restLength = text.length - offset;
  return entriesThere.filter((other) => foldedTexts[other].length <= restLength && text.startsWith(foldedTexts[other], offset) && canTextEndAt(text, offset + foldedTexts[other].length, search.wholeWord));
}

/**
 * The sides for the texts that begin with `rest` and continue beyond it, made once for every text that ends with `rest`:
 * the entries of `entriesThere` whose texts are longer than `rest` and begin with it (not when `rest` ends in a word
 * character and the text goes on with one: a text ends at a word boundary, so no word character can follow it). Each
 * entry of `entriesThere` takes `PROBE_WORK` units, once for each rest. Null when there is none.
 */
function findExtendingSides(rest: string, entriesThere: readonly number[], search: OverlapSearch): ExtendingSides | null {
  const known = search.extendingSidesByRest.get(rest);
  if (known !== undefined) {
    return known;
  }
  const { foldedTexts, conflicts } = search;
  search.overlapCheckBudget.workLeft -= PROBE_WORK * entriesThere.length;
  const endsWithWordCharacter = isWordCharacter(characterBefore(rest, rest.length));
  const extendingIndexes = entriesThere.filter((other) => {
    const otherText = foldedTexts[other];
    return otherText.length > rest.length && otherText.startsWith(rest) && !(endsWithWordCharacter && isWordCharacterAt(otherText, rest.length));
  });
  let sides: ExtendingSides | null = null;
  if (extendingIndexes.length > 0) {
    sides = { owners: { indexes: [], queryIndexes: [], hasMemberInQuery: [] }, extending: { indexes: extendingIndexes, queryIndexes: [], hasMemberInQuery: [] } };
    for (const other of extendingIndexes) {
      (conflicts.ownSides[other] ??= []).push(sides.extending);
      (conflicts.facingSides[other] ??= []).push(sides.owners);
    }
  }
  search.extendingSidesByRest.set(rest, sides);
  return sides;
}

/** Records the overlaps of the text of entry `index` that start at `start`: the entries within the rest of the text one by one, and the entries that extend beyond the rest as sides. */
function recordOverlapsStartingAt(index: number, start: StartInText, boundaries: readonly number[] | null, search: OverlapSearch): void {
  const { conflicts, overlapCheckBudget } = search;
  overlapCheckBudget.workLeft -= START_WORK;
  for (const other of listEntriesWithinRest(index, start, boundaries, search)) {
    linkEntries(search, index, other);
  }
  const sides = findExtendingSides(search.foldedTexts[index].slice(start.offset), start.entriesThere, search);
  if (sides !== null) {
    overlapCheckBudget.workLeft -= LINK_WORK;
    conflicts.hasOverlaps = true;
    sides.owners.indexes.push(index);
    (conflicts.ownSides[index] ??= []).push(sides.owners);
    (conflicts.facingSides[index] ??= []).push(sides.extending);
  }
}

/**
 * The overlaps of the texts of a group of entries: the texts that a regex alternation must not hold together. A text
 * can start strictly inside another one (in a document where both are matched, `wholeWord`: at word boundaries; otherwise
 * a text also starts, or ends, at a non-word character, as a replacement with a non-word edge carries a `\b` only at a
 * word-character edge) and be within it or continue beyond it. Of two such texts in one query, the earlier match consumes
 * the start of the other, and when that match is later dropped (it overlaps a match of another query) the other is lost,
 * though it is real. Texts that only share a start (one a prefix of the other) are no pair: the longer is tried first, and
 * a match that drops it overlaps the shorter too. A text overlapping itself (`Go Go`) is no pair, however much its own
 * occurrences consume each other (a limit in the README: no query can find both, and a spelling inside the lost one may be
 * proposed), and neither are two entries of one text (a spelling and its case variant of one row): where one matches the
 * other does too, and is dropped with it.
 * The work is bounded, because the script host is slow (an operation costs about 3 to 40 µs) and a dictionary can hold
 * millions of pairs: every word looked at, every entry looked at and every pair found takes units from
 * `overlapCheckBudget`, and with none left the texts not yet looked at have no overlaps (those found stand), so the
 * caller packs them as `packEntries` does. A whole-word text is looked at closely only where a word begins that is the
 * first word of another text (`findWordPlaces`; the words are found with a native split of all the texts at once,
 * `splitIntoWordLines`), so a dictionary in which no text holds the start of another costs a native split and filter
 * of each text. A query that is not whole-word looks at every other text from every place of a text where one can start.
 * The texts that begin with the rest of one text are the same for every text that ends with that rest
 * (`findExtendingSides`), so they are kept once, not as a pair with each of them.
 */
function listOverlappingTexts(foldedTexts: readonly string[], wholeWord: boolean, overlapCheckBudget: OverlapCheckBudget): OverlapConflicts {
  // Arrays indexed by entry, not a Map or Set keyed by number: in the script host a Map keyed by number costs about 0.15 ms an access.
  const conflicts: OverlapConflicts = { hasOverlaps: false, overlappingIndexes: [], ownSides: [], facingSides: [] };
  const joinedTexts = foldedTexts.join('\n');
  overlapCheckBudget.workLeft -= Math.ceil(joinedTexts.length / CHARACTERS_SCANNED_PER_WORK);
  const wordText = wholeWord && overlapCheckBudget.workLeft > 0 ? replaceNonWordCharactersWithSpaces(joinedTexts) : null;
  // Every text one word (no space left in the words' text): none holds the start of another, and no entry needs a look.
  if (overlapCheckBudget.workLeft <= 0 || (wordText !== null && !wordText.includes(' '))) {
    return conflicts;
  }
  overlapCheckBudget.workLeft -= ENTRY_SCAN_WORK * foldedTexts.length;
  const lines = wordText === null ? null : splitIntoWordLines(wordText, foldedTexts.length);
  const wordsInside = lines === null ? null : findWordsBeginningAndInsideTexts(lines);
  if (wordsInside !== null && wordsInside.words.length === 0 && !wordsInside.hasNonWordStart) {
    return conflicts;
  }
  overlapCheckBudget.workLeft -= foldedTexts.length;
  const entriesByStart = groupEntriesByStart(foldedTexts, lines, wordsInside?.words ?? []);
  const allEntries = lines === null ? entriesByStart.entriesThatMayHoldStarts : [];
  const search: OverlapSearch = { foldedTexts, wholeWord, conflicts, overlapCheckBudget, extendingSidesByRest: new Map(), lastLinkedFrom: [], entriesByText: null };
  for (const index of entriesByStart.entriesThatMayHoldStarts) {
    if (overlapCheckBudget.workLeft <= 0) {
      break;
    }
    const places: TextPlaces | null = lines === null
      ? { starts: listStartOffsetsInside(foldedTexts[index], wholeWord).map((offset) => ({ offset, entriesThere: allEntries, firstEndIndex: 0 })), boundaries: null }
      : findWordPlaces(index, foldedTexts[index], lines[index], entriesByStart, overlapCheckBudget);
    for (const start of places?.starts ?? []) {
      if (overlapCheckBudget.workLeft <= 0) {
        break;
      }
      recordOverlapsStartingAt(index, start, places?.boundaries ?? null, search);
    }
  }
  return conflicts;
}

/** The queries (by index) that hold an entry of `overlapping` (placed entries by `queryIndexByEntry`) or a member of one of `facingSides`: an entry that overlaps them must not go there. */
function listBlockedQueries(overlapping: readonly number[], facingSides: readonly OverlapSide[], queryIndexByEntry: readonly number[]): boolean[] {
  const isBlocked: boolean[] = [];
  for (const other of overlapping) {
    if (queryIndexByEntry[other] !== undefined) {
      isBlocked[queryIndexByEntry[other]] = true;
    }
  }
  for (const side of facingSides) {
    for (const queryIndex of side.queryIndexes) {
      isBlocked[queryIndex] = true;
    }
  }
  return isBlocked;
}

/** Records that the query `queryIndex` holds a member of `side`. */
function addQueryToSide(side: OverlapSide, queryIndex: number): void {
  if (side.hasMemberInQuery[queryIndex] !== true) {
    side.hasMemberInQuery[queryIndex] = true;
    side.queryIndexes.push(queryIndex);
  }
}

/** The indexes of `entries`, the longest first and in dictionary order among the same length: a bucket for each length, as a comparison sort of thousands is slow in the script host. */
function listEntryIndexesLongestFirst(entries: readonly QueryEntry[]): number[] {
  const indexesByPlainBytes: number[][] = [];
  entries.forEach(({ plainBytes }, index) => {
    (indexesByPlainBytes[plainBytes] ??= []).push(index);
  });
  const order: number[] = [];
  for (let plainBytes = indexesByPlainBytes.length - 1; plainBytes >= 0; plainBytes--) {
    for (const index of indexesByPlainBytes[plainBytes] ?? []) {
      order.push(index);
    }
  }
  return order;
}

/**
 * Packs entries into queries of one case class like `packEntries` (longest first, up to the 1 KiB limit), but so that
 * no two texts that can overlap in a document (`listOverlappingTexts`) share a query: a match of a text that is later
 * dropped for overlapping a match of another query then never consumes text that another entry would have matched.
 * An entry with no such partner goes where `packEntries` would put it; one with partners goes in the first query that
 * holds none of them and has room, or in a query of its own. Every query keeps its entries longest first.
 */
function packEntriesWithoutOverlap(entries: readonly QueryEntry[], caseSensitive: boolean, wholeWord: boolean, overlapCheckBudget: OverlapCheckBudget): TermQuery[] {
  const conflicts = listOverlappingTexts(entries.map(({ foldedSpelling }) => foldedSpelling), wholeWord, overlapCheckBudget);
  const order = listEntryIndexesLongestFirst(entries);
  const queryEntries: QueryEntry[][] = [];
  const queryBytes: number[] = [];
  const queryIndexByEntry: number[] = [];
  const fits = (queryIndex: number, groupBytes: number): boolean => queryBytes[queryIndex] + 1 + groupBytes <= MAX_QUERY_BYTES;
  for (const index of order) {
    const { groupBytes } = entries[index];
    const overlapping = conflicts.hasOverlaps ? conflicts.overlappingIndexes[index] : undefined;
    const facingSides = conflicts.hasOverlaps ? conflicts.facingSides[index] : undefined;
    let queryIndex = -1;
    if (overlapping === undefined && facingSides === undefined) {
      const lastQueryIndex = queryEntries.length - 1;
      queryIndex = lastQueryIndex >= 0 && fits(lastQueryIndex, groupBytes) ? lastQueryIndex : -1;
    } else {
      const isBlocked = listBlockedQueries(overlapping ?? [], facingSides ?? [], queryIndexByEntry);
      for (let candidate = 0; candidate < queryEntries.length && queryIndex < 0; candidate++) {
        queryIndex = isBlocked[candidate] !== true && fits(candidate, groupBytes) ? candidate : -1;
      }
    }
    if (queryIndex < 0) {
      queryEntries.push([entries[index]]);
      queryBytes.push(groupBytes);
      queryIndex = queryEntries.length - 1;
    } else {
      queryEntries[queryIndex].push(entries[index]);
      queryBytes[queryIndex] += 1 + groupBytes;
    }
    queryIndexByEntry[index] = queryIndex;
    for (const side of (conflicts.hasOverlaps ? conflicts.ownSides[index] : undefined) ?? []) {
      addQueryToSide(side, queryIndex);
    }
  }
  return queryEntries.map((queryGroup) => ({ query: queryGroup.map(({ group }) => group).join('|'), caseSensitive, wholeWord, entries: queryGroup }));
}

/** The entries of one case class: the spellings of its rows, and (Replace terms) the replacements that are searched as correct text. */
interface CaseClassEntries {
  /** The spellings of the rows, except those that are their row's replacement (up to case in the ignore-case class, exactly in the match-case class). */
  spellingEntries: QueryEntry[];
  /**
   * The correct text, searched in queries without any spelling (see `buildQueries`): in the ignore-case class the
   * spellings that are their row's replacement up to case (`Marknode` for `MarkNode`), which stand for the implicit
   * spelling of that row, then the replacements of the rows as implicit spellings; in the match-case class the spellings
   * that are their row's replacement exactly (an identity row, `Docs` -> `Docs`), then the exact replacements of the rows.
   */
  correctTextEntries: QueryEntry[];
}

/**
 * The entries of one case class, in dictionary order. A spelling that an earlier row already has is dropped, so the
 * first row wins everywhere (two queries would otherwise let a different row win in each pass): the same spelling
 * again, and, in the ignore-case class, a spelling that differs only by case from one of another row (one of the
 * same row stays: the row wins either way). With `shieldReplacements` (Replace terms), each row's replacement is
 * also entered, as an entry of its own, so correct text such as `Node.js` shields a spelling starting inside it
 * (`Node`) the way a spelling of its own would. In the ignore-case class it is an implicit spelling of the row: a case
 * variant of it (`node.js`) is matched whole, instead of being searched for its inner spelling (`Node.js` →
 * `Node.js.js`), and proposed as the replacement when a spelling of the row lies inside it (see
 * `FoundMatch.isCorrectUpToCase`). It is entered even when another row has the same text as a spelling: the spelling
 * wins the match at that range, and the replacement still shields what it covers. A spelling that is its row's
 * replacement up to case (`Marknode` for `MarkNode`) is entered in its place, as correct text and not as an implicit
 * spelling: its match is the same, and a second entry would only return each occurrence twice. In the match-case class
 * the replacement is exact, and entered only when no row has that text as a spelling; a spelling that is its row's
 * replacement exactly (an identity row) is entered as correct text in the same way, so that the correct text of the class
 * is searched in queries apart from the spellings, as that of the ignore-case class is (a spelling of another row that
 * has the text of a replacement stays a spelling, and wins the match at that range). A replacement over the query
 * limit is left out. A replacement with a non-word edge is not entered here: see `buildEdgeReplacementEntries`.
 */
function buildEntriesOfCaseClass(terms: readonly Term[], caseSensitive: boolean, shieldReplacements: boolean): CaseClassEntries {
  const spellingEntries: QueryEntry[] = [];
  const correctTextEntries: QueryEntry[] = [];
  const firstTermByKey = new Map<string, Term>();
  const spellingsSeen = new Set<string>();
  const coveredReplacementKeys = new Set<string>();
  const isSpellingOfReplacement = (term: Term, spelling: string): boolean => shieldReplacements && !hasNonWordEdge(term.replacement) && (caseSensitive ? spelling === term.replacement : isEqualUpToCase(spelling, term.replacement));
  const rowsWithoutImplicitSpelling = new Set<Term>();
  const addSpelling = (term: Term, spelling: string): void => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if ((firstTerm !== undefined && firstTerm !== term) || spellingsSeen.has(spelling)) {
      return;
    }
    firstTermByKey.set(key, term);
    spellingsSeen.add(spelling);
    const entry = buildPlainEntry(term, spelling, key, false);
    if (isSpellingOfReplacement(term, spelling)) {
      rowsWithoutImplicitSpelling.add(term);
      coveredReplacementKeys.add(key);
      correctTextEntries.push(entry);
    } else {
      spellingEntries.push(entry);
    }
  };
  for (const term of terms) {
    if (term.matchCase === caseSensitive) {
      term.spellings.forEach((spelling) => addSpelling(term, spelling));
    }
  }
  for (const entry of [...spellingEntries, ...correctTextEntries]) {
    if (entry.plainBytes > MAX_QUERY_BYTES) {
      throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
    }
  }
  if (shieldReplacements) {
    const exactReplacementsSeen = new Set<string>();
    for (const term of terms) {
      if (term.matchCase !== caseSensitive || hasNonWordEdge(term.replacement)) {
        continue;
      }
      const key = caseSensitive ? term.replacement : term.replacement.toLowerCase();
      if (caseSensitive ? spellingsSeen.has(key) || exactReplacementsSeen.has(key) : rowsWithoutImplicitSpelling.has(term) || coveredReplacementKeys.has(key)) {
        continue;
      }
      const entry = buildPlainEntry(term, term.replacement, key, !caseSensitive);
      if (entry.groupBytes <= MAX_QUERY_BYTES) {
        (caseSensitive ? exactReplacementsSeen : coveredReplacementKeys).add(key);
        correctTextEntries.push(entry);
      }
    }
  }
  return { spellingEntries, correctTextEntries };
}

/**
 * The first pass: every spelling, plain, combined into as few queries as the 1 KiB limit allows, then (Replace terms)
 * each row's replacement as correct text that shields. A dictionary costs about one call per kibibyte of spellings.
 * Throws when the queries plus `callsBesidesSearches` (the other operation calls the command makes) exceed
 * `MAX_OPERATION_CALLS`, or when one spelling alone is over the query limit.
 * The invariant: a match that is dropped for overlapping a match of another query must not consume text in its own query
 * that another entry would have matched, or correct text goes unrecognised and a spelling inside it is changed
 * (`Open Google Docs Editor Pro.`: the `Docs Editor` dropped inside the correct `Google Docs` consumes the `Editor` of
 * the correct `Editor Pro`, and `Pro` is proposed beside it). So the correct text is searched in queries that hold no
 * spelling (a spelling of a row that is also its replacement, an identity row, is correct text and goes there), and in
 * every query no two texts that can overlap in a document share it (`packEntriesWithoutOverlap`): the correct text always, being looked at in full
 * (`MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK` is a safety bound only), and the spellings as far as their own work budget goes
 * (`SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY`).
 * The queries, in this order, which also decides which row wins when two matches have one range (an ignore-case row wins
 * over a match-case row):
 * 1. the spellings of the ignore-case rows, except those that are their row's replacement up to case;
 * 2. the correct text of the ignore-case rows, whole-word: the spellings that are their row's replacement up to case
 *    (`Marknode` for `MarkNode`) and the replacements, as implicit spellings;
 * 3. the replacements of the ignore-case rows with a non-word edge, searched without the whole-word option
 *    (`buildEdgeReplacementEntries`);
 * 4. the spellings of the match-case rows;
 * 5. the correct text of the match-case rows, whole-word: the spellings that are their row's replacement exactly and
 *    the exact replacements;
 * 6. the replacements of the match-case rows with a non-word edge.
 * At one range the earlier query wins, except that a match correct up to case yields (`resolveOverlaps`).
 */
function buildQueries(terms: readonly Term[], callsBesidesSearches: number, shieldReplacements: boolean): TermQuery[] {
  const ignoreCase = buildEntriesOfCaseClass(terms, false, shieldReplacements);
  const matchCase = buildEntriesOfCaseClass(terms, true, shieldReplacements);
  const ignoreCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, false) : [];
  const matchCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, true) : [];
  // The correct text and the spellings have budgets of their own: a pair of correct texts missed changes correct text,
  // a pair of spellings missed only loses a change.
  const correctTextBudget = { workLeft: MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK };
  const ignoreCaseCorrectText = packEntriesWithoutOverlap(ignoreCase.correctTextEntries, false, true, correctTextBudget);
  const matchCaseCorrectText = packEntriesWithoutOverlap(matchCase.correctTextEntries, true, true, correctTextBudget);
  const ignoreCaseEdgeQueries = packEntriesWithoutOverlap(ignoreCaseEdgeEntries, false, false, correctTextBudget);
  const matchCaseEdgeQueries = packEntriesWithoutOverlap(matchCaseEdgeEntries, true, false, correctTextBudget);
  const spellingCount = ignoreCase.spellingEntries.length + matchCase.spellingEntries.length;
  const spellingBudget = { workLeft: Math.max(MIN_SPELLING_OVERLAP_CHECK_WORK, SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY * spellingCount) };
  const ignoreCaseSpellings = packEntriesWithoutOverlap(ignoreCase.spellingEntries, false, true, spellingBudget);
  const matchCaseSpellings = packEntriesWithoutOverlap(matchCase.spellingEntries, true, true, spellingBudget);
  const queries = [...ignoreCaseSpellings, ...ignoreCaseCorrectText, ...ignoreCaseEdgeQueries, ...matchCaseSpellings, ...matchCaseCorrectText, ...matchCaseEdgeQueries];
  const maxSearches = MAX_OPERATION_CALLS - callsBesidesSearches;
  if (queries.length > maxSearches) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${maxSearches} (${callsBesidesSearches === 1 ? 'one more operation is' : `${callsBesidesSearches} more operations are`} needed to show and apply the changes); remove some spellings`);
  }
  return queries;
}

/** The queries of Replace terms: every spelling, and each replacement as correct text that shields (see `buildEntriesOfCaseClass`). */
export function buildReplaceQueries(terms: readonly Term[]): TermQuery[] {
  return buildQueries(terms, REPLACE_CALLS_BESIDES_SEARCHES, true);
}

/** The queries of Find next term: every spelling and nothing else, so it finds a replacement only where a spelling is. */
export function buildFindNextQueries(terms: readonly Term[]): TermQuery[] {
  return buildQueries(terms, FIND_NEXT_CALLS_BESIDES_SEARCHES, false);
}

const otherCaseVariantsByCharacter = new Map<string, string[]>();

/**
 * The other-case characters of one character, each a single code point that genuinely case-folds to it (`ß` has none:
 * it uppercases to `SS`; `ı` has none: its uppercase `I` folds to `i`). Remembered per character: a dictionary reuses
 * a few dozen characters, and building a regular expression is the slow part.
 */
function otherCaseVariants(character: string): string[] {
  const known = otherCaseVariantsByCharacter.get(character);
  if (known !== undefined) {
    return known;
  }
  const variants = new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  const foldsToCharacter = new RegExp(`^${character.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}$`, 'iu');
  const genuine = [...variants].filter((variant) => [...variant].length === 1 && foldsToCharacter.test(variant));
  otherCaseVariantsByCharacter.set(character, genuine);
  return genuine;
}

/** True when `spelling` is `replacement` or differs only in characters `otherCaseVariants` knows as its other case. */
function isEqualUpToCase(spelling: string, replacement: string): boolean {
  if (spelling.length !== replacement.length) {
    return false;
  }
  const spellingCharacters = [...spelling];
  const replacementCharacters = [...replacement];
  return spellingCharacters.length === replacementCharacters.length
    && replacementCharacters.every((character, index) => spellingCharacters[index] === character || otherCaseVariants(character).includes(spellingCharacters[index]));
}

/**
 * A group that matches every case variant of `replacement` except `replacement` itself, for a spelling that is
 * `replacement` up to case: under the query's case-insensitive flag, an alternation over the positions `i` where the
 * replacement's character has another case. Alternative `i` holds the exact characters before `i` and a character
 * of another case at `i`, both in `(?-i:...)`, then the rest case-insensitively. The first position where a text
 * differs from the replacement picks the alternative, so every variant but the replacement is covered once. Only
 * non-capturing groups are used, so the spelling stays one capture group. Null when the replacement has no cased
 * character. Its size is about `n × (L + 7) + 1` bytes for `n` cased letters and a replacement of `L` UTF-8 bytes once
 * escaped (spaces, digits and escapes count in `L`): 28 is the limit for a replacement of ASCII letters only. Limit:
 * characters whose Unicode case folding reaches beyond `toLowerCase`/`toUpperCase` (such as the Kelvin sign for `k`,
 * the long `ſ` for `s`, the final `ς` for `σ`) are not matched; the replacement itself never is. With `isEdgeQuery` (the
 * replacement is searched without the whole-word option, `buildEdgeReplacementEntries`) the alternatives sit in one
 * non-capturing group with the `\b` of the entry at an edge that is a word character: `(\.(?:...))`.
 */
export function buildGroupExcludingReplacement(replacement: string, isEdgeQuery = false): string | null {
  const characters = [...replacement];
  const escapedCharacters = characters.map(escapeForRustRegex);
  const alternatives: string[] = [];
  let exactPrefix = '';
  characters.forEach((character, index) => {
    const variants = otherCaseVariants(character);
    if (variants.length > 0) {
      const differing = variants.length === 1 ? escapeForRustRegex(variants[0]) : `[${variants.map(escapeForRustRegex).join('')}]`;
      alternatives.push(`(?-i:${exactPrefix}${differing})${escapedCharacters.slice(index + 1).join('')}`);
    }
    exactPrefix += escapedCharacters[index];
  });
  if (alternatives.length === 0) {
    return null;
  }
  if (!isEdgeQuery) {
    return `(${alternatives.join('|')})`;
  }
  return `(${isWordCharacter(characters[0]) ? '\\b' : ''}(?:${alternatives.join('|')})${isWordCharacter(characters[characters.length - 1]) ? '\\b' : ''})`;
}

/** One spelling of the first pass, with the case class and whole-word setting of the query it is in. */
interface SearchedSpelling {
  spelling: string;
  caseSensitive: boolean;
  wholeWord: boolean;
}

/** `sortedTexts` (ascending, distinct) holds a text that begins with `prefix` and is longer than it: a binary search for the first text at or after `prefix`. */
function hasLongerTextWithPrefix(sortedTexts: readonly string[], prefix: string): boolean {
  let low = 0;
  let high = sortedTexts.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sortedTexts[middle] < prefix) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const index = sortedTexts[low] === prefix ? low + 1 : low;
  return index < sortedTexts.length && sortedTexts[index].startsWith(prefix);
}

/**
 * Whether a searched spelling can start at a word boundary strictly inside `text` and end beyond it, for the correct
 * text `text` that the second pass keeps out of its queries. With the correct `Google Docs` left out, the spelling
 * `Docs Editor` would match inside it and consume `Editor`, so `Editor Pro` after it is lost, and shielding of left-out
 * text puts back `Google Docs` but not what that spelling consumed. The spelling must begin with the tail of `text`
 * from that boundary (compared without case for an ignore-case spelling) and be longer than the tail. A spelling of a
 * query that is not whole-word (`buildEdgeReplacementEntries`) may also start before a non-word character that follows
 * a non-word character, as only a word-character edge of it needs a boundary. Covers `text` overlapping itself and
 * overlapping another correct text. The spellings are sorted once per case class and whole-word setting, so a tail is
 * looked up by binary search whatever the size of the dictionary, and only the tails from the boundaries of `text` are
 * looked up. Remembered per text.
 */
function createStartsInsideAndEndsBeyondCheck(searchedSpellings: readonly SearchedSpelling[]): (text: string) => boolean {
  const sortedSpellings = (caseSensitive: boolean, wholeWord: boolean): string[] => [...new Set(searchedSpellings
    .filter((searched) => searched.caseSensitive === caseSensitive && searched.wholeWord === wholeWord)
    .map(({ spelling }) => (caseSensitive ? spelling : spelling.toLowerCase())))].sort();
  const exactWholeWord = sortedSpellings(true, true);
  const foldedWholeWord = sortedSpellings(false, true);
  const exactEdge = sortedSpellings(true, false);
  const foldedEdge = sortedSpellings(false, false);
  const resultsByText = new Map<string, boolean>();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== undefined) {
      return known;
    }
    // A spelling that begins with a non-word character needs no boundary before it.
    const found = listStartOffsetsInside(text, true).some((offset) => {
      const tail = text.slice(offset);
      return hasLongerTextWithPrefix(exactWholeWord, tail) || hasLongerTextWithPrefix(foldedWholeWord, tail.toLowerCase());
    }) || listStartOffsetsInside(text, false).some((offset) => {
      const tail = text.slice(offset);
      return hasLongerTextWithPrefix(exactEdge, tail) || hasLongerTextWithPrefix(foldedEdge, tail.toLowerCase());
    });
    resultsByText.set(text, found);
    return found;
  };
}

interface SecondPassGroup {
  /** The rebuilt queries of one truncated query (none when every spelling in it is correct text). */
  queries: TermQuery[];
  /** The replacement texts the rebuilt queries leave out, each with its term. */
  excludedTexts: Map<string, Term>;
}

/**
 * The second pass of one truncated first-pass query: rebuilt so already-correct text no longer fills the 1000-match
 * window. Per spelling:
 * - correct text that a spelling can start inside and end beyond (`createStartsInsideAndEndsBeyondCheck`, over every
 *   searched spelling): the plain spelling stays, as for the over-long form below;
 * - in a match-case query and the spelling is the replacement (also the entry of a replacement with a non-word edge,
 *   `buildEdgeReplacementEntries`): dropped;
 * - in an ignore-case query and the spelling is the replacement up to case (`isEqualUpToCase`; not in a whole-word
 *   query when the replacement has a non-word edge, which no whole-word spelling matches standing alone; the entry of
 *   such a replacement in an ignore-case query without the whole-word option is): the group of every
 *   case variant of the replacement except the replacement (`buildGroupExcludingReplacement`), or dropped when the
 *   replacement has no cased character; when that group would not fit the 1 KiB limit (see its size) the plain
 *   spelling stays, and the window can still fill with correct text;
 * - otherwise plain.
 * The rebuilt entries are packed again, so one truncated query can become more than one. The entries keep
 * `isImplicitReplacement`: a case variant the excluding group returns is dropped as correct up to case, as in the first pass.
 */
function buildSecondPassGroup(truncatedQuery: TermQuery, startsInsideAndEndsBeyond: (text: string) => boolean): SecondPassGroup {
  const { caseSensitive, entries } = truncatedQuery;
  const excludedTexts = new Map<string, Term>();
  const rebuilt: QueryEntry[] = [];
  const excludingGroups = new Set<string>();
  for (const entry of entries) {
    const { term, spelling } = entry;
    // An ignore-case spelling with a non-word edge never matches its replacement standing alone (it is searched whole-word), so it stays plain.
    const isCorrectText = caseSensitive ? spelling === term.replacement : isEqualUpToCase(spelling, term.replacement) && (!truncatedQuery.wholeWord || !hasNonWordEdge(term.replacement));
    if (isCorrectText && !startsInsideAndEndsBeyond(term.replacement)) {
      const excludingGroup = caseSensitive ? null : buildGroupExcludingReplacement(term.replacement, !truncatedQuery.wholeWord);
      if (excludingGroup === null) {
        excludedTexts.set(term.replacement, term);
        continue;
      }
      if (utf8Length(excludingGroup) <= MAX_QUERY_BYTES) {
        excludedTexts.set(term.replacement, term);
        if (!excludingGroups.has(excludingGroup)) {
          excludingGroups.add(excludingGroup);
          rebuilt.push({ ...entry, group: excludingGroup, groupBytes: utf8Length(excludingGroup) });
        }
        continue;
      }
    }
    rebuilt.push(entry);
  }
  return { queries: packEntries(rebuilt, caseSensitive, truncatedQuery.wholeWord), excludedTexts };
}

export function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

/** What a search ran out of before it was sure of the first matches in document order. */
export type SearchStopReason = 'time' | 'calls';

/** The limit a search ran out of, as the end of "to stay within ...". */
export function describeSearchLimit(reason: SearchStopReason): string {
  return reason === 'time' ? 'the time a command may take' : 'the number of operation calls a command may make';
}

/** Where a search starts and how long it has had. */
export interface SearchOptions {
  /** Limits the search to this node's section. */
  node?: NodeHandle;
  /** When the command started, in `Date.now()` milliseconds: the time budget counts from here (default: the call). */
  startedAtMs?: number;
}

export interface CollectedMatches {
  matches: TermMatch[];
  /**
   * True when matches may remain beyond `matches`: a query still came back truncated (it has more matches than it
   * returned, so later ones were not seen), or more than `MAX_MATCHES` remain after merging.
   */
  moreMayRemain: boolean;
  /**
   * Set when a query came back truncated, was due to be searched again (with a larger `limit`, or without correct
   * text), and was not: the time (`NEW_SEARCH_START_DEADLINE_MS`) or the call budget was used up, as it says. `matches`
   * are still the first ones in document order, but possibly fewer than `MAX_MATCHES`. Null otherwise.
   */
  searchStopReason: SearchStopReason | null;
}

/** A match with the line text `doc.find` returned around it. */
interface FoundMatch extends TermMatch {
  before: string;
  after: string;
  /**
   * True for a match of the implicit spelling of an ignore-case row's replacement (`QueryEntry.isImplicitReplacement`)
   * where no spelling of the row lies inside it: `go` for `Golang` → `Go`. It is correct text up to case, so it shields
   * (it takes part in the overlaps) and is dropped as a change like text equal to its replacement.
   */
  isCorrectUpToCase: boolean;
}

interface QueryRun {
  query: TermQuery;
  matches: FoundMatch[];
  /** True when the query has more matches than `limit`: `matches` are its first `limit`. */
  truncated: boolean;
  /** The `limit` the query was searched with. */
  limit: number;
}

/** `text` in lower case, a character that has no lower case of the same length (`İ`) unchanged, so that an index in it is an index in `text`. */
function toLowerCaseSameLength(text: string): string {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) {
    return lowered;
  }
  return [...text].map((character) => {
    const loweredCharacter = character.toLowerCase();
    return loweredCharacter.length === character.length ? loweredCharacter : character;
  }).join('');
}

/**
 * Whether a spelling of `term` matches whole-word inside the text of `match`, without regard to case (the row of an
 * implicit spelling is an ignore-case row), between the word boundaries of the line context `doc.find` returned, which
 * always holds the character before and after the match, or the end of the line. True for a match over more than one line.
 */
function hasSpellingInside(term: Term, match: { range: TextRange; text: string; before: string; after: string }): boolean {
  if (match.range.start.line !== match.range.end.line) {
    return true;
  }
  const lineText = match.before + match.text + match.after;
  const foldedLineText = toLowerCaseSameLength(lineText);
  const matchStart = match.before.length;
  const matchEnd = matchStart + match.text.length;
  const isBoundaryAt = (index: number): boolean => isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(lineText, index));
  return term.spellings.some((spelling) => {
    const foldedSpelling = toLowerCaseSameLength(spelling);
    for (let index = foldedLineText.indexOf(foldedSpelling, matchStart); index >= 0 && index + foldedSpelling.length <= matchEnd; index = foldedLineText.indexOf(foldedSpelling, index + 1)) {
      if (isBoundaryAt(index) && isBoundaryAt(index + foldedSpelling.length)) {
        return true;
      }
    }
    return false;
  });
}

/**
 * Whether the replacement of the row of `match` stands exactly in the line context `doc.find` returned (`before` + the
 * match + `after`, each side `MATCH_CONTEXT_UNITS` units) over the whole match, whole-word at an edge that is a word
 * character. Such a spelling is inside its own row's correct text and is never proposed, whatever the queries found:
 * correct text can be lost to the overlap of its own occurrences (`Pro Pro Pro` in a run of `Pro`), and the spelling
 * would then be changed again in every run. Exact, also for an ignore-case row: a case variant of the replacement with a
 * spelling inside is replaced whole, and where that match was lost the spelling's own change stays. Only a longer
 * replacement can cover a match, so a spelling that is its replacement up to case is not affected. A replacement longer
 * than the context is not recognised (README limit). Native `indexOf` only, no regex.
 */
function isInsideOwnReplacement(match: { range: TextRange; text: string; term: Term; before: string; after: string }): boolean {
  const { replacement } = match.term;
  if (replacement.length <= match.text.length || match.range.start.line !== match.range.end.line) {
    return false;
  }
  const lineText = match.before + match.text + match.after;
  const matchStart = match.before.length;
  const matchEnd = matchStart + match.text.length;
  for (let index = lineText.indexOf(replacement, Math.max(0, matchEnd - replacement.length)); index >= 0 && index <= matchStart; index = lineText.indexOf(replacement, index + 1)) {
    const end = index + replacement.length;
    const startsAtBoundary = !isWordCharacter(characterAt(replacement, 0)) || !isWordCharacter(characterBefore(lineText, index));
    const endsAtBoundary = !isWordCharacter(characterBefore(replacement, replacement.length)) || !isWordCharacter(characterAt(lineText, end));
    if (end >= matchEnd && startsAtBoundary && endsAtBoundary) {
      return true;
    }
  }
  return false;
}

function runQuery(doc: Doc, query: TermQuery, node: NodeHandle | undefined, limit: number = MAX_MATCHES): QueryRun {
  const options = { regex: true, wholeWord: query.wholeWord, caseSensitive: query.caseSensitive, skip: 'code' as const, limit, ...(node === undefined ? {} : { node }) };
  const result = doc.find(query.query, options);
  const matches: FoundMatch[] = [];
  for (const match of result.matches) {
    const groups = match.groups?.byIndex ?? [];
    // A loop, not findIndex: the script host runs it for every group of every match returned.
    let groupIndex = 0;
    for (let index = 1; index < groups.length && groupIndex === 0; index++) {
      groupIndex = groups[index] !== '' ? index : 0;
    }
    const entry = query.entries[groupIndex - 1];
    if (groupIndex > 0 && entry !== undefined) {
      const isCorrectUpToCase = entry.isImplicitReplacement && match.text !== entry.term.replacement && !hasSpellingInside(entry.term, match);
      matches.push({ range: match.range, text: match.text, term: entry.term, before: match.before, after: match.after, isCorrectUpToCase });
    }
  }
  return { query, matches, truncated: result.truncated, limit };
}

/**
 * Sorts into document order (at one start the longer match first, and at one range a match that is correct up to case
 * last: a variant of a replacement is no reason to keep a row's spelling from applying, as in `WI-FI` → `Wi-Fi` with
 * Match case `yes` beside the row of `Wi-Fi`) and drops every match overlapping an earlier kept one. Otherwise the
 * order of the queries decides, as the sort is stable.
 */
function resolveOverlaps(found: readonly FoundMatch[]): FoundMatch[] {
  // The comparator is written out without calls: the script host runs it for every comparison of thousands of matches.
  const sorted = [...found].sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column || b.range.end.line - a.range.end.line || b.range.end.column - a.range.end.column || (a.isCorrectUpToCase ? 1 : 0) - (b.isCorrectUpToCase ? 1 : 0));
  const kept: FoundMatch[] = [];
  for (const match of sorted) {
    const previous = kept[kept.length - 1];
    if (previous === undefined || comparePositions(match.range.start, previous.range.end) >= 0) {
      kept.push(match);
    }
  }
  return kept;
}

/**
 * True when the character that starts at `index` of `text` is a word character; false at the end of `text`. ASCII
 * without a regex (the script host is slow at one per character); the rest as `isWordCharacter`.
 */
function isWordCharacterAt(text: string, index: number): boolean {
  const code = text.charCodeAt(index);
  return code < 128 ? isAsciiWordCharacterCode(code) : isWordCharacter(characterAt(text, index));
}

/** True when the ASCII character with this code is a word character (`ASCII_WORD_CHARACTER_CLASS`). */
function isAsciiWordCharacterCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

function isWordCharacter(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }
  const code = character.charCodeAt(0);
  return code < 128 ? isAsciiWordCharacterCode(code) : getWordCharacterPattern().test(character);
}

function characterBefore(text: string, index: number): string | undefined {
  if (index <= 0) {
    return undefined;
  }
  const low = text.charCodeAt(index - 1);
  return index >= 2 && low >= 0xdc00 && low <= 0xdfff ? text.slice(index - 2, index) : text[index - 1];
}

function characterAt(text: string, index: number): string | undefined {
  return index < text.length ? String.fromCodePoint(text.codePointAt(index) as number) : undefined;
}

/** A replacement text that the second pass left out of the rebuilt query of `sourceRun`. */
interface ExcludedText {
  term: Term;
  sourceRun: QueryRun;
  /** True when every query that held the text searched it whole-word: a non-word edge of it then needs a word character beside it. */
  wholeWord: boolean;
}

/**
 * The second pass keeps correct text out of its queries, but that text used to shield a shorter spelling inside it
 * (`Docs` inside the correct `Google Docs`). This puts it back as virtual matches: for every match, each occurrence
 * (whole-word; for a text of a query without the whole-word option, with a boundary only at an edge that is a word
 * character) of an excluded text in the line text `doc.find` returned around it (`MATCH_CONTEXT_UNITS` code units
 * each side) becomes a match of its own, so `resolveOverlaps` treats it as the first pass did, and the equal-to-
 * replacement filter drops it afterwards. Limit: an excluded text is seen only when it lies within that context
 * (`doc.find` gives 40 units each side of a match); where the context ends exactly at an occurrence, the word
 * boundary beyond it is assumed. An occurrence is looked for only at the positions of the context that overlap the
 * match, through the first character of each excluded text. The virtual matches are returned by the first-pass run
 * whose query held the text, so the merge can put them where that query's own matches were.
 */
function findShieldingMatches(matches: readonly FoundMatch[], excludedTexts: ReadonlyMap<string, ExcludedText>): Map<QueryRun, FoundMatch[]> {
  const shieldsBySourceRun = new Map<QueryRun, FoundMatch[]>();
  if (excludedTexts.size === 0) {
    return shieldsBySourceRun;
  }
  const textsByFirstUnit = new Map<number, Array<{ text: string; excluded: ExcludedText }>>();
  let longestTextLength = 0;
  for (const [text, excluded] of excludedTexts) {
    const firstUnit = text.charCodeAt(0);
    textsByFirstUnit.set(firstUnit, [...(textsByFirstUnit.get(firstUnit) ?? []), { text, excluded }]);
    longestTextLength = Math.max(longestTextLength, text.length);
  }
  const shieldKeys = new Set<string>();
  for (const match of matches) {
    if (match.range.start.line !== match.range.end.line) {
      continue;
    }
    const lineText = match.before + match.text + match.after;
    const matchStart = match.before.length;
    const matchEnd = matchStart + match.text.length;
    const lineStartKnown = match.before.length < MATCH_CONTEXT_UNITS;
    const lineEndKnown = match.after.length < MATCH_CONTEXT_UNITS;
    for (let index = Math.max(0, matchStart - longestTextLength + 1); index < matchEnd; index++) {
      for (const { text, excluded } of textsByFirstUnit.get(lineText.charCodeAt(index)) ?? []) {
        const end = index + text.length;
        if (end <= matchStart || !lineText.startsWith(text, index)) {
          continue;
        }
        // A text of a query that is not whole-word (`buildEdgeReplacementEntries`) needs a boundary only at an edge that is a word character.
        const startIsBoundary = (!excluded.wholeWord && !isWordCharacter(characterAt(text, 0))) || (index === 0 && !lineStartKnown) || isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(text, 0));
        const endIsBoundary = (!excluded.wholeWord && !isWordCharacter(characterBefore(text, text.length))) || (end === lineText.length && !lineEndKnown) || isWordCharacter(characterAt(lineText, end)) !== isWordCharacter(characterBefore(text, text.length));
        const column = match.range.start.column - matchStart + index;
        const line = match.range.start.line;
        const shieldKey = `${line}:${column}:${text}`;
        if (startIsBoundary && endIsBoundary && !shieldKeys.has(shieldKey)) {
          shieldKeys.add(shieldKey);
          const range = { version: match.range.version, start: { line, column }, end: { line, column: column + text.length } };
          const shields = shieldsBySourceRun.get(excluded.sourceRun) ?? [];
          shields.push({ range, text, term: excluded.term, before: '', after: '', isCorrectUpToCase: false });
          shieldsBySourceRun.set(excluded.sourceRun, shields);
        }
      }
    }
  }
  return shieldsBySourceRun;
}

/**
 * The runs that came back truncated and hold a match, the one whose last match comes first in the document first: they are
 * the ones that hold the valid prefix back.
 */
function listTruncatedRunsEarliestFirst(runs: readonly QueryRun[]): QueryRun[] {
  return runs
    .filter((run) => run.truncated && run.matches.length > 0)
    .sort((a, b) => comparePositions(a.matches[a.matches.length - 1].range.start, b.matches[b.matches.length - 1].range.start));
}

/**
 * The position of the earliest last match among the truncated runs: a truncated query saw only the matches up to its
 * last one, so nothing after the earliest such position is the next in document order. Null when no run is truncated.
 */
function findTruncationCutoff(runs: readonly QueryRun[]): TextPosition | null {
  return findEarliestLastMatchStart(runs.filter((run) => run.truncated));
}

/** The start of the earliest last match among `runs` that hold a match; null when none does. */
function findEarliestLastMatchStart(runs: readonly QueryRun[]): TextPosition | null {
  let earliest: TextPosition | null = null;
  for (const { matches } of runs) {
    const last = matches[matches.length - 1];
    if (last !== undefined && (earliest === null || comparePositions(last.range.start, earliest) < 0)) {
      earliest = last.range.start;
    }
  }
  return earliest;
}

/** The matches of `runs` that are known to be the first ones in document order, and whether a run was cut off. */
interface ValidPrefix {
  /** Overlaps resolved, in document order, cut at the truncation cutoff; not limited to `MAX_MATCHES`. */
  matches: FoundMatch[];
  isCut: boolean;
}

/**
 * The valid prefix of `found`: the matches starting at or before the truncation cutoff of `runs`, overlaps resolved. Only
 * a match that starts earlier (or, at one start, is longer) can drop a match, and none of those starts after the cutoff,
 * so cutting first gives the same list as cutting last, and sorts only what is kept. `dropped` removes a match after
 * the overlaps are resolved.
 */
function listValidPrefix(found: readonly FoundMatch[], runs: readonly QueryRun[], dropped?: (match: FoundMatch) => boolean): ValidPrefix {
  const cutoff = findTruncationCutoff(runs);
  const resolved = resolveOverlaps(cutoff === null ? found : found.filter((match) => match.range.start.line < cutoff.line || (match.range.start.line === cutoff.line && match.range.start.column <= cutoff.column)));
  return { matches: dropped === undefined ? resolved : resolved.filter((match) => !dropped(match)), isCut: cutoff !== null };
}

/** The valid prefix of the matches of `runs` that Replace terms proposes: overlaps resolved first (so correct text shields), then those equal to their replacement, correct up to case, or inside their own row's replacement (`isInsideOwnReplacement`), dropped. */
function listValidChanges(found: readonly FoundMatch[], runs: readonly QueryRun[]): ValidPrefix {
  return listValidPrefix(found, runs, (match) => match.text === match.term.replacement || match.isCorrectUpToCase || isInsideOwnReplacement(match));
}

function toCollectedMatches({ matches, isCut }: ValidPrefix, searchStopReason: SearchStopReason | null): CollectedMatches {
  return {
    matches: matches.slice(0, MAX_MATCHES).map(({ range, text, term }) => ({ range, text, term })),
    moreMayRemain: isCut || matches.length > MAX_MATCHES,
    searchStopReason,
  };
}

/**
 * How much longer the valid prefix of a search must grow before the search may stop: at most 1 when the matches known
 * to be the first ones are enough, else the factor of their count (or of the lines they cover) still missing. Strictly
 * more than 1 whenever the search is not enough, so a round always has a factor to grow by.
 */
type GrowthShortfall = (valid: readonly FoundMatch[]) => number;

/** The first-search `limit` of `queryCount` queries: `FIRST_SEARCH_LIMIT`, or `MAX_MATCHES` when the budget cannot grow them. */
function chooseFirstSearchLimit(queryCount: number, callsBesidesSearches: number): number {
  const spareCalls = MAX_OPERATION_CALLS - callsBesidesSearches - queryCount;
  return spareCalls >= RESERVED_SEARCH_ROUNDS * queryCount ? FIRST_SEARCH_LIMIT : MAX_MATCHES;
}

/** True when no further search may start: `NEW_SEARCH_START_DEADLINE_MS` have passed since `startedAtMs`. */
function isPastDeadline(startedAtMs: number): boolean {
  return Date.now() - startedAtMs >= NEW_SEARCH_START_DEADLINE_MS;
}

/** The limit that stops the next search from starting: time first, then the calls left after `callsMade` and `callsBesidesSearches`; null when it may start. */
function findSearchStopReason(startedAtMs: number, callsMade: number, callsBesidesSearches: number): SearchStopReason | null {
  if (isPastDeadline(startedAtMs)) {
    return 'time';
  }
  return callsMade + 1 + callsBesidesSearches > MAX_OPERATION_CALLS ? 'calls' : null;
}

interface AdaptiveSearchOptions {
  doc: Doc;
  queries: readonly TermQuery[];
  node: NodeHandle | undefined;
  /** When the command started: the time budget counts from here. */
  startedAtMs: number;
  /** The operation calls the command makes besides its searches, kept free. */
  callsBesidesSearches: number;
  /** The matches of the runs known to be the first ones. */
  listValid: (runs: readonly QueryRun[]) => ValidPrefix;
  shortfallOf: GrowthShortfall;
}

interface AdaptiveSearch {
  /** One run per query, in the order of `queries`; fewer when the first search was stopped. */
  runs: QueryRun[];
  /** The matches of `runs` known to be the first ones: none when the first search was stopped, as a query not searched is unknown from the document start. */
  valid: ValidPrefix;
  /** True when they were enough (`GrowthShortfall` at most 1). */
  enough: boolean;
  /** Set when a query still truncated below `MAX_MATCHES`, or a query of the first search, was not searched for lack of time or calls. */
  stopReason: SearchStopReason | null;
  callsMade: number;
}

/**
 * The `limit` for searching `run` again so that it reaches `targetLine`, estimated from the matches it returned per
 * line so far: at least `SEARCH_LIMIT_MIN_STEP` more than its limit, at most `MAX_MATCHES`.
 */
function chooseNextLimit(run: QueryRun, targetLine: number): number {
  const lastLine = run.matches[run.matches.length - 1].range.start.line;
  const estimated = Math.ceil(run.matches.length * (targetLine + 1) / (lastLine + 1));
  return Math.min(MAX_MATCHES, Math.max(estimated, run.limit + SEARCH_LIMIT_MIN_STEP));
}

/**
 * Searches every query with a small `limit` and searches again only the queries that came back truncated, until the
 * matches known to be the first in document order (`listValid`: cut where a query is still truncated) are enough
 * (`shortfallOf`), or no truncated query can grow any more (all are at `MAX_MATCHES`, or the time or call budget is
 * used up). A query that is not truncated is final. Each round extrapolates how far into the document the valid prefix
 * must reach from the matches it holds (`shortfallOf`, times `SEARCH_TARGET_MARGIN`), and searches again, with a limit
 * estimated from its own matches per line (`chooseNextLimit`), only a truncated query that ends before that line, and
 * before the last match of a query already at `MAX_MATCHES` (by position: on that match's line too, and then straight to
 * `MAX_MATCHES`): the queries nearest the cutoff, which hold the valid prefix back, go first. Every search counts as a call, and
 * `callsBesidesSearches` calls stay free for the rest of the command. Before each search the time is checked, the first
 * search included (a dictionary of more than 66 queries starts at `MAX_MATCHES` matches each): when it is up before
 * every query was searched, nothing is known to be first and no match is returned.
 */
function searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches, listValid, shortfallOf }: AdaptiveSearchOptions): AdaptiveSearch {
  const firstLimit = chooseFirstSearchLimit(queries.length, callsBesidesSearches);
  const runs: QueryRun[] = [];
  for (const query of queries) {
    if (isPastDeadline(startedAtMs)) {
      return { runs, valid: { matches: [], isCut: true }, enough: false, stopReason: 'time', callsMade: runs.length };
    }
    runs.push(runQuery(doc, query, node, firstLimit));
  }
  let callsMade = queries.length;
  for (;;) {
    const valid = listValid(runs);
    const shortfall = shortfallOf(valid.matches);
    if (shortfall <= 1) {
      return { runs, valid, enough: true, stopReason: null, callsMade };
    }
    const cutoff = findTruncationCutoff(runs);
    const truncated = listTruncatedRunsEarliestFirst(runs);
    // A query already at `MAX_MATCHES` cannot grow: the valid prefix never passes its last match, whatever the others do.
    // The clamp is by position, not by line: a query may grow while its last match is before that position, also on its line.
    const reachable = findEarliestLastMatchStart(truncated.filter((run) => run.limit >= MAX_MATCHES));
    const targetLine = cutoff === null ? 0 : Math.min(reachable?.line ?? Infinity, Math.max(cutoff.line + 1, Math.ceil((cutoff.line + 1) * shortfall * SEARCH_TARGET_MARGIN)));
    const growable = truncated.filter((run) => {
      const lastStart = run.matches[run.matches.length - 1].range.start;
      return run.limit < MAX_MATCHES
        && (reachable === null || comparePositions(lastStart, reachable) < 0)
        && (lastStart.line < targetLine || (reachable !== null && lastStart.line === reachable.line && targetLine >= reachable.line));
    });
    if (growable.length === 0) {
      return { runs, valid, enough: false, stopReason: null, callsMade };
    }
    for (const run of growable) {
      const stopReason = findSearchStopReason(startedAtMs, callsMade, callsBesidesSearches);
      if (stopReason !== null) {
        return { runs, valid: listValid(runs), enough: false, stopReason, callsMade };
      }
      // A query that ends on the line of `reachable` has only that line's gap left to the clamp, whose matches per line it
      // cannot estimate (one long line): it goes straight to `MAX_MATCHES`, as growing in steps could use up the calls.
      const isOnReachableLine = reachable !== null && run.matches[run.matches.length - 1].range.start.line === reachable.line;
      runs[runs.indexOf(run)] = runQuery(doc, run.query, node, isOnReachableLine ? MAX_MATCHES : chooseNextLimit(run, targetLine));
      callsMade += 1;
    }
  }
}

/**
 * The first pass for Find next term: the matches of all queries in document order, text already equal to its
 * replacement included, at most `MAX_MATCHES` (the first ones in document order). A match overlapping one that
 * starts earlier (or, at one start, a longer one) is dropped. `options.node` limits the search to that node's section.
 * The queries are searched with growing limits until the first matches include one at or after `selectionEnd` (the one
 * the command selects), or `MAX_MATCHES` are known: the list is the same as if every query had been
 * searched with a limit of `MAX_MATCHES`, up to the match a command takes from it. When the search stops early
 * (`searchStopReason`) the list may end before `selectionEnd`: the command must not take that for the end of the document.
 */
export function findTermMatches(doc: Doc, queries: readonly TermQuery[], selectionEnd: TextPosition, { node, startedAtMs = Date.now() }: SearchOptions = {}): CollectedMatches {
  const listValid = (runs: readonly QueryRun[]): ValidPrefix => listValidPrefix(runs.flatMap((run) => run.matches), runs);
  const shortfallOf: GrowthShortfall = (valid) => {
    const seen = valid.slice(0, MAX_MATCHES);
    const last = seen[seen.length - 1];
    if (valid.length >= MAX_MATCHES || (last !== undefined && comparePositions(last.range.start, selectionEnd) >= 0)) {
      return 1;
    }
    const countShortfall = MAX_MATCHES / Math.max(1, seen.length);
    if (last === undefined) {
      return countShortfall;
    }
    // A last known match on the selection's line gives the line ratio 1, which would read as enough: the factor stays above 1 so the search grows.
    return Math.max(1 + 1 / seen.length, Math.min(countShortfall, (selectionEnd.line + 1) / (last.range.start.line + 1)));
  };
  const { valid, stopReason } = searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches: FIND_NEXT_CALLS_BESIDES_SEARCHES, listValid, shortfallOf });
  return toCollectedMatches(valid, stopReason);
}

/** The second pass of Replace terms: the truncated first-pass queries searched again without correct text. */
interface SecondPass {
  /** The rebuilt runs that stand in for a first-pass run; a first-pass run not in it keeps its first-pass matches. */
  secondRunsByFirstRun: Map<QueryRun, QueryRun[]>;
  excludedTexts: Map<string, ExcludedText>;
  /** Set when a second pass was skipped or cut for lack of time or calls (or the first search already stopped). */
  stopReason: SearchStopReason | null;
}

interface SecondPassOptions {
  doc: Doc;
  node: NodeHandle | undefined;
  startedAtMs: number;
  firstRuns: readonly QueryRun[];
  /** Every spelling of every query, for `createStartsInsideAndEndsBeyondCheck`. */
  queries: readonly TermQuery[];
  /** The calls the first search made. */
  callsMade: number;
  /** Set when the first search already stopped for lack of calls. */
  stopReason: SearchStopReason | null;
}

/**
 * The second pass: every first-pass query that came back truncated, the one whose last match comes first in the document
 * first (`listTruncatedRunsEarliestFirst`), rebuilt without correct text (`buildSecondPassGroup`) and searched with `MAX_MATCHES`, while
 * the call budget has room for the extra calls, the review and the write and no more than
 * `NEW_SEARCH_START_DEADLINE_MS` have passed. A query whose group does not fit the calls, or was cut by the time, is
 * not searched again (a cut group is not used at all) and the reason is reported.
 */
function searchAgainWithoutCorrectText({ doc, node, startedAtMs, firstRuns, queries, callsMade: callsMadeByFirstSearch, stopReason: firstSearchStopReason }: SecondPassOptions): SecondPass {
  const searchedSpellings = queries.flatMap(({ caseSensitive, wholeWord, entries }) => entries.map(({ spelling }) => ({ spelling, caseSensitive, wholeWord })));
  const startsInsideAndEndsBeyond = createStartsInsideAndEndsBeyondCheck(searchedSpellings);
  const secondRunsByFirstRun = new Map<QueryRun, QueryRun[]>();
  const excludedTexts = new Map<string, ExcludedText>();
  let stopReason = firstSearchStopReason;
  let callsMade = callsMadeByFirstSearch;
  for (const firstRun of listTruncatedRunsEarliestFirst(firstRuns)) {
    if (isPastDeadline(startedAtMs)) {
      stopReason = stopReason ?? 'time';
      break;
    }
    const group = buildSecondPassGroup(firstRun.query, startsInsideAndEndsBeyond);
    // Nothing left out and the first-pass limit already the largest: the same query again would return the same matches.
    if (group.excludedTexts.size === 0 && firstRun.limit >= MAX_MATCHES) {
      continue;
    }
    if (callsMade + group.queries.length + REPLACE_CALLS_BESIDES_SEARCHES > MAX_OPERATION_CALLS) {
      stopReason = stopReason ?? 'calls';
      continue;
    }
    const secondRuns: QueryRun[] = [];
    for (const query of group.queries) {
      if (isPastDeadline(startedAtMs)) {
        stopReason = stopReason ?? 'time';
        break;
      }
      secondRuns.push(runQuery(doc, query, node));
      callsMade += 1;
    }
    if (secondRuns.length === group.queries.length) {
      secondRunsByFirstRun.set(firstRun, secondRuns);
      group.excludedTexts.forEach((term, text) => {
        const known = excludedTexts.get(text);
        const wholeWord = firstRun.query.wholeWord && (known === undefined || known.wholeWord);
        const isEarlier = known === undefined || firstRuns.indexOf(firstRun) < firstRuns.indexOf(known.sourceRun);
        excludedTexts.set(text, isEarlier ? { term, sourceRun: firstRun, wholeWord } : { ...known, wholeWord });
      });
    }
  }
  return { secondRunsByFirstRun, excludedTexts, stopReason };
}

/**
 * The changes for Replace terms: the first `MAX_MATCHES` matches in document order whose text differs from the
 * replacement. The first pass is `findTermMatches` with the equal matches dropped after overlaps are resolved, so
 * correct text shields a shorter spelling inside it. The queries are searched with growing limits (see
 * `searchAdaptively`) until `MAX_MATCHES + 1` changes are known to be the first ones, so that the review can say
 * whether more remain without guessing: the same changes as with a limit of `MAX_MATCHES` for every query, for a
 * fraction of the matches carried. When a query came back truncated at `MAX_MATCHES`, correct text may have filled its
 * 1000-match window, so it is searched again with correct text left out (see `searchAgainWithoutCorrectText`). A query
 * not searched again keeps its first-pass matches, and the list is cut where a query is still truncated. The matches
 * are merged in the order of the first-pass queries, a searched-again query standing in for its first-pass run together
 * with the correct text it left out (the shielding matches), so a tie between two rows at one range goes the same way
 * as in the first pass. The time budget counts from `options.startedAtMs`, the start of the command.
 */
export function collectChanges(doc: Doc, queries: readonly TermQuery[], { node, startedAtMs = Date.now() }: SearchOptions = {}): CollectedMatches {
  const listValid = (runs: readonly QueryRun[]): ValidPrefix => listValidChanges(runs.flatMap((run) => run.matches), runs);
  // One change more than the review takes, so that a run with exactly `MAX_MATCHES` changes is known to have no more.
  const shortfallOf: GrowthShortfall = (valid) => (valid.length > MAX_MATCHES ? 1 : (MAX_MATCHES + 1) / Math.max(1, valid.length));
  const firstSearch = searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches: REPLACE_CALLS_BESIDES_SEARCHES, listValid, shortfallOf });
  if (firstSearch.enough || firstSearch.stopReason === 'time') {
    return toCollectedMatches(firstSearch.valid, firstSearch.stopReason);
  }
  const firstRuns = firstSearch.runs;
  const secondPass = searchAgainWithoutCorrectText({ doc, node, startedAtMs, firstRuns, queries, callsMade: firstSearch.callsMade, stopReason: firstSearch.stopReason });
  const searchedRuns = firstRuns.flatMap((run) => secondPass.secondRunsByFirstRun.get(run) ?? [run]);
  const shieldsBySourceRun = findShieldingMatches(searchedRuns.flatMap((run) => run.matches), secondPass.excludedTexts);
  const found = firstRuns.flatMap((run) => {
    const secondRuns = secondPass.secondRunsByFirstRun.get(run);
    return secondRuns === undefined ? run.matches : [...secondRuns.flatMap((secondRun) => secondRun.matches), ...(shieldsBySourceRun.get(run) ?? [])];
  });
  return toCollectedMatches(listValidChanges(found, searchedRuns), secondPass.stopReason);
}
