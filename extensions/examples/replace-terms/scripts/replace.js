// examples/replace-terms/src/terms.ts
var MAX_TERM_BYTES = 1024;
var MAX_SEARCH_TERMS = 1e4;
var MAX_SEARCH_TERMS_BYTES = 1048576;
var MAX_MATCHES = 1e3;
var MAX_OPERATION_CALLS = 200;
var REPLACE_CALLS_BESIDES_SEARCHES = 2;
var NEW_SEARCH_START_DEADLINE_MS = 3e3;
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
function hasNonWordEdge(text) {
  const characters = [...text];
  return !isWordCharacter(characters[0]) || !isWordCharacter(characters[characters.length - 1]);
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
function canSearchReplacement(replacement) {
  return replacement.trim() !== "" && utf8Length(replacement) <= MAX_TERM_BYTES;
}
function buildEntriesOfCaseClass(terms, isMatchCase, shieldReplacements) {
  const isIgnoringCase = !isMatchCase;
  const spellingEntries = [];
  const correctTextEntries = [];
  const edgeEntries = [];
  const foldKeyOf = (text) => isMatchCase ? text : text.toLowerCase();
  const firstTermByKey = /* @__PURE__ */ new Map();
  const spellingsSeen = /* @__PURE__ */ new Set();
  const coveredReplacementKeys = /* @__PURE__ */ new Set();
  const rowsWithoutImplicitSpelling = /* @__PURE__ */ new Set();
  const isSpellingOfReplacement = (term, spelling) => shieldReplacements && !hasNonWordEdge(term.replacement) && (isMatchCase ? spelling === term.replacement : isEqualUpToCase(spelling, term.replacement));
  for (const term of terms) {
    if (term.matchCase !== isMatchCase) {
      continue;
    }
    for (const spelling of term.spellings) {
      const key = foldKeyOf(spelling);
      const firstTerm = firstTermByKey.get(key);
      if (firstTerm !== void 0 && firstTerm !== term || spellingsSeen.has(spelling)) {
        continue;
      }
      if (utf8Length(spelling) > MAX_TERM_BYTES) {
        throw new Error(`The spelling "${describeSpelling(spelling)}" in data/terms.md is too long: it is ${utf8Length(spelling)} bytes, over the ${MAX_TERM_BYTES} byte limit`);
      }
      firstTermByKey.set(key, term);
      spellingsSeen.add(spelling);
      const entry = { term, text: spelling, isIgnoringCase, isImplicitReplacement: false };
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
    const exactReplacementsSeen = /* @__PURE__ */ new Set();
    const edgeKeysSeen = /* @__PURE__ */ new Set();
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
function checkFindTermsLimits(entries, withReplacements) {
  const what = withReplacements ? "spellings and replacements" : "spellings";
  if (entries.length > MAX_SEARCH_TERMS) {
    throw new Error(`The dictionary data/terms.md needs ${entries.length} search terms (${what}), over the ${MAX_SEARCH_TERMS} limit; remove some rows`);
  }
  const totalBytes = entries.reduce((sum, { text }) => sum + utf8Length(text), 0);
  if (totalBytes > MAX_SEARCH_TERMS_BYTES) {
    throw new Error(`The dictionary data/terms.md needs ${totalBytes} bytes of search terms (${what}), over the ${MAX_SEARCH_TERMS_BYTES} byte limit; remove some rows`);
  }
}
function buildTermSearch(terms, shieldReplacements) {
  const entries = [...buildEntriesOfCaseClass(terms, false, shieldReplacements), ...buildEntriesOfCaseClass(terms, true, shieldReplacements)];
  checkFindTermsLimits(entries, shieldReplacements);
  const findTerms = entries.map(({ text, isIgnoringCase }, index) => ({ id: String(index), text, wholeWord: true, matchCase: !isIgnoringCase }));
  return { findTerms, entries };
}
function buildReplaceSearch(terms) {
  return buildTermSearch(terms, true);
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
function isInsideOwnReplacement(match, replacement) {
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
function describeSearchLimit(reason) {
  return reason === "time" ? "the time a command may take" : "the number of operation calls a command may make";
}
function getIndexesByText(search) {
  if (search.indexesByText === void 0) {
    const indexesByText = /* @__PURE__ */ new Map();
    search.entries.forEach(({ text, isIgnoringCase }, index) => {
      const key = isIgnoringCase ? `i:${text.toLowerCase()}` : `c:${text}`;
      const indexes = indexesByText.get(key);
      if (indexes === void 0) {
        indexesByText.set(key, [index]);
      } else {
        indexes.push(index);
      }
    });
    search.indexesByText = indexesByText;
  }
  return search.indexesByText;
}
function isCorrectUpToCase(entry, match) {
  return entry.isImplicitReplacement && match.text !== entry.term.replacement && !hasSpellingInside(entry.term, match);
}
function chooseEntryOfMatch(search, match) {
  const entryIndex = Number(match.termId);
  const entry = search.entries[entryIndex];
  if (!isCorrectUpToCase(entry, match)) {
    return entry;
  }
  const indexesByText = getIndexesByText(search);
  const laterIndexes = [...indexesByText.get(`i:${match.text.toLowerCase()}`) ?? [], ...indexesByText.get(`c:${match.text}`) ?? []].filter((index) => index > entryIndex).sort((a, b) => a - b);
  const laterIndex = laterIndexes.find((index) => !isCorrectUpToCase(search.entries[index], match));
  return laterIndex === void 0 ? entry : search.entries[laterIndex];
}
function findSearchStopReason(startedAtMs, callsMade, callsBesidesSearches) {
  if (Date.now() - startedAtMs >= NEW_SEARCH_START_DEADLINE_MS) {
    return "time";
  }
  return callsMade + 1 + callsBesidesSearches > MAX_OPERATION_CALLS ? "calls" : null;
}
function collectChanges(doc, search, { node, startedAtMs = Date.now() } = {}) {
  const changes = [];
  if (search.findTerms.length === 0) {
    return { matches: changes, moreMayRemain: false, searchStopReason: null };
  }
  let callsMade = 0;
  let from;
  for (; ; ) {
    const searchStopReason = findSearchStopReason(startedAtMs, callsMade, REPLACE_CALLS_BESIDES_SEARCHES);
    if (searchStopReason !== null) {
      return { matches: changes.slice(0, MAX_MATCHES), moreMayRemain: true, searchStopReason };
    }
    const result = doc.findTerms(search.findTerms, { skip: "code", ...node === void 0 ? {} : { node }, ...from === void 0 ? {} : { from } });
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
function isAsciiWordCharacterCode(code) {
  return code >= 48 && code <= 57 || code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95;
}
var WORD_CHARACTER_CLASSES = "\\p{Alphabetic}\\p{M}\\p{Nd}\\p{Pc}\\p{Join_Control}";
var wordCharacterPattern;
function isWordCharacter(character) {
  if (character === void 0) {
    return false;
  }
  const code = character.charCodeAt(0);
  if (code < 128) {
    return isAsciiWordCharacterCode(code);
  }
  wordCharacterPattern ??= new RegExp(`[${WORD_CHARACTER_CLASSES}]`, "u");
  return wordCharacterPattern.test(character);
}

// examples/replace-terms/src/replace.ts
async function replace_default(context) {
  const startedAtMs = Date.now();
  const search = buildReplaceSearch(loadTerms(context.extension));
  const collected = collectChanges(context.doc, search, { node: context.target ?? void 0, startedAtMs });
  const { searchStopReason } = collected;
  if (collected.matches.length === 0) {
    context.ui.toast(
      searchStopReason !== null ? `The search stopped early to stay within ${describeSearchLimit(searchStopReason)}, before finding a change; run Replace terms on a smaller section` : "No terms to replace"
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
