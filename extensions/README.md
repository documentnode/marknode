# Writing MarkNode extensions

An **extension** adds commands (and, in a package, templates, mind map themes and preview styles)
to MarkNode. A command runs a JavaScript **script** against the document it was invoked from,
through MarkNode's document operations and nothing else. Scripts run in an isolated, sandboxed
process: a script cannot touch your files, the network, the clipboard, other documents, other
extensions, or the app's settings.

This folder is the authoring kit: the [type definitions](types/marknode.d.ts), this guide, and
[working examples](examples/). It is MIT-licensed (see [`LICENSE`](LICENSE)).

- [The two forms of extension](#the-two-forms-of-extension)
- [The script](#the-script)
- [The API](#the-api)
- [Worked example: Replace terms](#worked-example-replace-terms)
- [Permissions and approval](#permissions-and-approval)
- [Limits](#limits)
- [Undo and failure](#undo-and-failure)
- [Error codes](#error-codes)
- [Packaging: `.mnext`](#packaging-mnext)
- [Installing](#installing)
- [Using TypeScript](#using-typescript)
- [Repository layout](#repository-layout)

## The two forms of extension

Both forms are installed, approved, enabled and removed the same way.

### One-file extension

A single `.js` file whose first block comment is its manifest. It contributes exactly one command.

```js
/** @marknode
 * name: Add lesson summary
 * description: Adds a summary under the section.
 * version: 1.0.0
 * menus: [editor/slash, mindmap/node, outline/node]
 * permissions: [doc.read, doc.write]
 */
export default async function ({ doc, target, ui }) {
  // ...
}
```

The header is `key: value` lines in the file's **first block comment**, starting with `@marknode`.

| Key | Required | Meaning |
|---|---|---|
| `name` | yes | Display name |
| `description` | no | One-line description |
| `version` | no | Semantic version; `0.0.0` when absent |
| `menus` | no | Where the command appears, a list of `editor/slash`, `mindmap/node`, `outline/node` |
| `permissions` | no | A list of `doc.read` and `doc.write` |

`name`, `description`, `version`, `menus` and `permissions` mean exactly what they mean in a package
manifest.

**The file name is the identity.** The extension id is `personal.` plus the file name without
`.js`, lowercased, with every run of other characters (anything but lowercase letters and digits)
replaced by `-` and leading and trailing `-` trimmed. `My Script.js` becomes `personal.my-script`.
A name that is empty after this is invalid. Renaming the file therefore changes the extension's id,
and two files that map to the same id are both disabled. This is why the example's built file is
named `hello-world.js`.

### Package

A folder with a `manifest.json`, the files it names, and any data files in `data/`. Use a package for
more than one command, or to add templates, mind map themes, preview styles or data files.

```jsonc
{
  "id": "acme.course-authoring",
  "name": "Course Authoring",
  "version": "1.2.0",
  "minAppVersion": "2.2.2",
  "description": "Commands for course writers.",
  "author": "Acme",
  "products": ["marknode"],
  "permissions": ["doc.read", "doc.write"],
  "contributes": {
    "commands": [{ "id": "summary", "title": "Add lesson summary", "script": "scripts/summary.js" }],
    "menus": { "editor/slash": ["summary"], "mindmap/node": ["summary"], "outline/node": ["summary"] },
    "templates": ["templates/image-slide.md"],
    "mindThemes": ["themes/course.json"],
    "previewStyles": ["styles/course.css"]
  }
}
```

| Field | Required | Rules |
|---|---|---|
| `id` | yes | `publisher.name`; each part is lowercase letters, digits and `-`, for example `acme.course-authoring`. `documentnode.*` is reserved for built-in extensions and `personal.*` for one-file extensions |
| `name` | yes | Display name, shown as written |
| `version` | yes | Semantic version |
| `minAppVersion` | yes | The oldest MarkNode that can run it; an older app lists the extension as "Requires MarkNode x.y or later" and disables it |
| `description`, `author` | no | Shown in the Extensions section |
| `products` | no | Defaults to `["marknode"]`; an extension that does not include the running product is disabled |
| `permissions` | no | `doc.read`, `doc.write`; any other value makes the manifest invalid |
| `contributes.commands` | no | Objects `{ id, title, script }`. The command id is `<extension id>.<id>`. `script` is a path under `scripts/` |
| `contributes.menus` | no | Maps a surface (`editor/slash`, `mindmap/node`, `outline/node`) to a list of command `id`s that appear there |
| `contributes.templates` | no | Paths under `templates/`, `.md` |
| `contributes.mindThemes` | no | Paths under `themes/`, `.json` |
| `contributes.previewStyles` | no | Paths under `styles/`, `.css` |

Rules:

- Unknown manifest keys are rejected, so a typo cannot be silently ignored.
- A command appears on a surface only when `menus` lists it there. Every enabled command is also
  listed in **Run Extension Command…**.
- A manifest that is malformed, has an invalid id, an unknown permission, or names a file that is
  missing is not installed (import) or is listed with the reason and disabled (folder).
- File paths are relative, use `/`, contain no `.`, `..`, empty or absolute segment, and lie in the
  folder for their kind: `scripts/` (`.js`), `templates/` (`.md`), `themes/` (`.json`),
  `styles/` (`.css`), `data/` (`.md`, `.json`, `.txt`). Files must be valid UTF-8 text. A file in
  `data/` needs no manifest entry; a script reads it with `extension.readData` and `extension.readTable`.
- A package is at most 256 KiB, measured in `.mnext` form (below).

The [`section-tools`](examples/section-tools/) and [`replace-terms`](examples/replace-terms/)
examples are complete packages; the second also has a `data/` file. To try one, import its
committed `.mnext` file (`example.section-tools.mnext`, `example.replace-terms.mnext`; see
[Packaging](#packaging-mnext)), or copy its folder into your extensions folder under its `id`
(`src/` is ignored there).

## The script

A script is an ES module, one self-contained file per command, whose default export is an `async`
function receiving a single object `{ doc, target, ui, selection, extension }`:

```js
export default async function ({ doc, target, ui }) {
  const { markdown } = doc.readSection(target?.node);
  ui.toast(`${markdown.split(/\s+/).length} words`);
}
```

- **No imports.** A script containing a static `import` or a dynamic `import()` fails with
  `script-error` ("Imports are not supported; bundle the script into one file"). Write the whole
  command in one file or [bundle it](#using-typescript). `import type` is fine in TypeScript
  because the compiler erases it.
- **Calls are synchronous.** `doc.*`, `ui.*` and `extension.*` return their value directly; the script is paused
  while MarkNode answers. `await` on a value still works, so `async function` is fine.
- **`target`** is the node the command was invoked on from a mind map or outline node menu, as
  `{ node, version }`; it is `null` from the `/` menu and **Run Extension Command…**, where the
  script addresses nodes itself (`ui.pick` can ask the user to choose one).
- **`selection`** is the editor's main selection when the command started, as `{ range, text }`:
  `range` is a text range of the document as the run first sees it, `text` the selected text (empty
  for a cursor). `text` is `null` when the selection is longer than 1 MiB as UTF-8, and can also be
  `null` for a shorter one whose text, escaped for the message that starts the run, no longer fits
  that message (text made mostly of control characters such as U+0001, which take six bytes each
  once escaped); `range` is still given. The `/` menu opens only at the start of a line (after any
  indentation), and typing the `/` replaces any selected text, so a command run from it normally
  gets the cursor where the `/` was typed; selected text reaches a command from **Run Extension
  Command…**, a node menu, or **Run Again** after a conflict. `selection` is `null` without the
  `doc.read` permission, when no editor shows the document, and in Preview only.
- **Errors** thrown by a `doc.*`, `ui.*` or `extension.*` call are `Error`s with a string `code` property
  (see [Error codes](#error-codes)). They can be caught; an uncaught error ends the run and the
  document is left unchanged.
- A script reading the document after writing it in the same run sees its own writes.
- A script has no access to files other than its own extension's data files, the network, the clipboard, timers beyond its run, other
  documents, other extensions, or the app's settings.
- Scripts are plain JavaScript source text. TypeScript is supported only by compiling to JavaScript
  yourself.

## The API

The full, exact signatures are in [`types/marknode.d.ts`](types/marknode.d.ts), which matches the
MarkNode release it ships with. In summary:

**`doc`** — the document operations, on the document the command was invoked from. Nodes are
addressed by `{ indexPath: "1.2" }` or `{ titlePath: "Plan/Goals" }`, or by a `Target`
(`{ node, version }`) that also carries the document `version` the node was read at, so a write can
detect a concurrent change. A **write by index path must carry that version** — pass `target`, or
`{ node: { indexPath }, version: outline.version }` with the `version` from the `doc.outline()` the
path came from; a bare `{ indexPath }` is refused with `invalid`. The types enforce this
(`WriteNodeHandle`).

| Call | Needs | Does |
|---|---|---|
| `doc.outline()` | `doc.read` | Returns the outline tree and the document `version` |
| `doc.readSection(node?)` | `doc.read` | Returns a section's Markdown and `version` |
| `doc.find(query, options?)` | `doc.read` | Returns every occurrence of a literal or regex search (Rust `regex` syntax, not JS `RegExp`; `regex`, `caseSensitive`, `wholeWord`, as in Find in Files), in the document or one `node`'s section, with its text range, the matched text, up to 40 UTF-16 code units (JS string length) of the same line on each side, and its node. The query is at most 1,024 bytes; a regex search also returns each match's capture `groups` (`byIndex`, `byName`; a group that did not take part is `''`). `skip: 'code'` searches only prose; `limit` (1 to 1000, default 1000) caps the matches and sets `truncated` |
| `doc.insert(node, position, markdown)` | `doc.write` | Inserts Markdown `before`, `after`, `into` or in place of (`replace`) a node |
| `doc.replaceSection(node, markdown)` | `doc.write` | Replaces a section |
| `doc.applyTemplate(node, name, values, position)` | `doc.write` | Applies one of the user's templates by name |
| `doc.replaceText(edits)` | `doc.write` | Replaces the text of each `{ range, text }` edit in one write, so the run is one undo step. The ranges are text ranges read in this run (for example a `doc.find` match's `range`), all of one version, and must not overlap. Returns the new `version` and the ranges of the written text, which `ui.select` accepts |

Templates (personal, team, and those contributed by enabled extensions) can be read without a
permission by `applyTemplate`.

**`ui`** — always available, no permission:

| Call | Does |
|---|---|
| `ui.prompt(fields)` | Shows a form and returns the answers by field name, or `null` if dismissed. 1 to 20 fields `{ name, label?, type?, default?, choices? }`; `name`s are unique and non-empty; `type` is `text` (default), `multiline`, `choice` (needs non-empty `choices`) or `date` |
| `ui.pick(items)` | Shows a filterable list of 1 to 200 strings or `{ label, detail? }` objects and returns the chosen item exactly as passed, or `null` if dismissed |
| `ui.review(items, options?)` | Shows proposed changes in the Find panel, grouped by heading, for the user to untick, and returns the accepted items exactly as passed, in document order, or `null` if cancelled. 1 to 1000 `{ range, replacement, label?, detail?, checked? }`, each `range` a text range from this run (for example a `doc.find` match's `range`) and all of one version; `replacement` is the proposed text (`''` proposes a deletion); `checked` is `true` unless `false`. `options` is `{ title?, applyLabel?, note? }`, cut to 80, 40 and 200 characters. The user can keep typing while the list is open, and only one command can run while it is; a range that overlaps another or covers text the run already changed is refused with `invalid`. The script then applies the accepted items itself, for example with `doc.replaceText` |
| `ui.report(markdown, options?)` | Shows Markdown, and optionally clickable items, in a Report tab of the Find panel, and returns at once; the tab stays open after the run ends, and a later report of the same command replaces it. `markdown` is at most 64 KiB of UTF-8 (`too-large` otherwise). `options` is `{ title?, items? }`: `title` is cut to 80 characters (without it the tab shows the command title); `items` is up to 1000 `{ range, label, detail? }`, each `range` a text range from this run (for example a `doc.find` match's `range`) and all of one version, `label` and `detail` cut to 200 characters. Rows keep the script's order, ranges may overlap, and clicking a row goes to its text. A range that is not from this run or covers text the run already changed is refused with `invalid`. |
| `ui.select(range)` | Records where the editor's selection goes when the run ends, and returns at once. `range` is a text range from this run (for example a `doc.find` match's `range`); the run's later writes move it, and a later call replaces an earlier one. A range that is not from this run, is outside the text, or covers text the run already changed is refused with `invalid`; to select text the run wrote, pass a range `doc.replaceText` returned. No selection is placed when the run fails or is cancelled, when a later write of the run changed text inside the range, when the user edited inside the range meanwhile, or when the text holds a bare carriage return (`\r` not followed by `\n`); the run's writes still apply. A command that writes nothing can still move the cursor |
| `ui.toast(message)` | Shows a short informational message (truncated to 200 characters) and returns at once |

Invalid arguments throw an error with code `invalid`.

**`extension`** — the running extension and the files of its `data/` folder; always available, no
permission, and the calls are not counted as operation calls:

| Member | Does |
|---|---|
| `extension.id`, `extension.version` | The extension's id and version |
| `extension.readData(path)` | Returns the text of `data/<path>`. `not-found` when the package has no such file, `invalid` when `path` is not a valid package path |
| `extension.readTable(path, index?)` | Returns the rows of the `index`-th (default first) GFM table in the Markdown file `data/<path>` as objects keyed by the header cells' plain text, in header order, except that headers that are whole numbers come first, as JavaScript orders them; cell values are plain text (inline Markdown removed, an escaped pipe becomes `|`). A key is trimmed; an empty header is `column<N>` (its 1-based position); a repeated header gets `_2`, `_3`, … `not-found` when the file or the table does not exist, `invalid` for a file that is not `.md` or an index that is not a non-negative integer, `too-large` when the rows would not fit in a 4 MiB reply or the table is too large to parse (split it across files) |

A script reads the package the run started with; a data file you save while MarkNode runs is seen by the next run.

## Worked example: Replace terms

[`examples/replace-terms/`](examples/replace-terms/) (`example.replace-terms`) replaces the terms of
a dictionary after the user has reviewed each change, and selects the next term. It uses `doc.find`,
`doc.replaceText`, `selection`, `ui.review`, `ui.select` and a data file:

- **The dictionary is a data file.** [`data/terms.md`](examples/replace-terms/data/terms.md) holds a
  table with the columns `Find` (spellings separated by `;`), `Replace with`, `Match case` (`yes` or
  not) and `Note`. `loadTerms` in [`src/terms.ts`](examples/replace-terms/src/terms.ts) reads it with
  `extension.readTable('terms.md')`; a user edits it with **Data → Open** in the Extensions section,
  and the next run uses it. Without a `Find` and `Replace with` table the commands throw "The
  dictionary data/terms.md has no table with Find and Replace with columns".
- **Few `find` calls.** A run may make 200 operation calls (every `doc.*` and `ui.*` call counts,
  `extension.*` reads do not) and a `find` query is at most 1,024 bytes, so `buildReplaceQueries` and `buildFindNextQueries` combine
  the spellings of each case class (`caseSensitive` false or true), longest first, as
  `(spelling1)|(spelling2)|…`, escaped for the Rust `regex` syntax and cut into queries of at most
  1 KiB. The call uses `regex: true, wholeWord: true, skip: 'code'` (except the queries of replacements with a non-word edge, below), and `groups.byIndex` tells which
  spelling, hence which term, matched. About one call per kibibyte of spellings: 400 spellings of
  about 20 bytes take a handful of calls. Replace terms also makes a `ui.review` and a
  `doc.replaceText` call, so it refuses a dictionary that needs more than 198 queries (Find next term,
  with its one `ui.select`, more than 199) with a message; Replace terms also searches the
  replacements, which adds to its queries. Whole-word matching means a spelling that
  starts or ends with punctuation matches only where it is glued to a word character (`.NET` inside
  `ASP.NET`, `C++` inside `C++11`); avoid such spellings. A replacement can start or end with
  punctuation (`.NET`, `C#`, `Yahoo!`): Replace terms searches those, as correct text, in queries
  of their own without `wholeWord`, with `\b` written only at an edge that is a word character
  (`(\.NET\b)`, `(\bYahoo!)`, `(\bC\#)`), so `NET` → `.NET` leaves a `.NET` already in the document
  alone instead of turning it into `..NET` (they match inside `ASP.NET` too, as the correct text
  that is there). The replacement of a row with Match case `no` is searched without regard to case
  (as an implicit spelling of its row), so `.Net` and `.net` are matched whole and proposed as `.NET`,
  where the spelling `NET` inside them would have given `..NET`; the replacement of a Match case `yes`
  row is exact. A case variant of an implicit spelling is proposed only where a spelling of its row
  lies inside it (whole-word, without regard to case): `.Net` has the spelling `NET`, so it becomes
  `.NET`; the `.net` of `help@example.net` has none of `dotnet`, so for the row `dotnet` → `.NET`
  it is left alone (as is `go` for `Golang` → `Go`, or `Email` for `E-mail; e-mail` → `email`): it is
  correct up to case, and still shields what it covers. The queries come in this order: the spellings
  of the Match case `no` rows; their correct text, whole-word (the replacements, as implicit spellings,
  and the spellings that are their replacement up to case, `Marknode` for `MarkNode`), in queries with
  no spelling in them; their replacements with a non-word edge; the spellings of the Match case `yes`
  rows; their exact replacements, apart from the spellings; their replacements with a non-word edge.
  At one range
  the earlier query wins, so a spelling's match wins over the implicit spelling of a replacement,
  and a Match case `no` row over a Match case `yes` one, except that a match correct up to case
  yields: with `WiFi` → `Wi-Fi` and the Match case `yes` row `WI-FI` → `Wi-Fi`, the `WI-FI` of a
  text is replaced (the first row finds it only correct up to case), while `Docs`, the replacement
  of `foo` → `Docs` itself, is not replaced by a Match case `yes` row `Docs` → `documents`. A replacement made of punctuation only (`—`, `&`)
  matches every occurrence of it, wherever it stands, and each occurrence is a match returned: it costs
  search volume in a large document, so prefer a replacement with a word in it. Spellings keep the
  whole-word rule: giving them the same treatment would change where `C++` and `.NET` match, for
  every dictionary.
- **Longer correct text shields a shorter spelling.** The matches of all queries are merged in
  document order and a match overlapping one that starts earlier (or, at the same start, a longer
  one) is dropped before anything else, so the correct `Google Docs` (a spelling of its own row, or
  an identity row such as `Google Docs` → `Google Docs`) keeps a row for `Docs` from proposing a
  change inside it. Only then are matches equal to their replacement dropped. Replace terms also
  searches every row's replacement as correct text: for a Match case `no` row as an implicit
  spelling in the ignore-case queries (so a case variant such as `node.js` is matched whole and
  proposed as `Node.js` instead of being searched for `node`), for a Match case `yes` row as an
  exact entry. All the correct text, which includes a spelling that is its own row's replacement (an
  identity row such as `Docs` → `Docs`, or `Marknode` for `MarkNode` without Match case), is in queries
  apart from the spellings, and no two texts that can overlap in a document share a query
  (`packEntriesWithoutOverlap`), whether correct text or spellings, because a match that is dropped for overlapping an earlier match of another query still
  consumes text in its own query, and it must not take the start of anything else. With `Google Docs`
  → `GDocs` (match case), `docs editor` → `DE` and `pro` → `Editor Pro`, the `docs editor` of `Open
  Google Docs editor pro.` is dropped inside `Google Docs` and would take the `editor` that the implicit
  `Editor Pro` begins with, so `pro` alone would be proposed beside it (`Open GDocs editor Editor
  Pro.`); with the implicit spelling in a query of its own it matches `editor pro`, which covers `pro`,
  and the result is `Open GDocs Editor Pro.`. The same holds for the exact `Editor Pro` of a Match case
  `yes` row beside a Match case `yes` spelling `Docs Editor`, and for two correct texts that overlap
  (`Editor Pro` and `Pro Node`; or `Editor Pro Node`, which contains `Pro Node`): in different queries,
  the one that is dropped cannot consume the other. Two spellings that can overlap are apart too:
  `mark node`, `node editor`, `editor pro max` and `pro max` on `Use mark node editor pro max.` give
  `Use Mark Node EPM.`, as one scan of the text would, where `node editor`, dropped inside the correct
  `mark node`, would have taken the `editor` of `editor pro max`. Whether texts can overlap is decided on
  the texts alone: one starts, at a word boundary (a word character is a letter, mark, digit or
  connector of any script, as for the whole-word option), inside the other, ending inside it or beyond it
  (a text that only begins like another, `Docs` and `Docs Editor`, does not count: the longer one is
  tried first). A dictionary costs a query or two more for this, only where texts overlap: the shipped
  three rows need four queries. The detection is exact, but the script host is slow, so it is bounded where nothing real reaches the bound.
  The correct text, and the replacements with a non-word edge, are always looked at in full: about 12 to 35 units of work for
  a replacement of a few words, and about 3 units more for each further word (300 units for one of 100 words), a unit being about 13 µs, so
  about 0.1 s for 300 short rows; only a safety bound of 150,000 units, about
  2 s, stops it (`MAX_CORRECT_TEXT_OVERLAP_CHECK_WORK`), reached by dictionaries built to reach it, such as
  hundreds of replacements that each hold hundreds of repeated words, and not by 800 rows of phrases that share words (10,000 units), 2,000
  rows of `Pro Xn` and `Xn Pro` (65,000 units) or 300 rows of replacements of 100 words from 40 (90,000 units). The spellings have a budget of their own, because a lost spelling only
  loses a change: 16 units for each spelling, at least 20,000 (`SPELLING_OVERLAP_CHECK_WORK_PER_ENTRY`,
  `MIN_SPELLING_OVERLAP_CHECK_WORK`), about 0.26 s at least. It covers the 282 real Microsoft and Azure
  product names tried (a few units of spelling work; their correct text costs 4,500), 100 rows of two to three words drawn from only 30 words (about 10,000 units) and
  600 rows in which every spelling holds the start of the next (20,000 units); 300 rows drawn from only 30 words need about 63,000. A dictionary in which no text holds the start of another needs a few units for each text, one
  pass over its texts and a native split and filter of the rest. The spellings that the budget does not reach are
  packed without the rule, query by query as they fill, and limit (2) below applies to them.
  So `Node`, `NodeJS` and `node js` → `Node.js` leave the `Node.js` already in the
  document alone, and once the changes are accepted a run again proposes nothing unless a limit
  below applies (spellings beyond the spelling budget, a text that overlaps itself, a spelling of
  another query inside correct text that is not shown to the search, a search that stopped early);
  Find next term does not search replacements, because a replacement is not a spelling. A spelling
  that two rows share (the same text, or in the
  ignore-case class text that differs only by case) belongs to the first row of its case class in
  every search; the replacement of a Match case `no` row is entered as correct text even when a spelling of
  another row has the same text (the spelling wins the match at that range). At one range an
  ignore-case row wins over a match-case one, whichever row comes first, for the implicit spelling
  of its replacement as for its spellings (`Docs` → `documents` with Match case `yes` and `foo` →
  `Docs`, on `Docs`: the replacement of the ignore-case row wins, so `Docs` stays), unless its match
  is only the replacement up to case. The
  replacement of the second of two ignore-case rows whose replacements differ only by case (`Bar`,
  `BAR`) belongs to the first row too: `BAR` is left alone, being correct up to case, and each row's
  own spellings give each its replacement, so one run is enough.
  Limits: (1) a text that overlaps itself consumes its own next occurrence: with `Docs Bora` → `DB`, the
  correct `Bora Bora` and `Bora` → `BORAX` on `Docs Bora Bora Bora`, the `Bora Bora` that starts inside
  `Docs Bora` is dropped and has consumed the `Bora Bora` that follows it, so both `Bora` are proposed.
  What that can cost is bounded by a check on every match that would be proposed: a spelling that stands
  inside its own row's replacement, exactly as written (in the context `find` returns, 40 UTF-16 units
  each side of the match, whole-word), is left alone, whatever the queries found; a case variant of the
  replacement is still replaced whole. So with `.NET .NET js` → `.NET .NET js Pro` and `Pro Pro` → `Pro Pro Pro` on `.NET .NET js Pro Pro
  Pro Pro Pro Pro` nothing is proposed, where the lost `Pro Pro Pro` would have let `Pro Pro` be changed
  in every run, and the line grow by a `Pro` each time. The check does not see a replacement longer than
  that context, and it can leave a change undone that one scan of the text would make (the last `Pro Pro`
  of a run of five after a correct `Pro Pro Pro`).
  (2) The spellings that the spelling budget above does not reach (the last ones of a dictionary of more than a few hundred
  spellings in which most hold the start of another, or of a few very long ones) are packed
  without the rule above, so a match dropped for overlapping a match of another query can hide the next
  match of its own query again: with the rows `Google Docs` → `GDocs` (ignore case), `Docs Editor` → `DE` and
  `Editor Pro` → `EP` (match case), listed after 1,500 match-case rows `alphaN alphaN+1` → `RN` that use up
  the budget, on `Open Google Docs Editor Pro.`, the match-case query finds `Docs
  Editor` (dropped: it starts inside `Google Docs`) and has consumed the `Editor` that `Editor Pro`
  needs, so only `Google Docs` is proposed, and the next run proposes `Editor Pro`. The correct text
  is not affected unless it reaches the safety bound above (about 500 rows of replacements of 100
  words drawn from 40 common ones, or fewer rows of longer replacements): then a spelling inside it is no longer shielded and can be changed. One regex over all rows would not do
  this, but it would not fit 1 KiB. (3) Where two correct texts, or a replacement and a spelling of
  another row, overlap, the earlier match wins, as in one scan of the text: with `the google` →
  `The Google`, `gd` → `Google Docs` and `docs` → `documents` on `see the Google Docs`, `the Google` is
  the earlier match, so the correct `Google Docs` that starts inside it is dropped and shields nothing,
  and `docs` becomes `documents` (`see The Google documents`). (4) A spelling kept apart from a longer text that holds it (`Hub` and
  `Docs Hub Hub`) returns its matches inside that text too, which are dropped afterwards, so in a dense
  document its query can reach the limit of 1,000 matches earlier than if the two shared a query. Replace
  terms reads on with a second pass where it can; Find next term has none and works only among the first
  1,000 matches of each query, so it says so ("Found no term after the selection among the 555 terms the
  search could read before a query reached its limit of 1000 matches") where it used to select the term.
  (5) The script host and the app's `find` do not share a Unicode version: the host's regular expressions
  (QuickJS) count about 4,700 newly assigned code points (the Unicode 17 letters and marks, such as `U+088F`,
  `U+11DB0` or the CJK ideographs of Extension J from `U+323B0`) as word characters that the app's `\b` (Rust `regex`) does not know yet. The split of the texts into words,
  which decides what can overlap, follows the host (it agrees with the host's own word test for every code point, checked
  in Node and in the real host), so a text that begins or ends with one of those code points, or sits against one, can be
  kept apart or packed together wrongly until the app's tables catch up. Only dictionaries and
  documents that use those scripts can see it.
- **Small searches first, larger ones only where needed.** Returning a match costs time: in the
  script host each match carried from `find` to the script costs about 0.3 to 0.5 ms (more with
  more capture groups per query), and a run may use 5 s of script time, with the time waiting for
  `find` counted (the wait inside `ui.review` is not). A dictionary of 400 spellings is 11 to 17
  queries, and 17 queries each returning the maximum of 1,000 matches would not finish. So the
  first search gives every query `limit: 48`. A query that comes back `truncated` (it has more
  matches than it returned) is searched again with a larger `limit`; a query that did not is final
  and never searched again. The matches of all queries are only known to be the first ones in
  document order up to the earliest last match of a truncated query, so the list is cut there
  (`findTruncationCutoff`). Each round extrapolates how far into the document the list must reach
  to hold 1,000 changes (Replace terms; for Find next term, the match at or after the selection,
  or 1,000 matches for the wrap) from the changes it holds so far, times 1.5, and searches again
  only a truncated query that ends before that line, with a `limit` estimated from its own matches
  per line (at most 1,000). A search again returns the matches already seen, so it is worth
  getting the `limit` right in one step. It stops as soon as the list holds 1,000 changes, so a
  large document costs about 5,000 returned matches per 1,000 changes when two of three matches
  are correct text, and about 2,300 when all are changes. Replace terms reads on until it knows
  1,001 changes (so a run with exactly 1,000 carries no note: it knows nothing more remains).
  A run starts at `limit: 1000` when the dictionary has more than 66 queries (the calls to search
  again would not fit the 200). Every search counts as a call and Replace terms keeps two for the
  review and the write. No new search starts 3 s after the command started (the clock starts
  when the command does, before the dictionary is read, and is checked before every search,
  between the searches of the first round too; the largest search, 1,000 matches, takes about
  0.4 s here, and merging, the review and the write about 0.7 s). Past it, or when the calls
  run out, the list is the first changes known and the review says which limit stopped the
  search ("the search stopped early to stay within the time a command may take", or "the number of
  operation calls a command may make"); with no change in it a toast says so instead of "No
  terms to replace". That also holds for a second pass (below) that was skipped or cut for lack
  of time or calls. When the time ran out before every query had been searched once, nothing is
  known to be first and no change is listed.
- **Run again for the rest.** `doc.find` returns only the first 1,000 matches and has no offset, so
  text that is already correct could fill that window and hide the changes behind it. When the
  list of changes is short of 1,000 and a query comes back `truncated` at `limit: 1000`, Replace
  terms searches it again with the correct text left out, the query that was truncated earliest
  in the document first, while the run's call budget has room for the extra queries, the review
  and the write, and fewer than 3 s have passed since the command started. A query not searched
  again keeps its first-pass matches. The second pass rebuilds each spelling:
  - a case-sensitive spelling that is its replacement is dropped;
  - a case-insensitive spelling that is its replacement up to case (`Marknode` for `MarkNode`; also
    the implicit spelling of a Match case `no` replacement, a replacement with a non-word edge
    included, which keeps its `\b` at a word-character edge: `((?:...)\b)`)
    becomes the group of every case variant of the replacement except the replacement itself,
    written with inline flags: for each position where the replacement's character has another
    case, `(?-i:<exact prefix><other case>)` followed by the rest under the query's
    case-insensitive flag. It costs about `n × (L + 7) + 1` bytes for `n` cased letters in a
    replacement of `L` UTF-8 bytes once escaped (spaces, digits and escapes count in `L`), so it
    fits in 1 KiB up to 28 cased letters only when the replacement is letters alone; a longer
    replacement keeps its plain spelling, and the window can still fill with correct text.
    Characters whose case folding goes beyond `toLowerCase` and `toUpperCase` (the Kelvin sign for
    `k`, the long `ſ` for `s`, the final `ς` for `σ`) are not found by the variant form; it never
    matches the replacement itself;
  - correct text that some spelling can start inside, at a word boundary, and end beyond (`Google
    Docs` with a row for `Docs Editor`) stays plain: left out, `Docs Editor` would match inside
    it and consume the text after it, which shielding cannot give back;
  - correct text left out of a query no longer shields a shorter spelling inside it, so the
    second pass restores that: using the `before` and `after` of each match (up to 40 UTF-16 units
    of its line on each side), every occurrence of a left-out replacement overlapping the match is
    treated as a match of its own: whole-word, or, for a replacement with a non-word edge that is
    searched without `wholeWord`, with a word boundary only at an edge that is a word character. Its
    exact text only: a case variant of it is still found by the rebuilt query. It sees only what
    lies within that context; a left-out replacement longer than the context is not recognised.
  The matches are merged in the order of the first-pass queries, so two rows that match one range
  win the same way as in the first pass. The result is cut at the earliest last match of a query
  that is still truncated, so it is the first changes in document order, and the review carries
  the note. When no change is left but a query is still truncated Replace terms says so instead
  of "No terms to replace": run it on a smaller section. That happens when a replacement is too
  long for the variant form or can be entered from inside, when more than 1,000 case variants of
  a replacement that are correct up to case (`go` for `Golang` → `Go`; they are matched and dropped,
  and the toast says "The first 1000 matches need no change; run Replace terms on a smaller section to reach the rest") fill the window of their query, and when shielded matches fill the
  window: the second pass still finds the `Docs` inside every left-out `Google Docs` (they are
  dropped only afterwards), so 1,000 of them leave no room for the `Docs` that is not. When the
  budget of calls or time had no room for the second pass, the toast and the note say that
  instead.
- **Replace terms** (`src/replace.ts`) calls `collectChanges` over the target's section (`node:
  context.target`) or the whole document: it merges the matches, drops those overlapping an earlier
  one (which `ui.review` refuses) and those equal to their replacement, reviews the rest with
  `ui.review(items, { title: 'Replace terms', applyLabel: 'Replace', note })` where each item is
  `{ range, replacement, label: replacement, detail: note }`, and writes the accepted items with one
  `doc.replaceText`. Past 1,000 changes it reviews the first 1,000 and sets `note` to "Showing the
  first 1000; run again for the rest"; running it again reviews the rest. The number is the count of
  items reviewed: a list cut short where a query is still truncated (for example when shielded
  matches fill its window) says "Showing the first 3; run again for the rest".
- **Find next term** (`src/find-next.ts`) uses the first-pass queries only, so it selects text that is
  already correct as well: the first match that starts at or after the end of `selection.range` (the
  document start when `selection` is `null`), else the first match of the document, with
  `ui.select(match.range)`, among the first 1,000 matches. It searches as Replace terms does (a
  small `limit` first, a truncated query searched again) and stops as soon as the first matches
  include one at or after the selection, so from the start of a large document it makes one search
  per query; past what the first 1,000 matches reach it reads about 2,000 matches to know that, and
  wraps. When the search stops early (the time budget or the calls ran out, as for Replace terms)
  and no match it knows is at or after the selection, it toasts that the search stopped early
  rather than wrap to the first term, which would skip the ones in between. A query that grows is
  allowed to grow until its last match reaches the earliest last match of a query already at 1,000
  matches (by position, so a query that ends on that query's line grows too, straight to 1,000).
  Limit: the first 1,000 matches are those of the merged list, and a query that came back
  truncated at 1,000 can hold fewer list entries than that when the matches of any other query
  (of the other case class, or of another query of its own class) overlap and replace them (`Node` ignoring case, `Node Node` matching case, on 1,200 lines of
  `Node Node`: the 1,000 matches of the first query are 500 lines, which are only 500 entries of
  the list). A selection past them would find a term in a search without limits; the command
  toasts "Found no term after the selection among the 500 terms the search could read before a query
  reached its limit of 1000 matches" instead of wrapping, since the list ends where that query
  does, not where the document does. (A document with 1,000 or more list entries, and a selection
  after the 1,000th, wraps to the first, as the first 1,000 matches are what the command
  searches.)

## Permissions and approval

| Permission | Lets the script |
|---|---|
| `doc.read` | Read the document it runs on |
| `doc.write` | Change the document it runs on |

Without `doc.read`, every read fails with `out-of-scope`; without `doc.write`, every write fails
with `out-of-scope`. MarkNode shows permissions to the user in plain language. How an extension is
approved depends on where it came from:

- **Personal folder.** Files you place there are trusted and enabled without a prompt.
- **Import.** **Import…** shows the extension's name, id, version, author, permissions and
  contributions; **Install** is the approval. Importing a newer version of an installed personal
  extension shows an update, including any permissions it adds.
- **Team.** An extension from a team library is off until each member enables it; enabling is the
  approval. If a team extension (or any installed extension) changes to request a new permission,
  it is disabled until the user approves again.
- **Built-in.** Built-in extensions need no approval; they can be disabled but not uninstalled.

An extension id can be active from only one source: Built-in wins over Team, which wins over
Personal. The exact wording of permissions in the app may change between releases.

## Limits

Limits are fixed; an extension cannot change them. A run that exceeds one is stopped and the
document is unchanged.

| Limit | Value |
|---|---|
| Script time | 5 s (time waiting in `ui.prompt`, `ui.pick` or `ui.review` is not counted) |
| Script memory | 64 MiB |
| Operation calls | 200 per run: every `doc.*` and `ui.*` call counts (`ui.toast` and `ui.select` too); `extension.readData` and `extension.readTable` do not |
| Markdown inserted | 1 MiB in total per run |
| Package size | 256 KiB |
| `ui.prompt` fields | 20 |
| `ui.pick` items | 200 |
| `ui.review` items | 1000 |
| `ui.report` Markdown | 64 KiB of UTF-8 |
| `ui.report` items | 1000 |

A run longer than 300 ms shows a "Running *command*…" status with **Cancel**.

## Undo and failure

A run is all or nothing. If it succeeds and changed the document, exactly one undo step is added,
however many `doc.*` calls it made. If it stops before its edit is committed (limit, error,
crash, cancel, a conflicting edit), the document is unchanged. If the edit was sent but MarkNode
could not confirm whether it was applied, the run fails with `outcome-unknown`: the edit may or
may not be in the document, so check it before running the command again. If the user edited
the part of the document the run changes while it ran, the run fails with `conflict`; the
failure notice offers **Run Again** when the command was started on a node.

## Error codes

Errors thrown by a `doc.*`, `ui.*` or `extension.*` call carry one of these `code`s (the `ErrorCode` type in
`types/marknode.d.ts`):

`invalid`, `not-found`, `ambiguous`, `conflict`, `stale`, `out-of-scope`, `unavailable`,
`outcome-unknown`, `too-large`, `internal`, `cancelled`.

A run that fails shows one of these codes (with the message, and for `script-error` the file,
line and column) under **Details**: the codes above, plus `limit-time`, `limit-memory`,
`limit-calls`, `limit-insert`, `crashed`, `protocol` and `script-error`.

## Packaging: `.mnext`

An extension travels as one JSON file with the extension `.mnext`:

```json
{ "format": 1, "manifest": { "…": "…" }, "files": { "scripts/summary.js": "…" } }
```

`manifest` is the package manifest and `files` maps each relative path to its UTF-8 text. A
one-file extension is packed into the same format (as a package with a single `scripts/main.js`).
**Export…** in the Extensions section writes `<id>-<version>.mnext`; importing it again gives the
same id.

The file is in **canonical form**: object keys sorted by UTF-8 byte order at every level, no
insignificant whitespace, no trailing newline. The SHA-256 of these bytes is the package hash the
app shows under **Technical details**. The manifest is written as the app re-serialises it, so
`products` is left out when it is `["marknode"]`, and `description`, `author` and empty `commands`,
`menus`, `templates`, `mindThemes` and `previewStyles` are left out when absent or empty.

`npm run build` packs every package in `examples/` (see [`pack.mjs`](pack.mjs), which mirrors the
app's canonical serialisation): after bundling it writes `<id>.mnext` beside the `manifest.json`,
holding the manifest, the manifest's scripts, templates, themes and styles, and every
`data/<name>.md`, `.json` or `.txt` file. It skips dot files and atomic-save temporaries in `data/`
(as the app's folder reader does) and refuses a manifest the app would refuse (ids, versions,
permissions, products, commands and menus), a path outside the rules above (so also a `data/` file of
another type), a file that is not UTF-8 and a result over 256 KiB. A UTF-8 byte order mark is kept. The file name has no version, so a link to it stays valid.
The committed `.mnext` files are [`example.section-tools.mnext`](examples/section-tools/example.section-tools.mnext)
and [`example.replace-terms.mnext`](examples/replace-terms/example.replace-terms.mnext).

## Installing

Open **Templates & Extensions…** and choose the **Extensions** section:

- **Import…** — pick a `.mnext` file or a one-file `.js` file. A dialog shows what it is and what
  it may do; **Install** adds it to your personal extensions.
- **Reveal Extensions Folder** — opens your personal extensions folder in the system file manager.
  Drop a one-file `.js`, or a package folder containing `manifest.json`, into it. A package folder
  must be named after its manifest `id`. MarkNode picks up additions, edits and removals while it
  is running, with no restart.

Other actions in the section: enable or disable, **Uninstall** (personal extensions), **Export…**.

## Using TypeScript

MarkNode runs JavaScript, so TypeScript is compiled before it ships. This folder is a working
setup:

- [`types/marknode.d.ts`](types/marknode.d.ts) types the API. `tsconfig.json` maps the bare
  specifier `marknode` to it (`paths`), so a script can write
  `import type { Context } from 'marknode'`. Type imports are erased, so the built `.js` has no
  import. In plain JavaScript use
  `/** @param {import('marknode').Context} context */`.
- **Outside this repository**, copy `types/marknode.d.ts` into your project and add the same
  `paths` entry (`"marknode": ["./types/marknode.d.ts"]`) to your `tsconfig.json`.
- `npm run typecheck` runs `tsc` over `examples/` and `builtin/` (JavaScript included: `allowJs`
  and `checkJs`).
- `npm run build` bundles each entry with [esbuild](https://esbuild.github.io/) into **one
  self-contained ES module**. Shared code you import from another file is inlined, which is how a
  command can use a helper even though scripts cannot import. In the output the default export may
  appear as `export { name as default }`; that is the same default export.

How the build finds entries (`build.mjs`):

- An example folder **without** `manifest.json` is a one-file extension. Each `src/<name>.ts` is
  built to `<name>.js` next to `src/`. The file must begin with the `/** @marknode … */` header;
  the build writes it first in the output, verbatim, so it stays the first block comment. The built
  file name is the extension id, so choose it deliberately.
- An example folder **with** `manifest.json` is a package. Each command's `script`
  (`scripts/<name>.js`) is built from `src/<name>.ts`. Any other file in `src/` is a shared module
  for the commands to import (such as `section.ts`).
- After bundling, every package gets its `<id>.mnext` (see [Packaging](#packaging-mnext)).
- The built `.js` files and the `.mnext` files are committed, and CI fails when a committed file
  differs from what the build produces.

## Repository layout

```
extensions/
  LICENSE                     MIT
  README.md                   this guide
  types/marknode.d.ts         the script API; generated with each release, do not edit
  builtin/                    built-in extensions that ship with MarkNode (README.md for now)
  examples/hello-world/       one-file extension: src/hello-world.ts builds to hello-world.js
  examples/section-tools/     package: manifest.json, src/*.ts built to scripts/*.js, example.section-tools.mnext
  examples/replace-terms/     package with a data file: manifest.json, data/terms.md, src/*.ts, example.replace-terms.mnext
  package.json, package-lock.json   pins typescript and esbuild
  tsconfig.json               strict TypeScript; checks the examples and built-ins
  build.mjs                   the esbuild build, then the packing of each examples/ package
  pack.mjs                    the canonical `.mnext` packer build.mjs uses
  test/                       Node tests (npm test)
```

`types/marknode.d.ts` is produced from MarkNode's own operation table when a release is prepared;
change a copy in your project if you must, but changes made here are overwritten.
