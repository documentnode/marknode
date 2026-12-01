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
 * almost all of it carrying the match from the host to the script; merging 4500 matches takes about 0.2 s, building the
 * queries of the shipped-shape 400-spelling dictionary about 0.4 s, and the review's items and the write about 0.3 s.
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
 * steps: measured, 2400 spellings of 25 bytes (one row each), or 3100 spellings of 16 to 19 bytes (two to a row).
 */
export const RESERVED_SEARCH_ROUNDS = 2;

const MISSING_TABLE_MESSAGE = 'The dictionary data/terms.md has no table with Find and Replace with columns';

function findCell(row: Record<string, string>, columnName: string): string | undefined {
  const key = Object.keys(row).find((header) => header.trim().toLowerCase() === columnName.toLowerCase());
  return key === undefined ? undefined : row[key];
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
  if (rows.length > 0 && (findCell(rows[0], 'Find') === undefined || findCell(rows[0], 'Replace with') === undefined)) {
    throw new Error(MISSING_TABLE_MESSAGE);
  }
  const terms: Term[] = [];
  for (const row of rows) {
    const spellings = (findCell(row, 'Find') ?? '').split(';').map((spelling) => spelling.trim()).filter((spelling) => spelling !== '');
    const replacement = findCell(row, 'Replace with') ?? '';
    if (spellings.length === 0 || replacement === '') {
      continue;
    }
    terms.push({
      spellings,
      replacement,
      matchCase: (findCell(row, 'Match case') ?? '').trim().toLowerCase() === 'yes',
      note: findCell(row, 'Note') ?? '',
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
function buildPlainEntry(term: Term, spelling: string, isImplicitReplacement: boolean): QueryEntry {
  const group = `(${escapeForRustRegex(spelling)})`;
  return { term, spelling, group, plainBytes: utf8Length(group), isImplicitReplacement };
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
function buildEdgeReplacementEntry(term: Term, isImplicitReplacement: boolean): QueryEntry {
  const characters = [...term.replacement];
  const escaped = escapeForRustRegex(term.replacement);
  const group = `(${isWordCharacter(characters[0]) ? '\\b' : ''}${escaped}${isWordCharacter(characters[characters.length - 1]) ? '\\b' : ''})`;
  return { term, spelling: term.replacement, group, plainBytes: utf8Length(`(${escaped})`), isImplicitReplacement };
}

/**
 * The entries of the replacements with a non-word edge of the rows of one case class (`caseSensitive` is the rows' Match
 * case), one per distinct text (in the ignore-case class, per text without regard to case: the first row wins, as for
 * spellings), when the group fits the query limit. Such a replacement is correct text like any other, but it only
 * shields (and is only recognised) with these entries: a whole-word search of it matches nowhere but glued to a word
 * character, so `NET` → `.NET` would be proposed again in every `.NET` it has produced (`..NET`). Never for a spelling:
 * a spelling is searched whole-word. In the ignore-case class the entry is an implicit spelling of its row (`.Net` is
 * matched and proposed as `.NET`, as `NET` of `ASP.NET` would be, but only where a spelling of the row lies inside it: see
 * `isCorrectUpToCase`), searched without regard to case like the row's spellings. `withExactEntryInMatchCase` adds the
 * replacements of ignore-case rows, exact, to the match-case class (see `buildQueries`).
 */
function buildEdgeReplacementEntries(terms: readonly Term[], caseSensitive: boolean, withExactEntryInMatchCase: ReadonlySet<Term> = new Set()): QueryEntry[] {
  const entries: QueryEntry[] = [];
  const keysSeen = new Set<string>();
  for (const term of terms) {
    const key = caseSensitive ? term.replacement : term.replacement.toLowerCase();
    const isEntered = term.matchCase === caseSensitive || (caseSensitive && withExactEntryInMatchCase.has(term));
    if (isEntered && hasNonWordEdge(term.replacement) && !keysSeen.has(key)) {
      keysSeen.add(key);
      const entry = buildEdgeReplacementEntry(term, !caseSensitive);
      if (utf8Length(entry.group) <= MAX_QUERY_BYTES) {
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
    const groupBytes = utf8Length(entry.group);
    if (current.length > 0 && currentBytes + 1 + groupBytes > MAX_QUERY_BYTES) {
      flush();
    }
    currentBytes += (current.length === 0 ? 0 : 1) + groupBytes;
    current.push(entry);
  }
  flush();
  return queries;
}

/** Which replacements `buildEntriesOfCaseClass` adds as entries of their own (Replace terms), beyond the rule that a replacement belongs to the class of its row. */
interface ReplacementEntryRules {
  /** Rows of the ignore-case class whose own spelling already matches their replacement: no implicit spelling for it. */
  withoutImplicitSpelling: ReadonlySet<Term>;
  /** Rows of the ignore-case class whose replacement is also added, exact, to the match-case class. */
  withExactEntryInMatchCase: ReadonlySet<Term>;
}

const NO_REPLACEMENT_ENTRY_RULES: ReplacementEntryRules = { withoutImplicitSpelling: new Set(), withExactEntryInMatchCase: new Set() };

/**
 * The entries of one case class, in dictionary order. A spelling that an earlier row already has is dropped, so the
 * first row wins everywhere (two queries would otherwise let a different row win in each pass): the same spelling
 * again, and, in the ignore-case class, a spelling that differs only by case from one of another row (one of the
 * same row stays: the row wins either way). With `shieldReplacements` (Replace terms), each row's replacement is
 * added last to the class of its row as an entry of its own, so correct text such as `Node.js` shields a spelling
 * starting inside it (`Node`) the way a spelling of its own would. In the ignore-case class it is an implicit spelling
 * of the row: a case variant of it (`node.js`) is matched whole, instead of being searched for its inner spelling
 * (`Node.js` → `Node.js.js`), and proposed as the replacement when a spelling of the row lies inside it (see
 * `FoundMatch.isCorrectUpToCase`); in the match-case class it is exact. One over the query
 * limit is left out, and so is one that `rules` leaves out (see `buildQueries`). A replacement with a non-word edge is
 * not added here: see `buildEdgeReplacementEntries`.
 */
function buildEntriesOfCaseClass(terms: readonly Term[], caseSensitive: boolean, shieldReplacements: boolean, rules: ReplacementEntryRules): QueryEntry[] {
  const entries: QueryEntry[] = [];
  const firstTermByKey = new Map<string, Term>();
  const spellingsSeen = new Set<string>();
  const addEntry = (term: Term, spelling: string, isImplicitReplacement: boolean): void => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if ((firstTerm !== undefined && firstTerm !== term) || spellingsSeen.has(spelling)) {
      return;
    }
    firstTermByKey.set(key, term);
    spellingsSeen.add(spelling);
    entries.push(buildPlainEntry(term, spelling, isImplicitReplacement));
  };
  for (const term of terms) {
    if (term.matchCase === caseSensitive) {
      term.spellings.forEach((spelling) => addEntry(term, spelling, false));
    }
  }
  for (const entry of entries) {
    if (entry.plainBytes > MAX_QUERY_BYTES) {
      throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
    }
  }
  if (shieldReplacements) {
    for (const term of terms) {
      const isEntered = caseSensitive ? term.matchCase || rules.withExactEntryInMatchCase.has(term) : !term.matchCase && !rules.withoutImplicitSpelling.has(term);
      if (isEntered && !hasNonWordEdge(term.replacement) && utf8Length(`(${escapeForRustRegex(term.replacement)})`) <= MAX_QUERY_BYTES) {
        addEntry(term, term.replacement, !caseSensitive);
      }
    }
  }
  return entries;
}

function toSearchedSpellings(entries: readonly QueryEntry[], caseSensitive: boolean, wholeWord: boolean): SearchedSpelling[] {
  return entries.map(({ spelling }) => ({ spelling, caseSensitive, wholeWord }));
}

/**
 * The first pass: every spelling, plain, combined into as few queries as the 1 KiB limit allows (see `packEntries`),
 * per case class (ignore-case first), then (Replace terms) the replacements with a non-word edge, searched without the
 * whole-word option (`buildEdgeReplacementEntries`), per case class, after the others so that at one range a spelling's
 * match wins over the match of such a replacement. A dictionary costs about one call per kibibyte of spellings. Throws
 * when the queries plus `callsBesidesSearches` (the other operation calls the command makes) exceed
 * `MAX_OPERATION_CALLS`, or when one spelling alone is over the query limit.
 *
 * The replacement of an ignore-case row (Replace terms) is an implicit spelling in the ignore-case class, except when a
 * spelling of the same row already matches it up to case (`Marknode` for `MarkNode`): that match shields it (overlaps
 * are resolved before correct text is dropped), and an entry would only return each occurrence twice. It is also added,
 * exact, to the match-case class (and, for a replacement with a non-word edge, to the match-case edge query) when a
 * spelling of any query lies inside it (`createContainsSpellingCheck`) or can start inside it and end beyond it
 * (`createStartsInsideAndEndsBeyondCheck`), over every spelling and replacement entry: the ignore-case entry shields it
 * only while no earlier spelling of its own query consumes its start, and a match dropped for overlapping an earlier
 * match still consumes text in its own query, so the exact entry, in a query of its own class, keeps the search from
 * matching that spelling inside the correct text (and from consuming what follows it).
 */
function buildQueries(terms: readonly Term[], callsBesidesSearches: number, shieldReplacements: boolean): TermQuery[] {
  const withoutImplicitSpelling = shieldReplacements
    ? new Set(terms.filter((term) => !term.matchCase && !hasNonWordEdge(term.replacement) && term.spellings.some((spelling) => isEqualUpToCase(spelling, term.replacement))))
    : new Set<Term>();
  const ignoreCaseEntries = buildEntriesOfCaseClass(terms, false, shieldReplacements, { ...NO_REPLACEMENT_ENTRY_RULES, withoutImplicitSpelling });
  let matchCaseEntries = buildEntriesOfCaseClass(terms, true, shieldReplacements, NO_REPLACEMENT_ENTRY_RULES);
  const ignoreCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, false) : [];
  let matchCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, true) : [];
  if (shieldReplacements) {
    const searchedSpellings = [
      ...toSearchedSpellings(ignoreCaseEntries, false, true),
      ...toSearchedSpellings(matchCaseEntries, true, true),
      ...toSearchedSpellings(ignoreCaseEdgeEntries, false, false),
      ...toSearchedSpellings(matchCaseEdgeEntries, true, false),
    ];
    const startsInsideAndEndsBeyond = createStartsInsideAndEndsBeyondCheck(searchedSpellings);
    const containsSpelling = createContainsSpellingCheck(searchedSpellings);
    const withExactEntryInMatchCase = new Set(terms.filter((term) => !term.matchCase && (containsSpelling(term.replacement) || startsInsideAndEndsBeyond(term.replacement))));
    if (withExactEntryInMatchCase.size > 0) {
      matchCaseEntries = buildEntriesOfCaseClass(terms, true, shieldReplacements, { ...NO_REPLACEMENT_ENTRY_RULES, withExactEntryInMatchCase });
      matchCaseEdgeEntries = buildEdgeReplacementEntries(terms, true, withExactEntryInMatchCase);
    }
  }
  const queries = [
    ...packEntries(ignoreCaseEntries, false, true),
    ...packEntries(matchCaseEntries, true, true),
    ...packEntries(ignoreCaseEdgeEntries, false, false),
    ...packEntries(matchCaseEdgeEntries, true, false),
  ];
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
 * a few dozen characters, and building the check is the slow part.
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

/**
 * The searched spellings by the first code unit of the spelling (lower-cased when ignoring case), under the key
 * `[e]{s|i}<unit>`: `e` for a spelling of a query that is not whole-word, `s` for a case-sensitive one, `i` for an
 * ignore-case one. A dictionary has hundreds of spellings and the script host is slow at scanning all of them for every
 * boundary of every replacement.
 */
function indexSpellingsByFirstUnit(searchedSpellings: readonly SearchedSpelling[]): Map<string, Array<{ length: number; folded: string }>> {
  const spellingsByFirstUnit = new Map<string, Array<{ length: number; folded: string }>>();
  for (const { spelling, caseSensitive, wholeWord } of searchedSpellings) {
    const folded = caseSensitive ? spelling : spelling.toLowerCase();
    const key = `${wholeWord ? '' : 'e'}${caseSensitive ? 's' : 'i'}${folded.charAt(0)}`;
    const sameKey = spellingsByFirstUnit.get(key);
    if (sameKey === undefined) {
      spellingsByFirstUnit.set(key, [{ length: spelling.length, folded }]);
    } else {
      sameKey.push({ length: spelling.length, folded });
    }
  }
  return spellingsByFirstUnit;
}

/**
 * Whether a searched spelling can start at a word boundary strictly inside `text` and end beyond it, for the correct
 * text `text` that the second pass keeps out of its queries. With the correct `Google Docs` left out, the spelling
 * `Docs Editor` would match inside it and consume `Editor`, so `Editor Pro` after it is lost, and shielding of left-out
 * text puts back `Google Docs` but not what that spelling consumed. The spelling must begin with the tail of `text`
 * from that boundary (compared without case for an ignore-case spelling) and be longer than the tail. A spelling of a
 * query that is not whole-word (`buildEdgeReplacementEntries`) may also start before a non-word character that follows
 * a non-word character, as only a word-character edge of it needs a boundary. Covers `text` overlapping itself and
 * overlapping another correct text. Remembered per text.
 */
function createStartsInsideAndEndsBeyondCheck(searchedSpellings: readonly SearchedSpelling[]): (text: string) => boolean {
  const spellingsByFirstUnit = indexSpellingsByFirstUnit(searchedSpellings);
  const startsWithTail = (key: string, prefix: string, tailLength: number): boolean => (spellingsByFirstUnit.get(key) ?? []).some(({ length, folded }) => length > tailLength && folded.startsWith(prefix));
  const resultsByText = new Map<string, boolean>();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== undefined) {
      return known;
    }
    let found = false;
    let offset = 0;
    let previousIsWord = false;
    for (const character of text) {
      const isWord = isWordCharacter(character);
      if (offset > 0 && !found) {
        const tail = text.slice(offset);
        const foldedTail = tail.toLowerCase();
        if (isWord !== previousIsWord) {
          found = startsWithTail(`s${tail.charAt(0)}`, tail, tail.length) || startsWithTail(`i${foldedTail.charAt(0)}`, foldedTail, tail.length);
        }
        // A spelling that begins with a non-word character needs no boundary before it.
        if (!found && (isWord !== previousIsWord || !isWord)) {
          found = startsWithTail(`es${tail.charAt(0)}`, tail, tail.length) || startsWithTail(`ei${foldedTail.charAt(0)}`, foldedTail, tail.length);
        }
      }
      previousIsWord = isWord;
      offset += character.length;
    }
    resultsByText.set(text, found);
    return found;
  };
}

/**
 * Whether a searched spelling can match inside `text`, at word boundaries of the text (its two ends count as boundaries),
 * other than `text` as a whole: such a spelling matches inside the correct text `text` wherever its own query does not
 * skip over it, and a spelling dropped for overlapping an earlier match can have consumed the start of `text` in its
 * own query. Compared without case for an ignore-case spelling. A spelling of a query that is not whole-word
 * (`buildEdgeReplacementEntries`) may also start before a non-word character that follows a non-word character, and
 * needs no boundary at its end. Remembered per text.
 */
function createContainsSpellingCheck(searchedSpellings: readonly SearchedSpelling[]): (text: string) => boolean {
  const spellingsByFirstUnit = indexSpellingsByFirstUnit(searchedSpellings);
  const isBoundaryAt = (text: string, index: number): boolean => index === 0 || index === text.length || isWordCharacter(characterBefore(text, index)) !== isWordCharacter(characterAt(text, index));
  const containsIn = (text: string, offset: number, tail: string, foldedTail: string, { isWholeWord, isCaseSensitive }: { isWholeWord: boolean; isCaseSensitive: boolean }): boolean => {
    const key = `${isWholeWord ? '' : 'e'}${isCaseSensitive ? 's' : 'i'}${(isCaseSensitive ? tail : foldedTail).charAt(0)}`;
    return (spellingsByFirstUnit.get(key) ?? []).some(({ length, folded }) => length <= tail.length
      && !(offset === 0 && length === text.length)
      && (isCaseSensitive ? tail : foldedTail).startsWith(folded)
      && (!isWholeWord || isBoundaryAt(text, offset + length)));
  };
  const resultsByText = new Map<string, boolean>();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== undefined) {
      return known;
    }
    let found = false;
    let offset = 0;
    let previousIsWord = false;
    for (const character of text) {
      const isWord = isWordCharacter(character);
      if (!found) {
        const tail = text.slice(offset);
        const foldedTail = tail.toLowerCase();
        const atBoundary = offset === 0 || isWord !== previousIsWord;
        if (atBoundary) {
          found = containsIn(text, offset, tail, foldedTail, { isWholeWord: true, isCaseSensitive: true }) || containsIn(text, offset, tail, foldedTail, { isWholeWord: true, isCaseSensitive: false });
        }
        if (!found && (atBoundary || !isWord)) {
          found = containsIn(text, offset, tail, foldedTail, { isWholeWord: false, isCaseSensitive: true }) || containsIn(text, offset, tail, foldedTail, { isWholeWord: false, isCaseSensitive: false });
        }
      }
      previousIsWord = isWord;
      offset += character.length;
    }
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
          rebuilt.push({ ...entry, group: excludingGroup });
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

/** Sorts into document order (at one start the longer match first) and drops every match overlapping an earlier kept one. */
function resolveOverlaps(found: readonly FoundMatch[]): FoundMatch[] {
  // The comparator is written out without calls: the script host runs it for every comparison of thousands of matches.
  const sorted = [...found].sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column || b.range.end.line - a.range.end.line || b.range.end.column - a.range.end.column);
  const kept: FoundMatch[] = [];
  for (const match of sorted) {
    const previous = kept[kept.length - 1];
    if (previous === undefined || comparePositions(match.range.start, previous.range.end) >= 0) {
      kept.push(match);
    }
  }
  return kept;
}

function isWordCharacter(character: string | undefined): boolean {
  if (character === undefined) {
    return false;
  }
  // ASCII without a regex (the script host is slow at one per character): letters, digits and `_`, as the Unicode classes below.
  const code = character.charCodeAt(0);
  if (code < 128) {
    return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95;
  }
  return /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u.test(character);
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

/** The valid prefix of the matches of `runs` that Replace terms proposes: overlaps resolved first (so correct text shields), then those equal to their replacement, or correct up to case, dropped. */
function listValidChanges(found: readonly FoundMatch[], runs: readonly QueryRun[]): ValidPrefix {
  return listValidPrefix(found, runs, (match) => match.text === match.term.replacement || match.isCorrectUpToCase);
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
