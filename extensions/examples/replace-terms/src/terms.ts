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

/**
 * Combines the spellings into as few queries as the 1 KiB limit allows. Per case class the
 * spellings are sorted longest first (so the leftmost-first alternation prefers the longer
 * spelling at one position) and joined as `(s1)|(s2)|...`.
 */
export function buildQueries(terms: readonly Term[]): TermQuery[] {
  const queries: TermQuery[] = [];
  for (const caseSensitive of [false, true]) {
    const entries = terms
      .filter((term) => term.matchCase === caseSensitive)
      .flatMap((term) => term.spellings.map((spelling) => ({ term, group: `(${escapeForRustRegex(spelling)})` })));
    entries.sort((a, b) => utf8Length(b.group) - utf8Length(a.group));
    let current: { groups: string[]; groupTerms: Term[]; bytes: number } = { groups: [], groupTerms: [], bytes: 0 };
    const flush = (): void => {
      if (current.groups.length > 0) {
        queries.push({ query: current.groups.join('|'), caseSensitive, groupTerms: current.groupTerms });
      }
      current = { groups: [], groupTerms: [], bytes: 0 };
    };
    for (const { term, group } of entries) {
      const groupBytes = utf8Length(group);
      if (groupBytes > MAX_QUERY_BYTES) {
        throw new Error(`A spelling in data/terms.md is longer than ${MAX_QUERY_BYTES} bytes: ${term.spellings[0]}`);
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
  return queries;
}

function comparePositions(a: TextPosition, b: TextPosition): number {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}

export interface CollectedMatches {
  matches: TermMatch[];
  /** True when some query had more than `MAX_MATCHES` matches, so later matches were not collected. */
  truncated: boolean;
}

/**
 * The matches of all queries in document order, at most `MAX_MATCHES`. A match that overlaps an earlier kept one is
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
      if (groupIndex > 0 && groupTerms[groupIndex - 1] !== undefined) {
        found.push({ range: match.range, text: match.text, term: groupTerms[groupIndex - 1] });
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
