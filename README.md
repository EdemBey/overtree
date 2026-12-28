<p align="center">
  <img src="src-tauri/icons/icon.png" width="112" alt="">
</p>

<h1 align="center">OverTree</h1>

<p align="center">
  <b>Your Overleaf projects, on your desktop.</b><br>
  Edit LaTeX locally with the PDF beside the source, compare any two versions word by word,<br>
  and sync with co-authors in one button, without opening Overleaf.
</p>

<p align="center">
  <a href="https://edembey.github.io/overtree/"><img alt="Website" src="https://img.shields.io/badge/website-edembey.github.io%2Fovertree-4a55a2?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAxMjggMTI4Ij48ZyBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iOSIgc3Ryb2tlLWxpbmVjYXA9InJvdW5kIiBmaWxsPSJub25lIj48cGF0aCBkPSJNNjQgMTEyVjMyIi8%2BPHBhdGggZD0iTTY0IDg4YzAtMTQtMjgtMTQtMjgtMzIiLz48cGF0aCBkPSJNNjQgNzBjMC0xMiAyOC0xMiAyOC0yOCIvPjwvZz48ZyBmaWxsPSJub25lIiBzdHJva2U9IiNmZmYiIHN0cm9rZS13aWR0aD0iOCI%2BPGNpcmNsZSBjeD0iNjQiIGN5PSIyNCIgcj0iMTEiLz48Y2lyY2xlIGN4PSIzNCIgY3k9IjQ4IiByPSIxMSIvPjxjaXJjbGUgY3g9Ijk0IiBjeT0iMzYiIHI9IjExIi8%2BPC9nPjxjaXJjbGUgY3g9IjY0IiBjeT0iMTEyIiByPSIxMSIgZmlsbD0iI2ZmZiIvPjwvc3ZnPg%3D%3D"></a>
  <a href="https://github.com/EdemBey/overtree/releases/latest"><img alt="Download" src="https://img.shields.io/github/v/release/EdemBey/overtree?style=for-the-badge&label=download&color=4a55a2&logo=github&logoColor=white"></a>
  <a href="https://github.com/EdemBey/overtree/releases"><img alt="Downloads" src="https://img.shields.io/github/downloads/EdemBey/overtree/total?style=for-the-badge&label=downloads&color=4a55a2&logo=github&logoColor=white"></a>
  <a href="https://edembey.github.io/overtree/#download"><img alt="Platforms" src="https://img.shields.io/badge/macOS%20%C2%B7%20Windows%20%C2%B7%20Linux-4a55a2?style=for-the-badge&label=runs%20on"></a>
  <a href="https://revolut.me/banan"><img alt="Buy me a coffee" src="https://img.shields.io/badge/buy%20me%20a%20coffee-f5a524?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI%2BPHBhdGggZmlsbD0iI2ZmZiIgZD0iTTQgMjF2LTJoMTZ2MnptNC00cS0xLjY1IDAtMi44Mi0xLjE3VDQgMTNWM2gxNnEuODMgMCAxLjQxLjU5VDIyIDV2M3EwIC44My0uNTkgMS40MVQyMCAxMGgtMnYzcTAgMS42NS0xLjE3IDIuODNUMTQgMTd6bTEwLTloMlY1aC0yeiIvPjwvc3ZnPg%3D%3D&logoColor=white"></a>
</p>

<p align="center">
  <a href="https://edembey.github.io/overtree/">Website</a> ·
  <a href="#download--build">Install</a> ·
  <a href="#features">Features</a> ·
  <a href="https://edembey.github.io/overtree/docs.html">Documentation</a> ·
  <a href="https://github.com/EdemBey/overtree/releases">Releases</a> ·
  <a href="#support">Support</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/editor.png">
  <img alt="OverTree: source on the left, the PDF it builds on the right; text selected in the source is marked in the PDF, which also holds a highlight and a note" src="site/shots/light/editor.png">
</picture>

A desktop app (macOS, Linux, Windows) for working on Overleaf (and any git-hosted) LaTeX projects locally: edit, build and read the PDF side by side, compare versions, and sync with co-authors — without opening Overleaf.

Built with [Tauri 2](https://tauri.app): a Rust backend (`src-tauri/src/lib.rs`) and a vanilla TypeScript frontend (`src/`, CodeMirror 6 and pdf.js).

## What it does

- **Keeps all your LaTeX projects in one list:** Overleaf projects and any git-hosted ones, with who changed what since you last looked, your own groups, and a graph of co-authors.
- **Edits and builds them locally,** with the PDF beside the source; each one points to the other.
- **Compares any two versions** word by word, and restores a whole version or a single file.
- **Syncs with co-authors in one button.** Edits to different words of one paragraph merge by themselves.
- **Keeps the `.bib` up to date from Zotero,** and finds, cites, adds and edits sources without leaving the editor.
- **Highlights and notes on the PDF,** and search across the project and in the PDF.
- **Runs TeX in a sandbox** on macOS.

## Features

### Projects

Clone from an Overleaf link (`overleaf.com/project/<id>`) or any git URL. Projects are listed with their authors (from git and Overleaf's history), tags, your own groups, and what changed since you last looked. Every project is fetched in the background at start-up.

**What is new, and from whom.** The line over the list and the chip on a card name the co-authors whose commits you haven't seen.

![The project list in the light theme: "New since you last looked" and an "N new" chip on each card](docs/screenshots/news.png)

**Groups.** Sort projects into your own groups; fold a group, or drag a card past a header to move it.

![The project list in groups: Thesis, Papers, Grants, Teaching](docs/screenshots/groups.png)

![A card dragged from the Papers group into Grants](docs/screenshots/group-drag.gif)

**Graph.** Projects (squares) and their co-authors (circles): a shared person pulls projects together.

![The co-author graph](docs/screenshots/graph.png)

### Editor and PDF

Build with pdfLaTeX, XeLaTeX, LuaLaTeX or LaTeX: a quick single pass (⌘↵, Ctrl+Enter on Linux and Windows; a full build the first time, and always for LaTeX) or a full latexmk build (⇧⌘↵, Ctrl+Shift+Enter). Nothing is rebuilt when no input changed. Spell check and autosave.

**Source and PDF follow each other.** Text selected in the source is marked in the PDF; double-click a word in the PDF to land on it in the source.

![A sentence selected in the source and marked in the PDF](docs/screenshots/selection.png)

**Search** all files with ⇧⌘F (Ctrl+Shift+F), and the PDF with ⌘F (Ctrl+F).

![Project search results above the editor](docs/screenshots/search.png)

![Find in the PDF: every match marked, the current one in orange](docs/screenshots/find-pdf.png)

**Light theme,** with the Files pane folded away. Each pane folds.

![The editor and PDF in the light theme, the Files pane folded](docs/screenshots/light.png)

### Highlights and notes

Select text in the PDF to highlight it or leave a note; the Highlights menu lists them all.

![The Highlights menu open over the PDF, listing highlights with their notes, and a note of its own](docs/screenshots/highlights.png)

### Zotero

Link a project to a Zotero collection with the *Zotero* button in the status bar; *Update* there brings its papers into the project's `.bib`, and the next Sync publishes them. It works with any git project and needs no Zotero link on Overleaf.

- **Every co-author links their own Zotero.** Entries that are not from your collection are never changed or removed. A paper that is already in the `.bib` (same DOI, or same title, year and first author) keeps its key, so no `\cite` breaks, and its text, until its details change in your Zotero.
- ***Find, cite or add a source*** in the same menu searches the collection and the rest of its library. A click cites a source at the cursor; *Edit* changes it in Zotero. Paste a DOI or an arXiv link to add a paper with its details from doi.org.
- **For coding agents,** `.overtree/sources.json` lists each key with its title, authors, DOI, abstract and the path of its PDF, when Zotero's default data folder on this computer has it. It is not committed, so point your agent to it.

Good to know: subcollections are not included; a paper removed from Zotero stays in the `.bib`. If Overleaf itself made the `.bib` from Zotero, expect that link to be lost when OverTree publishes the file: from then on, update it here.

### Compare

Any two versions — git commits, Overleaf history versions, or your uncommitted working tree — as a word-level list of changes with the new PDF marked. Restore a whole version or a single file from there.

**What a fetch brought.** A co-author's changes, word by word, each under its section, and marked in the new PDF.

![Compare: what two co-authors changed since the last look, listed as words added and removed, and marked in the new PDF](docs/screenshots/compare-fetch.png)

**Your own edits against the last commit,** with the old PDF beside the new one.

![Compare with the old and the new PDF side by side: removed words in red, added words in green](docs/screenshots/compare.png)

### Sync

One button: commit (with a message written from the changes), fetch, merge, push. Optional auto-sync when you pause typing; a badge beside the button shows it is on. Sync refuses to publish new files that look like keys, secrets or TeX build output.

![The status line after a Sync: committed, got 2 commits from the server, pushed; the PDF already shows the co-authors' changes](docs/screenshots/sync.png)

**Conflicts** are settled in the editor: *Keep mine*, *Keep theirs* or *Keep both*, with only the words that differ lit. Edits to different words of one paragraph never get this far.

![A conflict block in the editor with Keep mine, Keep theirs and Keep both above it](docs/screenshots/conflict.png)

### Sandboxed TeX (macOS)

latexmk and the engines run under `sandbox-exec`: no network, no writes outside the project and the app's TeX cache, no reads elsewhere in your home folder (only your TeX and font folders), so no tokens or browser cookies, and a 10-minute limit. Linux and Windows have the limit but no sandbox, so open only projects you trust there.

### About the screenshots

They are made by `node docs/screenshots/make/shots.mjs`: the real front end in headless Chromium on a stand-in backend with real git and TeX, working on a made-up demo paper (`docs/screenshots/make/demo/`). Everything in them is fictional. The top of that script says what it needs.

## Download / Build

**Install in one line** (the latest release):

```sh
# macOS (Apple silicon or Intel) and Linux
curl -fsSL https://edembey.github.io/overtree/install.sh | sh
```
```powershell
# Windows (PowerShell)
irm https://edembey.github.io/overtree/install.ps1 | iex
```

With [Homebrew](https://brew.sh) on macOS and Linux (x86-64): `brew install --cask edembey/overtree/overtree`. On macOS the first start then needs the Open Anyway step below.

On macOS the script puts the app in Applications, with no Gatekeeper prompt. On Linux it uses apt or dnf when there is one; otherwise it puts the AppImage in `~/.local/bin` and adds a menu entry. The scripts are [`site/install.sh`](site/install.sh) and [`site/install.ps1`](site/install.ps1). You can also download a file from the [latest release](https://github.com/EdemBey/overtree/releases/latest).

Installers (.dmg, .deb, .rpm, .AppImage, .msi, .exe) are built by GitHub Actions (`.github/workflows/build.yml`) for macOS (Apple silicon and Intel), Linux (x86-64) and Windows (x86-64). A run of that workflow, or a pull request, attaches them as artifacts; a pushed `v*` tag adds them to a draft release.

Caveats:

- **The builds are unsigned.** On macOS, Gatekeeper refuses the app the first time: open it once, then System Settings → Privacy & Security → Open Anyway. Or run `xattr -dr com.apple.quarantine /Applications/OverTree.app` after copying it to Applications. If macOS says the app "is damaged" (v0.1.0 on Apple silicon), the `xattr` command fixes that too. On Windows, SmartScreen warns about an unknown publisher: More info, Run anyway.
- **The TeX sandbox is macOS-only.** It is built on `sandbox-exec`. On Linux and Windows, TeX runs with your user's rights (the 10-minute limit still applies), so only build projects you trust there. The Linux and Windows builds are new: they build in CI, but have not been used much yet.

## Requirements

On every platform: **git**, and a TeX distribution with `latexmk` and `synctex` on the PATH (the app uses the PATH it is started with).

- **macOS:** [MacTeX](https://www.tug.org/mactex/), or a TeX Live installed outside your home folder.
- **Linux:** TeX Live from your distribution, with latexmk, plus `unzip` and `curl` (for Overleaf history, Zotero and the update check) and webkit2gtk 4.1 (the .deb depends on it; the AppImage carries its own).
  - Debian/Ubuntu: `sudo apt install latexmk texlive-latex-extra texlive-xetex texlive-luatex` (or `texlive-full`); webkit2gtk is `libwebkit2gtk-4.1-0`.
  - Fedora: `sudo dnf install texlive-latexmk texlive-scheme-medium`; webkit2gtk is `webkit2gtk4.1`.
  - NixOS: `nix run github:EdemBey/overtree`. It brings everything but TeX; add `texliveMedium` (or `texliveFull`) to your packages.
- **Windows:** [TeX Live](https://tug.org/texlive/windows.html) or [MiKTeX](https://miktex.org/), with latexmk. MiKTeX's latexmk needs Perl, for example [Strawberry Perl](https://strawberryperl.com/). Windows 10 or later (it includes `curl` and `tar`, which the app calls).
- For Overleaf projects: Overleaf's git integration (a paid Overleaf feature) and a git token; see [Signing in](#signing-in).

## Signing in

OverTree asks for up to three kinds of sign-in, each only when it is first needed.

**A git token,** to clone, fetch and sync. When a server wants one, a form appears over the project list, or in the editor's toolbar when you sync: *Token for git.overleaf.com* (or the host of your git URL). *Get a token* beside it opens the page where that server makes one. Paste the token and press *Save & retry*. It is kept per host on this computer (see [Where things are kept](#where-things-are-kept)), and asked again only if the server rejects it.

Where to get one:

- **Overleaf:** [Account settings](https://www.overleaf.com/user/settings), the Git integration part → *Generate token*. Git integration is part of Overleaf's paid plans (the project owner's plan counts).
- **GitHub:** [Settings → Developer settings → Personal access tokens → *Fine-grained tokens*](https://github.com/settings/personal-access-tokens/new), with access to the repository and the *Contents: Read and write* permission.
- **GitLab:** [Edit profile → Access → Personal access tokens](https://gitlab.com/-/user_settings/personal_access_tokens) (on gitlab.com; on your own GitLab, the same page of your server), with the `read_repository` and `write_repository` scopes.

**Your Overleaf account** (optional), for the parts the git bridge doesn't carry: who wrote each change, and Overleaf's history versions in Compare. Press *Connect Overleaf* above the project list. Overleaf's own sign-in page opens in a window of the app; sign in as you do in the browser (password, Google, or your institution). The window closes by itself once your project list loads, and the button reads *✓ Overleaf connected*. Only Overleaf's cookies are kept, never your password.

**A Zotero API key** (optional), to link a project to Zotero. *Get a key* opens [the page where Zotero makes one](https://www.zotero.org/settings/keys/new): allow library access, and write access to add and edit sources from OverTree; for a group's library, the same for the group. *Disconnect Zotero* in the *Zotero* menu forgets the key; it stays valid until you delete it on zotero.org.

To sign out of Overleaf, to disconnect Zotero, or to replace or forget a saved git token, open *Settings* (⌘, or the ⋯ menu on the home screen). A forgotten token stays valid on the server until you revoke it there.

## Develop

Needs Node (a version that runs `.ts` files directly, for the tests) and Rust.

```sh
npm install
npm run tauri dev      # run the app
npm test               # frontend tests (node --test)
cd src-tauri && cargo test   # backend tests; some run real latexmk and git
npm run tauri build    # release build
```

## Updates

The ⋯ menu on the home screen has *Check for updates*; the app also checks once a day by itself. That is one request to `api.github.com` for the latest release, with no personal data in it. Nothing is installed by itself: a newer version opens its release page.

## Where things are kept

| Folder | macOS | Linux | Windows |
|---|---|---|---|
| config | `~/Library/Application Support/dev.overtree.overtree` | `~/.config/overtree` | `%APPDATA%\overtree\overtree\config` |
| cache | `~/Library/Caches/dev.overtree.overtree` | `~/.cache/overtree` | `%LOCALAPPDATA%\overtree\overtree\cache` |

| What | Where |
|---|---|
| Project list, groups, tags | `config.toml` in the config folder |
| Git tokens, Overleaf session, Zotero key | `tokens.toml` next to it (readable only by you on macOS and Linux) |
| TeX's font and Lua caches (macOS, inside the sandbox) | `tex` in the cache folder |
| Build output, SyncTeX data | `<project>/.cache/` |
| PDFs of committed versions | `<project>/builds/` (the 20 most recent) |
| Notes and highlights | `<project>/.overtree/notes.json` |
| The linked Zotero collection and its sources | `<project>/.overtree/sources.json` |

`.cache/`, `builds/` and `.overtree/` are kept out of git through `.git/info/exclude`; the project's own `.gitignore` is never changed.

## Support

OverTree is free and open source. If it saves you time, you can [buy me a coffee](https://revolut.me/banan). It takes a card or Apple Pay, with no sign-up.
