# Replace terms example package and `.mnext` packing

Verifies taskhub#1354 (spec FR-18, design "Replace terms example (FR-18)" in docstr-app): the
`example.replace-terms` package under `extensions/examples/replace-terms/` and the pack step of
`extensions/build.mjs` that writes a canonical `<id>.mnext` beside every `examples/` package.

## Scope and risk

- Behaviour under test: **Replace terms** (review, then one `replaceText`), **Find next term**
  (`ui.select`, one wrap), the dictionary `data/terms.md`, and the committed `.mnext` files.
- Risk: a generated regex the real Rust `regex` engine rejects (JavaScript is laxer), a query over
  1 KiB, a `.mnext` the app parses differently from the packer (wrong hash, not canonical), build
  output that drifts from the sources.
- Out of scope: the guide page in docstr-app's site, the app itself (it does not change).
- Coverage limits: the Linux/Windows hosts are not run; hosted CI is not consulted.

## Prerequisites

- Node 22, `npm`, from the marknode repo root: `cd extensions && npm ci`.
- For scenarios 3 and 4: a docstr-app checkout at `origin/main` (throwaway worktree), a sibling
  `karijini` worktree (with `git submodule update --init --recursive`), `appdev config --product-type marknode`,
  an empty `frontend/dist/index.html`, and `python3 scripts/build_script_host.py --stage all`. A fresh docstr-app
  worktree also needs the generated files `appdev config` and the main checkout's earlier builds leave behind
  (`src-tauri/tauri.conf.json`, `Info.plist`, `gen/`, `resources/`) and karijini's `cloud_api_client/proto` files;
  copy them from a main checkout that has built once. The `Package::parse` probe runs with `--features extensions`.
- For scenario 5: a MarkNode build with extensions (2.3.0 or newer) started on an isolated data
  directory (`KARIJINI_TEST_APP_DATA_DIR=<dir>`, `dev-isolation` build); never your own app data.

## Manual testing

### 1. Local CI equivalent and reproducible build

Proves: "`npm run build` then `git diff --exit-code` is clean"; "committed ... canonical".
Surface: backend. Exercises: `extensions/build.mjs`, `extensions/pack.mjs`, `extensions/examples/*`.

1. `cd extensions && npm ci && npm run typecheck && npm run build && npm test`. Expected: all exit 0 (the count is in the `npm test` summary), no failures.
2. `git add -A` (so new files are tracked), `npm run build` again, `git status --porcelain`.
   Expected: no `MM`/` M`/`??` lines (nothing changed by the rebuild); `git diff --exit-code` exits 0.
3. `shasum -a 256 examples/*/*.mnext examples/*/scripts/*.js` before and after a further `npm run build`.
   Expected: identical output.

### 2. Acceptance behaviour through the built scripts (fake context)

Proves every acceptance criterion except the app-side ones. Surface: backend.
Exercises: `examples/replace-terms/src/*.ts`, `scripts/*.js`, `test/replace-terms.test.mjs`.

1. `cd extensions && node --test test/replace-terms.test.mjs test/pack.test.mjs`. Expected: all pass.
2. Review the fake against `types/marknode.d.ts`: `find` options (`regex`, `wholeWord`, `caseSensitive`, `skip: 'code'`, `node`),
   `groups.byIndex` (`''` for a group that did not take part), `ui.review`/`ui.select`/`replaceText` shapes,
   and that every backslash escape written is one the Rust `regex` crate accepts (punctuation, and `\b` in the queries of replacements that begin or end with a non-word character, which are searched with `wholeWord: false`).

### 3. The app agrees with the packer

Proves: "`.mnext` files ... canonical"; "package hash matching the file's SHA-256". Surface: backend (real app crate).
Exercises: `pack.mjs`, the app's `extensions::package::Package`.

1. In the throwaway docstr-app worktree add `src-tauri/tests/probe_pack_tmp.rs` that, for each of the two files, calls
   `Package::parse(&bytes, ExtensionOrigin::Package)` and asserts `hash() == sha256(bytes)`, `canonical_bytes() == bytes`, `check_size()` ok.
2. `cd src-tauri && cargo test --features extensions --test probe_pack_tmp -- --nocapture`.
   Expected: passes; the printed hash equals `shasum -a 256` of each file; files hold exactly the manifest scripts and `data/terms.md`.

### 4. Scripts in the real script host with the real `find`

Proves: the queries are accepted by the real Rust regex `find`; the scripts run in the sandboxed guest.
Surface: backend (real `marknode-script-host` over its framed protocol, real `doc_ops_core` `find`).
Exercises: `scripts/replace.js`, `scripts/find-next.js`, `data/terms.md`.

1. Build the host (`python3 scripts/build_script_host.py --stage all`) and a bridge example in `crates/doc_ops_core/examples/`
   that reads `{text, input}` lines and prints `execute_snapshot_read("find", ...)` (`--features test-support`).
2. Drive each built script through `scripts/verify_script_host.py`'s `Host` class (see the evidence copy of `drive.py`), answering
   `doc.find` with the bridge, `readTable` from `terms.md`, `ui.review` with every item, `doc.replaceText` by applying the edits.
   Expected: `find` never errors; Replace terms offers MarkNode/GitHub/email (code fence and `E-MAIL` untouched), one `replaceText`;
   a target limits to its section; Find next term moves, wraps, and toasts "No terms found"; a table-less dictionary throws
   "The dictionary data/terms.md has no table with Find and Replace with columns"; 1200 matches review 1000 with the note;
   400 spellings take under 20 `find` calls; 1,500 wrong spellings take two runs (1,000 then 500) and a third finds nothing; `Google Docs` correct text keeps `Docs` from being proposed inside it, also when the second pass runs; on `Open Google Docs Editor Pro.` the dictionaries of the overlap shapes (an identity row for `Google Docs` with a Match case `yes` row `Docs Editor` and `Pro` → `Editor Pro`, and the same with `gdocs` → `Google Docs`, and with `EdPro` and `pro` → `PRO`) propose nothing, and `mark node; node editor; editor pro max; pro max` on `Use mark node editor pro max.` gives `Use Mark Node EPM.`. The same shapes with letters beyond ASCII behave as their ASCII analogue (the texts are split into words with the Unicode word characters of the whole-word rule, not ASCII only): `the big` → `The Big`, `oldbig` → `Big Élan`, `Pro` → `Élan Pro` on `Read the Big élan pro now.` gives `Read The Big Élan Pro now.` and nothing more on a second run; the Cyrillic `это большой` → `этот большой`, `старбол` → `Большой Офис`, `офиспро` → `Офис Про`, `Про` → `Профессионал` leaves the `Про` inside `Офис Про`; `Docs Handbuch` → `DH`, `hü` → `Handbuch Über`, `ün` → `Über Node`, `node` → `Node.js` on `Docs Handbuch Über Node` gives `DH Über Node`; a Match case `yes` identity row `Docs` → `Docs` is correct text in a query apart from the spellings; one `.net` → `.NET` row beside 250 `visual toolN` rows and 260 overlapping correct texts does not change the `A7` of `Now see A5 A6 A7 ok.`; `Pro` → `Pro Max` (Match case `yes`) over 1,500 lines of `Pro Max here` makes 4 `find` calls (the first-pass `(Pro)` query is not searched a third time in the second pass).

### 4b. Timing of large documents in the real script host

Proves: no large document ends in `limit-time` (a run may use 5 s of script time, the time waiting for `find` counted), and the
searches grow as the README says. Surface: backend (real `marknode-script-host`, real `doc_ops_core` `find`).
Exercises: `scripts/replace.js`, `scripts/find-next.js`, `src/terms.ts` (`searchAdaptively`).

1. As in scenario 4, with the bridge also built `--release` (the app's `find` is a release build; the debug bridge adds about 0.1 s per search at 10,000 lines).
2. Dictionary of 200 rows, 400 spellings (`Visual Studio Code V12` with the spellings `visual studio code v12` and `VisualStudioCodeV12`, ignore case), the shape of the shipped one.
   Document of N lines, each `<Name> and <name lowercase> and <Name>` (two of three matches are already correct), N = 600, 1000, 1200, 1500, 2000, 3000, 10000.
   Drive `replace.js` through `Host` as in scenario 4, `ui.review` accepting every item, and record per run: `find` calls, matches returned, `find` seconds, wall seconds.
3. Expected (release bridge, Apple silicon, an otherwise idle machine): every run ends `Done` with no error; 600 items at N = 600 (one per line), 1000 items from N = 1000 up, in
   document order, with the note "Showing the first 1000; run again for the rest" from N = 1200; 17 `find` calls (11 with `limit: 48`, then 6 with the limit each needs);
   2,100 to 4,700 matches returned; wall time 1.5 s at N = 600, 2.1 s at N = 1000 and 2.1 to 2.5 s from N = 1200 (`find` answered by the app's search code through a release `rt-probe-engine`; about ±0.2 s of run-to-run noise), of which
   0.33 s is the time to the first `find`: reading the dictionary (0.04 s) and building its 11 queries (0.29 s, the check that keeps overlapping texts in different queries included); the rest is carrying the matches from `find` to the script (about 0.3 ms each, 1.4 s for 4,700) and merging them
   and building the review. No run comes near the 3 s start deadline, so none stops early; there is no note at exactly 1,000 changes (N = 1,000).
   The same documents took 2.3 to 3.4 s with 21 `find` calls (11 with `limit: 48`, then 10) when the first `find` came 1.1 s after the start, 0.45 s of it in checks of each replacement against every spelling
   (`createContainsSpellingCheck`, since removed); at 10,000 lines the 21st search sometimes started after the 3 s deadline then, and that run reviewed about 300 changes with a note that the search stopped early.
   Before the growing searches the same documents ran into `limit-time` from 2,000 lines up (the first search alone returned up to 17 x 1000 matches).
   With the debug bridge (as in scenario 4) each `find` is slower, so from about 2,000 to 10,000 lines (depending on the machine's load) the run stops starting searches at 3 s (counted from the start of the command),
   reviews the first changes known (about 100 to 300; up to about 700 with the all-wrong document at 10,000 lines) with the note "Showing the first N; the search stopped early to stay within the time a command may take. Run again for the rest",
   and still ends `Done` within about 2.5 to 3.9 s: no `limit-time`.
4. The same with every line `<name lowercase> and <name lowercase> and <Name without spaces>` (all wrong): 22 `find` calls, about 2,100 matches returned, 1.5 s at 600 to 10,000 lines.
5. `find-next.js` with the selection at no selection / the middle line / the last line: 11 calls and 0.4 s from the start (0.2 s to the first `find`); 21 calls and about 1.1 s (1.1 to 1.15 s from 1,000 to 10,000 lines) when the selection is past
   what the first 1000 matches reach (the command wraps to the first match, as it did when every query was searched for 1000 matches); never an error.
6. Time to the first `find` (reading the dictionary and building the queries; `find` answered with no match, one `find` per query, no document), for a dictionary in the shape of the shipped one (`<Name>` with the spellings `<name lowercase>` and `<NameWithoutSpaces>`, 200 rows) and for larger ones;
   each is the same dictionary for every build compared. Expected (Apple silicon, an otherwise idle machine; the script host runs QuickJS in a wasm interpreter, two orders of magnitude slower than Node for this work, so a row costs about 1.1 to 1.5 ms):

   | Dictionary | `find` calls | Before (5516022) | Before (bed0b4f) | Before (002e07b) | Before (03ec009) | Now |
   | --- | --- | --- | --- | --- | --- | --- |
   | 200 rows, shipped shape (400 spellings) | 11 | 0.63 s | 1.07 s | 0.31 s | 0.33 s | 0.33 s |
   | 300 rows `microsoft product N; msproductN` | 12 | 0.73 s | 2.09 s | 0.41 s | 0.43 s | 0.43 s |
   | 400 rows, the same | 16 | 0.97 s | stopped early (3 s deadline) | 0.54 s | 0.54 s | 0.55 s |
   | 600 rows, the same | 24 (23 before) | 1.44 s | `limit-time` | 0.79 s | 0.79 s | 0.79 s |
   | 600 rows of random words starting with `s` (two spellings each) | 25 (24 before) | 1.24 s | stopped early | 0.70 s | 0.70 s | 0.71 s |
   | 1200 rows of random words (2,400 spellings) | 44 | stopped early | stopped early | 1.35 s | 1.31 s | 1.32 s |
   | 2400 rows of random words (4,800 spellings) | 87 | `limit-time` | `limit-time` | 2.68 s | 2.56 s | 2.60 s |
   | 100 rows `alphaN alphaN+1; betaN betaN+1` (every spelling holds the first word of the next) | 7 (8 before) | | | 0.17 s | 0.26 s | 0.21 s |
   | 250 rows, the same | 15 (16 before) | | | 0.35 s | 0.55 s | 0.42 s |
   | 600 rows, the same (beyond the work budget: the rest packed as it fills) | 38 | | | 0.79 s | 0.93 s | 0.93 s |

   The last three rows are the worst case of keeping overlapping texts apart (`OVERLAP_CHECK_WORK_PER_ENTRY`, 8 units of about 13 µs for each entry of the dictionary, at least `MIN_OVERLAP_CHECK_WORK`): about 0.1 ms for each entry at most, and a query more for each chain; a dictionary in which no text holds the start of another costs about 0.03 ms for each entry (a pass over its texts and a native split), none at all when every text is one word. The columns of the 5516022 and bed0b4f builds are from earlier runs; those of 002e07b, 03ec009 and now are the same dictionaries on the same idle machine, back to back (the best of two runs each).

   The pair-heavy dictionaries of the review of 03ec009, as `rows_*.json` tables (time to the first `find`, the best of two runs; Replace terms / Find next term; 03ec009 was over the 3 s start deadline or killed at the 5 s limit where a cell says `limit`):

   | Dictionary | 002e07b | 03ec009 | Now |
   | --- | --- | --- | --- |
   | 400 `pro Xn` rows and 150 `Xn pro` rows | 0.59 / 0.34 s | `limit` | 0.71 / 0.52 s |
   | 600 + 200 rows, the same shape | 0.84 / 0.48 s | `limit` | 1.01 / 0.74 s |
   | 1,500 + 499 rows with no word in common | 1.53 / 0.74 s | 1.44 / 0.80 s | 1.47 / 0.81 s |
   | 1,500 + 499 rows, a word in common | 1.53 / 0.75 s | `limit` | 1.99 / 1.15 s |
   | 30 clauses of 100 common words and 120 phrases | 0.19 / 0.12 s | `limit` | 0.25 / 0.18 s |
   | 10 clauses of 150 common words and 120 phrases | 0.16 / 0.10 s | 2.66 / 2.61 s | 0.21 / 0.15 s |
   | 30 clauses of 40 words and a `.net` row | 0.08 / 0.06 s | 0.76 / 0.73 s | 0.11 / 0.09 s |
   | one spelling of 340 times `a0` | 0.05 / 0.04 s | 1.53 / 1.53 s | 0.08 / 0.07 s |
   | five spellings of 500 times a letter | 0.06 / 0.05 s | `limit` | 0.11 / 0.10 s |

   No dictionary is `limit` now. The time to the first `find` is 0.96 to 1.3 times that of 002e07b for Replace terms and 1.09 to 1.54 times for Find next term (which has only spellings to build its queries from, so the check is a larger part of its time) for every dictionary of 0.2 s or more, and at most 0.46 s more (the 1,500 + 499 rows with a word in common); the dictionaries of 0.04 to 0.1 s take 0.02 to 0.05 s more, 0.015 s of it the larger script (46 KB against 29 KB) being compiled by the host. The check stops where its work budget does: with 8 units for each entry, a dictionary in which most texts hold the start of another has the last of them packed as the queries fill (limit 2 in the README).

   Every dictionary up to 2400 rows reaches its first `find`, and none ends in `limit-time`. The 2400 rows leave only 0.2 to 0.4 s of the 3 s start deadline, so in a large document the run stops
   before it has searched every query and the toast says so; a dictionary of 1200 rows (1.3 s) is searched in full.

### 5. In the app (manual; not run unattended)

Start at: MarkNode (2.3.0+) on an isolated data directory with a document containing `Marknode`, `Github`, `e-mail`.

1. **Tools > Templates & Extensions… > Extensions > Import…**, choose `example.replace-terms.mnext`. Expected: the preview names "Replace terms", lists both commands (**Replace terms**, **Find next term**) and the permissions `doc.read` and `doc.write`; **Install** succeeds.
2. In the editor type `/` and choose **Replace terms**. Expected: a review titled "Replace terms" lists each change (label = replacement, detail = note), apply button "Replace".
3. Press **Replace**. Expected: all accepted text replaced; one Undo reverts all.
4. Run **Find next term** from the command picker (typing `/` replaces a selected term, so after the first run use the picker or **Run Again**) repeatedly. Expected: each term is selected in turn, text already correct (`MarkNode`, `GitHub`) included, wrapping after the last; with no terms, toast "No terms found".
5. Run again for the rest: paste 1,500 lines of `Marknode`, run **Replace terms** and press **Replace**. Expected: the first review lists 1,000 changes with the note "Showing the first 1000; run again for the rest". Run it again. Expected: 500 changes, no note; after **Replace**, a third run toasts "No terms to replace".
6. Nested terms: add rows `google docs; Google docs` → `Google Docs` and `Docs` → `documents` to `terms.md`, and type `Open Google Docs and the Docs folder.` Run **Replace terms**. Expected: one change, the second `Docs`; the `Docs` inside `Google Docs` is not offered.
7. Replacements with a non-word edge: add rows `dotnet; NET` → `.NET`, `Csharp; C` → `C#` (match case `yes`) and `Yahoo; yahoo` → `Yahoo!` (match case `yes`) to `terms.md`, and type `Build with .NET and dotnet, in C# and Csharp, on Yahoo! and yahoo.` Run **Replace terms** and press **Replace**, then run it again. Expected: the first review lists `dotnet`, `Csharp` and `yahoo` only (the existing `.NET`, `C#` and `Yahoo!` are correct text and are not offered, `NET` inside `.NET` included); the second run toasts "No terms to replace".
   Case variants of a replacement: with the row `dotnet; NET` → `.NET` (Match case `no`), type `Built on ASP.net and .Net, now .NET.` Run **Replace terms**. Expected: the review lists `.net` of `ASP.net` and `.Net`, each replaced whole (the result is `Built on ASP.NET and .NET, now .NET.`, never `..NET`), and a second run toasts "No terms to replace". The row `Node; NodeJS; node js` → `Node.js` on `Install node.js` replaces `node.js` whole (`Node.js`, never `Node.js.js`). With Match case `yes` the replacement is exact: `.Net` is left alone.
8. **Data > terms.md > Open**, delete the table, save, run either command. Expected: failure message "The dictionary data/terms.md has no table with Find and Replace with columns".

## Cleanup

Remove the probe worktrees (`git worktree remove --force`), isolated data directories, and temporary test files.
