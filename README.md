<p align="center">
  <img src="src-tauri/icons/icon.png" width="112" alt="">
</p>

<h1 align="center">OverTree</h1>

<p align="center">
  <b>Write LaTeX together. On your computer.</b><br>
  Keep the PDF beside the source, compare any two versions word by word,<br>
  and sync in one button through GitHub, GitLab, your own server, or Overleaf if you still want it.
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
  <a href="#ai-assistant">AI assistant</a> ·
  <a href="https://edembey.github.io/overtree/docs.html">Documentation</a> ·
  <a href="https://github.com/EdemBey/overtree/releases">Releases</a> ·
  <a href="#support">Support</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/editor.png">
  <img alt="OverTree: source on the left, the PDF it builds on the right; text selected in the source is marked in the PDF, which also holds a highlight and a note" src="site/shots/light/editor.png">
</picture>

A free, open-source desktop app (macOS, Linux, Windows) for writing LaTeX papers, alone or with co-authors. The paper is a folder on your computer with its whole history in git. Start a new one, bring yours over from Overleaf, or keep working on Overleaf projects from here.

It is not an online editor: you don't see a co-author type. Their work comes with a Sync, or by itself with auto-sync.

Built with [Tauri 2](https://tauri.app): a Rust backend (`src-tauri/src/lib.rs`) and a vanilla TypeScript frontend (`src/`, CodeMirror 6 and pdf.js).

## What it does

- **Needs no Overleaf:** start a document in any folder, and publish it to a private GitHub repository that OverTree makes for you.
- **Works with Overleaf too:** clone and sync its projects where the owner has a paid plan, or move a project out of a free one.
- **Keeps all your LaTeX projects in one list,** wherever they are hosted, with who changed what since you last looked, your own groups, and a graph of co-authors.
- **Edits and builds them locally,** with the PDF beside the source; each one points to the other.
- **Takes you from a name to its place:** ⌘-click `\ref`, `\cite` or `\input`, and ask of any picture where it is used.
- **Compares any two versions** word by word, and restores a whole version or a single file.
- **Syncs with co-authors in one button,** or only fetches their work, to read it first. Edits to different words of one paragraph merge by themselves.
- **Keeps your text each time you pause,** on your computer only, to compare with or to restore.
- **Lets you change your mind:** discard what you wrote and take the server's version. What you had stays in Compare.
- **Keeps the `.bib` up to date from Zotero,** and finds, cites, adds and edits sources without leaving the editor.
- **Has an AI assistant** that answers questions about your paper or edits it, with your own Claude Code, Codex, Antigravity or OpenCode, and marks its edits in the PDF.
- **Draws tables and plots from CSV files** each time the paper is built.
- **Keeps notes for each project:** goals, to-dos and decisions, for you and for the assistant.
- **Highlights and notes on the PDF,** and search across the project and in the PDF.
- **Takes plugins,** each shut off from the app: a formatting bar as in Word, a word count, or your own.
- **Runs TeX in a sandbox** on macOS.

## Features

### Projects

**New document** makes a project of a folder: an empty one gets a `main.tex` and a history, one with a paper in it is opened as it is. No account and no server needed.

**Clone** takes any `https://` git address, or an Overleaf link (`overleaf.com/project/<id>`).

**Publish…** gives a project a server when you want one: a new private GitHub repository that OverTree makes, any empty repository, or an Overleaf project (paid plan). From then on it syncs there. A project that has a server can move to another one with its history.

**From a free Overleaf plan.** Overleaf gives git access only with a paid plan of the project's owner. *No paid plan?* opens the project in a window; you download its source, and OverTree makes a project of it, ready to publish. The two are not linked after that, so your co-authors move with you.

Projects are listed with their authors (from git and Overleaf's history), tags, your own groups, and what changed since you last looked. Every project is fetched in the background at start-up.

**What is new, and from whom.** The line over the list and the chip on a card name the co-authors whose commits you haven't seen.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/news.png">
  <img alt="The project list: &quot;New since you last looked&quot; and an &quot;N new&quot; chip on each card" src="site/shots/light/news.png">
</picture>

**Groups.** Sort projects into your own groups; fold a group, or drag a card past a header to move it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/groups.png">
  <img alt="The project list in groups: Thesis, Papers, Grants, Teaching" src="site/shots/light/groups.png">
</picture>

![A card dragged from the Papers group into Grants](site/shots/group-drag.gif)

**Graph.** Projects (squares) and their co-authors (circles): a shared person pulls projects together.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/graph.png">
  <img alt="The co-author graph" src="site/shots/light/graph.png">
</picture>

### Editor and PDF

Build with pdfLaTeX, XeLaTeX, LuaLaTeX or LaTeX: a quick single pass (⌘↵, Ctrl+Enter on Linux and Windows; a full build the first time, and always for LaTeX) or a full latexmk build (⇧⌘↵, Ctrl+Shift+Enter). Nothing is rebuilt when no input changed. Spell check and autosave.

**Source and PDF follow each other.** Text selected in the source is marked in the PDF; double-click a word in the PDF to land on it in the source.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/selection.png">
  <img alt="A sentence selected in the source and marked in the PDF" src="site/shots/light/selection.png">
</picture>

**Search** all files with ⇧⌘F (Ctrl+Shift+F), and the PDF with ⌘F (Ctrl+F).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/search.png">
  <img alt="Project search results above the editor" src="site/shots/light/search.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/find-pdf.png">
  <img alt="Find in the PDF: every match marked, the current one in orange" src="site/shots/light/find-pdf.png">
</picture>

**Completion.** Commands, environments, labels, files, packages, and the papers of your `.bib` inside `\citep{}`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/complete.png">
  <img alt="A list of papers from the .bib file, open inside a citep command" src="site/shots/light/complete.png">
</picture>

**Errors** are listed with their file and line; a click opens the place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/errors.png">
  <img alt="The list of errors under the editor, each with its file and line" src="site/shots/light/errors.png">
</picture>

**One file of a long document** can be built and shown alone: *This file only*, beside Compile.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/one-file.png">
  <img alt="The Results section built and shown alone" src="site/shots/light/one-file.png">
</picture>

**A drawing alone.** The same switch shows a file that only defines a drawing, a TikZ picture or a command that draws, in each way the paper uses it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/drawings.png">
  <img alt="A file with a TikZ drawing, shown alone in the two ways the paper draws it" src="site/shots/light/drawings.png">
</picture>

**From a name to its place.** ⌘-click (Ctrl-click) goes from `\ref` to its `\label`, from `\cite` to the source, and from `\input` or `\includegraphics` to the file. The right-click menu has it too, on macOS and Windows.

**Where it is used.** Right-click a file to list the lines that use it, or to learn that none does. *Show in PDF* finds pictures and drawings as well.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/uses.png">
  <img alt="The two places that use a drawing, listed over the editor, and one of them marked in the PDF" src="site/shots/light/uses.png">
</picture>

**The right engine.** When a paper needs another one, OverTree says so and offers to switch.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/engine.png">
  <img alt="A bar that says which engine the document needs, with a button to switch" src="site/shots/light/engine.png">
</picture>

**The files of your paper are in the list.** Create, rename, move and delete files and folders there, by dragging, with a right click or by keys. Pictures, PDFs and data files open in the app.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/file-menu.png">
  <img alt="The menu of a right click on a file" src="site/shots/light/file-menu.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/picture.png">
  <img alt="A picture of the project open in the middle pane" src="site/shots/light/picture.png">
</picture>

**More room.** Each pane folds. The app has a light and a dark theme, and follows the system.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/folded.png">
  <img alt="The editor and the PDF, with the Files pane folded" src="site/shots/light/folded.png">
</picture>

### AI assistant

Ask an AI agent about your paper, or let it edit. It is a [plugin](#plugins) that runs the agent you already have on your computer, with your own account: Claude Code, Codex, Antigravity, or OpenCode with an API key of any provider. An agent sends what it reads to its provider.

- **Build** changes your files. Each edit of the text is marked in the PDF, *Review changes* shows them word by word, and auto-sync waits until you press Sync yourself.
- **Plan** reads and answers, without touching the paper. In the `/` tasks, Codex and Antigravity are only told not to ([the limits](https://edembey.github.io/overtree/docs.html#assistant-safe)).
- **It is told never to invent** a source, a number or a result, and to leave placeholders alone.
- **It gets no shell:** Claude Code, Antigravity and OpenCode cannot run commands. Codex can, inside its own sandbox without network.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/assistant.png">
  <img alt="The assistant beside the PDF: it has edited two files, and its edits are marked in the PDF in green" src="site/shots/light/assistant.png">
</picture>

In Plan it says what it would do. *Carry out the plan* starts the work.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/assistant-plan.png">
  <img alt="An answer in Plan mode: three steps, a small table, a question, and the button Carry out the plan" src="site/shots/light/assistant-plan.png">
</picture>

`/` offers ready-made tasks for a paper, such as a strict review, a check before submission, or claims that need a source. `@` points it at a file.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/assistant-skills.png">
  <img alt="The ready-made tasks that a slash offers in the message box" src="site/shots/light/assistant-skills.png">
</picture>

### Project notes

One page for each project: goals, what is true now, to-dos, decisions and dropped ideas. The assistant reads it before it works and keeps it up to date. The page stays on your computer, out of git.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/notes.png">
  <img alt="The project notes: goals, state now, to do, decisions, dropped and outdated" src="site/shots/light/notes.png">
</picture>

### Tables and plots from data files

Click a CSV file to see its table, and fill in the form over it. OverTree writes the command for you: `\datatable{runs.csv}` or `\plot{runs.csv}`. For a number in the text, type `\datastat`.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/data.png">
  <img alt="A CSV file as a table, with the form over it and the command it will insert" src="site/shots/light/data.png">
</picture>

The file is read each time the paper is built, so a new number in it changes the figure.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/plot.png">
  <img alt="The inserted plot command in the source, and the plot in the PDF" src="site/shots/light/plot.png">
</picture>

### Highlights and notes

Select text in the PDF to highlight it or leave a note.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/pdf-menu.png">
  <img alt="A selection in the PDF with the buttons Highlight, Show in source and Note" src="site/shots/light/pdf-menu.png">
</picture>

The Highlights menu lists them all.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/highlights.png">
  <img alt="The Highlights menu open over the PDF, listing highlights with their notes, and a note of its own" src="site/shots/light/highlights.png">
</picture>

### Zotero

Link a project to a Zotero collection with the *Zotero* button in the status bar; *Update* there brings its papers into the project's `.bib`, and the next Sync publishes them. It works with any git project and needs no Zotero link on Overleaf.

- **Every co-author links their own Zotero.** Entries that are not from your collection are never changed or removed. A paper that is already in the `.bib` (same DOI, or same title, year and first author) keeps its key, so no `\cite` breaks, and its text, until its details change in your Zotero.
- ***Find, cite or add a source*** in the same menu searches the collection and the rest of its library. A click cites a source at the cursor; *Edit* changes it in Zotero. Paste a DOI or an arXiv link to add a paper with its details from doi.org.
- **For coding agents,** `.overtree/sources.json` lists each key with its title, authors, DOI, abstract and the path of its PDF, when Zotero's default data folder on this computer has it. It is not committed, so point your agent to it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/zotero.png">
  <img alt="A search in Zotero: papers of the linked collection, and others of the library" src="site/shots/light/zotero.png">
</picture>

Good to know: subcollections are not included; a paper removed from Zotero stays in the `.bib`. If Overleaf itself made the `.bib` from Zotero, expect that link to be lost when OverTree publishes the file: from then on, update it here.

### Compare

Any two versions — git commits, Overleaf history versions, or your uncommitted working tree — as a word-level list of changes with the new PDF marked. Restore a whole version or a single file from there.

**What a fetch brought.** A co-author's changes, word by word, each under its section, and marked in the new PDF.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/compare-fetch.png">
  <img alt="Compare: what two co-authors changed since the last look, listed as words added and removed, and marked in the new PDF" src="site/shots/light/compare-fetch.png">
</picture>

**Your own edits against the last commit,** with the old PDF beside the new one.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/compare.png">
  <img alt="Compare with the old and the new PDF side by side: removed words in red, added words in green" src="site/shots/light/compare.png">
</picture>

### Sync

**Fetch** only gets your co-authors' new commits and says from whom. Nothing is merged, and your files stay as they are. *See N new* shows their changes in Compare.

**Sync** is one button: commit (with a message written from the changes), fetch, merge, push. Optional auto-sync when you pause typing; you choose after how long, and a badge beside the button shows it is on. Sync refuses to publish new files that look like keys, secrets or TeX build output.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/sync.png">
  <img alt="The status line after a Sync: committed, got 2 commits from the server, pushed; the PDF already shows the co-authors' changes" src="site/shots/light/sync.png">
</picture>

**Without a push.** ⌘S (Ctrl+S) saves and commits on your computer; the next Sync sends it.

**Autosaves.** After 30 seconds without typing, OverTree keeps your files as they are. Compare lists the last 200 autosaves, to look at or to restore. They are kept apart from your branch, and neither Sync nor `git push` sends them. You choose the time, or switch them off.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/habits.png">
  <img alt="The window with autosaves and auto-sync: on or off, and after how long" src="site/shots/light/habits.png">
</picture>

**Discard my changes…** in the *File* menu makes the project what the server has. It first lists which of your files and commits go and what comes. What you had is kept on your computer, and Compare can bring it back.

**The message** is written from your changes. Read or change it before it is sent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/commit.png">
  <img alt="The field with the commit message written from the changes" src="site/shots/light/commit.png">
</picture>

**Conflicts** are settled in the editor: *Keep mine*, *Keep theirs* or *Keep both*, with only the words that differ lit. Edits to different words of one paragraph never get this far.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/conflict.png">
  <img alt="A conflict block in the editor with Keep mine, Keep theirs and Keep both above it" src="site/shots/light/conflict.png">
</picture>

### Plugins

The Plugins window installs, updates and removes them. Each plugin runs shut off from the app and gets only the rights it lists. [Write your own](https://edembey.github.io/overtree/plugins.html).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/plugins.png">
  <img alt="The Plugins window, with the AI assistant installed and Word count available" src="site/shots/light/plugins.png">
</picture>

**Text format** puts a bar over the editor with headings, sizes, bold, lists, footnotes, formulas and tables, like a word processor. It writes plain LaTeX.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/text-format.png">
  <img alt="The bar of Text format over the editor: headings, size, bold, italic, insert" src="site/shots/light/text-format.png">
</picture>

**Word count**, in the *Tools* menu, shows the words of each section, and of all that is under it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/word-count.png">
  <img alt="The Word count pane beside the PDF" src="site/shots/light/word-count.png">
</picture>

### Settings

All accounts and git tokens in one place.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/settings.png">
  <img alt="The accounts in Settings: Overleaf, Zotero, git tokens and AI agents" src="site/shots/light/settings.png">
</picture>

*AI usage* shows how much of each plan is used, and what the assistant spent.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="site/shots/dark/usage.png">
  <img alt="AI usage in Settings: tokens spent, and the limits of each plan" src="site/shots/light/usage.png">
</picture>

### Sandboxed TeX (macOS)

latexmk and the engines run under `sandbox-exec`: no network, no writes outside the project and the app's TeX cache, no reads elsewhere in your home folder (only your TeX and font folders), so no tokens or browser cookies, and a 10-minute limit. Linux and Windows have the limit but no sandbox, so open only projects you trust there.

### About the screenshots

They are in `site/shots/`, light and dark, and made by `node docs/screenshots/make/shots.mjs`: the real front end in headless Chromium on a stand-in backend with real git and TeX, working on a made-up demo paper (`docs/screenshots/make/demo/`). Everything in them is fictional: the paper, the people, and what the AI assistant says. The top of that script says what it needs.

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
- To sync with Overleaf projects: Overleaf's git integration (a paid Overleaf feature) and a git token; see [Signing in](#signing-in). Nothing else needs an Overleaf account.

## Signing in

OverTree asks for up to three kinds of sign-in, each only when it is first needed. A new document on your own computer needs none.

**A git token,** to clone, fetch, sync and publish. If git on your computer can already sign in to the server (a keychain, a credential manager, or GitHub's `gh`), no token is asked for. Being signed in to the website in your browser does not count. When a server wants a token, a form appears over the project list, or in the editor's toolbar when you sync: *Token for git.overleaf.com* (or the host of your git URL). *Get a token* beside it opens the page where that server makes one. Paste the token and press *Save & retry*. It is kept per host on this computer (see [Where things are kept](#where-things-are-kept)), and asked again only if the server rejects it.

Where to get one:

- **Overleaf:** [Account settings](https://www.overleaf.com/user/settings), the Git integration part → *Generate token*. Git integration is part of Overleaf's paid plans (the project owner's plan counts).
- **GitHub:** [Settings → Developer settings → Personal access tokens → *Fine-grained tokens*](https://github.com/settings/personal-access-tokens/new), with access to the repository and the *Contents: Read and write* permission.
  - To let OverTree **make repositories**, it also needs *Administration: Read and write* and *All repositories*. That token can change and delete any repository you own. With `gh` signed in you need no token, and you can always make the repository yourself.
  - **For a repository someone invited you to,** make a [classic token](https://github.com/settings/tokens) with the `repo` scope: GitHub's fine-grained tokens do not work there.
- **GitLab:** [Edit profile → Access → Personal access tokens](https://gitlab.com/-/user_settings/personal_access_tokens) (on gitlab.com; on your own GitLab, the same page of your server), with the `read_repository` and `write_repository` scopes.

**Your Overleaf account** (optional, for projects on Overleaf), for the parts the git bridge doesn't carry: who wrote each change, and Overleaf's history versions in Compare. Press *Connect Overleaf* above the project list. Overleaf's own sign-in page opens in a window of the app; sign in as you do in the browser (password, Google, or your institution). The window closes by itself once your project list loads, and the button reads *✓ Overleaf connected*. Only Overleaf's cookies are kept, never your password.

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
