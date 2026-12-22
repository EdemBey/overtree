# overtree

A Mac desktop app for working on Overleaf (and any git-hosted) LaTeX projects locally: edit, build and read the PDF side by side, compare versions, and sync with co-authors — without opening Overleaf.

Built with [Tauri 2](https://tauri.app): a Rust backend (`src-tauri/src/lib.rs`) and a vanilla TypeScript frontend (`src/`, CodeMirror 6 and pdf.js).

![overtree: source on the left, the PDF it builds on the right; text selected in the source is marked in the PDF, which also holds a highlight and a note](docs/screenshots/editor.png)

## Features

- **Projects.** Clone from an Overleaf link (`overleaf.com/project/<id>`) or any git URL. Projects are listed with their authors (from git and Overleaf's history), tags, your own groups, and what changed since you last looked. Every project is fetched in the background at start-up.
- **Editor and PDF.** Build with pdfLaTeX, XeLaTeX, LuaLaTeX or LaTeX: a quick single pass (⌘↵; a full build the first time, and always for LaTeX) or a full latexmk build (⇧⌘↵). Nothing is rebuilt when no input changed. Double-click a word in the PDF to jump to its source; selecting source text marks it in the PDF. Notes and highlights on the PDF, search across the project (⇧⌘F) and in the PDF (⌘F), spell check, autosave.
- **Compare.** Any two versions — git commits, Overleaf history versions, or your uncommitted working tree — as a word-level list of changes with the new PDF marked. Restore a whole version or a single file from there.
- **Sync.** One button: commit (with a generated message), fetch, merge, push. Edits to different words of the same paragraph are merged automatically; real conflicts get *Keep mine / Keep theirs / Keep both* in the editor. Optional auto-sync when you pause typing. Sync refuses to publish new files that look like keys, secrets or TeX build output.
- **Sandboxed TeX.** latexmk and the engines run under `sandbox-exec`: no network, no writes outside the project and the app's TeX cache, no reads elsewhere in your home folder (only your TeX and font folders), so no tokens or browser cookies, and a 10-minute limit.

## Screenshots

**What a fetch brought.** Compare lists a co-author's changes word by word, each under its section, and marks them in the new PDF.

![Compare: what two co-authors changed since the last look, listed as words added and removed, and marked in the new PDF](docs/screenshots/compare-fetch.png)

**Your own edits against the last commit,** with the old PDF beside the new one (light theme).

![Compare with the old and the new PDF side by side: removed words in red, added words in green](docs/screenshots/compare.png)

**What is new, and from whom.** The line over the list and the chip on a card name the co-authors whose commits you haven't seen.

![The project list in the light theme: "New since you last looked" and an "N new" chip on each card](docs/screenshots/news.png)

**Groups.** Sort projects into your own groups; fold a group, or drag a card past a header to move it.

![The project list in groups: Thesis, Papers, Grants, Teaching](docs/screenshots/groups.png)

![A card dragged from the Papers group into Grants](docs/screenshots/group-drag.gif)

**Graph.** Projects (squares) and their co-authors (circles): a shared person pulls projects together.

![The co-author graph](docs/screenshots/graph.png)

**Highlights and notes** on the PDF, listed in the Highlights menu.

![The Highlights menu open over the PDF, listing highlights with their notes, and a note of its own](docs/screenshots/highlights.png)

**Source and PDF follow each other.** Text selected in the source is marked in the PDF; double-click a word in the PDF to land on it in the source.

![A sentence selected in the source and marked in the PDF](docs/screenshots/selection.png)

**Sync** commits (with a message written from the changes), fetches, merges and pushes. With Auto-sync on, a badge sits beside the button.

![The status line after a Sync: committed, got 2 commits from the server, pushed; the PDF already shows the co-authors' changes](docs/screenshots/sync.png)

**Conflicts** are settled in the editor: *Keep mine*, *Keep theirs* or *Keep both*, with only the words that differ lit. Edits to different words of one paragraph never get this far.

![A conflict block in the editor with Keep mine, Keep theirs and Keep both above it](docs/screenshots/conflict.png)

**Search** all files with ⇧⌘F, and the PDF with ⌘F.

![Project search results above the editor](docs/screenshots/search.png)

![Find in the PDF: every match marked, the current one in orange](docs/screenshots/find-pdf.png)

**Light theme,** with the Files pane folded away.

![The editor and PDF in the light theme, the Files pane folded](docs/screenshots/light.png)

These are made by `node docs/screenshots/make/shots.mjs`: the real front end in headless Chromium on a stand-in backend with real git and TeX, working on a made-up demo paper (`docs/screenshots/make/demo/`). Everything in them is fictional. The top of that script says what it needs.

## Requirements

- macOS
- [MacTeX](https://www.tug.org/mactex/) (or a TeX Live installed outside your home folder, with `latexmk` and `synctex`)
- git
- For Overleaf projects: Overleaf's git integration and a git token (Overleaf → Account settings). *Connect Overleaf* signs in once in an app window, so the app can read Overleaf's history: who edited what, and older versions for Compare.

## Develop

Needs Node (a version that runs `.ts` files directly, for the tests) and Rust.

```sh
npm install
npm run tauri dev      # run the app
npm test               # frontend tests (node --test)
cd src-tauri && cargo test   # backend tests; some run real latexmk and git
npm run tauri build    # release build
```

## Where things are kept

| What | Where |
|---|---|
| Project list, groups, tags | `~/Library/Application Support/dev.overtree.overtree/config.toml` |
| Git tokens, Overleaf session | `tokens.toml` next to it (mode 0600) |
| TeX's font and Lua caches | `~/Library/Caches/dev.overtree.overtree/tex` |
| Build output, SyncTeX data | `<project>/.cache/` |
| PDFs of committed versions | `<project>/builds/` (the 20 most recent) |
| Notes and highlights | `<project>/.overtree/notes.json` |

`.cache/`, `builds/` and `.overtree/` are kept out of git through `.git/info/exclude`; the project's own `.gitignore` is never changed.
