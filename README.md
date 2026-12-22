# overtree

A Mac desktop app for working on Overleaf (and any git-hosted) LaTeX projects locally: edit, build and read the PDF side by side, compare versions, and sync with co-authors — without opening Overleaf.

Built with [Tauri 2](https://tauri.app): a Rust backend (`src-tauri/src/lib.rs`) and a vanilla TypeScript frontend (`src/`, CodeMirror 6 and pdf.js).

## Features

- **Projects.** Clone from an Overleaf link (`overleaf.com/project/<id>`) or any git URL. Projects are listed with their authors (from git and Overleaf's history), tags, your own groups, and what changed since you last looked. Every project is fetched in the background at start-up.
- **Editor and PDF.** Build with pdfLaTeX, XeLaTeX, LuaLaTeX or LaTeX: a quick single pass (⌘↵; a full build the first time, and always for LaTeX) or a full latexmk build (⇧⌘↵). Nothing is rebuilt when no input changed. Double-click a word in the PDF to jump to its source; selecting source text marks it in the PDF. Notes and highlights on the PDF, search across the project (⇧⌘F) and in the PDF (⌘F), spell check, autosave.
- **Compare.** Any two versions — git commits, Overleaf history versions, or your uncommitted working tree — as a word-level list of changes with the new PDF marked. Restore a whole version or a single file from there.
- **Sync.** One button: commit (with a generated message), fetch, merge, push. Edits to different words of the same paragraph are merged automatically; real conflicts get *Keep mine / Keep theirs / Keep both* in the editor. Optional auto-sync when you pause typing. Sync refuses to publish new files that look like keys, secrets or TeX build output.
- **Sandboxed TeX.** latexmk and the engines run under `sandbox-exec`: no network, no writes outside the project and the app's TeX cache, no reads elsewhere in your home folder (only your TeX and font folders), so no tokens or browser cookies, and a 10-minute limit.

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
