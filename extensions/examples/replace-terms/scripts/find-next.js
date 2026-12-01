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
function buildPlainEntry(term, spelling) {
  const group = `(${escapeForRustRegex(spelling)})`;
  return { term, spelling, group, plainBytes: utf8Length(group) };
}
function packEntries(entries, caseSensitive) {
  const queries = [];
  const sorted = [...entries].sort((a, b) => b.plainBytes - a.plainBytes);
  let current = [];
  let currentBytes = 0;
  const flush = () => {
    if (current.length > 0) {
      queries.push({ query: current.map(({ group }) => group).join("|"), caseSensitive, entries: current });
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
function buildEntriesOfCaseClass(terms, caseSensitive, shieldReplacements, termsWithoutReplacementEntry) {
  const entries = [];
  const firstTermByKey = /* @__PURE__ */ new Map();
  const spellingsSeen = /* @__PURE__ */ new Set();
  const addEntry = (term, spelling) => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if (firstTerm !== void 0 && firstTerm !== term || spellingsSeen.has(spelling)) {
      return;
    }
    firstTermByKey.set(key, term);
    spellingsSeen.add(spelling);
    entries.push(buildPlainEntry(term, spelling));
  };
  for (const term of terms) {
    if (term.matchCase === caseSensitive) {
      term.spellings.forEach((spelling) => addEntry(term, spelling));
    }
  }
  for (const entry of entries) {
    if (entry.plainBytes > MAX_QUERY_BYTES) {
      throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
    }
  }
  if (caseSensitive && shieldReplacements) {
    for (const term of terms) {
      if (!termsWithoutReplacementEntry.has(term) && utf8Length(`(${escapeForRustRegex(term.replacement)})`) <= MAX_QUERY_BYTES) {
        addEntry(term, term.replacement);
      }
    }
  }
  return entries;
}
function findTermsMatchingOwnReplacement(ignoreCaseEntries, matchCaseEntries) {
  const startsInsideAndEndsBeyond = createStartsInsideAndEndsBeyondCheck([
    ...ignoreCaseEntries.map(({ spelling }) => ({ spelling, caseSensitive: false })),
    ...matchCaseEntries.map(({ spelling }) => ({ spelling, caseSensitive: true }))
  ]);
  return new Set(ignoreCaseEntries.filter(({ spelling, term }) => isEqualUpToCase(spelling, term.replacement) && !startsInsideAndEndsBeyond(term.replacement)).map(({ term }) => term));
}
function buildQueries(terms, callsBesidesSearches, shieldReplacements) {
  const noTerms = /* @__PURE__ */ new Set();
  const ignoreCaseEntries = buildEntriesOfCaseClass(terms, false, shieldReplacements, noTerms);
  let matchCaseEntries = buildEntriesOfCaseClass(terms, true, shieldReplacements, noTerms);
  if (shieldReplacements) {
    const termsMatchingOwnReplacement = findTermsMatchingOwnReplacement(ignoreCaseEntries, matchCaseEntries);
    if (termsMatchingOwnReplacement.size > 0) {
      matchCaseEntries = buildEntriesOfCaseClass(terms, true, shieldReplacements, termsMatchingOwnReplacement);
    }
  }
  const queries = [...packEntries(ignoreCaseEntries, false), ...packEntries(matchCaseEntries, true)];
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
function createStartsInsideAndEndsBeyondCheck(searchedSpellings) {
  const spellingsByFirstUnit = /* @__PURE__ */ new Map();
  for (const { spelling, caseSensitive } of searchedSpellings) {
    const folded = caseSensitive ? spelling : spelling.toLowerCase();
    const key = `${caseSensitive ? "s" : "i"}${folded.charAt(0)}`;
    const sameKey = spellingsByFirstUnit.get(key);
    if (sameKey === void 0) {
      spellingsByFirstUnit.set(key, [{ length: spelling.length, folded }]);
    } else {
      sameKey.push({ length: spelling.length, folded });
    }
  }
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
      if (offset > 0 && isWord !== previousIsWord && !found) {
        const tail = text.slice(offset);
        const foldedTail = tail.toLowerCase();
        found = startsWithTail(`s${tail.charAt(0)}`, tail, tail.length) || startsWithTail(`i${foldedTail.charAt(0)}`, foldedTail, tail.length);
      }
      previousIsWord = isWord;
      offset += character.length;
    }
    resultsByText.set(text, found);
    return found;
  };
}
function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}
function runQuery(doc, query, node, limit = MAX_MATCHES) {
  const options = { regex: true, wholeWord: true, caseSensitive: query.caseSensitive, skip: "code", limit, ...node === void 0 ? {} : { node } };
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
      matches.push({ range: match.range, text: match.text, term: entry.term, before: match.before, after: match.after });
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
  return /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}]/u.test(character);
}
function findTruncationCutoff(runs) {
  let cutoff = null;
  for (const { matches, truncated } of runs) {
    const last = matches[matches.length - 1];
    if (truncated && last !== void 0 && (cutoff === null || comparePositions(last.range.start, cutoff) < 0)) {
      cutoff = last.range.start;
    }
  }
  return cutoff;
}
function listValidPrefix(found, runs, dropped) {
  const cutoff = findTruncationCutoff(runs);
  const resolved = resolveOverlaps(cutoff === null ? found : found.filter((match) => match.range.start.line < cutoff.line || match.range.start.line === cutoff.line && match.range.start.column <= cutoff.column));
  return { matches: dropped === void 0 ? resolved : resolved.filter((match) => !dropped(match)), isCut: cutoff !== null };
}
function listValidMatches(found, runs) {
  return listValidPrefix(found, runs);
}
function toCollectedMatches({ matches, isCut }, searchStoppedEarly) {
  return {
    matches: matches.slice(0, MAX_MATCHES).map(({ range, text, term }) => ({ range, text, term })),
    moreMayRemain: isCut || matches.length > MAX_MATCHES,
    searchStoppedEarly
  };
}
function chooseFirstSearchLimit(queryCount, callsBesidesSearches) {
  const spareCalls = MAX_OPERATION_CALLS - callsBesidesSearches - queryCount;
  return spareCalls >= RESERVED_SEARCH_ROUNDS * queryCount ? FIRST_SEARCH_LIMIT : MAX_MATCHES;
}
function growLimit(run, targetLine) {
  const lastLine = run.matches[run.matches.length - 1].range.start.line;
  const estimated = Math.ceil(run.matches.length * (targetLine + 1) / (lastLine + 1));
  return Math.min(MAX_MATCHES, Math.max(estimated, run.limit + SEARCH_LIMIT_MIN_STEP));
}
function searchAdaptively(doc, queries, node, startedAtMs, callsBesidesSearches, listValid, shortfallOf) {
  const firstLimit = chooseFirstSearchLimit(queries.length, callsBesidesSearches);
  const runs = queries.map((query) => runQuery(doc, query, node, firstLimit));
  let callsMade = queries.length;
  for (; ; ) {
    const valid = listValid(runs);
    const shortfall = shortfallOf(valid.matches);
    if (shortfall <= 1) {
      return { runs, valid, enough: true, stoppedEarly: false, callsMade };
    }
    const cutoff = findTruncationCutoff(runs);
    const truncated = runs.filter((run) => run.truncated && run.matches.length > 0);
    const reachableLine = Math.min(...truncated.filter((run) => run.limit >= MAX_MATCHES).map((run) => run.matches[run.matches.length - 1].range.start.line));
    const targetLine = cutoff === null ? 0 : Math.min(reachableLine, Math.max(cutoff.line + 1, Math.ceil((cutoff.line + 1) * shortfall * SEARCH_TARGET_MARGIN)));
    const growable = truncated.filter((run) => run.limit < MAX_MATCHES && run.matches[run.matches.length - 1].range.start.line < targetLine).sort((a, b) => comparePositions(a.matches[a.matches.length - 1].range.start, b.matches[b.matches.length - 1].range.start));
    if (growable.length === 0) {
      return { runs, valid, enough: false, stoppedEarly: false, callsMade };
    }
    for (const run of growable) {
      if (Date.now() - startedAtMs >= NEW_SEARCH_START_DEADLINE_MS || callsMade + 1 + callsBesidesSearches > MAX_OPERATION_CALLS) {
        return { runs, valid: listValid(runs), enough: false, stoppedEarly: true, callsMade };
      }
      runs[runs.indexOf(run)] = runQuery(doc, run.query, node, growLimit(run, targetLine));
      callsMade += 1;
    }
  }
}
function findTermMatches(doc, queries, selectionEnd, node) {
  const listValid = (runs) => listValidMatches(runs.flatMap((run) => run.matches), runs);
  const shortfallOf = (valid2) => {
    const seen = valid2.slice(0, MAX_MATCHES);
    const last = seen[seen.length - 1];
    if (valid2.length >= MAX_MATCHES || last !== void 0 && comparePositions(last.range.start, selectionEnd) >= 0) {
      return 1;
    }
    const countShortfall = MAX_MATCHES / Math.max(1, seen.length);
    return last === void 0 ? countShortfall : Math.min(countShortfall, (selectionEnd.line + 1) / (last.range.start.line + 1));
  };
  const { valid, stoppedEarly } = searchAdaptively(doc, queries, node, Date.now(), FIND_NEXT_CALLS_BESIDES_SEARCHES, listValid, shortfallOf);
  return toCollectedMatches(valid, stoppedEarly);
}

// examples/replace-terms/src/find-next.ts
async function find_next_default(context) {
  const queries = buildFindNextQueries(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end ?? { line: 0, column: 0 };
  const { matches } = findTermMatches(context.doc, queries, selectionEnd);
  if (matches.length === 0) {
    context.ui.toast("No terms found");
    return;
  }
  const nextMatch = matches.find(({ range }) => comparePositions(range.start, selectionEnd) >= 0) ?? matches[0];
  context.ui.select(nextMatch.range);
}
export {
  find_next_default as default
};
