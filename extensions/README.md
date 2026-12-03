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
| `doc.findTerms(terms, options?)` | `doc.read` | Searches the document for many literal texts in one call and returns the matches in document order, in the document or one `node`'s section. `terms` is 1 to 10,000 entries `{ id, text, wholeWord?, matchCase? }` (`id` echoed back as `termId`, 1 to 256 bytes and not necessarily unique; `text` 1 to 1,024 bytes without a line break; at most 1 MiB of text in all). A match never spans lines. `matchCase` false compares as `find` does without `caseSensitive`; `wholeWord` requires no word character beside the match at an edge of the text that is a word character, so a text such as `.NET`, `C#` or `Yahoo!` gets the boundary only at its word-character edge. The scan is leftmost and greedy: the earliest start wins, then the longest text, then the earlier term in the list, and the next match starts at the end of the last one, so matches never overlap and a term inside a longer match is not reported. Each match has its `range`, `text`, up to 40 UTF-16 code units of the line `before` and `after`, `node` and `termId`, with no capture groups. `skip: 'code'` searches only prose; `from` (a text position) starts the scan there, so passing the `range.end` of the last match of a `truncated` result continues exactly where an unlimited scan would go on; `limit` (1 to 1000, default 1000) caps the matches and sets `truncated` |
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
a dictionary after the user has reviewed each change, and selects the next term. It uses `doc.findTerms`,
`doc.replaceText`, `selection`, `ui.review`, `ui.select` and a data file:

- **The dictionary is a data file.** [`data/terms.md`](examples/replace-terms/data/terms.md) holds a
  table with the columns `Find` (spellings separated by `;`), `Replace with`, `Match case` (`yes` or
  not) and `Note`. `loadTerms` in [`src/terms.ts`](examples/replace-terms/src/terms.ts) reads it with
  `extension.readTable('terms.md')`; a user edits it with **Data → Open** in the Extensions section,
  and the next run uses it. Without a `Find` and `Replace with` table the commands throw "The
  dictionary data/terms.md has no table with Find and Replace with columns".
- **One `findTerms` call for the whole dictionary.** `buildReplaceSearch` and `buildFindNextSearch` turn the
  dictionary into one list of terms, each `wholeWord: true`, `matchCase` as its row says, with the
  index in the list as its `id`; a table of entries maps each `id` back to its row. Replace terms
  also lists each row's replacement, so a row counts as its spellings plus its replacement. The
  limits of one call are 10,000 terms, 1 MiB of text and 1,024 bytes a text: a dictionary over the first
  two throws a message naming data/terms.md and the counts ("needs N search terms (spellings and
  replacements), over the 10000 limit; remove some rows"), and a spelling over 1,024 bytes throws a message
  naming it; a replacement over that is simply not searched as correct text. The run's 5 s of script time
  is the practical limit: about 1,200 rows run comfortably, and 2,400 rows reach the time limit (reading the
  table, building the list and sending it to the host are all time spent before the first result).
- **The order of the list is the tie-break.** At one range the earlier term wins, so the list holds, for the Match case
  `no` rows then for the Match case `yes` rows: the spellings; then the correct text (the spellings that are their
  row's replacement, `Marknode` for `MarkNode`, then the replacements); then the replacements that start or end with
  punctuation. The first row that has a spelling keeps it (the same text again, or for Match case `no` text that differs only by
  case, belongs to the first row). Replace terms also searches every row's replacement as correct text: for a
  Match case `no` row as an implicit spelling searched without regard to case, so a case variant such as
  `node.js` is matched whole and proposed as `Node.js` instead of being searched for `node`; for a Match case
  `yes` row exactly. An implicit spelling's match is proposed only where a spelling of its row lies inside it
  (whole-word, without regard to case, in the `before` and `after` the match carries): `.Net` has the
  spelling `NET`, so it becomes `.NET`, but the `.net` of `help@example.net` has none of `dotnet`, and `go` for
  `Golang` → `Go` has none, so they are left alone: they are correct up to case, and still shield what they
  cover. A match that is correct up to case also yields at its range to a later term that matches the same range
  and is not: with `WiFi` → `Wi-Fi` and the Match case `yes` row `WI-FI` → `Wi-Fi`, the `WI-FI` of a text is
  replaced.
- **Longer correct text shields a shorter spelling.** The scan keeps the leftmost match and, at one start, the longest,
  and never reports a term inside the match it kept, so the correct `Google Docs` (a spelling of its own row, an
  identity row such as `Google Docs` → `Google Docs`, or the replacement of another row) keeps a row for `Docs` from
  proposing a change inside it. Only then are matches equal to their replacement, and those correct up to case, dropped. Nothing
  needs to be kept apart from anything else, so `Node`, `NodeJS` and `node js` → `Node.js` leave the `Node.js`
  already in the document alone, and once the changes are accepted a run again proposes nothing. Because the matches are leftmost,
  a correct text that overlaps itself or another text that starts inside it is found at its first start only: with `Bora Bora`
  → `Bora Bora` and `Bora` → `BORAX` on `Fly to Bora Bora Bora`, the first two are the correct text and the third `Bora` is
  proposed.
- **A spelling inside its own row's replacement is not proposed.** Where the replacement of the row stands over
  the match, whole-word (at an edge that is a word character) and exactly as written, within the 40 characters of
  `before` and `after` the match carries, the match is correct text that an earlier overlapping match took the start
  of, and it is left alone: with `Microsoft Teams` → `Microsoft Teams` and `Rooms` → `Teams Rooms`, the `Teams` of
  `Microsoft Teams Rooms` is not turned into `Microsoft Teams Teams Rooms`. A replacement that reaches beyond the 40
  characters is not recognised.
- **A replacement with punctuation at an edge** (`.NET`, `C#`, `Yahoo!`) needs no special search: `wholeWord`
  asks for a boundary only at an edge that is a word character, so `NET` → `.NET` leaves a `.NET` already in the
  document alone instead of turning it into `..NET`. The same holds for a spelling that starts or ends with
  punctuation, which matches wherever it stands. A replacement made of punctuation only (`—`, `&`) matches every occurrence of
  it: prefer a replacement with a word in it.
- **Replace terms** (`src/replace.ts`) calls `collectChanges` over the target's section (`node:
  context.target`) or the whole document with `skip: 'code'`. A call returns at most 1,000 matches, correct text
  included, so while the result is `truncated` and 1,000 changes or fewer are known it calls again with `from` set to the end of
  the last match: 1,000 correct texts followed by 5 wrong ones still review the 5. It reads on until it knows
  1,001 changes (so a run with exactly 1,000 carries no note: nothing more remains). It drops the matches that need no
  change, reviews the rest with `ui.review(items, { title: 'Replace terms', applyLabel: 'Replace', note })` where each item is
  `{ range, replacement, label: replacement, detail: note }`, and writes the accepted items with one
  `doc.replaceText`. Past 1,000 changes it reviews the first 1,000 and sets `note` to "Showing the first
  1000; run again for the rest"; running it again reviews the rest. A run may make 200 operation calls and keeps two for
  the review and the write, and no call starts 3 s after the command started (the clock starts when the command does,
  before the dictionary is read): past either the changes found so far are the first ones, and the review says which limit stopped
  the search ("the search stopped early to stay within the time a command may take", or "the number of
  operation calls a command may make"); with no change found a toast says so instead of "No terms to replace". A
  document needs about one call for each 1,000 matches, correct text included.
- **Find next term** (`src/find-next.ts`) searches the spellings only, so it selects text that is
  already correct as well. Because the scan restarts exactly at a match end, one call with
  `{ skip: 'code', from: <end of selection.range>, limit: 1 }` returns the first match that starts at or after the selection
  (the document start when `selection` is `null`), however far into the document it is; with none, a second call
  without `from` wraps to the first match of the document, and with neither the toast is "No terms found". It selects the
  match with `ui.select(match.range)`. It does not search replacements, because a replacement is not a spelling. The search starts at the end of the selection,
  so with the cursor inside a longer match it can select a shorter term inside it: with rows `Mark Node` and `Node` and the
  cursor in the middle of `Mark` it selects `Node` before the `Mark Node` that surrounds it. With no selection it makes
  one call and does not wrap.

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
