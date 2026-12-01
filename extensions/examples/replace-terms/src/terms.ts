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
}

/** One `find` query: the spellings of several terms combined, one capture group per spelling. */
export interface TermQuery {
  query: string;
  caseSensitive: boolean;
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
function buildPlainEntry(term: Term, spelling: string): QueryEntry {
  const group = `(${escapeForRustRegex(spelling)})`;
  return { term, spelling, group, plainBytes: utf8Length(group) };
}

/**
 * Packs entries into as few queries of one case class as the 1 KiB limit allows: longest spelling first (so the
 * regex's leftmost-first alternation prefers the longer spelling at one position), joined as `(s1)|(s2)|...`.
 */
function packEntries(entries: readonly QueryEntry[], caseSensitive: boolean): TermQuery[] {
  const queries: TermQuery[] = [];
  const sorted = [...entries].sort((a, b) => b.plainBytes - a.plainBytes);
  let current: QueryEntry[] = [];
  let currentBytes = 0;
  const flush = (): void => {
    if (current.length > 0) {
      queries.push({ query: current.map(({ group }) => group).join('|'), caseSensitive, entries: current });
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

/**
 * The first pass: every spelling, plain, combined into as few queries as the 1 KiB limit allows (see `packEntries`),
 * per case class. A dictionary costs about one call per kibibyte of spellings. Throws when the queries plus
 * `callsBesidesSearches` (the other operation calls the command makes) exceed `MAX_OPERATION_CALLS`, or when one
 * spelling alone is over the query limit.
 */
export function buildQueries(terms: readonly Term[], callsBesidesSearches: number): TermQuery[] {
  const queries: TermQuery[] = [];
  for (const caseSensitive of [false, true]) {
    const entries = terms
      .filter((term) => term.matchCase === caseSensitive)
      .flatMap((term) => term.spellings.map((spelling) => buildPlainEntry(term, spelling)));
    for (const entry of entries) {
      if (entry.plainBytes > MAX_QUERY_BYTES) {
        throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
      }
    }
    queries.push(...packEntries(entries, caseSensitive));
  }
  const maxSearches = MAX_OPERATION_CALLS - callsBesidesSearches;
  if (queries.length > maxSearches) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${maxSearches} (${callsBesidesSearches === 1 ? 'one more operation is' : `${callsBesidesSearches} more operations are`} needed to show and apply the changes); remove some spellings`);
  }
  return queries;
}

/**
 * The other-case characters of one character, each a single code point that genuinely case-folds to it (`ß` has none:
 * it uppercases to `SS`; `ı` has none: its uppercase `I` folds to `i`).
 */
function otherCaseVariants(character: string): string[] {
  const variants = new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  const foldsToCharacter = new RegExp(`^${character.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&')}$`, 'iu');
  return [...variants].filter((variant) => [...variant].length === 1 && foldsToCharacter.test(variant));
}

/**
 * A group that matches every case variant of `replacement` except `replacement` itself, for a spelling that is
 * `replacement` up to case: under the query's case-insensitive flag, an alternation over the positions `i` where the
 * replacement's character has another case. Alternative `i` holds the exact characters before `i` and a character
 * of another case at `i`, both in `(?-i:...)`, then the rest case-insensitively. The first position where a text
 * differs from the replacement picks the alternative, so every variant but the replacement is covered once. Only
 * non-capturing groups are used, so the spelling stays one capture group. Null when the replacement has no cased
 * character. Limit: characters whose Unicode case folding reaches beyond `toLowerCase`/`toUpperCase` (such as the
 * Kelvin sign for `k`, the long `ſ` for `s`, the final `ς` for `σ`) are not matched; the replacement itself never is.
 */
export function buildGroupExcludingReplacement(replacement: string): string | null {
  const characters = [...replacement];
  const alternatives: string[] = [];
  characters.forEach((character, index) => {
    const variants = otherCaseVariants(character);
    if (variants.length === 0) {
      return;
    }
    const differing = variants.length === 1 ? escapeForRustRegex(variants[0]) : `[${variants.map(escapeForRustRegex).join('')}]`;
    const exactPrefix = characters.slice(0, index).map(escapeForRustRegex).join('');
    const rest = characters.slice(index + 1).map(escapeForRustRegex).join('');
    alternatives.push(`(?-i:${exactPrefix}${differing})${rest}`);
  });
  return alternatives.length === 0 ? null : `(${alternatives.join('|')})`;
}

interface SecondPassQueries {
  queries: TermQuery[];
  /** The replacement texts the second pass keeps out of its queries, each with its term. */
  excludedTexts: Map<string, Term>;
}

/**
 * The second pass: the truncated first-pass queries rebuilt so already-correct text no longer fills the 1000-match
 * window. Per spelling:
 * - match case and the spelling is the replacement: dropped;
 * - ignore case and the spelling is the replacement up to case: the group of every case variant of the replacement
 *   except the replacement (`buildGroupExcludingReplacement`), or dropped when the replacement has no cased
 *   character; when that group would not fit the 1 KiB limit (roughly 29 or more cased letters) the plain spelling
 *   stays, and the window can still fill with correct text;
 * - otherwise plain.
 * Each rebuilt query is packed again, so one truncated query can become more than one.
 */
function buildSecondPassQueries(truncatedQueries: readonly TermQuery[]): SecondPassQueries {
  const queries: TermQuery[] = [];
  const excludedTexts = new Map<string, Term>();
  for (const { caseSensitive, entries } of truncatedQueries) {
    const rebuilt: QueryEntry[] = [];
    const excludingGroups = new Set<string>();
    for (const entry of entries) {
      const { term, spelling } = entry;
      if (term.matchCase ? spelling === term.replacement : spelling.toLowerCase() === term.replacement.toLowerCase()) {
        const excludingGroup = term.matchCase ? null : buildGroupExcludingReplacement(term.replacement);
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
    queries.push(...packEntries(rebuilt, caseSensitive));
  }
  return { queries, excludedTexts };
}

export function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

export interface CollectedMatches {
  matches: TermMatch[];
  /**
   * True when matches may remain beyond `matches`: a query still came back truncated (it has more than 1000 matches,
   * so later ones were not seen), or more than `MAX_MATCHES` remain after merging.
   */
  moreMayRemain: boolean;
}

/** A match with the line text `doc.find` returned around it. */
interface FoundMatch extends TermMatch {
  before: string;
  after: string;
}

interface QueryRun {
  query: TermQuery;
  matches: FoundMatch[];
  truncated: boolean;
}

function runQuery(doc: Doc, query: TermQuery, node: NodeHandle | undefined): QueryRun {
  const options = { regex: true, wholeWord: true, caseSensitive: query.caseSensitive, skip: 'code' as const, ...(node === undefined ? {} : { node }) };
  const result = doc.find(query.query, options);
  const matches: FoundMatch[] = [];
  for (const match of result.matches) {
    const groups = match.groups?.byIndex ?? [];
    const groupIndex = groups.findIndex((text, index) => index > 0 && text !== '');
    const entry = query.entries[groupIndex - 1];
    if (groupIndex > 0 && entry !== undefined) {
      matches.push({ range: match.range, text: match.text, term: entry.term, before: match.before, after: match.after });
    }
  }
  return { query, matches, truncated: result.truncated };
}

/** Sorts into document order (at one start the longer match first) and drops every match overlapping an earlier kept one. */
function resolveOverlaps(found: readonly FoundMatch[]): FoundMatch[] {
  const sorted = [...found].sort((a, b) => comparePositions(a.range.start, b.range.start) || comparePositions(b.range.end, a.range.end));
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
  return character !== undefined && /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}]/u.test(character);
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

/**
 * The second pass keeps correct text out of its queries, but that text used to shield a shorter spelling inside it
 * (`Docs` inside the correct `Google Docs`). This puts it back as virtual matches: for every match, each whole-word
 * occurrence of an excluded text in the line text `doc.find` returned around it (`MATCH_CONTEXT_UNITS` code units
 * each side) becomes a match of its own, so `resolveOverlaps` treats it as the first pass did, and the equal-to-
 * replacement filter drops it afterwards. Limit: an excluded text is seen only when it lies within that context
 * (`doc.find` gives 40 units each side of a match); where the context ends exactly at an occurrence, the word
 * boundary beyond it is assumed.
 */
function addShieldingMatches(matches: readonly FoundMatch[], excludedTexts: ReadonlyMap<string, Term>): FoundMatch[] {
  const shields = new Map<string, FoundMatch>();
  for (const match of matches) {
    if (match.range.start.line !== match.range.end.line) {
      continue;
    }
    const lineText = match.before + match.text + match.after;
    const matchStart = match.before.length;
    const matchEnd = matchStart + match.text.length;
    const lineStartKnown = match.before.length < MATCH_CONTEXT_UNITS;
    const lineEndKnown = match.after.length < MATCH_CONTEXT_UNITS;
    for (const [text, term] of excludedTexts) {
      for (let index = lineText.indexOf(text); index >= 0; index = lineText.indexOf(text, index + 1)) {
        const end = index + text.length;
        if (index >= matchEnd || end <= matchStart) {
          continue;
        }
        const startIsBoundary = (index === 0 && !lineStartKnown) || isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(text, 0));
        const endIsBoundary = (end === lineText.length && !lineEndKnown) || isWordCharacter(characterAt(lineText, end)) !== isWordCharacter(characterBefore(text, text.length));
        if (startIsBoundary && endIsBoundary) {
          const column = match.range.start.column - matchStart + index;
          const line = match.range.start.line;
          const range = { version: match.range.version, start: { line, column }, end: { line, column: column + text.length } };
          shields.set(`${line}:${column}:${text}`, { range, text, term, before: '', after: '' });
        }
      }
    }
  }
  return [...matches, ...shields.values()];
}

/**
 * The position of the earliest last match among the truncated runs: a truncated query saw only the matches up to its
 * last one, so nothing after the earliest such position is the next in document order. Null when no run is truncated.
 */
function findTruncationCutoff(runs: readonly QueryRun[]): TextPosition | null {
  let cutoff: TextPosition | null = null;
  for (const { matches, truncated } of runs) {
    const last = matches[matches.length - 1];
    if (truncated && last !== undefined && (cutoff === null || comparePositions(last.range.start, cutoff) < 0)) {
      cutoff = last.range.start;
    }
  }
  return cutoff;
}

/**
 * Resolves overlaps (so correct text shields a shorter spelling inside it), optionally drops the matches equal to
 * their replacement, cuts at the truncation cutoff so the list is the first matches in document order, and keeps at
 * most `MAX_MATCHES`.
 */
function finishMatches(found: readonly FoundMatch[], runs: readonly QueryRun[], dropUnchanged: boolean): CollectedMatches {
  let kept = resolveOverlaps(found);
  if (dropUnchanged) {
    kept = kept.filter((match) => match.text !== match.term.replacement);
  }
  const cutoff = findTruncationCutoff(runs);
  if (cutoff !== null) {
    kept = kept.filter((match) => comparePositions(match.range.start, cutoff) <= 0);
  }
  return {
    matches: kept.slice(0, MAX_MATCHES).map(({ range, text, term }) => ({ range, text, term })),
    moreMayRemain: cutoff !== null || kept.length > MAX_MATCHES,
  };
}

/**
 * The first pass for Find next term: the matches of all queries in document order, text already equal to its
 * replacement included, at most `MAX_MATCHES` (the first ones in document order). A match overlapping an earlier kept
 * one is dropped (at one start the longer match comes first). `node` limits the search to that node's section.
 */
export function findTermMatches(doc: Doc, queries: readonly TermQuery[], node?: NodeHandle): CollectedMatches {
  const runs = queries.map((query) => runQuery(doc, query, node));
  return finishMatches(runs.flatMap((run) => run.matches), runs, false);
}

/**
 * The changes for Replace terms: the first `MAX_MATCHES` matches in document order whose text differs from the
 * replacement. The first pass is `findTermMatches` with the equal matches dropped after overlaps are resolved, so
 * correct text shields a shorter spelling inside it. When a query came back truncated, correct text may have
 * filled its 1000-match window, so those queries are searched again with correct text left out (see
 * `buildSecondPassQueries`), if the run's call budget still has room for the extra calls, the review and the write.
 */
export function collectChanges(doc: Doc, queries: readonly TermQuery[], node?: NodeHandle): CollectedMatches {
  const firstRuns = queries.map((query) => runQuery(doc, query, node));
  const truncatedRuns = firstRuns.filter((run) => run.truncated);
  const firstPass = finishMatches(firstRuns.flatMap((run) => run.matches), firstRuns, true);
  if (truncatedRuns.length === 0) {
    return firstPass;
  }
  const { queries: secondQueries, excludedTexts } = buildSecondPassQueries(truncatedRuns.map((run) => run.query));
  if (queries.length + secondQueries.length + REPLACE_CALLS_BESIDES_SEARCHES > MAX_OPERATION_CALLS) {
    return firstPass;
  }
  const secondRuns = secondQueries.map((query) => runQuery(doc, query, node));
  const settledRuns = firstRuns.filter((run) => !run.truncated);
  const found = addShieldingMatches([...settledRuns, ...secondRuns].flatMap((run) => run.matches), excludedTexts);
  return finishMatches(found, secondRuns, true);
}
