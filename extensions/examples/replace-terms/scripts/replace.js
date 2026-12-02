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
var MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK = 15e4;
var SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY = 16;
var MIN_SPELLING_OVERLAP_CHECK_WORK = 2e4;
var ENTRY_SCAN_WORK = 2;
var CHARACTERS_SCANNED_PER_WORK = 32;
var WORD_WORK = 1;
var WALK_WORK = 4;
var START_WORK = 8;
var PROBE_WORK = 3;
var LINK_WORK = 4;
var MAX_WORDS_IN_HIT_PATTERN = 24;
var MIN_TEXTS_FOR_PATTERNS = 150;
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
function buildPlainEntry(term, spelling, foldedSpelling, isImplicitReplacement) {
  const group = `(${escapeForRustRegex(spelling)})`;
  const groupBytes = utf8Length(group);
  return { term, spelling, group, plainBytes: groupBytes, groupBytes, foldedSpelling, isImplicitReplacement };
}
function hasNonWordEdge(text) {
  const characters = [...text];
  return !isWordCharacter(characters[0]) || !isWordCharacter(characters[characters.length - 1]);
}
function buildEdgeReplacementEntry(term, foldedSpelling, isImplicitReplacement) {
  const characters = [...term.replacement];
  const escaped = escapeForRustRegex(term.replacement);
  const group = `(${isWordCharacter(characters[0]) ? "\\b" : ""}${escaped}${isWordCharacter(characters[characters.length - 1]) ? "\\b" : ""})`;
  return { term, spelling: term.replacement, group, plainBytes: utf8Length(`(${escaped})`), groupBytes: utf8Length(group), foldedSpelling, isImplicitReplacement };
}
function buildEdgeReplacementEntries(terms, caseSensitive) {
  const entries = [];
  const keysSeen = /* @__PURE__ */ new Set();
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
var ASCII_WORD_CHARACTER_CLASS = "A-Za-z0-9_";
var WORD_CHARACTER_CLASSES = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}";
var asciiNonWordCharacterPattern;
var wordCharacterPattern;
var nonWordBmpCharacterPattern;
var nonWordAstralCharacterPattern;
function getWordCharacterPattern() {
  wordCharacterPattern ??= new RegExp(`[${WORD_CHARACTER_CLASSES}]`, "u");
  return wordCharacterPattern;
}
function replaceNonWordCharactersWithSpaces(text) {
  if (/^[\x00-\x7f]*$/.test(text)) {
    asciiNonWordCharacterPattern ??= new RegExp(`[^${ASCII_WORD_CHARACTER_CLASS} \\n]`, "g");
    return text.replace(asciiNonWordCharacterPattern, " ");
  }
  nonWordBmpCharacterPattern ??= new RegExp(`[^${WORD_CHARACTER_CLASSES} \\n\\u{10000}-\\u{10FFFF}]`, "gu");
  nonWordAstralCharacterPattern ??= new RegExp(`[^${WORD_CHARACTER_CLASSES} \\n\\u{0}-\\u{FFFF}]`, "gu");
  return text.replace(nonWordBmpCharacterPattern, " ").replace(nonWordAstralCharacterPattern, "  ");
}
function listStartOffsetsInside(text, wholeWord) {
  const offsets = [];
  let offset = 0;
  let previousIsWord = false;
  for (const character of text) {
    const isWord = isWordCharacter(character);
    if (offset > 0 && (isWord !== previousIsWord || !wholeWord && !isWord)) {
      offsets.push(offset);
    }
    previousIsWord = isWord;
    offset += character.length;
  }
  return offsets;
}
function canTextEndAt(text, end, wholeWord) {
  if (end >= text.length) {
    return true;
  }
  const isWordBefore = isWordCharacter(characterBefore(text, end));
  return isWordBefore !== isWordCharacterAt(text, end) || !wholeWord && !isWordBefore;
}
function splitIntoWordLines(wordText, textCount) {
  const lines = wordText.split("\n");
  return lines.length === textCount ? lines : null;
}
function createCharacterClassPattern(characters) {
  return characters.length === 0 ? null : new RegExp(`[${characters.map((character) => character.replace(/[\\\]^-]/g, "\\$&")).join("")}]`, "u");
}
function findWordsBeginningAndInsideTexts(lines) {
  const firstWords = /* @__PURE__ */ new Set();
  const partsAfterFirstWord = [];
  let hasNonWordStart = false;
  for (const line of lines) {
    const space = line.indexOf(" ");
    firstWords.add(space < 0 ? line : line.slice(0, space));
    if (space >= 0) {
      partsAfterFirstWord.push(line.slice(space + 1));
      hasNonWordStart = hasNonWordStart || space === 0;
    }
  }
  firstWords.delete("");
  const wordsAfterFirstWord = partsAfterFirstWord.join(" ").split(" ");
  return { words: [...new Set(wordsAfterFirstWord.filter(firstWords.has, firstWords))], hasNonWordStart };
}
function groupEntriesByStart(foldedTexts, lines, hitWords) {
  const entriesByKey = /* @__PURE__ */ new Map();
  const entriesThatMayHoldStarts = [];
  const nonWordStartCharacters = [];
  for (let index = 0; index < foldedTexts.length; index++) {
    if (lines === null) {
      entriesThatMayHoldStarts.push(index);
      continue;
    }
    const line = lines[index];
    const space = line.indexOf(" ");
    const key = space < 0 ? line : space > 0 ? line.slice(0, space) : characterAt(foldedTexts[index], 0);
    if (space >= 0) {
      entriesThatMayHoldStarts.push(index);
    }
    if (space === 0 && !nonWordStartCharacters.includes(key)) {
      nonWordStartCharacters.push(key);
    }
    const entries = entriesByKey.get(key);
    if (entries === void 0) {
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
    hitWordPattern: hasPatterns && hitWords.length > 0 && hitWords.length <= MAX_WORDS_IN_HIT_PATTERN ? new RegExp(` (?:${hitWords.join("|")})(?= |$)`) : null
  };
}
function addStartIfAnotherTextBeginsThere(starts, firstEndIndex, offset, entriesThere, index) {
  if (entriesThere !== void 0 && (entriesThere.length > 1 || entriesThere[0] !== index)) {
    starts.push({ offset, entriesThere, firstEndIndex });
  }
}
function findWordPlaces(index, text, line, entriesByStart, overlapCheckBudget) {
  const { entriesByKey, hasNonWordStart, nonWordStartPattern, hitWordPattern } = entriesByStart;
  const mayHoldNonWordStart = hasNonWordStart && (nonWordStartPattern === null || nonWordStartPattern.test(text));
  overlapCheckBudget.workLeft -= 1;
  if (hitWordPattern !== null && !hitWordPattern.test(line.slice(line.indexOf(" "))) && !mayHoldNonWordStart) {
    return null;
  }
  const words = line.split(" ");
  overlapCheckBudget.workLeft -= WORD_WORK * words.length;
  if (!hasWordThatBeginsAnotherText(index, words, entriesByKey) && !mayHoldNonWordStart) {
    return null;
  }
  overlapCheckBudget.workLeft -= WALK_WORK * words.length;
  return walkWords(index, text, words, entriesByStart);
}
function hasWordThatBeginsAnotherText(index, words, entriesByKey) {
  const wordsThatBeginTexts = words.filter(entriesByKey.has, entriesByKey);
  return wordsThatBeginTexts.length > (words[0] === "" ? 0 : 1) && [...new Set(wordsThatBeginTexts)].some((word) => {
    const entriesThere = entriesByKey.get(word);
    return entriesThere.length > 1 || entriesThere[0] !== index;
  });
}
function walkWords(index, text, words, { entriesByKey, hasNonWordStart }) {
  const starts = [];
  const boundaries = [];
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
        addStartIfAnotherTextBeginsThere(starts, boundaries.length, end, entriesByKey.get(characterAt(text, end)), index);
      }
    }
    offset += word.length + 1;
  }
  if (boundaries[boundaries.length - 1] !== text.length) {
    boundaries.push(text.length);
  }
  return { starts, boundaries };
}
function linkEntries(search, first, second) {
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
function getEntriesByText(search) {
  if (search.entriesByText === null) {
    const entriesByText = /* @__PURE__ */ new Map();
    search.foldedTexts.forEach((text, index) => {
      const entries = entriesByText.get(text);
      if (entries === void 0) {
        entriesByText.set(text, [index]);
      } else {
        entries.push(index);
      }
    });
    search.entriesByText = entriesByText;
  }
  return search.entriesByText;
}
function listEntriesWithinRest(index, start, boundaries, search) {
  const { foldedTexts, overlapCheckBudget } = search;
  const text = foldedTexts[index];
  const { offset, entriesThere } = start;
  if (boundaries !== null && entriesThere.length > boundaries.length - start.firstEndIndex) {
    const found = [];
    overlapCheckBudget.workLeft -= PROBE_WORK * (boundaries.length - start.firstEndIndex);
    for (let boundaryIndex = start.firstEndIndex; boundaryIndex < boundaries.length; boundaryIndex++) {
      found.push(...getEntriesByText(search).get(text.slice(offset, boundaries[boundaryIndex])) ?? []);
    }
    return found;
  }
  overlapCheckBudget.workLeft -= PROBE_WORK * entriesThere.length;
  const restLength = text.length - offset;
  return entriesThere.filter((other) => foldedTexts[other].length <= restLength && text.startsWith(foldedTexts[other], offset) && canTextEndAt(text, offset + foldedTexts[other].length, search.wholeWord));
}
function findExtendingSides(rest, entriesThere, search) {
  const known = search.extendingSidesByRest.get(rest);
  if (known !== void 0) {
    return known;
  }
  const { foldedTexts, conflicts } = search;
  search.overlapCheckBudget.workLeft -= PROBE_WORK * entriesThere.length;
  const endsWithWordCharacter = isWordCharacter(characterBefore(rest, rest.length));
  const extendingIndexes = entriesThere.filter((other) => {
    const otherText = foldedTexts[other];
    return otherText.length > rest.length && otherText.startsWith(rest) && !(endsWithWordCharacter && isWordCharacterAt(otherText, rest.length));
  });
  let sides = null;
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
function recordOverlapsStartingAt(index, start, boundaries, search) {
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
function listOverlappingTexts(foldedTexts, wholeWord, overlapCheckBudget) {
  const conflicts = { hasOverlaps: false, overlappingIndexes: [], ownSides: [], facingSides: [] };
  const joinedTexts = foldedTexts.join("\n");
  overlapCheckBudget.workLeft -= Math.ceil(joinedTexts.length / CHARACTERS_SCANNED_PER_WORK);
  const wordText = wholeWord && overlapCheckBudget.workLeft > 0 ? replaceNonWordCharactersWithSpaces(joinedTexts) : null;
  if (overlapCheckBudget.workLeft <= 0 || wordText !== null && !wordText.includes(" ")) {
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
  const search = { foldedTexts, wholeWord, conflicts, overlapCheckBudget, extendingSidesByRest: /* @__PURE__ */ new Map(), lastLinkedFrom: [], entriesByText: null };
  for (const index of entriesByStart.entriesThatMayHoldStarts) {
    if (overlapCheckBudget.workLeft <= 0) {
      break;
    }
    const places = lines === null ? { starts: listStartOffsetsInside(foldedTexts[index], wholeWord).map((offset) => ({ offset, entriesThere: allEntries, firstEndIndex: 0 })), boundaries: null } : findWordPlaces(index, foldedTexts[index], lines[index], entriesByStart, overlapCheckBudget);
    for (const start of places?.starts ?? []) {
      if (overlapCheckBudget.workLeft <= 0) {
        break;
      }
      recordOverlapsStartingAt(index, start, places?.boundaries ?? null, search);
    }
  }
  return conflicts;
}
function listBlockedQueries(overlapping, facingSides, queryIndexByEntry) {
  const isBlocked = [];
  for (const other of overlapping) {
    if (queryIndexByEntry[other] !== void 0) {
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
function addQueryToSide(side, queryIndex) {
  if (side.hasMemberInQuery[queryIndex] !== true) {
    side.hasMemberInQuery[queryIndex] = true;
    side.queryIndexes.push(queryIndex);
  }
}
function listEntryIndexesLongestFirst(entries) {
  const indexesByPlainBytes = [];
  entries.forEach(({ plainBytes }, index) => {
    (indexesByPlainBytes[plainBytes] ??= []).push(index);
  });
  const order = [];
  for (let plainBytes = indexesByPlainBytes.length - 1; plainBytes >= 0; plainBytes--) {
    for (const index of indexesByPlainBytes[plainBytes] ?? []) {
      order.push(index);
    }
  }
  return order;
}
function packEntriesWithoutOverlap(entries, caseSensitive, wholeWord, overlapCheckBudget) {
  const conflicts = listOverlappingTexts(entries.map(({ foldedSpelling }) => foldedSpelling), wholeWord, overlapCheckBudget);
  const order = listEntryIndexesLongestFirst(entries);
  const queryEntries = [];
  const queryBytes = [];
  const queryIndexByEntry = [];
  const fits = (queryIndex, groupBytes) => queryBytes[queryIndex] + 1 + groupBytes <= MAX_QUERY_BYTES;
  for (const index of order) {
    const { groupBytes } = entries[index];
    const overlapping = conflicts.hasOverlaps ? conflicts.overlappingIndexes[index] : void 0;
    const facingSides = conflicts.hasOverlaps ? conflicts.facingSides[index] : void 0;
    let queryIndex = -1;
    if (overlapping === void 0 && facingSides === void 0) {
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
    for (const side of (conflicts.hasOverlaps ? conflicts.ownSides[index] : void 0) ?? []) {
      addQueryToSide(side, queryIndex);
    }
  }
  return queryEntries.map((queryGroup) => ({ query: queryGroup.map(({ group }) => group).join("|"), caseSensitive, wholeWord, entries: queryGroup }));
}
function buildEntriesOfCaseClass(terms, caseSensitive, shieldReplacements) {
  const spellingEntries = [];
  const correctTextEntries = [];
  const firstTermByKey = /* @__PURE__ */ new Map();
  const spellingsSeen = /* @__PURE__ */ new Set();
  const coveredReplacementKeys = /* @__PURE__ */ new Set();
  const isSpellingOfReplacement = (term, spelling) => shieldReplacements && !hasNonWordEdge(term.replacement) && (caseSensitive ? spelling === term.replacement : isEqualUpToCase(spelling, term.replacement));
  const rowsWithoutImplicitSpelling = /* @__PURE__ */ new Set();
  const addSpelling = (term, spelling) => {
    const key = caseSensitive ? spelling : spelling.toLowerCase();
    const firstTerm = firstTermByKey.get(key);
    if (firstTerm !== void 0 && firstTerm !== term || spellingsSeen.has(spelling)) {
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
    const exactReplacementsSeen = /* @__PURE__ */ new Set();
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
function buildQueries(terms, callsBesidesSearches, shieldReplacements) {
  const ignoreCase = buildEntriesOfCaseClass(terms, false, shieldReplacements);
  const matchCase = buildEntriesOfCaseClass(terms, true, shieldReplacements);
  const ignoreCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, false) : [];
  const matchCaseEdgeEntries = shieldReplacements ? buildEdgeReplacementEntries(terms, true) : [];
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
function hasLongerTextWithPrefix(sortedTexts, prefix) {
  let low = 0;
  let high = sortedTexts.length;
  while (low < high) {
    const middle = low + high >> 1;
    if (sortedTexts[middle] < prefix) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  const index = sortedTexts[low] === prefix ? low + 1 : low;
  return index < sortedTexts.length && sortedTexts[index].startsWith(prefix);
}
function createStartsInsideAndEndsBeyondCheck(searchedSpellings) {
  const sortedSpellings = (caseSensitive, wholeWord) => [...new Set(searchedSpellings.filter((searched) => searched.caseSensitive === caseSensitive && searched.wholeWord === wholeWord).map(({ spelling }) => caseSensitive ? spelling : spelling.toLowerCase()))].sort();
  const exactWholeWord = sortedSpellings(true, true);
  const foldedWholeWord = sortedSpellings(false, true);
  const exactEdge = sortedSpellings(true, false);
  const foldedEdge = sortedSpellings(false, false);
  const resultsByText = /* @__PURE__ */ new Map();
  return (text) => {
    const known = resultsByText.get(text);
    if (known !== void 0) {
      return known;
    }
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
          rebuilt.push({ ...entry, group: excludingGroup, groupBytes: utf8Length(excludingGroup) });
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
function isInsideOwnReplacement(match) {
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
function isWordCharacterAt(text, index) {
  const code = text.charCodeAt(index);
  return code < 128 ? isAsciiWordCharacterCode(code) : isWordCharacter(characterAt(text, index));
}
function isAsciiWordCharacterCode(code) {
  return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}
function isWordCharacter(character) {
  if (character === void 0) {
    return false;
  }
  const code = character.charCodeAt(0);
  return code < 128 ? isAsciiWordCharacterCode(code) : getWordCharacterPattern().test(character);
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
  return listValidPrefix(found, runs, (match) => match.text === match.term.replacement || match.isCorrectUpToCase || isInsideOwnReplacement(match));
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
    if (group.excludedTexts.size === 0 && firstRun.limit >= MAX_MATCHES) {
      continue;
    }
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
