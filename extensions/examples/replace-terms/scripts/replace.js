// examples/replace-terms/src/terms.ts
var MAX_QUERY_BYTES = 1024;
var MAX_MATCHES = 1e3;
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
var MAX_OPERATION_CALLS = 200;
function otherCaseVariants(character) {
  const variants = /* @__PURE__ */ new Set([character.toLowerCase(), character.toUpperCase()]);
  variants.delete(character);
  return [...variants].filter((variant) => [...variant].length === 1);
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
function buildEntries(term) {
  const entries = [];
  const excludingGroups = /* @__PURE__ */ new Set();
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
function describeSpelling(spelling) {
  const characters = [...spelling];
  return characters.length > 60 ? `${characters.slice(0, 60).join("")}...` : spelling;
}
function buildQueries(terms) {
  const queries = [];
  for (const caseSensitive of [false, true]) {
    const entries = terms.filter((term) => term.matchCase === caseSensitive).flatMap(buildEntries);
    entries.sort((a, b) => b.spellingBytes - a.spellingBytes);
    let current = { groups: [], groupTerms: [], bytes: 0 };
    const flush = () => {
      if (current.groups.length > 0) {
        queries.push({ query: current.groups.join("|"), caseSensitive, groupTerms: current.groupTerms });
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
function comparePositions(a, b) {
  return a.line !== b.line ? a.line - b.line : a.column - b.column;
}
function collectMatches(doc, queries, node) {
  const found = [];
  let truncated = false;
  for (const { query, caseSensitive, groupTerms } of queries) {
    const options = { regex: true, wholeWord: true, caseSensitive, skip: "code", ...node === void 0 ? {} : { node } };
    const result = doc.find(query, options);
    truncated = truncated || result.truncated;
    for (const match of result.matches) {
      const groups = match.groups?.byIndex ?? [];
      const groupIndex = groups.findIndex((text, index) => index > 0 && text !== "");
      const term = groupTerms[groupIndex - 1];
      if (groupIndex > 0 && term !== void 0 && match.text !== term.replacement) {
        found.push({ range: match.range, text: match.text, term });
      }
    }
  }
  found.sort((a, b) => comparePositions(a.range.start, b.range.start) || comparePositions(b.range.end, a.range.end));
  const kept = [];
  for (const match of found) {
    const previous = kept[kept.length - 1];
    if (previous === void 0 || comparePositions(match.range.start, previous.range.end) >= 0) {
      kept.push(match);
    }
  }
  return { matches: kept.slice(0, MAX_MATCHES), truncated: truncated || kept.length > MAX_MATCHES };
}

// examples/replace-terms/src/replace.ts
async function replace_default(context) {
  const queries = buildQueries(loadTerms(context.extension));
  const collected = collectMatches(context.doc, queries, context.target ?? void 0);
  if (collected.matches.length === 0) {
    context.ui.toast("No terms to replace");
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
    ...collected.truncated ? { note: `Showing the first ${MAX_MATCHES}; run again for the rest` } : {}
  });
  if (accepted === null || accepted.length === 0) {
    return;
  }
  context.doc.replaceText(accepted.map(({ range, replacement }) => ({ range, text: replacement })));
}
export {
  replace_default as default
};
