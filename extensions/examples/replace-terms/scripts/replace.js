// examples/replace-terms/src/terms.ts
var MAX_QUERY_BYTES = 1024;
var MAX_MATCHES = 1e3;
var MAX_OPERATION_CALLS = 200;
var REPLACE_CALLS_BESIDES_SEARCHES = 2;
var MATCH_CONTEXT_UNITS = 40;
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
function buildQueries(terms, callsBesidesSearches) {
  const queries = [];
  for (const caseSensitive of [false, true]) {
    const entries = terms.filter((term) => term.matchCase === caseSensitive).flatMap((term) => term.spellings.map((spelling) => buildPlainEntry(term, spelling)));
    for (const entry of entries) {
      if (entry.plainBytes > MAX_QUERY_BYTES) {
        throw new Error(`The spelling "${describeSpelling(entry.spelling)}" in data/terms.md is too long: its search pattern is ${entry.plainBytes} bytes (each punctuation character gains a backslash), over the ${MAX_QUERY_BYTES} byte limit`);
      }
    }
    queries.push(...packEntries(entries, caseSensitive));
  }
  const maxSearches = MAX_OPERATION_CALLS - callsBesidesSearches;
  if (queries.length > maxSearches) {
    throw new Error(`The dictionary data/terms.md needs ${queries.length} searches, but a run can make at most ${maxSearches} (${callsBesidesSearches === 1 ? "one more operation is" : `${callsBesidesSearches} more operations are`} needed to show and apply the changes); remove some spellings`);
  }
  return queries;
}
function otherCaseVariants(character) {
  const variants = /* @__PURE__ */ new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  const foldsToCharacter = new RegExp(`^${character.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")}$`, "iu");
  return [...variants].filter((variant) => [...variant].length === 1 && foldsToCharacter.test(variant));
}
function buildGroupExcludingReplacement(replacement) {
  const characters = [...replacement];
  const alternatives = [];
  characters.forEach((character, index) => {
    const variants = otherCaseVariants(character);
    if (variants.length === 0) {
      return;
    }
    const differing = variants.length === 1 ? escapeForRustRegex(variants[0]) : `[${variants.map(escapeForRustRegex).join("")}]`;
    const exactPrefix = characters.slice(0, index).map(escapeForRustRegex).join("");
    const rest = characters.slice(index + 1).map(escapeForRustRegex).join("");
    alternatives.push(`(?-i:${exactPrefix}${differing})${rest}`);
  });
  return alternatives.length === 0 ? null : `(${alternatives.join("|")})`;
}
function buildSecondPassQueries(truncatedQueries) {
  const queries = [];
  const excludedTexts = /* @__PURE__ */ new Map();
  for (const { caseSensitive, entries } of truncatedQueries) {
    const rebuilt = [];
    const excludingGroups = /* @__PURE__ */ new Set();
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
function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}
function runQuery(doc, query, node) {
  const options = { regex: true, wholeWord: true, caseSensitive: query.caseSensitive, skip: "code", ...node === void 0 ? {} : { node } };
  const result = doc.find(query.query, options);
  const matches = [];
  for (const match of result.matches) {
    const groups = match.groups?.byIndex ?? [];
    const groupIndex = groups.findIndex((text, index) => index > 0 && text !== "");
    const entry = query.entries[groupIndex - 1];
    if (groupIndex > 0 && entry !== void 0) {
      matches.push({ range: match.range, text: match.text, term: entry.term, before: match.before, after: match.after });
    }
  }
  return { query, matches, truncated: result.truncated };
}
function resolveOverlaps(found) {
  const sorted = [...found].sort((a, b) => comparePositions(a.range.start, b.range.start) || comparePositions(b.range.end, a.range.end));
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
  return character !== void 0 && /[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}]/u.test(character);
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
function addShieldingMatches(matches, excludedTexts) {
  const shields = /* @__PURE__ */ new Map();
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
        const startIsBoundary = index === 0 && !lineStartKnown || isWordCharacter(characterBefore(lineText, index)) !== isWordCharacter(characterAt(text, 0));
        const endIsBoundary = end === lineText.length && !lineEndKnown || isWordCharacter(characterAt(lineText, end)) !== isWordCharacter(characterBefore(text, text.length));
        if (startIsBoundary && endIsBoundary) {
          const column = match.range.start.column - matchStart + index;
          const line = match.range.start.line;
          const range = { version: match.range.version, start: { line, column }, end: { line, column: column + text.length } };
          shields.set(`${line}:${column}:${text}`, { range, text, term, before: "", after: "" });
        }
      }
    }
  }
  return [...matches, ...shields.values()];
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
function finishMatches(found, runs, dropUnchanged) {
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
    moreMayRemain: cutoff !== null || kept.length > MAX_MATCHES
  };
}
function collectChanges(doc, queries, node) {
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

// examples/replace-terms/src/replace.ts
async function replace_default(context) {
  const queries = buildQueries(loadTerms(context.extension), REPLACE_CALLS_BESIDES_SEARCHES);
  const collected = collectChanges(context.doc, queries, context.target ?? void 0);
  if (collected.matches.length === 0) {
    context.ui.toast(
      collected.moreMayRemain ? `The first ${MAX_MATCHES} matches need no change; run Replace terms on a smaller section to reach the rest` : "No terms to replace"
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
    ...collected.moreMayRemain ? { note: `Showing the first ${MAX_MATCHES}; run again for the rest` } : {}
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
export {
  replace_default as default
};
