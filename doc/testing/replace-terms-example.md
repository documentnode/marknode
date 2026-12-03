# Replace terms example package and `.mnext` packing

Verifies taskhub#1354 and taskhub#1367 (spec FR-18, design "Replace terms example (FR-18)" in docstr-app; the example searches with `doc.findTerms`): the
`example.replace-terms` package under `extensions/examples/replace-terms/` and the pack step of
`extensions/build.mjs` that writes a canonical `<id>.mnext` beside every `examples/` package.

## Scope and risk

- Behaviour under test: **Replace terms** (review, then one `replaceText`), **Find next term**
  (`ui.select`, one wrap), the dictionary `data/terms.md`, and the committed `.mnext` files.
- Risk: a term list `doc.findTerms` refuses (over 10,000 terms, 1 MiB, 1,024 bytes a text, or empty), a `.mnext` the app parses differently from the packer (wrong hash, not canonical), build
  output that drifts from the sources.
- Out of scope: the guide page in docstr-app's site. The app side of #1367 (the `findTerms` operation in docstr-app) is exercised by scenarios 4 and 5, not changed here.
- Coverage limits: the Linux/Windows hosts are not run; hosted CI is not consulted.

## Prerequisites

- Node 22, `npm`, from the marknode repo root: `cd extensions && npm ci`.
- For scenarios 3 and 4: a docstr-app checkout with `doc.findTerms` (the branch `1367-native-find-terms`, or `main` once jiakuan/docstr-app#398 has merged; a throwaway worktree), a sibling
  `karijini` worktree (with `git submodule update --init --recursive`), `appdev config --product-type marknode`,
  an empty `frontend/dist/index.html`, and `python3 scripts/build_script_host.py --stage all`. A fresh docstr-app
  worktree also needs the generated files `appdev config` and the main checkout's earlier builds leave behind
  (`src-tauri/tauri.conf.json`, `Info.plist`, `gen/`, `resources/`) and karijini's `cloud_api_client/proto` files;
  copy them from a main checkout that has built once. The `Package::parse` probe runs with `--features extensions`.
- For scenario 5: a MarkNode build with extensions and `doc.findTerms` (2.4.0 or newer) started on an isolated data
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
2. Review the fake against `types/marknode.d.ts` and the `findTerms` contract: terms `{ id, text, wholeWord, matchCase }` (every term `wholeWord: true`, `id` the list index),
   options `skip: 'code'`, `node`, `from`, `limit`; matches `{ range, text, before, after, node, termId }`, `truncated`; the fake applies the leftmost greedy selection
   (earliest start, then longest, then earliest term), whole-word half-boundaries at word-character edges, case folding per character, the input limits (10,000 terms, 1 MiB, 1,024 bytes a text, no line break),
   and `ui.review`/`ui.select`/`replaceText` shapes. Expected: one `findTerms` call for a dictionary of 2,400 terms; `from` set to the end of the last match when the result is `truncated`;
   1,000 correct texts then 5 wrong ones review the 5 (2 calls); 198 calls at most, and the "stopped early" messages past the call or time budget.

### 3. The app agrees with the packer

Proves: "`.mnext` files ... canonical"; "package hash matching the file's SHA-256". Surface: backend (real app crate).
Exercises: `pack.mjs`, the app's `extensions::package::Package`.

1. In the throwaway docstr-app worktree add `src-tauri/tests/probe_pack_tmp.rs` that, for each of the two files, calls
   `Package::parse(&bytes, ExtensionOrigin::Package)` and asserts `hash() == sha256(bytes)`, `canonical_bytes() == bytes`, `check_size()` ok.
2. `cd src-tauri && cargo test --features extensions --test probe_pack_tmp -- --nocapture`.
   Expected: passes; the printed hash equals `shasum -a 256` of each file; files hold exactly the manifest scripts and `data/terms.md`.

### 4. Scripts in the real script host with the real `findTerms`

Proves: the term lists are accepted by the real `findTerms`; the scripts run in the sandboxed guest.
Surface: backend (real `marknode-script-host` over its framed protocol, real `doc_ops_core` `findTerms`).
Exercises: `scripts/replace.js`, `scripts/find-next.js`, `data/terms.md`.

1. Build the host (`python3 scripts/build_script_host.py --stage all`) and a bridge example in `crates/doc_ops_core/examples/`
   that reads `{text, input}` lines and prints `execute_snapshot_read("findTerms", ...)` (`--features test-support`).
2. Drive each built script through `scripts/verify_script_host.py`'s `Host` class (see the evidence copy of `drive.py`), answering
   `doc.findTerms` with the bridge, `readTable` from `terms.md`, `ui.review` with every item, `doc.replaceText` by applying the edits.
   Expected: `findTerms` never errors; Replace terms offers MarkNode/GitHub/email (code fence and `E-MAIL` untouched), one `replaceText`;
   a target limits to its section; Find next term moves, wraps, and toasts "No terms found"; a table-less dictionary throws
   "The dictionary data/terms.md has no table with Find and Replace with columns"; 1200 matches review 1000 with the note;
   400 spellings take one `findTerms` call; 1,500 wrong spellings take two runs (1,000 then 500) and a third finds nothing; `Google Docs` correct text keeps `Docs` from being proposed inside it, in a document of more than 1,000 matches too (a second call with `from`); on `Open Google Docs Editor Pro.` the dictionaries of the overlap shapes (an identity row for `Google Docs` with a Match case `yes` row `Docs Editor` and `Pro` → `Editor Pro`, and the same with `gdocs` → `Google Docs`, and with `EdPro` and `pro` → `PRO`) propose nothing, and `mark node; node editor; editor pro max; pro max` on `Use mark node editor pro max.` gives `Use Mark Node EPM.`. The same holds behind many rows: 72 real Microsoft and Azure product names with one lower-case spelling each, and `explorer` → `File Explorer`, leave `Open Microsoft Azure Storage Explorer to browse blobs.` and `Install Microsoft Azure DevOps Server today.` unchanged. The same shapes with letters beyond ASCII behave as their ASCII analogue (the whole-word rule uses the Unicode word characters): `the big` → `The Big`, `oldbig` → `Big Élan`, `Pro` → `Élan Pro` on `Read the Big élan pro now.` gives `Read The Big Élan Pro now.` and nothing more on a second run; a Match case `yes` identity row `Docs` → `Docs` is correct text; `Pro` → `Pro Max` (Match case `yes`) over 1,500 lines of `Pro Max here` followed by 5 lines of `Pro alone` makes 2 `findTerms` calls and reviews the 5. Replacements with a non-word edge (`.NET`, `C#`, `Yahoo!`) are found standing alone, at a line start and end, and nothing inside them is proposed. `Bora Bora Bora` style self-overlap: the leftmost correct text wins (see the README). A spelling lying inside its own row's replacement is never proposed, however the matches overlapped: `Microsoft Teams` → `Microsoft Teams` with `Rooms` → `Teams Rooms` on `Open Microsoft Teams Rooms now.`; `Bora Bora` → `Bora Bora` and `Bora island` → `Bora Bora island` (both Match case `yes`) on `Fly to Bora Bora Bora island now.`; `dotnetx` → `.NET Core` with `Apps` → `Core Apps` on `Use .NET Core Apps now.`; `Pro Pro` → `Pro Pro Pro` on `Use Pro Pro Pro now.` all propose nothing (toast "No terms to replace"), while `Open MyTeams Rooms now.` with the first pair still proposes `Rooms` → `Teams Rooms` (the `Teams` there continues a word). A dictionary of 6,000 rows (12,000 search terms) makes Replace terms fail with "The dictionary data/terms.md needs 12000 search terms (spellings and replacements), over the 10000 limit; remove some rows" and no `findTerms` call (Find next term needs only the 6,000 spellings and works); 1,100 rows of 1,000-byte spellings fail with "... needs 1109880 bytes of search terms ... over the 1048576 byte limit; remove some rows", also with no call. Find next term with no selection and no match makes exactly one `findTerms` call (with a selection, two: the second wraps); with the cursor inside `Mark Node` (rows `Mark Node` → `MarkNode`, `Node` → `Node.js`) at column 3 it selects `Node` (columns 5 to 9), a shorter term that starts after the cursor. Limit seen in the real host: a dictionary whose spellings and replacements are both about 900 bytes long (600 rows, 1.08 MB) takes over 5 s to build in the guest, so the run ends "Script took longer than 5 s" before the limit message; the byte-limit message appears when the spellings are long and the replacements short.

### 4b. Timing of large documents in the real script host

Proves: no large document ends in `limit-time` (a run may use 5 s of script time, the time waiting for `findTerms` counted). Surface: backend (real `marknode-script-host`, real `doc_ops_core` `findTerms`, release build).
Exercises: `scripts/replace.js`, `scripts/find-next.js`, `src/terms.ts` (`collectChanges`).

Measured for taskhub#1367 (2026-12-03, macOS arm64, release bridge, real host, after the review repairs; driver `s4/drive.py` in the evidence directory): 200-row dictionary 0.8 / 1.2 / 1.4 / 1.4 s wall for 600 / 1000 / 3000 / 10000 lines, 1200 rows 1.9 / 2.4 / 2.6 / 2.7 s, 2400 rows (4800 spellings) 3.7 s on 10000 lines; `findTerms` itself 8 to 54 ms in total per run (2 to 4 calls); the wall time is the script reading the dictionary and building the term list in the guest, not the host's search (an earlier guest measurement with 1,200 rows split a run into about 20% reading the dictionary, 60% building the list and 20% serialising it per call). 1200 rows with every one of 10000 lines a change: 2 calls, 1000 items, 2.1 s. `find-next.js` on 10000 lines: 1 call, 0.67 to 0.70 s for no selection, middle and last. No run errored or exceeded 5 s.

1. As in scenario 4, with the bridge built `--release`.
2. Dictionaries of 200 rows (400 spellings, the shape of the shipped one), 1200 rows (2,400 spellings) and 2400 rows of random words; documents of N lines, each `<Name> and <name lowercase> and <Name>` (two of three matches already correct), N = 600, 1000, 3000, 10000.
   Drive `replace.js` through `Host` as in scenario 4, `ui.review` accepting every item, and record per run: `findTerms` calls, matches returned, `findTerms` seconds, wall seconds.
3. Expected: every run ends `Done` with no error; a document of N lines holds 3 N matches, so `ceil(3 N / 1000)` calls at most (one call up to 333 lines), fewer when 1,001 changes are known first; 1,000 items from N = 1000 up with the note "Showing the first 1000; run again for the rest";
   the dictionary is one call whatever its size (2,400 spellings well inside the 10,000 terms and 1 MiB limits); time to the first `findTerms` is the time to read the dictionary and build the list (the guest costs about 1 ms for each row; a dictionary of 2,400 rows reaches the time limit, 1,200 rows run comfortably); no run starts a call after the 3 s start deadline except by the message "stopped early".
4. `find-next.js` with the selection at no selection / the middle line / the last line: one `findTerms` call (`from` the selection end, `limit: 1`) and one `ui.select`; a selection after the last match of the document makes a second call without `from` and wraps to the first; a selection after the 1,000th match still selects the next term in one call.

### 5. In the app (manual; not run unattended)

Start at: MarkNode (2.4.0+) on an isolated data directory with a document containing `Marknode`, `Github`, `e-mail`.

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
