// examples/replace-terms/src/terms.ts
var MAX_QUERY_BYTES = 1024;
var MAX_MATCHES = 1e3;
var MAX_OPERATION_CALLS = 200;
var FIND_NEXT_CALLS_BESIDES_SEARCHES = 1;
var NEW_SEARCH_START_DEADLINE_MS = 3e3;
var FIRST_SEARCH_LIMIT = 48;
var SEARCH_LIMIT_MIN_STEP = 16;
var SEARCH_TARGET_MARGIN = 1.5;
var RESERVED_SEARCH_ROUNDS = 2;
var MISSING_TABLE_MESSAGE = "The dictionary data/terms.md has no table with Find and Replace with columns";
function findColumnKey(row, columnName) {
  return Object.keys(row).find((header) => header.trim().toLowerCase() === columnName.toLowerCase());
}
function loadTerms(extension) {
  let rows;
  try {
    rows = extension.readTable("terms.md");
  } catch (error) {
    if (error.code === "not-found") {
      throw new Error(MISSING_TABLE_MESSAGE);
    }
    throw error;
  }
  if (rows.length > 0 && (findColumnKey(rows[0], "Find") === void 0 || findColumnKey(rows[0], "Replace with") === void 0)) {
    throw new Error(MISSING_TABLE_MESSAGE);
  }
  const [findKey, replacementKey, matchCaseKey, noteKey] = ["Find", "Replace with", "Match case", "Note"].map((columnName) => rows.length === 0 ? void 0 : findColumnKey(rows[0], columnName));
  const readCell = (row, key) => (key === void 0 ? void 0 : row[key]) ?? "";
  const terms = [];
  for (const row of rows) {
    const spellings = readCell(row, findKey).split(";").map((spelling) => spelling.trim()).filter((spelling) => spelling !== "");
    const replacement = readCell(row, replacementKey);
    if (spellings.length === 0 || replacement === "") {
      continue;
    }
    terms.push({
      spellings,
      replacement,
      matchCase: readCell(row, matchCaseKey).trim().toLowerCase() === "yes",
      note: readCell(row, noteKey)
    });
  }
  return terms;
}
function escapeForRustRegex(text) {
  return text.replace(/[\\.+*?()|[\]{}^$#&\-~]/g, "\\$&");
}
function utf8Length(text) {
  if (/^[\x00-\x7f]*$/.test(text)) {
    return text.length;
  }
  let bytes = 0;
  for (const character of text) {
    const codePoint = character.codePointAt(0);
    bytes += codePoint < 128 ? 1 : codePoint < 2048 ? 2 : codePoint < 65536 ? 3 : 4;
  }
  return bytes;
}
function describeSpelling(spelling) {
  const characters = [...spelling];
  return characters.length > 60 ? `${characters.slice(0, 60).join("")}...` : spelling;
}
function buildPlainEntry(term, spelling, isImplicitReplacement) {
  const group = `(${escapeForRustRegex(spelling)})`;
  return { term, spelling, group, plainBytes: utf8Length(group), isImplicitReplacement };
}
function hasNonWordEdge(text) {
  const characters = [...text];
  return !isWordCharacter(characters[0]) || !isWordCharacter(characters[characters.length - 1]);
}
function buildEdgeReplacementEntry(term, isImplicitReplacement) {
  const characters = [...term.replacement];
  const escaped = escapeForRustRegex(term.replacement);
  const group = `(${isWordCharacter(characters[0]) ? "\\b" : ""}${escaped}${isWordCharacter(characters[characters.length - 1]) ? "\\b" : ""})`;
  return { term, spelling: term.replacement, group, plainBytes: utf8Length(`(${escaped})`), isImplicitReplacement };
}
function buildEdgeReplacementEntries(terms, caseSensitive) {
  const entries = [];
  const keysSeen = /* @__PURE__ */ new Set();
  for (const term of terms) {
    const key = caseSensitive ? term.replacement : term.replacement.toLowerCase();
    if (term.matchCase === caseSensitive && hasNonWordEdge(term.replacement) && !keysSeen.has(key)) {
      keysSeen.add(key);
      const entry = buildEdgeReplacementEntry(term, !caseSensitive);
      if (utf8Length(entry.group) <= MAX_QUERY_BYTES) {
        entries.push(entry);
      }
    }
  }
  return entries;
}
function packEntries(entries, caseSensitive, wholeWord) {
  const queries = [];
  const sorted = [...entries].sort((a, b) => b.plainBytes - a.plainBytes);
  let current = [];
  let currentBytes = 0;
  const flush = () => {
    if (current.length > 0) {
      queries.push({ query: current.map(({ group }) => group).join("|"), caseSensitive, wholeWord, entries: current });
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
function buildEntriesOfCaseClass(terms, caseSensitive, shieldReplacements) {
  const spellingEntries = [];
  const implicitReplacementEntries = [];
  const replacementSpellingEntries = [];
  const firstTermByKey = /* @__PURE__ */ new Map();
  const spellingsSeen = /* @__PURE__ */ new Set();
  const firstTermByReplacementKey = /* @__PURE__ */ new Map();
  const isSpellingOfReplacement = (term, spelling) => shieldReplacements && !caseSensitive && !hasNonWordEdge(term.replacement) && isEqualUpToCase(spelling, term.replacement);
  const rowsWithoutImplicitSpelling = /* @__PURE__ */ new Set();
  const addEntry = (term, spelling, isImplicitReplacement) => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if (firstTerm !== void 0 && firstTerm !== term || spellingsSeen.has(spelling)) {
      return;
    }
    firstTermByKey.set(key, term);
    spellingsSeen.add(spelling);
    const entry = buildPlainEntry(term, spelling, isImplicitReplacement);
    if (!caseSensitive && !isImplicitReplacement && isSpellingOfReplacement(term, spelling)) {
      rowsWithoutImplicitSpelling.add(term);
      firstTermByReplacementKey.set(key, term);
      replacementSpellingEntries.push(entry);
    } else {
      spellingEntries.push(entry);
    }
  };
  for (const term of terms) {
    if (term.matchCase === caseSensitive) {
      term.spellings.forEach((spelling) => addEntry(term, spelling, false));
    }
  }
  for (const entry of [...spellingEntries, ...replacementSpellingEntries]) {
    if (entry.plainBytes > MAX_QUERY_BYTES) {
      throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
    }
  }
  if (shieldReplacements) {
    for (const term of terms) {
      if (term.matchCase !== caseSensitive || hasNonWordEdge(term.replacement) || utf8Length(`(${escapeForRustRegex(term.replacement)})`) > MAX_QUERY_BYTES) {
        continue;
      }
      if (caseSensitive) {
        addEntry(term, term.replacement, false);
      } else if (!rowsWithoutImplicitSpelling.has(term)) {
        const key = term.replacement.toLowerCase();
        if (!firstTermByReplacementKey.has(key)) {
          firstTermByReplacementKey.set(key, term);
          implicitReplacementEntries.push(buildPlainEntry(term, term.replacement, true));
        }
      }
    }
  }
  return { spellingEntries, implicitReplacementEntries, replacementSpellingEntries };
}
function buildQueries(terms, callsBesidesSearches, shieldReplacements) {
  const ignoreCase = buildEntriesOfCaseClass(terms, false, shieldReplacements);
  const matchCase = buildEntriesOfCaseClass(terms, true, shieldReplacements);
  const ignoreCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, false) : [];
  const matchCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, true) : [];
  const queries = [
    ...packEntries(ignoreCase.spellingEntries, false, true),
    ...packEntries(ignoreCase.implicitReplacementEntries, false, true),
    ...packEntries(ignoreCase.replacementSpellingEntries, false, true),
    ...packEntries(ignoreCaseEdgeEntries, false, false),
    ...packEntries(matchCase.spellingEntries, true, true),
    ...packEntries(matchCaseEdgeEntries, true, false)
  ];
  const maxSearches = MAX_OPERATION_CALLS - callsBesidesSearches;
  if (queries.length > maxSearches) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${maxSearches} (${callsBesidesSearches === 1 ? "one more operation is" : `${callsBesidesSearches} more operations are`} needed to show and apply the changes); remove some spellings`);
  }
  return queries;
}
function buildFindNextQueries(terms) {
  return buildQueries(terms, FIND_NEXT_CALLS_BESIDES_SEARCHES, false);
}
var otherCaseVariantsByCharacter = /* @__PURE__ */ new Map();
function otherCaseVariants(character) {
  const known = otherCaseVariantsByCharacter.get(character);
  if (known !== void 0) {
    return known;
  }
  const variants = /* @__PURE__ */ new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  const foldsToCharacter = new RegExp(`^${character.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`, "iu");
  const genuine = [...variants].filter((variant) => [...variant].length === 1 && foldsToCharacter.test(variant));
  otherCaseVariantsByCharacter.set(character, genuine);
  return genuine;
}
function isEqualUpToCase(spelling, replacement) {
  if (spelling.length !== replacement.length) {
    return false;
  }
  const spellingCharacters = [...spelling];
  const replacementCharacters = [...replacement];
  return spellingCharacters.length === replacementCharacters.length && replacementCharacters.every((character, index) => spellingCharacters[index] === character || otherCaseVariants(character).includes(spellingCharacters[index]));
}
function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}
function describeSearchLimit(reason) {
  return reason === "time" ? "the time a command may take" : "the number of operation calls a command may make";
}
function toLowerCaseSameLength(text) {
  const lowered = text.toLowerCase();
  if (lowered.length === text.length) {
    return lowered;
  }
  return [...text].map((character) => {
    const loweredCharacter = character.toLowerCase();
    return loweredCharacter.length === character.length ? loweredCharacter : character;
  }).join("");
}
function hasSpellingInside(term, match) {
  if (match.range.start.line !== match.range.end.line) {
    return true;
  }
  const lineText = match.before + match.text + match.after;
  const foldedLineText = toLowerCaseSameLength(lineText);
  const matchStart = match.before.length;
  const matchEnd = matchStart + match.text.length;
  const isBoundaryAt = (index) => isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(lineText, index));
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
function runQuery(doc, query, node, limit = MAX_MATCHES) {
  const options = { regex: true, wholeWord: query.wholeWord, caseSensitive: query.caseSensitive, skip: "code", limit, ...node === void 0 ? {} : { node } };
  const result = doc.find(query.query, options);
  const matches = [];
  for (const match of result.matches) {
    const groups = match.groups?.byIndex ?? [];
    let groupIndex = 0;
    for (let index = 1; index < groups.length && groupIndex === 0; index++) {
      groupIndex = groups[index] !== "" ? index : 0;
    }
    const entry = query.entries[groupIndex - 1];
    if (groupIndex > 0 && entry !== void 0) {
      const isCorrectUpToCase = entry.isImplicitReplacement && match.text !== entry.term.replacement && !hasSpellingInside(entry.term, match);
      matches.push({ range: match.range, text: match.text, term: entry.term, before: match.before, after: match.after, isCorrectUpToCase });
    }
  }
  return { query, matches, truncated: result.truncated, limit };
}
function resolveOverlaps(found) {
  const sorted = [...found].sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column || b.range.end.line - a.range.end.line || b.range.end.column - a.range.end.column || (a.isCorrectUpToCase ? 1 : 0) - (b.isCorrectUpToCase ? 1 : 0));
  const kept = [];
  for (const match of sorted) {
    const previous = kept[kept.length - 1];
    if (previous === void 0 || comparePositions(match.range.start, previous.range.end) >= 0) {
      kept.push(match);
    }
  }
  return kept;
}
function isWordCharacter(character) {
  if (character === void 0) {
    return false;
  }
  const code = character.charCodeAt(0);
  if (code < 128) {
    return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
  }
  return /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}\p{Join_Control}]/u.test(character);
}
function characterBefore(text, index) {
  if (index <= 0) {
    return void 0;
  }
  const low = text.charCodeAt(index - 1);
  return index >= 2 && low >= 56320 && low <= 57343 ? text.slice(index - 2, index) : text[index - 1];
}
function characterAt(text, index) {
  return index < text.length ? String.fromCodePoint(text.codePointAt(index)) : void 0;
}
function listTruncatedRunsEarliestFirst(runs) {
  return runs.filter((run) => run.truncated && run.matches.length > 0).sort((a, b) => comparePositions(a.matches[a.matches.length - 1].range.start, b.matches[b.matches.length - 1].range.start));
}
function findTruncationCutoff(runs) {
  return findEarliestLastMatchStart(runs.filter((run) => run.truncated));
}
function findEarliestLastMatchStart(runs) {
  let earliest = null;
  for (const { matches } of runs) {
    const last = matches[matches.length - 1];
    if (last !== void 0 && (earliest === null || comparePositions(last.range.start, earliest) < 0)) {
      earliest = last.range.start;
    }
  }
  return earliest;
}
function listValidPrefix(found, runs, dropped) {
  const cutoff = findTruncationCutoff(runs);
  const resolved = resolveOverlaps(cutoff === null ? found : found.filter((match) => match.range.start.line < cutoff.line || match.range.start.line === cutoff.line && match.range.start.column <= cutoff.column));
  return { matches: dropped === void 0 ? resolved : resolved.filter((match) => !dropped(match)), isCut: cutoff !== null };
}
function toCollectedMatches({ matches, isCut }, searchStopReason) {
  return {
    matches: matches.slice(0, MAX_MATCHES).map(({ range, text, term }) => ({ range, text, term })),
    moreMayRemain: isCut || matches.length > MAX_MATCHES,
    searchStopReason
  };
}
function chooseFirstSearchLimit(queryCount, callsBesidesSearches) {
  const spareCalls = MAX_OPERATION_CALLS - callsBesidesSearches - queryCount;
  return spareCalls >= RESERVED_SEARCH_ROUNDS * queryCount ? FIRST_SEARCH_LIMIT : MAX_MATCHES;
}
function isPastDeadline(startedAtMs) {
  return Date.now() - startedAtMs >= NEW_SEARCH_START_DEADLINE_MS;
}
function findSearchStopReason(startedAtMs, callsMade, callsBesidesSearches) {
  if (isPastDeadline(startedAtMs)) {
    return "time";
  }
  return callsMade + 1 + callsBesidesSearches > MAX_OPERATION_CALLS ? "calls" : null;
}
function chooseNextLimit(run, targetLine) {
  const lastLine = run.matches[run.matches.length - 1].range.start.line;
  const estimated = Math.ceil(run.matches.length * (targetLine + 1) / (lastLine + 1));
  return Math.min(MAX_MATCHES, Math.max(estimated, run.limit + SEARCH_LIMIT_MIN_STEP));
}
function searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches, listValid, shortfallOf }) {
  const firstLimit = chooseFirstSearchLimit(queries.length, callsBesidesSearches);
  const runs = [];
  for (const query of queries) {
    if (isPastDeadline(startedAtMs)) {
      return { runs, valid: { matches: [], isCut: true }, enough: false, stopReason: "time", callsMade: runs.length };
    }
    runs.push(runQuery(doc, query, node, firstLimit));
  }
  let callsMade = queries.length;
  for (; ; ) {
    const valid = listValid(runs);
    const shortfall = shortfallOf(valid.matches);
    if (shortfall <= 1) {
      return { runs, valid, enough: true, stopReason: null, callsMade };
    }
    const cutoff = findTruncationCutoff(runs);
    const truncated = listTruncatedRunsEarliestFirst(runs);
    const reachable = findEarliestLastMatchStart(truncated.filter((run) => run.limit >= MAX_MATCHES));
    const targetLine = cutoff === null ? 0 : Math.min(reachable?.line ?? Infinity, Math.max(cutoff.line + 1, Math.ceil((cutoff.line + 1) * shortfall * SEARCH_TARGET_MARGIN)));
    const growable = truncated.filter((run) => {
      const lastStart = run.matches[run.matches.length - 1].range.start;
      return run.limit < MAX_MATCHES && (reachable === null || comparePositions(lastStart, reachable) < 0) && (lastStart.line < targetLine || reachable !== null && lastStart.line === reachable.line && targetLine >= reachable.line);
    });
    if (growable.length === 0) {
      return { runs, valid, enough: false, stopReason: null, callsMade };
    }
    for (const run of growable) {
      const stopReason = findSearchStopReason(startedAtMs, callsMade, callsBesidesSearches);
      if (stopReason !== null) {
        return { runs, valid: listValid(runs), enough: false, stopReason, callsMade };
      }
      const isOnReachableLine = reachable !== null && run.matches[run.matches.length - 1].range.start.line === reachable.line;
      runs[runs.indexOf(run)] = runQuery(doc, run.query, node, isOnReachableLine ? MAX_MATCHES : chooseNextLimit(run, targetLine));
      callsMade += 1;
    }
  }
}
function findTermMatches(doc, queries, selectionEnd, { node, startedAtMs = Date.now() } = {}) {
  const listValid = (runs) => listValidPrefix(runs.flatMap((run) => run.matches), runs);
  const shortfallOf = (valid2) => {
    const seen = valid2.slice(0, MAX_MATCHES);
    const last = seen[seen.length - 1];
    if (valid2.length >= MAX_MATCHES || last !== void 0 && comparePositions(last.range.start, selectionEnd) >= 0) {
      return 1;
    }
    const countShortfall = MAX_MATCHES / Math.max(1, seen.length);
    if (last === void 0) {
      return countShortfall;
    }
    return Math.max(1 + 1 / seen.length, Math.min(countShortfall, (selectionEnd.line + 1) / (last.range.start.line + 1)));
  };
  const { valid, stopReason } = searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches: FIND_NEXT_CALLS_BESIDES_SEARCHES, listValid, shortfallOf });
  return toCollectedMatches(valid, stopReason);
}

// examples/replace-terms/src/find-next.ts
async function find_next_default(context) {
  const startedAtMs = Date.now();
  const queries = buildFindNextQueries(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const { matches, moreMayRemain, searchStopReason } = findTermMatches(context.doc, queries, selectionEnd, { startedAtMs });
  const matchAtOrAfterSelection = matches.find(({ range }) => comparePositions(range.start, selectionEnd) >= 0);
  if (matchAtOrAfterSelection === void 0 && searchStopReason !== null) {
    context.ui.toast(`The search stopped early to stay within ${describeSearchLimit(searchStopReason)}, before finding a term after the selection`);
    return;
  }
  if (matchAtOrAfterSelection === void 0 && moreMayRemain && matches.length < MAX_MATCHES) {
    context.ui.toast(`Found no term after the selection among the ${matches.length} terms the search could read before a query reached its limit of ${MAX_MATCHES} matches`);
    return;
  }
  if (matches.length === 0) {
    context.ui.toast("No terms found");
    return;
  }
  context.ui.select((matchAtOrAfterSelection ?? matches[0]).range);
}
export {
  find_next_default as default
};
