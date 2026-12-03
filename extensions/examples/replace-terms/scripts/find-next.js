// examples/replace-terms/src/terms.ts
var MAX_TERM_BYTES = 1024;
var MAX_SEARCH_TERMS = 1e4;
var MAX_SEARCH_TERMS_BYTES = 1048576;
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
function buildFindNextSearch(terms) {
  return buildTermSearch(terms, false);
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
function getEntryOfMatch(search, match) {
  return search.entries[Number(match.termId)];
}
function findFirstTermMatch(doc, search, from) {
  if (search.findTerms.length === 0) {
    return null;
  }
  const [match] = doc.findTerms(search.findTerms, { skip: "code", limit: 1, ...from === void 0 ? {} : { from } }).matches;
  return match === void 0 ? null : { range: match.range, text: match.text, term: getEntryOfMatch(search, match).term };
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

// examples/replace-terms/src/find-next.ts
async function find_next_default(context) {
  const search = buildFindNextSearch(loadTerms(context.extension));
  const selectionEnd = context.selection?.range.end;
  const match = findFirstTermMatch(context.doc, search, selectionEnd) ?? (selectionEnd === void 0 ? null : findFirstTermMatch(context.doc, search));
  if (match === null) {
    context.ui.toast("No terms found");
    return;
  }
  context.ui.select(match.range);
}
export {
  find_next_default as default
};
