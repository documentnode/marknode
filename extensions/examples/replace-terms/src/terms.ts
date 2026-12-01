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

/** One `find` query: the spellings of `terms` combined, one capture group per spelling. */
export interface TermQuery {
  query: string;
  caseSensitive: boolean;
  /** `groupTerms[i]` is the term of capture group `i + 1`. */
  groupTerms: Term[];
}

export interface TermMatch {
  range: TextRange;
  /** The matched text. */
  text: string;
  term: Term;
}

/** The longest query `doc.find` accepts, in UTF-8 bytes. */
export const MAX_QUERY_BYTES = 1024;
/** The most matches a command works on: `doc.find`'s limit and `ui.review`'s item limit. */
export const MAX_MATCHES = 1000;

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

/** The most operation calls (`find` and writes) one run may make. */
export const MAX_OPERATION_CALLS = 200;

/** The other-case characters of one character, each a single code point (`ß` has none: it uppercases to `SS`). */
function otherCaseVariants(character: string): string[] {
  const variants = new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  return [...variants].filter((variant) => [...variant].length === 1);
}

/**
 * A group that matches every case variant of `replacement` except `replacement` itself, for a spelling that is
 * `replacement` up to case: under the query's case-insensitive flag, an alternation over the positions `i` where the
 * replacement's character has another case. Alternative `i` holds the exact characters before `i` and a character
 * of another case at `i`, both in `(?-i:...)`, then the rest case-insensitively. The first position where a text
 * differs from the replacement picks the alternative, so every variant but the replacement is covered once. Only
 * non-capturing groups are used, so the spelling stays one capture group. Null when the replacement has no cased
 * character. Limit: characters whose Unicode case folding reaches beyond `toLowerCase`/`toUpperCase` (such as the
 * Kelvin sign for `k`) are not matched.
 */
function buildGroupExcludingReplacement(replacement: string): string | null {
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

interface QueryEntry {
  term: Term;
  spelling: string;
  /** The capture group of this spelling. */
  group: string;
  /** UTF-8 bytes of the plain escaped spelling: orders the alternation longest spelling first. */
  spellingBytes: number;
}

/**
 * The entries of one term's spellings in one case class. Text already equal to the replacement is kept out of the
 * query, so every match the query returns is a real change and the 1000 limit counts changes:
 * - match case: a spelling that is the replacement is dropped;
 * - ignore case: a spelling that is the replacement up to case becomes the group of every case variant of the
 *   replacement except the replacement. When that group would not fit the 1 KiB query limit it falls back to the
 *   plain spelling, which also matches the replacement; `collectMatches` then drops those matches.
 */
function buildEntries(term: Term): QueryEntry[] {
  const entries: QueryEntry[] = [];
  const excludingGroups = new Set<string>();
  for (const spelling of term.spellings) {
    const plainGroup = `(${escapeForRustRegex(spelling)})`;
    let group = plainGroup;
    if (term.matchCase) {
      if (spelling === term.replacement) {
        continue;
      }
    } else if (spelling.toLowerCase() === term.replacement.toLowerCase()) {
      const excludingGroup = buildGroupExcludingReplacement(term.replacement);
      if (excludingGroup === null) {
        continue;
      }
      if (utf8Length(excludingGroup) <= MAX_QUERY_BYTES) {
        if (excludingGroups.has(excludingGroup)) {
          continue;
        }
        excludingGroups.add(excludingGroup);
        group = excludingGroup;
      }
    }
    entries.push({ term, spelling, group, spellingBytes: utf8Length(plainGroup) });
  }
  return entries;
}

function describeSpelling(spelling: string): string {
  const characters = [...spelling];
  return characters.length > 60 ? `${characters.slice(0, 60).join('')}...` : spelling;
}

/**
 * Combines the spellings into as few queries as the 1 KiB limit allows. Per case class the
 * spellings are sorted longest first (so the leftmost-first alternation prefers the longer
 * spelling at one position) and joined as `(s1)|(s2)|...`. Text already equal to its replacement
 * is kept out of the queries (see `buildEntries`). Throws when the dictionary needs more `find`
 * calls than a run may make, leaving one for `replaceText`.
 */
export function buildQueries(terms: readonly Term[]): TermQuery[] {
  const queries: TermQuery[] = [];
  for (const caseSensitive of [false, true]) {
    const entries = terms
      .filter((term) => term.matchCase === caseSensitive)
      .flatMap(buildEntries);
    entries.sort((a, b) => b.spellingBytes - a.spellingBytes);
    let current: { groups: string[]; groupTerms: Term[]; bytes: number } = { groups: [], groupTerms: [], bytes: 0 };
    const flush = (): void => {
      if (current.groups.length > 0) {
        queries.push({ query: current.groups.join('|'), caseSensitive, groupTerms: current.groupTerms });
      }
      current = { groups: [], groupTerms: [], bytes: 0 };
    };
    for (const { term, spelling, group, spellingBytes } of entries) {
      const groupBytes = utf8Length(group);
      if (spellingBytes > MAX_QUERY_BYTES) {
        throw new Error(`The spelling "${describeSpelling(spelling)}" in data/terms.md is too long: its search pattern is ${spellingBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
      }
      const separatorBytes = current.groups.length === 0 ? 0 : 1;
      if (current.bytes + separatorBytes + groupBytes > MAX_QUERY_BYTES) {
        flush();
      }
      current.bytes += separatorBytes + groupBytes;
      current.groups.push(group);
      current.groupTerms.push(term);
    }
    flush();
  }
  if (queries.length + 1 > MAX_OPERATION_CALLS) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${MAX_OPERATION_CALLS - 1} (one more operation writes the changes); remove some spellings`);
  }
  return queries;
}

export function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

export interface CollectedMatches {
  matches: TermMatch[];
  /** True when a query returned `doc.find`'s limit of matches (so it may hold more), or more than `MAX_MATCHES` remain after merging: some later changes were not collected. */
  truncated: boolean;
}

/**
 * The changes of all queries in document order, at most `MAX_MATCHES`. A match that overlaps an earlier kept one is
 * dropped (at one start the longer match comes first), because `ui.review` refuses overlaps.
 * `node` limits the search to that node's section.
 */
export function collectMatches(doc: Doc, queries: readonly TermQuery[], node?: NodeHandle): CollectedMatches {
  const found: TermMatch[] = [];
  let truncated = false;
  for (const { query, caseSensitive, groupTerms } of queries) {
    const options = { regex: true, wholeWord: true, caseSensitive, skip: 'code' as const, ...(node === undefined ? {} : { node }) };
    const result = doc.find(query, options);
    truncated = truncated || result.truncated;
    for (const match of result.matches) {
      const groups = match.groups?.byIndex ?? [];
      const groupIndex = groups.findIndex((text, index) => index > 0 && text !== '');
      const term = groupTerms[groupIndex - 1];
      // Safety net: the queries keep text equal to its replacement out, but a match that is one is no change.
      if (groupIndex > 0 && term !== undefined && match.text !== term.replacement) {
        found.push({ range: match.range, text: match.text, term });
      }
    }
  }
  found.sort((a, b) => comparePositions(a.range.start, b.range.start) || comparePositions(b.range.end, a.range.end));
  const kept: TermMatch[] = [];
  for (const match of found) {
    const previous = kept[kept.length - 1];
    if (previous === undefined || comparePositions(match.range.start, previous.range.end) >= 0) {
      kept.push(match);
    }
  }
  return { matches: kept.slice(0, MAX_MATCHES), truncated: truncated || kept.length > MAX_MATCHES };
}
