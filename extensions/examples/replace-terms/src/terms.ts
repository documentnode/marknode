import type { Doc, Extension, FindTerm, FindTermsMatch, NodeHandle, TextPosition, TextRange } from 'marknode';

/** One row of data/terms.md. */
export interface Term {
  /** The spellings to find, in the order of the Find cell. */
  spellings: string[];
  replacement: string;
  /** True when only the exact capitalisation of a spelling matches. */
  matchCase: boolean;
  note: string;
}

/** What one entry of the `findTerms` list stands for: a text of a row, found under the id that is its index in the list. */
interface TermEntry {
  term: Term;
  /** The literal text searched. */
  text: string;
  /** True when the entry is searched without regard to case. */
  isIgnoringCase: boolean;
  /**
   * True for the replacement of an ignore-case row searched as an implicit spelling of that row (Replace terms): its
   * match is proposed only where a spelling of the row lies inside it, else it is correct text up to case.
   */
  isImplicitReplacement: boolean;
}

/** The one list of terms a command passes to `doc.findTerms`, and what each of its ids stands for. */
export interface TermSearch {
  /** The list for `doc.findTerms`; its order is the tie-break at one range (the earlier term wins). */
  findTerms: FindTerm[];
  /** `entries[Number(id)]` is the entry of the term with that id. */
  entries: TermEntry[];
  /** The indexes of the entries by case-sensitivity and text, built when first needed (see `chooseEntryOfMatch`). */
  indexesByText?: Map<string, number[]>;
}

export interface TermMatch {
  range: TextRange;
  /** The matched text. */
  text: string;
  term: Term;
}

/** The longest text `doc.findTerms` accepts for one term, in UTF-8 bytes. */
const MAX_TERM_BYTES = 1024;
/** The most terms one `doc.findTerms` call takes, and the most UTF-8 bytes of their texts in all (1 MiB). */
const MAX_SEARCH_TERMS = 10000;
const MAX_SEARCH_TERMS_BYTES = 1048576;
/** The most matches `doc.findTerms` returns in one call, and the most items `ui.review` takes: the most a command works on. */
const MAX_MATCHES = 1000;
/**
 * The most operation calls one run may make. The host counts every operation except `extension.readData` and
 * `extension.readTable`: each `doc.*` and `ui.*` call (`findTerms`, `replaceText`, `ui.review`, `ui.select`, `ui.toast`).
 */
const MAX_OPERATION_CALLS = 200;
/** Replace terms makes these calls besides its searches: `ui.review` and `doc.replaceText`. */
const REPLACE_CALLS_BESIDES_SEARCHES = 2;
/**
 * A run may use 5 s of script time, and the time spent waiting for `doc.findTerms` counts. No further search is started
 * once this many milliseconds have passed since the command started (reading the dictionary and building the list count):
 * what follows (the review and the write) stays well inside the rest.
 */
const NEW_SEARCH_START_DEADLINE_MS = 3000;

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

/** True when `text` begins or ends with a character that is not a word character: `.NET`, `C#`, `Yahoo!`. */
function hasNonWordEdge(text: string): boolean {
  const characters = [...text];
  return !isWordCharacter(characters[0]) || !isWordCharacter(characters[characters.length - 1]);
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

/** True when `replacement` can be searched as a term of its own: `doc.findTerms` refuses a blank text and one over `MAX_TERM_BYTES`. */
function canSearchReplacement(replacement: string): boolean {
  return replacement.trim() !== '' && utf8Length(replacement) <= MAX_TERM_BYTES;
}

/**
 * The entries of the rows of one case class (`isMatchCase` is the rows' Match case), in the order of their groups:
 * 1. the spellings of the rows, except (Replace terms) those that are their row's replacement (up to case in the
 *    ignore-case class, exactly in the match-case class);
 * 2. the correct text (Replace terms): those spellings, then the replacements of the rows, which in the ignore-case
 *    class are implicit spellings of their rows;
 * 3. the replacements with a non-word edge (Replace terms), each once.
 * A spelling that an earlier row already has is dropped, so the first row wins everywhere: the same spelling again, and,
 * in the ignore-case class, a spelling that differs only by case from one of another row (one of the same row stays: the
 * row wins either way). With `shieldReplacements` (Replace terms), each row's replacement is also entered, so correct
 * text such as `Node.js` shields a spelling starting inside it (`Node`) the way a spelling of its own would. In the
 * ignore-case class it is an implicit spelling of the row: a case variant of it (`node.js`) is matched whole, instead
 * of being searched for its inner spelling (`Node.js` -> `Node.js.js`), and proposed as the replacement when a spelling
 * of the row lies inside it (see `isCorrectUpToCase`). It is entered even when another row has the same text as a
 * spelling: the spelling wins the match at that range (it is earlier in the list), and the replacement still shields
 * what it covers. A spelling that is its row's replacement up to case (`Marknode` for `MarkNode`) is entered in its
 * place, as correct text and not as an implicit spelling: its match is the same, and a second entry would only
 * return each occurrence twice. In the match-case class the replacement is exact, and entered only when no row has that
 * text as a spelling. A replacement that cannot be searched (`canSearchReplacement`) is left out.
 */
function buildEntriesOfCaseClass(terms: readonly Term[], isMatchCase: boolean, shieldReplacements: boolean): TermEntry[] {
  const isIgnoringCase = !isMatchCase;
  const spellingEntries: TermEntry[] = [];
  const correctTextEntries: TermEntry[] = [];
  const edgeEntries: TermEntry[] = [];
  const foldKeyOf = (text: string): string => (isMatchCase ? text : text.toLowerCase());
  const firstTermByKey = new Map<string, Term>();
  const spellingsSeen = new Set<string>();
  const coveredReplacementKeys = new Set<string>();
  const rowsWithoutImplicitSpelling = new Set<Term>();
  const isSpellingOfReplacement = (term: Term, spelling: string): boolean => shieldReplacements && !hasNonWordEdge(term.replacement) && (isMatchCase ? spelling === term.replacement : isEqualUpToCase(spelling, term.replacement));
  for (const term of terms) {
    if (term.matchCase !== isMatchCase) {
      continue;
    }
    for (const spelling of term.spellings) {
      const key = foldKeyOf(spelling);
      const firstTerm = firstTermByKey.get(key);
      if ((firstTerm !== undefined && firstTerm !== term) || spellingsSeen.has(spelling)) {
        continue;
      }
      if (utf8Length(spelling) > MAX_TERM_BYTES) {
        throw new Error(`The spelling "${describeSpelling(spelling)}" in data/terms.md is too long: it is ${utf8Length(spelling)} bytes, over the ${MAX_TERM_BYTES} byte limit`);
      }
      firstTermByKey.set(key, term);
      spellingsSeen.add(spelling);
      const entry: TermEntry = { term, text: spelling, isIgnoringCase, isImplicitReplacement: false };
      if (isSpellingOfReplacement(term, spelling)) {
        rowsWithoutImplicitSpelling.add(term);
        coveredReplacementKeys.add(key);
        correctTextEntries.push(entry);
      } else {
        spellingEntries.push(entry);
      }
    }
  }
  if (shieldReplacements) {
    const exactReplacementsSeen = new Set<string>();
    const edgeKeysSeen = new Set<string>();
    for (const term of terms) {
      if (term.matchCase !== isMatchCase || !canSearchReplacement(term.replacement)) {
        continue;
      }
      const key = foldKeyOf(term.replacement);
      if (hasNonWordEdge(term.replacement)) {
        if (!edgeKeysSeen.has(key)) {
          edgeKeysSeen.add(key);
          edgeEntries.push({ term, text: term.replacement, isIgnoringCase, isImplicitReplacement: isIgnoringCase });
        }
      } else if (!(isMatchCase ? spellingsSeen.has(key) || exactReplacementsSeen.has(key) : rowsWithoutImplicitSpelling.has(term) || coveredReplacementKeys.has(key))) {
        (isMatchCase ? exactReplacementsSeen : coveredReplacementKeys).add(key);
        correctTextEntries.push({ term, text: term.replacement, isIgnoringCase, isImplicitReplacement: isIgnoringCase });
      }
    }
  }
  return [...spellingEntries, ...correctTextEntries, ...edgeEntries];
}

/** Refuses a dictionary whose search terms are over what `doc.findTerms` takes, naming the file and the counts. */
function checkFindTermsLimits(entries: readonly TermEntry[], withReplacements: boolean): void {
  const what = withReplacements ? 'spellings and replacements' : 'spellings';
  if (entries.length > MAX_SEARCH_TERMS) {
    throw new Error(`The dictionary data/terms.md needs ${entries.length} search terms (${what}), over the ${MAX_SEARCH_TERMS} limit; remove some rows`);
  }
  const totalBytes = entries.reduce((sum, { text }) => sum + utf8Length(text), 0);
  if (totalBytes > MAX_SEARCH_TERMS_BYTES) {
    throw new Error(`The dictionary data/terms.md needs ${totalBytes} bytes of search terms (${what}), over the ${MAX_SEARCH_TERMS_BYTES} byte limit; remove some rows`);
  }
}

/**
 * The one list for `doc.findTerms`: the entries of the ignore-case rows, then those of the match-case rows, each in
 * the order of `buildEntriesOfCaseClass`. `doc.findTerms` takes the longest text at a position and, at one range, the
 * earlier term in the list, so the order decides which row wins when two have one range (an ignore-case row wins over a
 * match-case row, a spelling over the replacements). Every term is whole-word: the app applies the boundary only at an
 * edge that is a word character, so a replacement with a non-word edge needs no special search.
 */
function buildTermSearch(terms: readonly Term[], shieldReplacements: boolean): TermSearch {
  const entries = [...buildEntriesOfCaseClass(terms, false, shieldReplacements), ...buildEntriesOfCaseClass(terms, true, shieldReplacements)];
  checkFindTermsLimits(entries, shieldReplacements);
  const findTerms = entries.map(({ text, isIgnoringCase }, index): FindTerm => ({ id: String(index), text, wholeWord: true, matchCase: !isIgnoringCase }));
  return { findTerms, entries };
}

/** The search of Replace terms: every spelling, and each replacement as correct text that shields (see `buildEntriesOfCaseClass`). */
export function buildReplaceSearch(terms: readonly Term[]): TermSearch {
  return buildTermSearch(terms, true);
}

/** The search of Find next term: every spelling and nothing else, so it finds a replacement only where a spelling is. */
export function buildFindNextSearch(terms: readonly Term[]): TermSearch {
  return buildTermSearch(terms, false);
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
 * implicit spelling is an ignore-case row), between the word boundaries of the line context `doc.findTerms` returned, which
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
 * True when the replacement of the row of `match` stands exactly in the line context `doc.findTerms` returned (`before` +
 * the match + `after`) over the whole match, whole-word at an edge that is a word character: the spelling lies inside its
 * own row's correct text (`Teams` in `Microsoft Teams Rooms` for the row `Rooms` -> `Teams Rooms`). Such a match is never
 * proposed, however the matches overlapped: correct text can lose its start to an earlier overlapping match
 * (`Microsoft Teams` in front of `Teams Rooms`), and the spelling would then be changed again in every run. Exact, also
 * for an ignore-case row. Only a longer replacement can cover a match. A replacement that reaches beyond the line context
 * (40 units each side) is not recognised. Native `indexOf` only.
 */
function isInsideOwnReplacement(match: { range: TextRange; text: string; before: string; after: string }, replacement: string): boolean {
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

/** What a search ran out of before it was sure it had seen the first changes in document order. */
export type SearchStopReason = 'time' | 'calls';

/** The limit a search ran out of, as the end of "to stay within ...". */
export function describeSearchLimit(reason: SearchStopReason): string {
  return reason === 'time' ? 'the time a command may take' : 'the number of operation calls a command may make';
}

/** Where a search runs and how long it has had. */
interface SearchOptions {
  /** Limits the search to this node's section. */
  node?: NodeHandle;
  /** When the command started, in `Date.now()` milliseconds: the time budget counts from here (default: the call). */
  startedAtMs?: number;
}

export interface CollectedMatches {
  matches: TermMatch[];
  /** True when changes may remain beyond `matches`: more than `MAX_MATCHES` were found, or the search stopped early. */
  moreMayRemain: boolean;
  /** Set when the search was due to continue and did not: the time or the call budget was used up, as it says. Null otherwise. */
  searchStopReason: SearchStopReason | null;
}

/** The entry of `match` (the term it was found under). */
function getEntryOfMatch(search: TermSearch, match: FindTermsMatch): TermEntry {
  return search.entries[Number(match.termId)];
}

/** The entries by case-sensitivity and text: `i:` and the lower-case text for an ignore-case entry, `c:` and the text for a match-case one. */
function getIndexesByText(search: TermSearch): Map<string, number[]> {
  if (search.indexesByText === undefined) {
    const indexesByText = new Map<string, number[]>();
    search.entries.forEach(({ text, isIgnoringCase }, index) => {
      const key = isIgnoringCase ? `i:${text.toLowerCase()}` : `c:${text}`;
      const indexes = indexesByText.get(key);
      if (indexes === undefined) {
        indexesByText.set(key, [index]);
      } else {
        indexes.push(index);
      }
    });
    search.indexesByText = indexesByText;
  }
  return search.indexesByText;
}

/**
 * True for a match of the implicit spelling of an ignore-case row's replacement where no spelling of the row lies inside it:
 * `go` for `Golang` -> `Go`. It is correct text up to case, so it shields (it takes part in the overlaps, being a match of
 * `doc.findTerms`) and is not proposed as a change.
 */
function isCorrectUpToCase(entry: TermEntry, match: FindTermsMatch): boolean {
  return entry.isImplicitReplacement && match.text !== entry.term.replacement && !hasSpellingInside(entry.term, match);
}

/**
 * The entry that decides what `match` is. `doc.findTerms` returns the earliest term of the list at a range, but a match that
 * is correct up to case yields at its range to a later term that matches there and is not (a variant of a replacement is
 * no reason to keep a row's spelling from applying: `WI-FI` -> `Wi-Fi` with Match case `yes` beside the row of `Wi-Fi`).
 * The later term is looked up by the text of the match, in the list in order.
 */
function chooseEntryOfMatch(search: TermSearch, match: FindTermsMatch): TermEntry {
  const entryIndex = Number(match.termId);
  const entry = search.entries[entryIndex];
  if (!isCorrectUpToCase(entry, match)) {
    return entry;
  }
  const indexesByText = getIndexesByText(search);
  const laterIndexes = [...(indexesByText.get(`i:${match.text.toLowerCase()}`) ?? []), ...(indexesByText.get(`c:${match.text}`) ?? [])]
    .filter((index) => index > entryIndex)
    .sort((a, b) => a - b);
  const laterIndex = laterIndexes.find((index) => !isCorrectUpToCase(search.entries[index], match));
  return laterIndex === undefined ? entry : search.entries[laterIndex];
}

/** The limit that stops the next `doc.findTerms` call from starting: the time first, then the calls left after `callsMade` and `callsBesidesSearches`; null when it may start. */
function findSearchStopReason(startedAtMs: number, callsMade: number, callsBesidesSearches: number): SearchStopReason | null {
  if (Date.now() - startedAtMs >= NEW_SEARCH_START_DEADLINE_MS) {
    return 'time';
  }
  return callsMade + 1 + callsBesidesSearches > MAX_OPERATION_CALLS ? 'calls' : null;
}

/**
 * The changes for Replace terms: the first `MAX_MATCHES` matches in document order whose text differs from the
 * replacement, is not correct text up to case and does not lie inside its own row's replacement
 * (`isInsideOwnReplacement`). One `doc.findTerms` call returns up to 1000 matches, correct text
 * included (so it shields a shorter spelling inside it); while the result is truncated and no more than `MAX_MATCHES`
 * changes are known, the search continues from the end of the last match. One change more than the review takes is
 * looked for, so that a run with exactly `MAX_MATCHES` changes is known to have no more. The search stops before a call
 * the budget cannot take (`NEW_SEARCH_START_DEADLINE_MS` since `startedAtMs`, `MAX_OPERATION_CALLS` with the review and the
 * write kept free): the changes found so far are still the first ones, and the reason is reported.
 */
export function collectChanges(doc: Doc, search: TermSearch, { node, startedAtMs = Date.now() }: SearchOptions = {}): CollectedMatches {
  const changes: TermMatch[] = [];
  if (search.findTerms.length === 0) {
    return { matches: changes, moreMayRemain: false, searchStopReason: null };
  }
  let callsMade = 0;
  let from: TextPosition | undefined;
  for (;;) {
    const searchStopReason = findSearchStopReason(startedAtMs, callsMade, REPLACE_CALLS_BESIDES_SEARCHES);
    if (searchStopReason !== null) {
      return { matches: changes.slice(0, MAX_MATCHES), moreMayRemain: true, searchStopReason };
    }
    const result = doc.findTerms(search.findTerms, { skip: 'code', ...(node === undefined ? {} : { node }), ...(from === undefined ? {} : { from }) });
    callsMade += 1;
    for (const match of result.matches) {
      const entry = chooseEntryOfMatch(search, match);
      if (match.text !== entry.term.replacement && !isCorrectUpToCase(entry, match) && !isInsideOwnReplacement(match, entry.term.replacement)) {
        changes.push({ range: match.range, text: match.text, term: entry.term });
      }
    }
    if (changes.length > MAX_MATCHES) {
      return { matches: changes.slice(0, MAX_MATCHES), moreMayRemain: true, searchStopReason: null };
    }
    if (!result.truncated || result.matches.length === 0) {
      return { matches: changes, moreMayRemain: false, searchStopReason: null };
    }
    from = result.matches[result.matches.length - 1].range.end;
  }
}

/**
 * The first match of the spellings of `search` that starts at or after `from` (the document start when absent), text already
 * equal to its replacement included: one `doc.findTerms` call with `limit: 1`. Null when there is none.
 */
export function findFirstTermMatch(doc: Doc, search: TermSearch, from?: TextPosition): TermMatch | null {
  if (search.findTerms.length === 0) {
    return null;
  }
  const [match] = doc.findTerms(search.findTerms, { skip: 'code', limit: 1, ...(from === undefined ? {} : { from }) }).matches;
  return match === undefined ? null : { range: match.range, text: match.text, term: getEntryOfMatch(search, match).term };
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

/** True when the ASCII character with this code is a word character. */
function isAsciiWordCharacterCode(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
}

/** The characters beyond ASCII that are word characters, as the Unicode classes of the app's `\w`. */
const WORD_CHARACTER_CLASSES = '\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}';

/** Built when first needed: the script host compiles every expression literal with Unicode classes (about 4 ms each) whenever it loads the script, and an ASCII dictionary needs none of them. */
let wordCharacterPattern: RegExp | undefined;

function isWordCharacter(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }
  const code = character.charCodeAt(0);
  if (code < 128) {
    return isAsciiWordCharacterCode(code);
  }
  wordCharacterPattern ??= new RegExp(`[${WORD_CHARACTER_CLASSES}]`, 'u');
  return wordCharacterPattern.test(character);
}

