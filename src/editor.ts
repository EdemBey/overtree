// The editor: opening a project, the files tree, saving, comments, completion, compiling, and the project-wide search.
import { invoke } from "@tauri-apps/api/core";
import { basicSetup } from "codemirror";
import { Decoration, type DecorationSet, EditorView, keymap, type ViewUpdate } from "@codemirror/view";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import { acceptCompletion, autocompletion, type Completion, type CompletionContext, type CompletionResult, completionStatus, pickedCompletion, snippet } from "@codemirror/autocomplete";
import { toggleComment } from "@codemirror/commands";
import { StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { confirm } from "@tauri-apps/plugin-dialog";
import { conflictCount, conflictField } from "./conflictView";
import type { Build, Highlight, Note, Project, TexError } from "./types";
import { $, dark, el, fail, oops, say, status } from "./util";
import { home, refresh } from "./home";
import { cmpRun, setCmpRun, setShown, showCompare } from "./compareView";
import { closeFinds, pdfDocs, renderPdf } from "./pdf";
import { drawNotes, findInPdf, flushNotes, reanchor, renderMenu, selectionMoved, setHighlights, setNotes, setNotesBroken, previewMain, previewPdf, readAll, renameInNotes, setPreviewMain, setPreviewPdf, showInPdf } from "./preview";
import { afterGit, armAuto, autoBox, autoKey, commitNow, refreshGit, setConflictFiles, setGit, setRetryAt, setSyncFails, setTouched, setTypedAt, settled } from "./sync";
import { editSplit } from "./layout";
import { agentMarks, lastEdited } from "./edits";
import { showInFiles, stopNaming } from "./files";
import { renameBib } from "./zotero";
import { dropAsset, openAsset, SHOWN } from "./viewer";
import { definedAt, fileAt, inputOf, loadsOf, madeAt, nameAt, neededEngines, preambleFiles, reached, usesOf, usesOfFile } from "./source";
import { CLASSES, closingEnvironment, commands, COMMON, DATA_COLUMNS, DATA_OPTIONS, DATA_VALUES, dataPlace, definitions, ENVIRONMENTS, openEnvironment, ownNames, PACKAGES, READS_DATA, STATS } from "./latex";
import { optionDoc, valueDoc } from "./docs";
import { commandInfo, hints, infoOf, setOwn } from "./hints";
import { mac as isMac } from "./keys";
import { besideMain, columnName, fileCode, parseCsv, unreadable } from "./csv";
import { type By, followed, sorted, timesOf } from "./order";
import dataSty from "./overtree-data.sty?raw";
import { Menu } from "@tauri-apps/api/menu";
import { getCM, vim, Vim } from "@replit/codemirror-vim";

// ---- editor + compile ----
export let project: Project | null = null;
/** Whether `p` is the project open now. By path: leaving a project and opening it again makes another object of it. */
export const isOpen = (p: Project) => p.path === project?.path;
export let file = "";
export let dirty = false;
export const setDirty = (v: typeof dirty) => (dirty = v);
let base = ""; // the open file as it is on disk: the text last read from it or written to it
export let texFiles: string[] = []; // the project's .tex, .bib, .sty and .cls files
export const setTexFiles = (v: typeof texFiles) => (texFiles = v);
let myName = ""; // the user's name in git, which signs their comments
export const setMyName = (v: string) => (myName = v);
let errors: TexError[] = [];
export let pdfRun = 0; // ignore a preview render that a newer compile replaced
export const view = new EditorView({ parent: $("editor") });
export const lockSlot = new Compartment(); // read-only while a sync merges: typing then would be saved over their merged text
export let locked = false; // whether it is on, for a file opened meanwhile
export const setLocked = (v: typeof locked) => (locked = v);
const darkSlot = new Compartment(); // which of CodeMirror's built-in light/dark styles is on
const vimSlot = new Compartment(); // whether codemirror-vim vim mode is on/off
export let vimOn = localStorage.getItem("vim") === "1";
export const engineSel = $<HTMLSelectElement>("engine");
export const mainSel = $<HTMLSelectElement>("mainsel");
export const mainKey = () => `main:${project!.path}`;
const engineKey = () => `engine:${project!.path}`;
/** Whether the project can be built with the engine it is set to. If not, and the user never chose one for it, asks in a
 * bar over the PDF; either answer is kept as the choice, so it is asked once. */
async function engineFits(): Promise<boolean> {
  const p = project!;
  const main = mainSel.value;
  const bar = $("enginebar");
  bar.hidden = true;
  if (localStorage.getItem(engineKey())) return true;
  const read = (rel: string) => invoke<string>("read_file", { path: p.path, rel }).catch(() => "");
  const text = await read(main);
  const dir = main.slice(0, main.lastIndexOf("/") + 1);
  const own = preambleFiles(text).map((f) => dir + f).filter((f) => texFiles.includes(f));
  const can = neededEngines([text, ...(await Promise.all(own.map(read)))]);
  if (p !== project) return true;
  if (main !== mainSel.value) return engineFits(); // another main file was picked meanwhile
  if (localStorage.getItem(engineKey()) || !can.length || can.includes(engineSel.value)) return true;
  const name = (v: string) => [...engineSel.options].find((o) => o.value === v)!.text;
  const answer = (v: string) => () => {
    engineSel.value = v;
    engineSel.dispatchEvent(new Event("change"));
    compile();
  };
  $("enginemsg").textContent = `This project seems to need ${name(can[0])}, and it is set to ${name(engineSel.value)}.`;
  [$("engineyes").textContent, $("engineno").textContent] = [`Switch to ${name(can[0])}`, `Keep ${name(engineSel.value)}`];
  [$("engineyes").onclick, $("engineno").onclick] = [answer(can[0]), answer(engineSel.value)];
  bar.hidden = false;
  editSplit.reveal($("pdfpane"));
  return false;
}
export const plural = (n: number) => `${n} error${n === 1 ? "" : "s"}`;
const NO_PDF = $("pdf").dataset.empty!; // what the empty PDF pane says before the first build


export function setMain(rel: string) {
  localStorage.setItem(mainKey(), rel);
  if (![...mainSel.options].some((o) => o.value === rel)) mainSel.add(new Option(rel)); // a root that is no .tex file
  mainSel.value = rel;
  // as wide as its choice, not as its longest option: in the status bar it should read like text
  const [ctx, cs] = [document.createElement("canvas").getContext("2d")!, getComputedStyle(mainSel)];
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  mainSel.style.width = `${Math.ceil(ctx.measureText(rel).width) + 26}px`;
  markActive();
}

type Dir = { dirs: Map<string, Dir>; files: string[] };
let clicked: Event; // the last click on a file of the tree

export let part: string | null = null; // the one file the last build was asked for, or none: the whole document
let partShown: string | null = null; // the same of the pages that are there
export function setPart(rel: string | null) {
  part = rel;
  $("pdftitle").textContent = rel ? `PDF · only ${rel.slice(rel.lastIndexOf("/") + 1)}` : "PDF";
}
export const isPart = (rel: string) => rel.endsWith(".tex") && rel !== mainSel.value;
let one = false; // the switch beside Compile: the open file alone, or the whole document. It only chooses; Compile builds
function setOne(on: boolean) {
  one = on;
  $("partbtn").setAttribute("aria-pressed", String(on));
  $("wholebtn").setAttribute("aria-pressed", String(!on));
}
$("partbtn").onclick = () => setOne(true);
$("wholebtn").onclick = () => setOne(false);
/** What Compile is to show: the open file or, by null, the whole document. What is no part of its own (a .bib file, a picture) goes with the pages that are there. */
function wanted() {
  const rel = asset ?? file;
  return !one || rel === mainSel.value ? null : isPart(rel) ? rel : partShown;
}
/** Shows `rel` alone, or by null the whole document, and turns the switch to it. */
export async function showOnly(rel: string | null) {
  if (rel && rel !== (asset ?? file)) await openFile(rel); // Compile goes on with the open file
  setOne(!!rel);
  await compile();
}

/** Folder tree on the left: folders collapse, the open file is highlighted, ★ marks main. */
export function buildTree(files: string[]) {
  drawTree(files);
  // the menu in the status bar offers the same files as roots; after a sync changed the list, it keeps its choice
  const main = localStorage.getItem(mainKey());
  mainSel.replaceChildren(...files.filter((f) => f.endsWith(".tex") || f === main).map((f) => new Option(f)));
  if (main) mainSel.value = main;
  readOthers();
}

let others: string[] = []; // the project's files that are not TeX's: pictures, data, scripts, notes; and every folder, as "name/"
export const listed = () => [...texFiles, ...others];
export async function readOthers() {
  const p = project;
  if (!p) return;
  const now = await invoke<string[] | null>("list_others", { path: p.path }).catch(() => null);
  if (p !== project) return;
  if (now && String(now) !== String(others)) {
    others = now;
    drawTree(texFiles);
    markActive();
  }
  await readTimes();
}

// the order of the list, each project's own
let times = new Map<string, number>(); // when each file changed last
export const filesBy = () => (localStorage.getItem(`files-by:${project!.path}`) ?? "name") as By;
export const myOrder = (): string[] => JSON.parse(localStorage.getItem(`files-order:${project!.path}`) ?? "[]");
export function orderFiles(by: By, mine = myOrder()) {
  localStorage.setItem(`files-by:${project!.path}`, by);
  localStorage.setItem(`files-order:${project!.path}`, JSON.stringify(mine));
  drawTree(texFiles);
  markActive();
  if (by === "time") readTimes();
}
async function readTimes() {
  const [p, files] = [project, listed()];
  if (!p || filesBy() !== "time") return;
  const changed = await invoke<number[] | null>("file_times", { path: p.path, files }).catch(() => null);
  if (p !== project || !changed) return;
  const now = timesOf(files, changed);
  if (String([...now]) === String([...times])) return;
  if ($("tree").querySelector(".renamebox, .dragging")) return; // a name is typed or a row is held: in order the next time
  times = now;
  drawTree(texFiles);
  markActive();
}
export let asset: string | null = null; // the picture, PDF or table on screen in the editor's place
export function setAsset(rel: string | null) {
  asset = rel;
  $("viewer").hidden = !rel;
  $("editpane").classList.toggle("viewing", !!rel);
  if (!rel) $("viewer").replaceChildren();
  leaveUses();
  nameFile();
  markActive();
}

/** Files were renamed or deleted: what is open, shown and remembered goes by the names they have now. `moved` gives a
 * file's, or none. */
export async function follow(p: Project, moved: (f: string) => string) {
  if (file && !(file = moved(file))) dirty = false; // what was typed went to the disk before the file went
  if (asset) setAsset(moved(asset) || null);
  if (part) setPart(moved(part) || null);
  partShown &&= moved(partShown) || null;
  const main = moved(localStorage.getItem(mainKey())!);
  if (main) setMain(main);
  if (myOrder().length) localStorage.setItem(`files-order:${p.path}`, JSON.stringify(followed(myOrder(), moved)));
  for (const d of $("tree").querySelectorAll("details")) d.dataset.dir = moved(d.dataset.dir!); // they stay open
  nameFile();
  errors = errors.map((e) => ({ ...e, file: moved(e.file) || e.file }));
  if (errors.length) showErrors();
  await renameInNotes(moved).catch(fail);
  await renameBib(p, moved).catch(fail);
}

function drawTree(files: string[]) {
  stopNaming();
  const nameOf = (r: HTMLElement) => r.dataset.file ?? r.parentElement!.dataset.dir;
  const had = document.activeElement?.closest<HTMLElement>("#tree .tfile, #tree summary");
  const focused = had && nameOf(had);
  const open = new Set([...$("tree").querySelectorAll<HTMLElement>("details[open]")].map((d) => d.dataset.dir));
  const root: Dir = { dirs: new Map(), files: [] };
  for (const f of [...files, ...others].sort()) {
    let d = root;
    for (const part of f.split("/").slice(0, -1)) {
      if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
      d = d.dirs.get(part)!;
    }
    if (!f.endsWith("/")) d.files.push(f);
  }
  const [by, mine] = [filesBy(), myOrder()];
  const render = (d: Dir, at = ""): HTMLElement[] =>
    sorted([...[...d.dirs.keys()].map((n) => `${at}${n}/`), ...d.files], by, times, mine).map((f) => {
      if (!f.endsWith("/")) return row(f);
      const name = f.slice(at.length, -1);
      const sub = d.dirs.get(name)!;
      const det = document.createElement("details");
      det.dataset.dir = f;
      det.open = open.has(det.dataset.dir);
      det.append(Object.assign(document.createElement("summary"), { textContent: name }), ...render(sub, det.dataset.dir));
      return det;
    });
  const row = (f: string) => {
    const b = Object.assign(document.createElement("button"), { className: "tfile", textContent: f.split("/").pop()!, title: f });
    b.dataset.file = f;
    b.classList.toggle("other", !files.includes(f));
    // as in VS Code: one click leaves the keys with the list (rename, delete), a second one takes them to the text
    b.onclick = (e) => {
      clicked = e;
      if (e.detail === 1) b.focus(); // WebKit gives a clicked button none
      if (SHOWN.test(f)) openAsset(f).catch(fail);
      else openFile(f).then(() => clicked === e && e.detail === 1 && b.focus()).catch(fail); // back from the text, which it goes to
    };
    return b;
  };
  $("tree").replaceChildren(...render(root));
  // the keys of the tree go by the row that has the focus: it keeps it
  if (focused) [...$("tree").querySelectorAll<HTMLElement>(".tfile, summary")].find((r) => nameOf(r) === focused)?.focus();
}

export function markActive() {
  const main = project ? localStorage.getItem(mainKey()) : null;
  for (const b of $("tree").querySelectorAll<HTMLElement>(".tfile")) {
    const on = b.dataset.file === (asset ?? file);
    b.classList.toggle("active", on);
    b.classList.toggle("main", b.dataset.file === main);
    if (on) {
      b.setAttribute("aria-current", "true");
      for (let d = b.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
    } else b.removeAttribute("aria-current");
  }
}

let saving: Promise<unknown> = Promise.resolve();
let saveTimer = 0;
/** Runs `job` once the saves and reloads before it are done: each one counts on what the last left on disk. */
export function inTurn<T>(job: () => Promise<T>) {
  const run = saving.then(job);
  saving = run.catch(() => {});
  return run;
}

/** Typing is saved a second after it stops; until then the file's name in the tree carries a dot. */
// shortcut: quitting the app within that second loses it; save from the window's close request if that ever bites
function typed() {
  dirty = true;
  setTypedAt(Date.now());
  setTouched(true);
  $("tree").classList.add("dirty");
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => save().catch(fail), 1000);
}

/** Writes the open file if something typed is waiting. A file that another program changed meanwhile (a pull in
 * the terminal, another editor, a script) is not written over without asking. */
let crlf = false; // the open file's line ends, kept on save
export const save = () =>
  inTurn(async () => {
    clearTimeout(saveTimer);
    if (!project || !file || !dirty) return;
    dirty = false; // cleared first: typing during the write sets it again
    const [path, rel, content] = [project.path, file, crlf ? view.state.doc.toString().replace(/\n/g, "\r\n") : view.state.doc.toString()];
    try {
      const mine = await invoke("write_file", { path, rel, content, base }).then(
        () => true,
        async (e) => {
          if (!String(e).startsWith("CHANGED_ON_DISK")) throw e;
          const keep = await confirm(`Another program changed ${rel} on disk while you were editing it. Keep your version and write over theirs, or load theirs and drop what you typed since your last save?`, {
            title: "The file changed on disk",
            okLabel: "Keep mine",
            cancelLabel: "Load theirs",
            kind: "warning",
          });
          if (keep) await invoke("write_file", { path, rel, content });
          return keep;
        },
      );
      if (mine) base = content;
      else await reload();
      index = null; // a label or a key may be new
      refreshGit(); // the chip beside Sync counts changed files
      setTimeout(readTimes, 600); // a click on another file saves too: no row moves under its second click
    } catch (e) {
      dirty = true;
      throw e;
    } finally {
      $("tree").classList.toggle("dirty", dirty);
    }
  });

/** Shows the open file as it is on disk now (`text`, if already read), the cursor on the line it was on. Typing
 * that was not saved is dropped. */
async function reload(text?: string) {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  show(file, text ?? (await invoke<string>("read_file", { path: project!.path, rel: file })));
  showDiagnostics();
  jump(Math.min(line, view.state.doc.lines));
}

/** A file that changed on disk while nothing typed was waiting is shown as it is now. With unsaved typing the
 * next save asks which version to keep. */
export const fromDisk = () =>
  inTurn(async () => {
    if (!project || !file || dirty) return;
    const now = await invoke<string>("read_file", { path: project.path, rel: file });
    if (now !== base && !dirty) await reload(now);
  }).catch(() => {}); // a file that is gone stays in the editor as it was

export function showDiagnostics() {
  const doc = view.state.doc;
  const diags: Diagnostic[] = errors
    .filter((e) => e.file === file && e.line >= 1 && e.line <= doc.lines)
    .map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, severity: "error", message: e.message }));
  view.dispatch(setDiagnostics(view.state, diags));
}

/** Fills the panel under the editor; `log` is the tail of latexmk's output when no error could be parsed. */
function showErrors(log = "") {
  $("errors").hidden = !errors.length && !log;
  $("errcount").textContent = errors.length ? plural(errors.length) : "Build failed";
  const rows: HTMLElement[] = errors.map((e) => {
    const b = document.createElement("button");
    b.append(Object.assign(document.createElement("span"), { textContent: `${e.file}:${e.line}` }), e.message);
    b.onclick = () => openFile(e.file, e.line).catch(fail);
    return b;
  });
  if (log) rows.push(Object.assign(document.createElement("pre"), { textContent: log }));
  $("errlist").replaceChildren(
    ...rows.map((r) => {
      const li = document.createElement("li");
      li.append(r);
      return li;
    }),
  );
}

/** `\\cmd{…}` round each selection, which stays selected inside it. */
const wrap = (cmd: string) => (v: EditorView) => {
  if (v.state.readOnly) return true; // a sync is merging: the editor keeps the text the merge reads
  const n = cmd.length + 2;
  v.dispatch(
    v.state.changeByRange((r) => ({
      changes: [{ from: r.from, insert: `\\${cmd}{` }, { from: r.to, insert: "}" }],
      range: EditorSelection.range(r.anchor + n, r.head + n),
    })),
    { userEvent: "input", scrollIntoView: true },
  );
  return true;
};
// before CodeMirror's own keys: its ⌘I selects the enclosing syntax node.
const keys = Prec.high(
  keymap.of([
    { key: "Mod-b", run: wrap("textbf") },
    { key: "Mod-i", run: wrap("textit") },
    { key: "Shift-Mod-c", run: () => addComment() },
    { key: "Alt-Mod-j", run: () => (showInPdf().catch(fail), true) },
    { any: (v, e) => (e.key === "/" || (e.code === "Slash" && !e.shiftKey && !/^[ -~]$/.test(e.key))) && (e.metaKey || e.ctrlKey) && !e.altKey && toggleComment(v) }, // a Russian layout has another sign there; a German one has - in its place, and / elsewhere
  ]),
);

// Tab takes the pick, as in an IDE; without a list it goes to the next field of a shape. A list that has just opened takes
// no key yet: then Tab does nothing, or it would leave the editor
const tabTakes = Prec.highest(keymap.of([{ key: "Tab", run: (v) => acceptCompletion(v) || completionStatus(v.state) === "active" }]));

/** What the command at a place of the text names, and the way there: a label, a source, or a file of the project. */
function linkAt(pos: number): { text: string; go: () => Promise<void> } | null {
  const line = view.state.doc.lineAt(pos);
  const what = nameAt(line.text, pos - line.from);
  if (what)
    return {
      text: what.name,
      go: async () => {
        const p = project;
        const to = madeAt(what, mainFile(), await readAll(/\.(tex|bib)$/));
        if (p !== project) return;
        if (to) await openFile(...to);
        else status(`The project has no ${what.kind === "label" ? `\\label{${what.name}}` : `source ${what.name}`}`, true);
      },
    };
  const rel = fileAt(line.text, pos - line.from, mainFile(), listed());
  return rel ? { text: rel.slice(rel.lastIndexOf("/") + 1), go: () => (SHOWN.test(rel) ? openAsset(rel) : openFile(rel)) } : null;
}
// ⌘-click (Ctrl-click) on \ref, \cite, \input and the like goes there, as in VS Code; elsewhere it adds a cursor, as before
const follows = EditorView.domEventHandlers({
  mousedown(e, v) {
    if (e.button || e.shiftKey || e.altKey || !(isMac ? e.metaKey : e.ctrlKey)) return false;
    const pos = v.posAtCoords({ x: e.clientX, y: e.clientY });
    const link = pos === null ? null : linkAt(pos);
    if (!link) return false;
    e.preventDefault();
    link.go().catch(fail);
    return true;
  },
});

/** A comment for the co-authors: a `%` line above the cursor's line, signed and dated. Git carries it to them and
 * the PDF does not print it. `text` is the comment, when it is written already (a PDF note). False when the editor
 * is held and nothing was written. */
export function addComment(text = "") {
  if (view.state.readOnly) return (status("A sync is merging this file: comment in a moment", true), false); // see `wrap`; false: a note sent from the PDF stays
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const indent = /^\s*/.exec(line.text)![0];
  const sign = [myName, new Date().toLocaleDateString("sv")].filter(Boolean).join(", "); // "sv" writes 2026-12-21
  const insert = `[${sign}] ${text}`.split("\n").map((l) => `${indent}% ${l}\n`).join("");
  view.dispatch({ changes: { from: line.from, insert }, selection: { anchor: line.from + insert.length - 1 }, scrollIntoView: true, userEvent: "input" });
  view.focus();
  return true;
}

// A right click in the editor. ⇧ keeps the system's menu, with its spelling suggestions; so does Linux, where Tauri's
// Paste does nothing, and Vim mode on Windows, where Tauri's Cut and Paste are the keys Ctrl+X and Ctrl+V: Vim has its own use for those.
view.contentDOM.addEventListener("contextmenu", (e) => {
  if (e.shiftKey || !/Mac|Win/.test(navigator.platform) || (vimOn && navigator.platform.startsWith("Win"))) return;
  e.preventDefault();
  const pos = view.posAtCoords({ x: e.clientX, y: e.clientY });
  const { from, to } = view.state.selection.main;
  if (pos !== null && (pos < from || pos > to)) view.dispatch({ selection: { anchor: pos } });
  view.focus();
  const does = (text: string, accelerator: string | undefined, run: () => unknown) => ({ text, accelerator, action: () => void run() });
  const line = view.state.doc.lineAt(pos ?? from);
  const link = linkAt(pos ?? from);
  const named = fileAt(line.text, (pos ?? from) - line.from, mainFile(), listed());
  Menu.new({
    items: [
      does("Comment for co-authors", "CmdOrCtrl+Shift+C", () => addComment()),
      does("Comment out", "CmdOrCtrl+/", () => toggleComment(view)),
      does("Show in PDF", "CmdOrCtrl+Alt+J", () => showInPdf().catch(fail)),
      ...(link ? [does(`Go to ${link.text}`, undefined, () => link.go().catch(fail))] : []),
      ...(named ? [does(`Show ${named.slice(named.lastIndexOf("/") + 1)} in Files`, undefined, () => showInFiles(named))] : []),
      { item: "Separator" },
      { item: "Cut" },
      { item: "Copy" },
      { item: "Paste" },
    ],
  })
    .then((m) => m.popup().finally(() => m.close()))
    .catch(fail);
});

// Vim mode button handler
const vimMode = $("vimmode");
vimMode.setAttribute("aria-pressed", String(vimOn));
vimMode.onclick = () => {
  vimOn = !vimOn;
  localStorage.setItem("vim", vimOn ? "1" : "0");
  vimMode.setAttribute("aria-pressed", String(vimOn));
  forgetJumps();
  view.dispatch({ effects: vimSlot.reconfigure(vimOn ? vim({ status: true }) : []) });
  view.focus();
};

// Vim mode behavior
Vim.defineEx("write", "w", () => compile()); // compile on ':w' mirroring overleaf web editor behavior
Vim.map("j", "gj", "normal"); // move by display line to move intuitively inside wrapped lines
Vim.map("k", "gk", "normal");
// the library finds a Russian letter's key by itself, but not punctuation: ю would delete and б would insert
Vim.langmap("жэхъбюёЖЭХЪБЮЁ№;\\;'[]\\,.`:\"{}<>~#", true);

// the library's c on whole lines (Vc, Vs, vC) takes the line break after them too, and joins the next line to what is
// typed; its fullLine leaves the break. Getters: the library reads them when the key is pressed
const visual = (kind: "visualLine" | "visualBlock") => !!getCM(view)?.state.vim?.[kind];
for (const key of ["c", "s"]) Vim.mapCommand(key, "operator", "change", { get fullLine() { return visual("visualLine"); } }, { context: "visual" });
Vim.mapCommand("C", "operator", "change", { linewise: true, get fullLine() { return !visual("visualBlock"); } }, { context: "visual" });

/** Vim's jump list outlives the text it was made in, and a position past the end of the next text makes every jump
 * key throw, and so be typed into the file. To be called before the text or the mode is replaced. */
function forgetJumps() {
  for (const m of Object.values(getCM(view)?.marks ?? {})) m.offset = 0; // not null: the first jump in the next text would not be recorded
}

/** Corrects what Vim records of brackets that close by themselves, for `.`, counts and macros to replay. The closing one,
 * when typed, only steps over the one that is there: a one-item list writes over it. A pair put inside another
 * is recorded without its place for the cursor: the second item is how far that is from the pair's end. */
function recordBrackets(u: ViewUpdate) {
  if (!u.docChanged || !getCM(u.view)?.state.vim?.insertMode) return;
  const { changes } = Vim.getVimGlobalState_().macroModeState.lastInsertModeChanges;
  const { head } = u.state.selection.main;
  u.changes.iterChanges((fromA, toA, fromB, toB, text) => {
    const [last, typed] = [changes.length - 1, text.toString()];
    if (!typed || typed !== changes[last]) return;
    if (typed === u.startState.sliceDoc(fromA, toA)) changes[last] = [typed];
    else if (fromB < head && head < toB) changes[last] = [typed, toB - head];
  }, true);
}

// ---- what the editor offers while typing: commands after \, and what goes inside their braces ----
export let index: Promise<Index> | null = null; // read when first asked for, dropped by every save
export const setIndex = (v: typeof index) => (index = v);
type Index = { labels: Completion[]; cites: Completion[]; commands: Completion[]; envs: Completion[] };

// shortcut: every .tex and .bib file is read again after each save; keep an index per file once a project has hundreds
async function readIndex(): Promise<Index> {
  const path = project!.path;
  // without the name being typed: it is no command or environment of the project yet
  const [doc, head] = [view.state.doc.toString(), view.state.selection.main.head];
  const open = doc.slice(0, head).replace(/\\?[a-zA-Z*]*$/, "") + doc.slice(head).replace(/^[a-zA-Z*]*/, "");
  const read = async (f: string) => (f === file ? open : await invoke<string>("read_file", { path, rel: f }).catch(() => ""));
  const texts = await Promise.all(texFiles.map(async (f) => [f, await read(f)] as const));
  const labels: Completion[] = [];
  const cites: Completion[] = [];
  const [own, envs] = [new Set<string>(), new Set(ENVIRONMENTS)];
  const defined = new Map<string, string>();
  for (const [f, text] of texts) {
    if (f.endsWith(".bib")) {
      // @article{key, … title = {…}: the key, with the title to tell it by
      for (const m of text.matchAll(/@(?!comment|string|preamble)\w+\s*\{\s*([^,\s{}]+)\s*,([^@]*)/gi))
        cites.push({ label: m[1], detail: /\btitle\s*=\s*[{"]+([^}"]+)/i.exec(m[2])?.[1].replace(/\s+/g, " ").slice(0, 70) ?? f });
      continue;
    }
    if (f.endsWith("overtree-data.sty")) continue; // its commands are in the list, its insides are no one's
    const names = ownNames(text);
    for (const c of names.used) if (!commands.has(c)) own.add(c);
    names.envs.forEach((n) => envs.add(n));
    definitions(text).forEach((line, name) => defined.set(name, line));
    if (!f.endsWith(".tex")) continue;
    for (const m of text.matchAll(/\\label\{([^{}]+)\}/g)) labels.push({ label: m[1], detail: f });
    for (const m of text.matchAll(/\\(?:plot|dataplot|datatable)\[(?:[^\]{}]|\{(?:[^{}]|\{[^{}]*\})*\})*?\blabel\s*=\s*\{?([^{}\],\s]+)/g)) labels.push({ label: m[1], detail: f });
    for (const m of text.matchAll(/\\bibitem(?:\[[^\]]{0,300}\])?\{([^{}]+)\}/g)) cites.push({ label: m[1], detail: f });
  }
  if (project?.path === path) setOwn(defined);
  return {
    labels,
    cites,
    commands: [...[...commands].map(([label, text]) => ({ label, apply: insertCommand(text), info: commandInfo(label), boost: COMMON.includes(label) ? 60 - COMMON.indexOf(label) : 0 })), ...[...own].map((label) => ({ label, detail: "in this project", info: commandInfo(label) }))],
    envs: [...envs].map((label) => ({ label, apply: insertEnvironment, info: commandInfo(`\\begin{${label}}`) })),
  };
}

const insertCommand = (template: string) => (v: EditorView, c: Completion, from: number, to: number) => {
  // a command that has its arguments already keeps them
  if (v.state.sliceDoc(to, to + 1) === "{") return v.dispatch({ changes: { from, to, insert: c.label }, selection: { anchor: from + c.label.length }, userEvent: "input.complete", annotations: pickedCompletion.of(c) });
  snippet(template)(v, c, from, to);
};

let dataFor = ""; // the main file this was looked after for: once, so that a line the user takes out stays out
const OWN_PLOT = /^[^%\n]*\\(?:(?:(?:re)?new|provide)command|(?:New|Renew|Provide|Declare)\w*DocumentCommand|def|let)\s{0,20}\*?\s{0,20}\{?\\plot(?![a-zA-Z])/m;
/** After a \plot{runs.csv} is written the project gets what it needs, if it has it not: overtree-data.sty beside the main
 * file, and the line that loads it. */
async function useData(command: string) {
  const [p, main] = [project!, mainSel.value];
  const key = `${p.path}/${main}`;
  if (!main || dataFor === key) return;
  dataFor = key;
  // what could not be done now is done at the next one
  if (!(await addData(p, main, command).catch((e) => fail(e))) && dataFor === key) dataFor = "";
}
/** The main file, and what is read before its text begins. */
async function preambles(p: Project, main: string) {
  const read = (f: string) => (f === file ? Promise.resolve(view.state.doc.toString()) : invoke<string>("read_file", { path: p.path, rel: f }));
  const text = await read(main);
  const own = preambleFiles(text).map((f) => besideRoot(f, main)).filter((f) => texFiles.includes(f) && !f.endsWith("overtree-data.sty"));
  return [text, ...(await Promise.all(own.map((f) => read(f).catch(() => ""))))];
}
async function addData(p: Project, main: string, command: string) {
  const rel = main.slice(0, main.lastIndexOf("/") + 1) + "overtree-data.sty";
  const added: string[] = [];
  let note = "";
  const all = await preambles(p, main);
  const text = all[0];
  if (!isOpen(p) || view.state.readOnly) return false;
  const loaded = all.some((t) => /^[^%\n]*\\(?:usepackage|RequirePackage)[^%\n]*\bovertree-data\b/m.test(t));
  if (!loaded && command === "plot" && all.some((t) => OWN_PLOT.test(t))) return false; // the project's own \\plot, which is none of ours
  // shortcut: a file that is there stays as it is; compare versions once the package has a second one
  if (!texFiles.includes(rel) && (await invoke("read_file", { path: p.path, rel }).catch(() => null)) === null) {
    await invoke("write_file", { path: p.path, rel, content: dataSty });
    added.push(rel);
    if (!isOpen(p)) return false;
  }
  if (!loaded) {
    const at = /^[ \t]*\\begin\{document\}/m.exec(text)?.index;
    if (at === undefined) note = `Add \\usepackage{overtree-data} before \\begin{document} by hand: ${main} has no such line`;
    else {
      const line = "\\usepackage{overtree-data} % tables and plots from CSV files\n";
      if (main === file) {
        const now = /^[ \t]*\\begin\{document\}/m.exec(view.state.doc.toString())?.index;
        if (now === undefined || view.state.readOnly) return false;
        view.dispatch({ changes: { from: now, insert: line }, userEvent: "input" });
      } else await invoke("write_file", { path: p.path, rel: main, content: text.slice(0, at) + (text.includes("\r\n") ? line.replace("\n", "\r\n") : line) + text.slice(at), base: text });
      added.push(`\\usepackage in ${main}`);
    }
  }
  if (added.length) {
    await afterGit(p);
    refreshGit();
  }
  if (isOpen(p) && (note || added.length)) status(note || `Added ${added.join(" and ")}`, !!note);
  return true;
}
const wroteData = (u: ViewUpdate) => {
  if (!file.endsWith(".tex") || !u.transactions.some((t) => t.isUserEvent("input"))) return;
  const head = u.state.selection.main.head;
  // not inside the update: this may write into the editor
  const command = READS_DATA.exec(u.state.sliceDoc(Math.max(0, head - 1000), u.state.doc.lineAt(head).to).replace(/(^|[^\\])%.*/gm, "$1"))?.[1];
  if (command) setTimeout(() => useData(command));
};
const besideRoot = (f: string, main: string) => main.slice(0, main.lastIndexOf("/") + 1) + f;
export const mainFile = () => mainSel.value;

/** Whether `pos` lies before or after what the document prints. */
function outsideText(pos: number) {
  const text = view.state.doc.toString();
  const [start, end] = [/^[ \t]*\\begin\{document\}.*$/m.exec(text), /^[ \t]*\\end\{document\}/m.exec(text)];
  return /^[ \t]*\\documentclass/m.test(text) && !!start && (pos <= start.index + start[0].length || (!!end && pos > end.index));
}

/** Writes `code` on a line of its own where the cursor stands in the .tex file. `data`: it needs overtree-data.sty. */
export async function insertData(code: string, data = true) {
  const [p, f] = [project!, file];
  const taken = (await readIndex()).labels.map((l) => l.label);
  if (mainSel.value && (await preambles(p, mainSel.value)).some((t) => OWN_PLOT.test(t))) code = code.replace("\\plot", "\\dataplot");
  if (!isOpen(p) || f !== file) return;
  // a second plot of the same file has a label of its own
  code = code.replace(/(\blabel=)((?:fig|tab):[^,\]]+)/, (_, key, label) => {
    let [free, n] = [label, 2];
    while (taken.includes(free)) free = `${label}-${n++}`;
    return key + free;
  });
  if (!file.endsWith(".tex")) return status("Open the .tex file it belongs in, and put the cursor there", true);
  if (view.state.readOnly) return status("A sync is merging this file: insert in a moment", true);
  const head = view.state.selection.main.head;
  if (outsideText(head)) {
    dropAsset();
    setAsset(null);
    view.focus();
    return status("Put the cursor in the text, after \\begin{document}, and insert again", true);
  }
  dropAsset();
  setAsset(null);
  status("");
  const line = view.state.doc.lineAt(head);
  const [from, insert] = line.text.trim() ? [line.to, `\n${code}`] : [line.from, code];
  view.dispatch({ changes: { from, to: line.text.trim() ? from : line.to, insert }, selection: { anchor: from + insert.length }, scrollIntoView: true, userEvent: "input" });
  view.focus();
  if (data) useData("dataplot");
}

/** The place in the text under a point of the window; none if the text is not what is there. */
export function textAt(x: number, y: number) {
  return file && !asset && view.dom.contains(document.elementFromPoint(x, y)) ? view.posAtCoords({ x, y }, false) : null;
}
/** Why the files cannot be written into the text at `pos`; "" if they can. */
export function whyNotAt(rels: string[], pos: number) {
  if (!file.endsWith(".tex")) return "Only a .tex file takes a picture, a table or a chapter";
  if (view.state.readOnly) return "The file is being worked on: try again in a moment";
  if (outsideText(pos)) return "Drop it in the text, after \\begin{document}";
  for (const rel of rels) {
    if (!fileCode(rel)) return `LaTeX cannot show ${rel} in the text: it takes .png, .jpg, .pdf, .csv, .tsv and .tex. Drop it on the list of files to add it to the project`;
    if (unreadable(rel)) return `TeX does not take a file name with % # $ & ^ ~ \\ { } or a quote in it: rename ${rel}`;
    if (rel === file || rel === mainSel.value) return `${rel} cannot be a part of itself`;
  }
  return "";
}
/** Writes the commands that show the project's files `rels`, from the line of `pos` on. Gives what is still to be done by hand. */
export async function insertFiles(rels: string[], pos: number) {
  const p = project!;
  view.dispatch({ selection: { anchor: Math.min(pos, view.state.doc.length) } });
  for (const rel of rels) await insertData(fileCode(besideMain(rel, mainSel.value)), /\.[ct]sv$/i.test(rel));
  if (!rels.some((f) => /\.(png|jpe?g|pdf)$/i.test(f)) || !mainSel.value) return "";
  const known = (await preambles(p, mainSel.value)).some((t) => /^[^%\n]*\\(?:(?:usepackage|RequirePackage)[^%\n]*\b(?:graphicx|overtree-data|tikz|pgfplots)\b|documentclass[^%\n]*\{beamer\})/m.test(t));
  return known ? "" : "A picture needs \\usepackage{graphicx} before \\begin{document}: add it if the build does not know \\includegraphics";
}

/** The columns of a data file, by the name that TeX has for it. */
async function columnsOf(name: string | null) {
  const rel = name && others.find((f) => besideMain(f, mainSel.value) === name.trim());
  if (!rel) return [];
  const data = await invoke<ArrayBuffer>("read_asset", { path: project!.path, rel });
  const names = parseCsv(new TextDecoder().decode(data.slice(0, 1e5)), 1, /\.tsv$/i.test(rel) ? "\t" : "").rows[0] ?? [];
  return names.map((n, i) => ({ label: columnName(names, i), detail: columnName(names, i) === n.trim() ? undefined : n.slice(0, 40) }));
}

const ARGS: Record<string, string> = { tabular: "{${}}", "tabular*": "{\\textwidth}{${}}", tabularx: "{\\textwidth}{${}}", array: "{${}}", minipage: "{${}\\textwidth}", column: "{${}\\textwidth}", thebibliography: "{99}" };
/** Writes \begin{name}'s \end with it, unless this is the name of an environment that has one. */
function insertEnvironment(v: EditorView, c: Completion, from: number, to: number) {
  const line = v.state.doc.lineAt(from);
  const end = v.state.sliceDoc(to, to + 1) === "}" ? to + 1 : to;
  const around = openEnvironment(v.state.sliceDoc(0, line.from + line.text.lastIndexOf("\\begin", from - line.from)));
  const next = closingEnvironment(v.state.sliceDoc(end));
  if ((next && next !== around) || v.state.sliceDoc(end, line.to).trim()) return v.dispatch({ changes: { from, to, insert: c.label }, selection: { anchor: from + c.label.length }, userEvent: "input.complete" });
  const body = ["itemize", "enumerate"].includes(c.label) ? "\\item ${}" : c.label === "description" ? "\\item[${}] ${}" : "${}";
  snippet(`${c.label}}${ARGS[c.label] ?? ""}\n\t${body}\n\\end{${c.label}}`.replace("}", "\\}").replace(`\\end{${c.label}}`, `\\end\\{${c.label}\\}`))(v, c, from, end); // the first brace closes \begin{
}

const plain = (names: string[]): Completion[] => names.map((label) => ({ label }));
async function complete(ctx: CompletionContext): Promise<CompletionResult | null> {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const d = dataPlace(ctx.state.sliceDoc(Math.max(0, ctx.pos - 1000), ctx.pos), ctx.state.sliceDoc(ctx.pos, line.to));
  if (d) {
    const options =
      d.at === "option" ? DATA_OPTIONS[d.command].map((label) => ({ label, info: infoOf(optionDoc(label)) }))
      : d.at === "file" ? plain(others.filter((f) => /\.[ct]sv$/i.test(f) && !unreadable(f)).map((f) => besideMain(f, mainSel.value)))
      : d.at === "stat" ? d.command === "datastat" ? STATS.map((label) => ({ label, info: infoOf(valueDoc("stat", label)) })) : []
      : [...(DATA_VALUES[d.option] ?? []).map((label) => ({ label, info: infoOf(valueDoc(d.option, label)) })), ...(d.at === "column" || DATA_COLUMNS.test(d.option) ? await columnsOf(d.file).catch(() => []) : [])];
    return options.length ? { from: ctx.pos - d.typed.length, options, validFor: /^[^{},=\[\]]*$/ } : null;
  }
  // inside a command's braces: \ref{…}, \cref{a,b…}, \citep[p. 3]{a,b…}, \begin{…}
  const m = ctx.matchBefore(/\\[a-zA-Z]+\*?(?:\[[^\][]{0,200}\]){0,3}\{[^{}\\]*$/);
  if (m) {
    const name = /^\\([a-zA-Z]+)/.exec(m.text)![1];
    const key = /[^{},\s]*$/.exec(m.text)![0]; // what is typed of this one so far
    const files = (ext: string, keep: boolean) => {
      const dir = mainSel.value.slice(0, mainSel.value.lastIndexOf("/") + 1); // TeX names files from the main file's folder
      return texFiles.filter((f) => f.endsWith(ext) && f.startsWith(dir) && f !== mainSel.value).map((f) => f.slice(dir.length, keep ? undefined : -ext.length));
    };
    const all = () => (index ??= readIndex());
    let options: Completion[];
    if (/cite/i.test(name)) options = (await all()).cites;
    else if (/^(?:(?:eq|auto|page|name|[cCvV])?ref|[cC]refrange)$/.test(name)) options = (await all()).labels;
    else if (name === "begin") options = (await all()).envs;
    else if (name === "end") {
      const open = openEnvironment(ctx.state.sliceDoc(0, m.from));
      options = open ? plain([open]) : [];
    } else if (name === "input" || name === "include" || name === "subfile") options = plain(files(".tex", false));
    else if (name === "includegraphics" || name === "includepdf") {
      const dir = mainSel.value.slice(0, mainSel.value.lastIndexOf("/") + 1);
      options = plain(others.filter((f) => f.startsWith(dir) && /\.(png|jpe?g|pdf)$/i.test(f)).map((f) => f.slice(dir.length)));
    } else if (name === "bibliography") options = plain(files(".bib", false));
    else if (name === "addbibresource") options = plain(files(".bib", true));
    else if (name === "usepackage" || name === "RequirePackage") options = plain([...PACKAGES, ...files(".sty", false)]);
    else if (name === "documentclass") options = plain([...CLASSES, ...files(".cls", false)]);
    else return null;
    return { from: m.to - key.length, options, validFor: /^[^{},\s]*$/ };
  }
  const c = ctx.matchBefore(/\\+[a-zA-Z]*\*?$/);
  if (!c || /^\\+/.exec(c.text)![0].length % 2 === 0) return null; // \\ ends a line
  const from = c.from + c.text.lastIndexOf("\\");
  return { from, options: (await (index ??= readIndex())).commands, validFor: /^\\[a-zA-Z]*\*?$/ };
}
/** After these a list of what goes inside opens at once. */
const FILLED = /^\\(?:[a-zA-Z]*cite[a-zA-Z]*|[a-zA-Z]*ref|begin|end|input|include|includegraphics|usepackage|documentclass|bibliography|addbibresource|plot|data(?:table|stat|cell))\*?$/;

// the line a double-click in the PDF lands on lights up for a moment
const flashLine = StateEffect.define<number | null>();
const aimLine = StateEffect.define<number | null>(); // and the one a dragged file would be written after
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(d, tr) {
    for (const e of tr.effects) if (e.is(flashLine) || e.is(aimLine)) d = e.value === null ? Decoration.none : Decoration.set(Decoration.line({ class: e.is(aimLine) ? "cm-aim" : "cm-flash" }).range(e.value));
    return d.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});
export function flash(from: number) {
  view.dispatch({ effects: flashLine.of(from) });
  setTimeout(() => view.dispatch({ effects: flashLine.of(null) }), 1300);
}

let aimed: number | null = null;
/** Marks the line of `pos`, where a dragged file would go; by null, none. */
export function aim(pos: number | null) {
  const from = pos === null ? null : view.state.doc.lineAt(pos).from;
  if (from !== aimed) view.dispatch({ effects: aimLine.of((aimed = from)) });
}

/** Puts `text`, which is what the file `rel` holds on disk, in the editor. */
/** The editor's header names the file: its folders quietly, its name in full weight. */
function nameFile() {
  const rel = asset ?? file;
  const cut = rel.lastIndexOf("/") + 1;
  $("fname").replaceChildren(el("span", "dir", rel.slice(0, cut)), rel.slice(cut) || "Editor");
  $("fname").title = rel;
}

export function show(rel: string, text: string) {
  file = rel;
  base = text;
  dirty = false;
  nameFile();
  $("tree").classList.remove("dirty");
  markActive();
  // a file with Windows line ends keeps them: the editor works in \n (so pasted text and line numbers stay right)
  // and the save puts \r\n back, instead of rewriting every line of the file
  crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  forgetJumps();
  view.setState(
    EditorState.create({
      doc: text,
      extensions: [
        vimSlot.of(vimOn ? vim({ status: true }) : []),
        keys,
        tabTakes,
        follows,
        flashField,
        basicSetup,
        StreamLanguage.define(stex),
        EditorState.languageData.of(() => [{ autocomplete: complete }]),
        hints(() => (index ??= readIndex())),
        autocompletion({ activateOnCompletion: (c) => FILLED.test(c.label) }),
        syntaxHighlighting(classHighlighter), // tok-* classes, coloured in styles.css
        darkSlot.of(EditorView.darkTheme.of(dark.matches)),
        lockSlot.of(EditorState.readOnly.of(locked)),
        conflictField,
        lintGutter(),
        EditorView.lineWrapping,
        // the system's spell check underlines typos (right-click for suggestions); autocorrect stays off, it would rewrite LaTeX
        EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", autocapitalize: "off" }),
        EditorView.updateListener.of(recordBrackets),
        EditorView.updateListener.of((u) => (u.docChanged && typed(), u.docChanged && wroteData(u), u.docChanged && conflictCount(u.startState) > 0 && conflictCount(u.state) === 0 && settled(), u.selectionSet && selectionMoved(u.transactions.some((t) => t.isUserEvent("select.pdf"))))),
      ],
    }),
  );
}

/** Puts the cursor on `line`, in the middle of the view; with `len`, the `len` chars from column `col` are selected. */
export function jump(line?: number, col = 0, len = 0) {
  if (!line || line > view.state.doc.lines) return;
  const l = view.state.doc.line(line);
  const pos = Math.min(l.from + col, l.to);
  view.dispatch({ selection: { anchor: pos, head: Math.min(pos + len, l.to) }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
}

/** Selects a stretch of the open file and shows it. `fromPdf`: it is what the reader is selecting in the PDF, where the
 * selection and the focus stay, and which needs no mark of it. */
export function selectPassage(from: number, to: number, fromPdf: boolean) {
  if (fromPdf) view.contentDOM.blur(); // an editor with the focus would take the page's selection to itself
  view.dispatch({ selection: { anchor: from, head: to }, effects: EditorView.scrollIntoView(from, { y: "center" }), userEvent: fromPdf ? "select.pdf" : "select" });
}

export async function openFile(rel: string, line?: number, col?: number, len?: number, reveal = true) {
  dropAsset();
  if (reveal) editSplit.reveal($("editpane")); // a folded editor opens for the file the reader asked for
  if (rel !== file) {
    await save();
    // the backend reads UTF-8 only; this one failure gets its own words, any other keeps its own
    const text = await invoke<string>("read_file", { path: project!.path, rel }).catch((e) => {
      throw String(e).includes("valid UTF-8") ? `${rel} is not text in UTF-8, so it can't be edited here${texFiles.includes(rel) ? ": convert it to UTF-8" : ""}` : e;
    });
    show(rel, text);
  }
  if (asset) setAsset(null);
  leaveUses();
  showDiagnostics();
  jump(line, col, len);
  view.focus();
}

/** The file to build when none is chosen: the one that looks like a document (`list_tex` says which). */
export const rootOf = ({ files, main }: { files: string[]; main: string | null }) => main ?? files.find((f) => f.endsWith(".tex")) ?? files[0];

export async function openProject(p: Project) {
  const { files, main } = await invoke<{ files: string[]; main: string | null }>("list_tex", { path: p.path });
  if (!files.length) return say("No .tex files in this project", true);
  project = p;
  file = "";
  others = [];
  times = new Map();
  setAsset(null);
  setCmpRun(cmpRun + 1);
  setShown(null);
  for (const id of ["diff", "pa", "pb", "la", "lb", "dstat", "cpos"]) $(id).replaceChildren();
  errors = [];
  showErrors();
  $("pname").textContent = p.name;
  pdfRun++;
  $("pdf").replaceChildren();
  $("pdf").dataset.empty = NO_PDF;
  setPart((partShown = null));
  setOne(false);
  $("agentmarks").hidden = $("enginebar").hidden = true;
  setPreviewPdf(null);
  setPreviewMain(null);
  setNotesBroken(false);
  const saved = await invoke<(Note | Highlight)[]>("load_notes", { path: p.path }).catch((e) => {
    setNotesBroken(true); // never save over a file we couldn't read
    say(String(e), true);
    return [];
  });
  // Windows versions up to 0.1.5 stored `sub\main.tex`; a name the project really has is left alone
  const slashed = (f: string) => (files.includes(f) ? f : f.replace(/\\/g, "/"));
  for (const n of saved) {
    if (n.main) n.main = slashed(n.main);
    if ("file" in n && n.file) n.file = slashed(n.file);
  }
  const isHighlight = (n: Note | Highlight) => "kind" in n && n.kind === "highlight"; // an older notes.json has none
  setHighlights(saved.filter(isHighlight) as Highlight[]);
  setNotes(saved.filter((n) => !isHighlight(n)) as Note[]);
  closeFinds();
  renderMenu();
  $("psearch").hidden = $("zpanel").hidden = true;
  $("psl").replaceChildren();
  psRun++;
  $("commitform").hidden = $("srvform").hidden = $("gtokform").hidden = $("ztokform").hidden = $("idform").hidden = true; // neither a message nor a token asked for in the last project
  $<HTMLInputElement>("srvurl").value = ""; // the last project's server is none of this one's
  $("gitgroup").hidden = false;
  $("gfetch").hidden = $("seenew").hidden = true; // until its own state is read
  $<HTMLButtonElement>("gfetch").disabled = false;
  setGit(null);
  refreshGit(true);
  autoBox.checked = localStorage.getItem(autoKey()) === "1";
  setTypedAt(0);
  setTouched(false);
  setSyncFails(0);
  setRetryAt(0);
  setConflictFiles(new Set()); // another project's stopped merge does not pause this one's auto-sync
  armAuto();
  texFiles = files;
  index = null;
  setOwn(new Map());
  myName = await invoke<string>("my_name", { path: p.path }).catch(() => "");
  buildTree(files);
  const m = slashed(localStorage.getItem(mainKey()) ?? "");
  const root = files.includes(m) ? m : rootOf({ files, main });
  setMain(root);
  engineSel.value = localStorage.getItem(engineKey()) ?? "pdflatex";
  status("");
  $("app").hidden = true;
  $("work").hidden = false;
  let why = "";
  // opening a project keeps the folded panes folded
  await openFile(root, undefined, undefined, undefined, false).catch((e) => {
    // the editor holds no file now and must not keep, or save, the last project's text
    why = String(e);
    show("", "");
    view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of(true)) });
  });
  // a build with the wrong engine fails, and the last PDF loses its links to the source: ask first
  await engineFits();
  if (p !== project) return;
  compile(false, why).catch(() => {}); // shows the last PDF at once when nothing changed, builds otherwise, waits for the answer if there is a question; the build's line comes after the reason
}

/** Whether a build must wait: the question about the engine is not answered yet. */
export const engineAsked = () => !$("enginebar").hidden;
export const PICK_ENGINE = "Not built yet: choose the TeX engine over the PDF";
let workBuilt: Promise<unknown> = Promise.resolve();
/** Builds the working tree. One build at a time: the editor's and Compare's share a folder. */
export function buildWork(args: { path: string; main: string | null; engine: string; fast: boolean }) {
  if (engineAsked()) return Promise.reject(PICK_ENGINE);
  const b = workBuilt.then(() => invoke<Build>("compile", args));
  workBuilt = b.catch(() => {});
  return b;
}

function buildPart(args: { path: string; main: string; engine: string; part: string }) {
  const b = workBuilt.then(() => invoke<Build>("compile_part", args)); // in turn with the builds: it copies their files
  workBuilt = b.catch(() => {});
  return b;
}

/** Shows the agent's edits without waiting for the whole document: TeX stops after the last page that has one, and the
 * pages after it stay as they were, until `compile` builds them all. False where that does not pay or work. */
export async function compileEdited(p: Project) {
  const main = localStorage.getItem(mainKey())!;
  const pages = pdfDocs.get($("pdf"))?.recs.length ?? 0;
  if (!previewPdf || previewMain !== main) return false;
  const last = (await lastEdited(p, previewPdf)) + 1; // one more: the edit may have pushed its text over a page's end
  if (last === 1 || last > pages * 0.7) return false;
  const t = performance.now();
  const b = workBuilt.then(() => invoke<string | null>("compile_pages", { path: p.path, main, engine: engineSel.value, pages: last })); // in turn with the builds: it reads their files
  workBuilt = b.catch(() => {});
  const pdf = await b;
  if (!pdf || !isOpen(p)) return !isOpen(p);
  if (part || previewMain !== main) return false; // one file was asked for meanwhile
  const r = ++pdfRun;
  const marks = await agentMarks(p, pdf);
  await renderPdf(() => r === pdfRun, $("pdf"), pdf, marks.deco, last);
  if (r !== pdfRun) return true;
  marks.shown();
  drawNotes();
  status(`The agent is working · pages 1 to ${last} are new (${((performance.now() - t) / 1000).toFixed(1)}s), the rest follow when it is done`);
  return true;
}

/** ⌘↵: one quick engine pass (refs may lag a build). Full (⇧⌘↵): latexmk's complete cycle.
 * `after` is what a sync just did: it stays in front of the build's own line, which would replace it. Such a build,
 * which nobody pressed Compile for, shows again what was asked for last (`only`: one file, or null for the whole
 * document). */
export async function compile(full = false, after = "", only = full ? null : after ? part : wanted()) {
  const p = project;
  if (!p) return;
  const say = (text: string, error = false) => status(after ? `${after} · ${text}` : text, error);
  if (engineAsked()) return say(PICK_ENGINE);
  const main = localStorage.getItem(mainKey())!;
  if (only === main) only = null; // the file shown alone was made the main one
  setPart(only);
  const btns = [$<HTMLButtonElement>("compile"), $<HTMLButtonElement>("fullbuild")];
  btns.forEach((x) => (x.disabled = true));
  say(full ? `Full build of ${main}…` : `Compiling ${only ?? main}…`);
  const t = performance.now();
  let texSecs = "";
  try {
    await save();
    const b = only ? await buildPart({ path: p.path, main, engine: engineSel.value, part: only }) : await buildWork({ path: p.path, main, engine: engineSel.value, fast: !full });
    texSecs = ((performance.now() - t) / 1000).toFixed(1);
    if (p !== project || only !== part) return; // the user left for another project during the build, or asked for another file
    errors = b.errors;
    showErrors(b.log);
    showDiagnostics();
    // an empty pane that still said "press Compile" after a build would send the user in a circle
    $("pdf").dataset.empty = b.pdf ? NO_PDF : "The build failed before it made a PDF. The errors are listed under the editor: fix the first one, then compile again.";
    // WebKit won't draw a PDF inside a frame, so the preview uses pdf.js like Compare
    const r = ++pdfRun;
    if (b.pdf) {
      const marks = await agentMarks(p, b.pdf);
      if (r !== pdfRun) return;
      await renderPdf(() => r === pdfRun, $("pdf"), b.pdf, marks.deco);
      if (r === pdfRun) {
        marks.shown();
        setPreviewPdf(b.pdf);
        partShown = only;
        setPreviewMain(only ?? main); // notes made on a file shown alone are that file's: its pages are not the document's
        drawNotes();
        if (!only) reanchor(p, r, b.pdf); // in the background: it reads the whole PDF, and the build is already done
      }
    } else if (previewMain !== (only ?? main)) {
      $("pdf").replaceChildren(); // the pages there are another document's
      setPreviewPdf(null);
      setPreviewMain(null);
      partShown = only;
    }
    const shown = ((performance.now() - t) / 1000 - Number(texSecs)).toFixed(1);
    const failed = errors.length > 0 || !b.pdf || !!b.log; // a failed build can still leave an older PDF behind
    const what = errors.length ? plural(errors.length) : failed ? "Build failed" : only ? `${only} alone` : b.quick ? "Quick pass (refs may lag — Full for final)" : "Compiled";
    say(b.cached ? `Nothing changed since the last build · showing it${errors.length ? ` · ${plural(errors.length)}` : ""}` : `${what} · TeX ${texSecs}s · shown ${shown}s`, failed);
  } catch (e) {
    const err = String(e);
    // a drawing in a macro prints where it is used: that file is shown instead, or the whole document
    if (only && err.includes("prints nothing by itself")) {
      const texts = await Promise.all(texFiles.filter((f) => f.endsWith(".tex")).map(async (f): Promise<[string, string]> => [f, await invoke<string>("read_file", { path: p.path, rel: f }).catch(() => "")]));
      if (p !== project || only !== part) return;
      const use = inputOf(only, main, new Map(texts));
      if (use) {
        const from = use[0] === main ? null : use[0];
        await compile(false, `${after ? `${after} · ` : ""}${only} prints nothing by itself: this is ${from ?? "the whole document"}`, from);
        if (from && p === project && partShown === from && part === from && previewPdf) await findInPdf(...use).catch(() => {}); // the pages are there either way
        return;
      }
    }
    if (only === part && p === project) setPart(partShown); // the pane still shows what it did
    say(err.startsWith("cannot run") ? `${err} — is TeX installed (MacTeX, TeX Live or MiKTeX)?` : err, true);
  } finally {
    btns.forEach((x) => (x.disabled = false));
  }
}

engineSel.onchange = () => {
  localStorage.setItem(engineKey(), engineSel.value);
  $("enginebar").hidden = true;
};
mainSel.onchange = () => {
  setMain(mainSel.value);
  if (part === mainSel.value) setPart(null);
  engineFits();
  status(`${mainSel.value} is now the main file`);
};
$("compile").onclick = () => compile();
$("fullbuild").onclick = () => compile(true);
$("back").onclick = async () => {
  // a failed save asks first: leaving drops what was typed, staying may never end (the project's drive is gone)
  const err = await save().then(() => null, (e) => String(e));
  if (err !== null) {
    const leave = await confirm(`Could not save ${file}: ${err}\n\nLeave anyway? What you typed in ${file} since the last save will be lost.`, {
      title: "Not saved",
      kind: "warning",
      okLabel: "Leave without saving",
      cancelLabel: "Stay",
    }).catch(() => false);
    if (!leave) return fail(`Could not save ${file}: ${err}`);
    dirty = false;
  }
  await flushNotes(); // the note being typed, before the lists in memory are another project's
  await inTurn(async () => {}); // a file being renamed or deleted: what goes by its name is this project's
  showCompare(false);
  setCmpRun(cmpRun + 1); // a build still running has nowhere to show its result
  $("work").hidden = true;
  $("app").hidden = false;
  project = null;
  armAuto(); // no project: no timer
  home().catch(oops);
};
// ⌘↵ runs the screen's main action and ⌘S saves, wherever the focus is. Capturing keeps the key
// from CodeMirror, whose own ⌘↵ inserts a blank line.
window.addEventListener(
  "keydown",
  (e) => {
    const key = e.code === "KeyS" ? "s" : e.key; // .code, because a non-Latin layout reports another .key for S
    if ($("work").hidden || !(e.metaKey || e.ctrlKey) || (key !== "Enter" && key !== "s")) return;
    if (key === "Enter" && (e.target as HTMLElement).closest?.(".notepop, #commitform")) return; // ⌘↵ there means "done"
    e.preventDefault();
    e.stopPropagation();
    if (key === "s") e.repeat || (e.shiftKey ? $("gsync").click() : commitNow());
    else $($("cmp").hidden ? (e.shiftKey ? "fullbuild" : "compile") : "runcmp").click();
  },
  true,
);
// CSS follows the system theme by itself; CodeMirror's built-in styles and the graph's canvas don't
dark.addEventListener("change", () => {
  view.dispatch({ effects: darkSlot.reconfigure(EditorView.darkTheme.of(dark.matches)) });
  if (!$("graph").hidden) refresh().catch(oops);
});

// ---- ⇧⌘F: search every text file of the project ----
type FoundLine = { file: string; line: number; before: string; hit: string; after: string; col: number };
const psq = $<HTMLInputElement>("psq");
let psRun = 0; // a search that a newer one replaced is dropped
let psTimer = 0;

export function openSearch() {
  if (!project) return;
  editSplit.reveal($("editpane")); // the search and its results live over the editor
  const { from, to } = view.state.selection.main;
  const sel = view.state.sliceDoc(from, to);
  if (sel && sel.length <= 100 && !sel.includes("\n")) psq.value = sel;
  $("psearch").hidden = false;
  psq.focus();
  psq.select();
  findAll().catch(fail);
}
function closeSearch() {
  psRun++;
  $("psearch").hidden = true;
  view.focus();
}
async function findAll() {
  usesBeside = null;
  const [run, p, q] = [++psRun, project, psq.value];
  const list = $("psl");
  if (!p || !q) return void (list.replaceChildren(), ($("psn").textContent = ""));
  await save().catch(() => {}); // the search reads the disk: what was typed counts too
  const r = await invoke<{ hits: FoundLine[]; capped: boolean }>("search_project", { path: p.path, query: q });
  if (run !== psRun) return;
  const files = new Set(r.hits.map((h) => h.file)).size;
  $("psn").textContent = !r.hits.length ? "No matches" : r.capped ? `First ${r.hits.length} matches; more are not shown` : `${r.hits.length} line${r.hits.length === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}`;
  showLines(r.hits);
}
function showLines(hits: FoundLine[], go = (h: FoundLine): Promise<void> => openFile(h.file, h.line, h.col, h.hit.length)) {
  $("psl").replaceChildren(
    ...hits.map((h, i) => {
      const b = el("button", i ? "hit" : "hit on");
      const snip = el("span", "snip");
      snip.append(h.before, Object.assign(document.createElement("mark"), { textContent: h.hit }), h.after);
      b.append(el("span", "where", `${h.file}:${h.line}`), snip);
      b.onclick = () => {
        $("psl").querySelector(".on")?.classList.remove("on");
        b.classList.add("on");
        go(h).catch(fail);
      };
      return b;
    }),
  );
}
const MOST = 500; // rows, as in a search
let usesBeside: string | null = null; // the file on screen that a list of uses goes with; a search's results go with any
/** Another file was opened, and not from the list: the list of uses goes. */
function leaveUses() {
  if (!usesBeside || usesBeside === (asset ?? file)) return;
  usesBeside = null;
  psRun++;
  $("psearch").hidden = true;
}
/** Lists the lines that use a file, in the place of a search's results. With `inPdf`, for "Show in PDF": the places of
 * the document where the file, or what it defines at that line of it, is used; a click shows one in the PDF. False, and
 * no list, when there is no choice to make. */
export async function showUses(rel: string, inPdf?: number) {
  const [run, p] = [++psRun, project];
  if (!p) return false;
  await save().catch(() => {});
  const texts = await readAll(/\.(tex|sty|cls)$/);
  if (run !== psRun || p !== project) return true; // something newer was asked for
  const main = mainFile();
  const doc = new Set(reached(main, texts));
  const outside = (f: string) => f.endsWith(".tex") && !doc.has(f); // an old chapter that nothing loads uses it for nothing
  const drawn = inPdf ? definedAt(texts.get(rel) ?? "", inPdf) : null;
  const uses = drawn ? usesOf([drawn], texts) : (inPdf ? loadsOf : usesOfFile)(rel, main, texts, listed());
  if (inPdf) uses.splice(0, uses.length, ...uses.filter(([f]) => !outside(f)));
  if (inPdf && uses.length < 2) return false;
  uses.sort((a, b) => Number(outside(a[0])) - Number(outside(b[0])));
  const idle = uses.filter(([f]) => outside(f)).length;
  editSplit.reveal($("editpane"));
  usesBeside = asset ?? file;
  psq.value = "";
  $("psearch").hidden = false;
  const name = drawn ?? rel.slice(rel.lastIndexOf("/") + 1);
  $("psn").textContent = !uses.length ? `No use of ${name} found` : `${name}: ${uses.length > MOST ? `the first ${MOST} of ` : ""}${uses.length} place${uses.length === 1 ? "" : "s"}${idle ? `, ${idle === uses.length ? "all" : idle} in files that ${main} does not load` : ""}`;
  showLines(
    uses.slice(0, MOST).map(([f, line, hit]) => {
      const text = texts.get(f)!.split("\n")[line - 1];
      const col = Math.max(0, text.indexOf(hit));
      return { file: f, line, col, hit, before: col > 24 ? `…${text.slice(col - 20, col)}` : text.slice(0, col).trimStart(), after: text.slice(col + hit.length, col + 200) + (outside(f) ? "   (not in the document)" : "") };
    }),
    (h) => (inPdf ? findInPdf(h.file, h.line) : openFile((usesBeside = h.file), h.line, h.col, h.hit.length)),
  );
  psq.focus(); // the arrows and ↵ walk the list from there
  return true;
}
$("uses").onclick = () => showUses(asset ?? file).catch(fail);
psq.oninput = () => {
  clearTimeout(psTimer);
  psTimer = window.setTimeout(() => findAll().catch(fail), 200);
};
$("psearch").onkeydown = (e) => {
  const rows = [...$("psl").querySelectorAll<HTMLElement>(".hit")];
  const on = rows.findIndex((r) => r.classList.contains("on"));
  if (e.key === "Escape") (e.preventDefault(), closeSearch());
  else if (e.target === psq && (e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
    e.preventDefault();
    rows[on]?.classList.remove("on");
    const to = rows[(on + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
    to.classList.add("on");
    to.scrollIntoView({ block: "nearest" });
  } else if (e.target === psq && e.key === "Enter") (e.preventDefault(), rows[Math.max(on, 0)]?.click());
};
$("psx").onclick = closeSearch;
$("findall").onclick = openSearch;

