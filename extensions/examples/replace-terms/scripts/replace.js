// examples/replace-terms/src/terms.ts
var MAX_QUERY_BYTES = 1024;
var MAX_MATCHES = 1e3;
var MAX_OPERATION_CALLS = 200;
var REPLACE_CALLS_BESIDES_SEARCHES = 2;
var MATCH_CONTEXT_UNITS = 40;
var NEW_SEARCH_START_DEADLINE_MS = 3e3;
var FIRST_SEARCH_LIMIT = 48;
var SEARCH_LIMIT_MIN_STEP = 16;
var SEARCH_TARGET_MARGIN = 1.5;
var RESERVED_SEARCH_ROUNDS = 2;
var MISSING_TABLE_MESSAGE = "The dictionary data/terms.md has no table with Find and Replace with columns";
function findCell(row, columnName) {
  const key = Object.keys(row).find((header) => header.trim().toLowerCase() === columnName.toLowerCase());
  return key === void 0 ? void 0 : row[key];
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
  if (rows.length > 0 && (findCell(rows[0], "Find") === void 0 || findCell(rows[0], "Replace with") === void 0)) {
    throw new Error(MISSING_TABLE_MESSAGE);
  }
  const terms = [];
  for (const row of rows) {
    const spellings = (findCell(row, "Find") ?? "").split(";").map((spelling) => spelling.trim()).filter((spelling) => spelling !== "");
    const replacement = findCell(row, "Replace with") ?? "";
    if (spellings.length === 0 || replacement === "") {
      continue;
    }
    terms.push({
      spellings,
      replacement,
      matchCase: (findCell(row, "Match case") ?? "").trim().toLowerCase() === "yes",
      note: findCell(row, "Note") ?? ""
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
function buildEdgeReplacementEntries(terms, caseSensitive, withExactEntryInMatchCase = /* @__PURE__ */ new Set()) {
  const entries = [];
  const keysSeen = /* @__PURE__ */ new Set();
  for (const term of terms) {
    const key = caseSensitive ? term.replacement : term.replacement.toLowerCase();
    const isEntered = term.matchCase === caseSensitive || caseSensitive && withExactEntryInMatchCase.has(term);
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
var NO_REPLACEMENT_ENTRY_RULES = { withoutImplicitSpelling: /* @__PURE__ */ new Set(), withExactEntryInMatchCase: /* @__PURE__ */ new Set() };
function buildEntriesOfCaseClass(terms, caseSensitive, shieldReplacements, rules) {
  const entries = [];
  const firstTermByKey = /* @__PURE__ */ new Map();
  const spellingsSeen = /* @__PURE__ */ new Set();
  const addEntry = (term, spelling, isImplicitReplacement) => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if (firstTerm !== void 0 && firstTerm !== term || spellingsSeen.has(spelling)) {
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
function toSearchedSpellings(entries, caseSensitive, wholeWord) {
  return entries.map(({ spelling }) => ({ spelling, caseSensitive, wholeWord }));
}
function buildQueries(terms, callsBesidesSearches, shieldReplacements) {
  const withoutImplicitSpelling = shieldReplacements ? new Set(terms.filter((term) => !term.matchCase && !hasNonWordEdge(term.replacement) && term.spellings.some((spelling) => isEqualUpToCase(spelling, term.replacement)))) : /* @__PURE__ */ new Set();
  const ignoreCaseEntries = buildEntriesOfCaseClass(terms, false, shieldReplacements, { ...NO_REPLACEMENT_ENTRY_RULES, withoutImplicitSpelling });
  let matchCaseEntries = buildEntriesOfCaseClass(terms, true, shieldReplacements, NO_REPLACEMENT_ENTRY_RULES);
  const ignoreCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, false) : [];
  let matchCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, true) : [];
  if (shieldReplacements) {
    const searchedSpellings = [
      ...toSearchedSpellings(ignoreCaseEntries, false, true),
      ...toSearchedSpellings(matchCaseEntries, true, true),
      ...toSearchedSpellings(ignoreCaseEdgeEntries, false, false),
      ...toSearchedSpellings(matchCaseEdgeEntries, true, false)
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
    ...packEntries(matchCaseEdgeEntries, true, false)
  ];
  const maxSearches = MAX_OPERATION_CALLS - callsBesidesSearches;
  if (queries.length > maxSearches) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${maxSearches} (${callsBesidesSearches === 1 ? "one more operation is" : `${callsBesidesSearches} more operations are`} needed to show and apply the changes); remove some spellings`);
  }
  return queries;
}
function buildReplaceQueries(terms) {
  return buildQueries(terms, REPLACE_CALLS_BESIDES_SEARCHES, true);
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
function buildGroupExcludingReplacement(replacement, isEdgeQuery = false) {
  const characters = [...replacement];
  const escapedCharacters = characters.map(escapeForRustRegex);
  const alternatives = [];
  let exactPrefix = "";
  characters.forEach((character, index) => {
    const variants = otherCaseVariants(character);
    if (variants.length > 0) {
      const differing = variants.length === 1 ? escapeForRustRegex(variants[0]) : `[${variants.map(escapeForRustRegex).join("")}]`;
      alternatives.push(`(?-i:${exactPrefix}${differing})${escapedCharacters.slice(index + 1).join("")}`);
    }
    exactPrefix += escapedCharacters[index];
  });
  if (alternatives.length === 0) {
    return null;
  }
  if (!isEdgeQuery) {
    return `(${alternatives.join("|")})`;
  }
  return `(${isWordCharacter(characters[0]) ? "\\b" : ""}(?:${alternatives.join("|")})${isWordCharacter(characters[characters.length - 1]) ? "\\b" : ""})`;
}
function indexSpellingsByFirstUnit(searchedSpellings) {
  const spellingsByFirstUnit = /* @__PURE__ */ new Map();
  for (const { spelling, caseSensitive, wholeWord } of searchedSpellings) {
    const folded = caseSensitive ? spelling : spelling.toLowerCase();
    const key = `${wholeWord ? "" : "e"}${caseSensitive ? "s" : "i"}${folded.charAt(0)}`;
    const sameKey = spellingsByFirstUnit.get(key);
    if (sameKey === void 0) {
      spellingsByFirstUnit.set(key, [{ length: spelling.length, folded }]);
    } else {
      sameKey.push({ length: spelling.length, folded });
    }
  }
  return spellingsByFirstUnit;
}
function createStartsInsideAndEndsBeyondCheck(searchedSpellings) {
  const spellingsByFirstUnit = indexSpellingsByFirstUnit(searchedSpellings);
  const startsWithTail = (key, prefix, tailLength) => (spellingsByFirstUnit.get(key) ?? []).some(({ length, folded }) => length > tailLength && folded.startsWith(prefix));
  const resultsByText = /* @__PURE__ */ new Map();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== void 0) {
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
function createContainsSpellingCheck(searchedSpellings) {
  const spellingsByFirstUnit = indexSpellingsByFirstUnit(searchedSpellings);
  const isBoundaryAt = (text, index) => index === 0 || index === text.length || isWordCharacter(characterBefore(text, index)) !== isWordCharacter(characterAt(text, index));
  const containsIn = (text, offset, tail, foldedTail, { isWholeWord, isCaseSensitive }) => {
    const key = `${isWholeWord ? "" : "e"}${isCaseSensitive ? "s" : "i"}${(isCaseSensitive ? tail : foldedTail).charAt(0)}`;
    return (spellingsByFirstUnit.get(key) ?? []).some(({ length, folded }) => length <= tail.length && !(offset === 0 && length === text.length) && (isCaseSensitive ? tail : foldedTail).startsWith(folded) && (!isWholeWord || isBoundaryAt(text, offset + length)));
  };
  const resultsByText = /* @__PURE__ */ new Map();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== void 0) {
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
function buildSecondPassGroup(truncatedQuery, startsInsideAndEndsBeyond) {
  const { caseSensitive, entries } = truncatedQuery;
  const excludedTexts = /* @__PURE__ */ new Map();
  const rebuilt = [];
  const excludingGroups = /* @__PURE__ */ new Set();
  for (const entry of entries) {
    const { term, spelling } = entry;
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
  const sorted = [...found].sort((a, b) => a.range.start.line - b.range.start.line || a.range.start.column - b.range.start.column || b.range.end.line - a.range.end.line || b.range.end.column - a.range.end.column);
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
function findShieldingMatches(matches, excludedTexts) {
  const shieldsBySourceRun = /* @__PURE__ */ new Map();
  if (excludedTexts.size === 0) {
    return shieldsBySourceRun;
  }
  const textsByFirstUnit = /* @__PURE__ */ new Map();
  let longestTextLength = 0;
  for (const [text, excluded] of excludedTexts) {
    const firstUnit = text.charCodeAt(0);
    textsByFirstUnit.set(firstUnit, [...textsByFirstUnit.get(firstUnit) ?? [], { text, excluded }]);
    longestTextLength = Math.max(longestTextLength, text.length);
  }
  const shieldKeys = /* @__PURE__ */ new Set();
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
        const startIsBoundary = !excluded.wholeWord && !isWordCharacter(characterAt(text, 0)) || index === 0 && !lineStartKnown || isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(text, 0));
        const endIsBoundary = !excluded.wholeWord && !isWordCharacter(characterBefore(text, text.length)) || end === lineText.length && !lineEndKnown || isWordCharacter(characterAt(lineText, end)) !== isWordCharacter(characterBefore(text, text.length));
        const column = match.range.start.column - matchStart + index;
        const line = match.range.start.line;
        const shieldKey = `${line}:${column}:${text}`;
        if (startIsBoundary && endIsBoundary && !shieldKeys.has(shieldKey)) {
          shieldKeys.add(shieldKey);
          const range = { version: match.range.version, start: { line, column }, end: { line, column: column + text.length } };
          const shields = shieldsBySourceRun.get(excluded.sourceRun) ?? [];
          shields.push({ range, text, term: excluded.term, before: "", after: "", isCorrectUpToCase: false });
          shieldsBySourceRun.set(excluded.sourceRun, shields);
        }
      }
    }
  }
  return shieldsBySourceRun;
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
function listValidChanges(found, runs) {
  return listValidPrefix(found, runs, (match) => match.text === match.term.replacement || match.isCorrectUpToCase);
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
function searchAgainWithoutCorrectText({ doc, node, startedAtMs, firstRuns, queries, callsMade: callsMadeByFirstSearch, stopReason: firstSearchStopReason }) {
  const searchedSpellings = queries.flatMap(({ caseSensitive, wholeWord, entries }) => entries.map(({ spelling }) => ({ spelling, caseSensitive, wholeWord })));
  const startsInsideAndEndsBeyond = createStartsInsideAndEndsBeyondCheck(searchedSpellings);
  const secondRunsByFirstRun = /* @__PURE__ */ new Map();
  const excludedTexts = /* @__PURE__ */ new Map();
  let stopReason = firstSearchStopReason;
  let callsMade = callsMadeByFirstSearch;
  for (const firstRun of listTruncatedRunsEarliestFirst(firstRuns)) {
    if (isPastDeadline(startedAtMs)) {
      stopReason = stopReason ?? "time";
      break;
    }
    const group = buildSecondPassGroup(firstRun.query, startsInsideAndEndsBeyond);
    if (callsMade + group.queries.length + REPLACE_CALLS_BESIDES_SEARCHES > MAX_OPERATION_CALLS) {
      stopReason = stopReason ?? "calls";
      continue;
    }
    const secondRuns = [];
    for (const query of group.queries) {
      if (isPastDeadline(startedAtMs)) {
        stopReason = stopReason ?? "time";
        break;
      }
      secondRuns.push(runQuery(doc, query, node));
      callsMade += 1;
    }
    if (secondRuns.length === group.queries.length) {
      secondRunsByFirstRun.set(firstRun, secondRuns);
      group.excludedTexts.forEach((term, text) => {
        const known = excludedTexts.get(text);
        const wholeWord = firstRun.query.wholeWord && (known === void 0 || known.wholeWord);
        const isEarlier = known === void 0 || firstRuns.indexOf(firstRun) < firstRuns.indexOf(known.sourceRun);
        excludedTexts.set(text, isEarlier ? { term, sourceRun: firstRun, wholeWord } : { ...known, wholeWord });
      });
    }
  }
  return { secondRunsByFirstRun, excludedTexts, stopReason };
}
function collectChanges(doc, queries, { node, startedAtMs = Date.now() } = {}) {
  const listValid = (runs) => listValidChanges(runs.flatMap((run) => run.matches), runs);
  const shortfallOf = (valid) => valid.length > MAX_MATCHES ? 1 : (MAX_MATCHES + 1) / Math.max(1, valid.length);
  const firstSearch = searchAdaptively({ doc, queries, node, startedAtMs, callsBesidesSearches: REPLACE_CALLS_BESIDES_SEARCHES, listValid, shortfallOf });
  if (firstSearch.enough || firstSearch.stopReason === "time") {
    return toCollectedMatches(firstSearch.valid, firstSearch.stopReason);
  }
  const firstRuns = firstSearch.runs;
  const secondPass = searchAgainWithoutCorrectText({ doc, node, startedAtMs, firstRuns, queries, callsMade: firstSearch.callsMade, stopReason: firstSearch.stopReason });
  const searchedRuns = firstRuns.flatMap((run) => secondPass.secondRunsByFirstRun.get(run) ?? [run]);
  const shieldsBySourceRun = findShieldingMatches(searchedRuns.flatMap((run) => run.matches), secondPass.excludedTexts);
  const found = firstRuns.flatMap((run) => {
    const secondRuns = secondPass.secondRunsByFirstRun.get(run);
    return secondRuns === void 0 ? run.matches : [...secondRuns.flatMap((secondRun) => secondRun.matches), ...shieldsBySourceRun.get(run) ?? []];
  });
  return toCollectedMatches(listValidChanges(found, searchedRuns), secondPass.stopReason);
}

// examples/replace-terms/src/replace.ts
async function replace_default(context) {
  const startedAtMs = Date.now();
  const queries = buildReplaceQueries(loadTerms(context.extension));
  const collected = collectChanges(context.doc, queries, { node: context.target ?? void 0, startedAtMs });
  const { searchStopReason } = collected;
  if (collected.matches.length === 0) {
    context.ui.toast(
      searchStopReason !== null ? `The search stopped early to stay within ${describeSearchLimit(searchStopReason)}, before finding a change; run Replace terms on a smaller section` : collected.moreMayRemain ? `The first ${MAX_MATCHES} matches need no change; run Replace terms on a smaller section to reach the rest` : "No terms to replace"
    );
    return;
  }
  const items = collected.matches.map(({ range, term }) => ({
    range,
    replacement: term.replacement,
    label: term.replacement,
    ...term.note === "" ? {} : { detail: term.note }
  }));
  const accepted = context.ui.review(items, {
    title: "Replace terms",
    applyLabel: "Replace",
    ...searchStopReason !== null ? { note: `Showing the first ${items.length}; the search stopped early to stay within ${describeSearchLimit(searchStopReason)}. Run again for the rest` } : collected.moreMayRemain ? { note: `Showing the first ${items.length}; run again for the rest` } : {}
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
export {
  replace_default as default
};
