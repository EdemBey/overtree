// What happens in the PDF preview: notes, highlights, and the way between a spot in the PDF and its source line.
import { invoke } from "@tauri-apps/api/core";
import { lines, locate, safeColor, words } from "./find";
import { bareWord, chooseSource, definedAt, dropNotes, findPassage, findPrinted, holdsContext, pickInLine, printedParts, rankSources, reached, loadsOf, sourceText, usesOf } from "./source";
import type { Box } from "./compare";
import type { Highlight, Note, Project, Rect } from "./types";
import { keys } from "./keys";
import { $, el, fail, status } from "./util";
import { addComment, asset, file, listed, mainFile, flash, jump, openFile, pdfRun, project, selectPassage, showUses, texFiles, view } from "./editor";
import { at, glyph, pageTexts, pdfDocs, refitPdfs } from "./pdf";
import { editSplit } from "./layout";
import { popup } from "./home";

// ---- personal notes on the PDF preview (saved in <project>/.overtree/notes.json) ----
export let notes: Note[] = [];
export const setNotes = (v: typeof notes) => (notes = v);
export let highlights: Highlight[] = [];
export const setHighlights = (v: typeof highlights) => (highlights = v);
export let previewPdf: string | null = null;
export const setPreviewPdf = (v: typeof previewPdf) => (previewPdf = v);
export let previewMain: string | null = null; // the main file of the build that the preview shows
export const setPreviewMain = (v: typeof previewMain) => (previewMain = v);
/** Whether a note or highlight belongs to the document in the preview (one without a main file: to any). */
const inDoc = (x: { main?: string }) => !x.main || x.main === previewMain;

export let notesBroken = false;
export const setNotesBroken = (v: typeof notesBroken) => (notesBroken = v);

/** Writes the open project's notes. `p` is the project the caller's notes came from: if another is open by now, the
 * lists in memory are not its notes any more and nothing is written. */
async function saveNotes(p = project) {
  if (!p || p !== project) return;
  if (notesBroken) throw new Error("notes.json could not be read, so new notes are not saved");
  await invoke("save_notes", { path: p.path, notes: [...notes.filter((n) => n.text.trim()), ...highlights] }); // an empty pin is not kept
}

/** Files were renamed: the notes go by their names now. `moved` gives a file's. */
export async function renameInNotes(moved: (f: string) => string) {
  const was = JSON.stringify([notes, highlights]);
  for (const n of notes) if (n.file) n.file = moved(n.file) || n.file;
  for (const x of [...notes, ...highlights]) if (x.main) x.main = moved(x.main) || x.main;
  if (previewMain) previewMain = moved(previewMain) || previewMain;
  if (JSON.stringify([notes, highlights]) !== was) await saveNotes();
}

// What is typed in a popover goes into its note at once and to the file a moment after the last key; `flushNotes` does it now.
let editing: { id: string; ta: HTMLTextAreaElement } | null = null; // the open popover, to open it again when the pages are drawn anew
let pending: { timer: number; p: Project } | null = null;
function saveSoon() {
  if (pending) clearTimeout(pending.timer);
  pending = { p: project!, timer: window.setTimeout(flushNotes, 400) };
}
/** Writes a save that is waiting (the project must still be the open one: call it before leaving). */
export async function flushNotes() {
  if (!pending) return;
  clearTimeout(pending.timer);
  const { p } = pending;
  pending = null;
  await saveNotes(p).catch(fail);
}

export function drawNotes() {
  const ed = editing;
  const [focused, top] = [document.activeElement as HTMLElement | null, $("pdf").scrollTop];
  document.querySelector(".notepop")?.remove();
  drawHighlights();
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    page.querySelectorAll(".pin").forEach((e) => e.remove());
    const i = Number(page.dataset.page);
    for (const n of notes.filter((n) => n.page === i && inDoc(n))) {
      const b = document.createElement("button");
      b.className = "pin";
      b.dataset.id = n.id;
      Object.assign(b.style, at({ x: n.x, y: n.y })); // in points: a zoom moves it with no redrawing
      b.title = n.text;
      b.setAttribute("aria-label", `Note: ${n.text || "empty"}`);
      b.onclick = (e) => (e.stopPropagation(), openNote(n, page));
      page.append(b);
    }
  }
  // a build draws the pages anew and the popover with them: the one being typed in opens again, with its text and cursor
  const [h, n] = [highlights.find((x) => x.id === ed?.id), notes.find((x) => x.id === ed?.id)];
  const page = (h ?? n) && $("pdf").querySelector<HTMLElement>(`.page[data-page="${(h ?? n)!.page}"]`);
  if (!ed) return;
  if (!page) return void (editing = null);
  h ? openHighlight(h, page) : openNote(n!, page);
  document.querySelector<HTMLTextAreaElement>(".notepop textarea:not([hidden])")?.setSelectionRange(ed.ta.selectionStart, ed.ta.selectionEnd);
  $("pdf").scrollTop = top; // opening it scrolled to it
  if (focused?.isConnected && focused !== document.body) focused.focus({ preventScroll: true }); // the user is typing elsewhere, in the source: the keys stay there
}

/** Popover editor for one note, inside its page. Empty text on Done deletes the note. */
function openNote(n: Note, page: HTMLElement) {
  document.querySelector(".notepop")?.remove();
  const pop = document.createElement("div");
  pop.className = "notepop";
  pop.style.left = `min(calc(${n.x} * var(--s) * 1px), calc(100% - 330px))`;
  pop.style.top = `calc(${n.y} * var(--s) * 1px + 18px)`;
  pop.innerHTML = `<textarea rows="4" aria-label="Note text" placeholder="Your note (only on this computer)"></textarea>
    <div class="row"><button class="src quiet"></button><span class="sp"></span><button class="send quiet" title="Put this note in the source as a comment above that line, for your co-authors: they get it when you push. The note itself goes.">To source</button><button class="del quiet">Delete</button><button class="ok primary">Done</button></div>`;
  const ta = pop.querySelector("textarea")!;
  ta.value = n.text;
  editing = { id: n.id, ta };
  ta.oninput = () => ((n.text = ta.value), saveSoon());
  const src = pop.querySelector<HTMLButtonElement>(".src")!;
  src.hidden = !n.file;
  src.textContent = n.file ? `${n.file}:${n.line}` : "";
  src.title = "Show this place in the source";
  src.onclick = () => openFile(n.file!, n.line).catch(fail);
  const close = async (keep: boolean) => {
    editing = null;
    n.text = ta.value.trim();
    if (!keep || !n.text) notes = notes.filter((x) => x !== n);
    drawNotes();
    await saveNotes().catch(fail);
  };
  const send = pop.querySelector<HTMLButtonElement>(".send")!;
  send.hidden = !n.file;
  send.onclick = async () => {
    if (!ta.value.trim()) return ta.focus();
    try {
      await openFile(n.file!, n.line);
      if (!addComment(ta.value.trim())) return; // the editor is held by a sync: the note stays
      await close(false);
    } catch (e) {
      fail(e);
    }
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(true);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(false);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) (e.preventDefault(), e.stopPropagation(), close(true));
  };
  pop.onclick = pop.ondblclick = (e) => e.stopPropagation();
  page.append(pop);
  ta.focus();
}

/** A note at (`x`, `y`) points of `page`, open for typing. */
function newNote(page: HTMLElement, x: number, y: number) {
  const n: Note = { id: crypto.randomUUID(), page: Number(page.dataset.page), x, y, text: "", created: Date.now(), main: previewMain ?? undefined };
  notes.push(n);
  drawNotes();
  openNote(n, page);
  // which source line is under the note, so the note can jump there later
  const p = project;
  invoke<[string, number] | null>("synctex_edit", { path: project!.path, pdf: previewPdf, page: n.page, x: n.x, y: n.y })
    .then(async (hit) => {
      if (!hit) return;
      [n.file, n.line] = hit;
      // remember which box of that line the note sits on, so it can follow the text later
      const boxes = await lineBoxes(previewPdf!, n.file, n.line);
      const near = nearest(boxes, n);
      if (near) [n.k, n.dy] = [boxes.indexOf(near), n.y - near.y];
      const src = document.querySelector<HTMLButtonElement>(".notepop .src");
      if (src) (src.hidden = false), (src.textContent = `${n.file}:${n.line}`);
      const send = document.querySelector<HTMLButtonElement>(".notepop .send");
      if (send) send.hidden = false;
      if (n.text) saveNotes(p).catch(fail);
    })
    .catch(() => {});
}

const CTX = 8;
/** The printed words just before and just after the selected one, read from the page's text layer. Ranges, not
 * offsets: WebKit's double-click may put the selection's ends on elements rather than inside text. */
function printedContext(range: Range, layer: Element): [string[], string[]] {
  const side = (from: [Node, number], to: [Node, number]) => {
    const r = document.createRange();
    r.setStart(...from);
    r.setEnd(...to);
    const f = r.cloneContents();
    const leaves = [...f.querySelectorAll("span")].filter((x) => !x.querySelector("span"));
    return words(leaves.length ? leaves.map((x) => x.textContent).join(" ") : (f.textContent ?? ""));
  };
  return [side([layer, 0], [range.startContainer, range.startOffset]).slice(-CTX), side([range.endContainer, range.endOffset], [layer, layer.childNodes.length]).slice(0, CTX)];
}

/** Opens the source of what is printed at a point of the window, on the very word when `range` holds one. */
async function showSource(page: HTMLElement, cx: number, cy: number, range: Range | null) {
  const word = range?.toString().trim() ?? "";
  // how far along its printed line the word is: of several equal words in the source line, the one about there
  let at = 0.5;
  let ctx: [string[], string[]] = [[], []];
  const layer = page.querySelector(":scope > .textLayer");
  if (range && layer && word) {
    const w = range.getBoundingClientRect();
    const same = [...layer.querySelectorAll("span:not(.markedContent)")].map((x) => x.getBoundingClientRect()).filter((q) => q.width > 0 && Math.abs(q.top + q.height / 2 - (w.top + w.height / 2)) < w.height * 0.4);
    const [l, r] = [Math.min(...same.map((q) => q.left)), Math.max(...same.map((q) => q.right))];
    if (r > l) at = Math.min(1, Math.max(0, ((w.left + w.right) / 2 - l) / (r - l)));
    ctx = printedContext(range, layer);
  }
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  const run = ++passageRun;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const p = project;
  const hit = await sourceAt(Number(page.dataset.page), (cx - r.left) / sc, (cy - r.top) / sc, bareWord(word), ctx);
  if (p !== project || run !== passageRun) return;
  // the table of contents and the like come from files TeX wrote itself
  if (!hit) return status("No source line for this spot: TeX made this part itself");
  await openFile(hit[0], hit[1]);
  const line = view.state.doc.line(Math.min(hit[1], view.state.doc.lines));
  // a footnote mark sticks to its word in the PDF's text ("simulator2", "2CARLA"); see `bareWord`
  const [w, col] = pickInLine(line.text, word, at, ctx);
  if (col >= 0) jump(line.number, col, w.length);
  flash(line.from);
}

/** The printed word under a point of the window. */
function wordAt(x: number, y: number) {
  const r = document.caretRangeFromPoint(x, y);
  if (r?.startContainer.nodeType !== Node.TEXT_NODE || !r.startContainer.parentElement?.closest("#pdf .textLayer")) return null;
  const t = r.startContainer.textContent!;
  const [a, z] = [/[\p{L}\p{N}]*$/u.exec(t.slice(0, r.startOffset))![0].length, /^[\p{L}\p{N}]*/u.exec(t.slice(r.startOffset))![0].length];
  r.setStart(r.startContainer, r.startOffset - a);
  r.setEnd(r.startContainer, r.startOffset + a + z);
  return a + z ? r : null;
}

type Printed = { text: string; from: number; to: number; first: Range; last: Range };
/** What is selected in the PDF: the text of the pages it touches, where in it the selection is, and its first and last
 * words. Null when it holds no word. */
function printedSelection(): Printed | null {
  const range = pdfSelection();
  if (!range || !previewPdf) return null;
  let [text, from, to] = ["", -1, 0];
  let first: Range | null = null;
  let last: Range | null = null;
  for (const layer of $("pdf").querySelectorAll(".page > .textLayer")) {
    if (!range.intersectsNode(layer)) continue;
    const nodes = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    for (let n = nodes.nextNode(); n; n = nodes.nextNode()) {
      if (n.nodeName === "BR") text += " ";
      if (n.nodeType !== Node.TEXT_NODE) continue;
      const t = n.textContent!;
      const [a, z] = [n === range.startContainer ? range.startOffset : 0, n === range.endContainer ? range.endOffset : t.length];
      if (a < z && range.intersectsNode(n)) {
        if (from < 0) from = text.length + a;
        to = text.length + z;
        for (const m of t.slice(a, z).matchAll(/[\p{L}\p{N}]+/gu)) {
          last = document.createRange();
          last.setStart(n, a + m.index);
          last.setEnd(n, a + m.index + m[0].length);
          first ??= last;
        }
      }
      text += t;
    }
    text += " ";
  }
  return first && last && { text, from, to, first, last };
}

const middle = (word: Range) => {
  const page = word.startContainer.parentElement!.closest<HTMLElement>(".page")!;
  const b = word.getBoundingClientRect(); // it may be out of view: the page's own place counts
  return [page, b.left + b.width / 2, b.top + b.height / 2] as const;
};

/** The file and the lines where the selected text begins and ends, roughly; null when they are not in one file. */
async function passageLines(sel: Printed) {
  const [a, b] = await Promise.all(
    [sel.first, sel.last].map((word) => {
      const [page, x, y] = middle(word);
      const [r, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
      return sourceAt(Number(page.dataset.page), (x - r.left) / sc, (y - r.top) / sc, bareWord(word.toString()), printedContext(word, page.querySelector(":scope > .textLayer")!));
    }),
  );
  return a && b && a[0] === b[0] ? { file: a[0], from: a[1], to: b[1] } : null;
}

let passageRun = 0; // a search that a newer one replaced is dropped
/** Starts a search for a passage. The answer tells whether it still counts: not after typing, a build or a project change. */
function passageSearch() {
  const [run, p, pdf, doc] = [++passageRun, project, pdfRun, view.state.doc];
  return () => run === passageRun && p === project && pdf === pdfRun && doc === view.state.doc;
}

/** Opens the source of the selected PDF text and selects it there, or its first word when the rest is not certain.
 * False when none is selected. */
export function selectionToSource() {
  const sel = printedSelection();
  if (!sel) return false;
  const live = passageSearch();
  const p = project;
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  const show = async () => {
    const at = await passageLines(sel).catch(() => null); // `showSource` says what is wrong
    if (!live()) return;
    if (at) {
      await openFile(at.file, at.from);
      if (p !== project || file !== at.file) return;
      const hit = findPassage(view.state.doc.toString(), at.from, at.to, sel.text, sel.from, sel.to);
      if (hit) return status(""), selectPassage(...hit, false);
    }
    await showSource(...middle(sel.first), sel.first);
  };
  show().catch(fail);
  return true;
}

/** Selects in the open file what the reader has just selected in the PDF. The PDF keeps its selection and the focus. */
async function selectInSource() {
  const sel = printedSelection();
  // a picture or a table over the editor hides its cursor, which Insert and Zotero write at: it stays where it was
  if (!sel || document.querySelector(".menu") || !$("viewer").hidden) return;
  const live = passageSearch();
  const at = await passageLines(sel);
  if (!at || !live() || !pdfSelection()) return;
  if (at.file !== file) return status(keys(`This text is in ${at.file}: ⌥⌘J opens it`));
  const hit = findPassage(view.state.doc.toString(), at.from, at.to, sel.text, sel.from, sel.to);
  if (hit) selectPassage(...hit, true);
}
let dragging = false; // the mouse went down on the PDF's text: a click elsewhere leaves the editor's selection alone
document.addEventListener("pointerdown", (e) => {
  dragging = e.button === 0 && !!(e.target as Element).closest?.("#pdf .page") && !(e.target as Element).closest(".notepop");
  if (dragging) passageRun++; // an older search must not land in the middle of this drag
});
document.addEventListener("pointerup", () => dragging && setTimeout(() => selectInSource().catch(() => {}))); // a build without SyncTeX has no answer, and nobody asked

// double-click a word: its place in the source, the same way ⌘-click finds it. ⌥-double-click leaves a note instead.
$("pdf").addEventListener("dblclick", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || !previewPdf || !project) return;
  if (e.altKey) {
    getSelection()?.removeAllRanges();
    selbar.hidden = true;
    const [r, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
    return newNote(page, (e.clientX - r.left) / sc, (e.clientY - r.top) / sc);
  }
  const sel = getSelection();
  showSource(page, e.clientX, e.clientY, sel?.rangeCount && sel.anchorNode && $("pdf").contains(sel.anchorNode) ? sel.getRangeAt(0) : null).catch(fail); // the double click selected the word
});

const read = async (f: string) => (f === file ? view.state.doc.toString() : await invoke<string>("read_file", { path: project!.path, rel: f }).catch(() => ""));
/** The text of the project's files, the .tex ones or those `kind` takes. */
export const readAll = async (kind = /\.tex$/) => new Map(await Promise.all(texFiles.filter((f) => kind.test(f)).map(async (f): Promise<[string, string]> => [f, await read(f)])));

/** The source line printed at (x, y) of the preview. SyncTeX (LuaTeX's especially) answers line 0 or a wrong line
 * for some spots, a footnote's first words or a footnote mark, so the line is asked for at several spots along the
 * printed line; the answer whose source line holds `word` wins. When none does, the word is looked for in the files by
 * the words printed around it; the commonest answer is the last resort. */
async function sourceAt(page: number, x: number, y: number, word: string, ctx: [string[], string[]]): Promise<[string, number] | null> {
  const [pdf, path] = [previewPdf!, project!.path];
  const lineOf = async (h: [string, number]) => (await read(h[0])).split("\n")[h[1] - 1] ?? "";
  const xs = [0, -12, 12, -30, 30, -60, 60, -120, 120].map((d) => x + d).filter((v) => v > 0);
  const asked = await Promise.allSettled(xs.map((px) => invoke<[string, number] | null>("synctex_edit", { path, pdf, page, x: px, y })));
  const ranked = rankSources(asked.map((a) => (a.status === "fulfilled" ? a.value : null)), (f) => texFiles.includes(f));
  const hit = await chooseSource(ranked, word, lineOf);
  const line = hit ? await lineOf(hit) : "";
  if (word && pickInLine(line, word, 0.5)[1] < 0 && !holdsContext(line, ctx)) {
    const all = await readAll();
    const own = reached(previewMain ?? "", all); // an old copy of a chapter is not what was printed
    const found = findPrinted(own.map((f) => [f, all.get(f)!]), word, ctx) ?? findPrinted([...all].filter(([f]) => !own.includes(f)), word, ctx);
    if (found) return found;
  }
  if (!hit && asked[0]?.status === "rejected") throw asked[0].reason; // no SyncTeX data or program: say so
  return hit;
}

// ⌘-click in the preview opens the source of what was clicked
$("pdf").addEventListener("click", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!(e.metaKey || e.ctrlKey) || !page || !previewPdf || !project || document.querySelector(".menu")) return; // on a Mac ctrl-click opened the menu
  showSource(page, e.clientX, e.clientY, wordAt(e.clientX, e.clientY)).catch(fail);
});

// a right click: what can be done with this place. With ⇧ the system's own menu (Look Up, Translate) opens.
$("pdf").addEventListener("contextmenu", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (e.shiftKey || !page || !previewPdf || (e.target as HTMLElement).closest(".notepop")) return;
  e.preventDefault();
  selbar.hidden = true;
  const [x, y] = [e.clientX, e.clientY];
  const sel = pdfSelection()?.cloneRange() ?? null;
  const text = getSelection()?.toString() ?? ""; // the range's own text runs two printed lines together
  const again = () => {
    // a click on the menu may have dropped the selection
    getSelection()?.removeAllRanges();
    if (sel) getSelection()?.addRange(sel);
  };
  const [r, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
  const place = [(x - r.left) / sc, (y - r.top) / sc] as const;
  popup(x, y, [
    { label: keys("Show in source (⌥⌘J)"), run: () => void showSource(page, x, y, wordAt(x, y)).catch(fail) },
    "-",
    { label: keys("Highlight (⇧⌘H)"), disabled: !sel, run: () => (again(), highlightSelection()) },
    { label: "Note", run: () => (getSelection()?.removeAllRanges(), newNote(page, ...place)) },
    { label: "Copy", disabled: !sel, run: () => copyText(text).catch(fail) },
  ]);
});

// ⌥⌘J in the editor shows the line in the PDF (editor.ts); with text selected in the PDF it goes the other way.
// Capturing: before CodeMirror, which may still have the focus
window.addEventListener(
  "keydown",
  (e) => {
    if (e.code !== "KeyJ" || !e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey || $("work").hidden) return;
    if (selectionToSource()) (e.preventDefault(), e.stopPropagation());
  },
  true,
);

// ---- highlights: select text in the preview, keep it marked ----
const selbar = $("selbar");

/** The user's selection when it is text of the edit view's PDF. */
export function pdfSelection() {
  const sel = getSelection();
  const [a, f] = [sel?.anchorNode, sel?.focusNode];
  const ok = sel && !sel.isCollapsed && sel.rangeCount && a && f && $("pdf").contains(a) && $("pdf").contains(f) && !$("work").hidden && !$("edit").hidden;
  return ok ? sel.getRangeAt(0) : null;
}

/** The little "Highlight" button, by the end of the selection, once the mouse is up. */
function offerHighlight() {
  if (document.querySelector(".menu")) return void (selbar.hidden = true); // the right click's menu says it all
  const range = pdfSelection();
  const last = range && [...range.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1).pop();
  selbar.hidden = !last;
  if (!last) return;
  selbar.style.left = `${Math.max(8, Math.min(last.right, innerWidth - 380))}px`;
  selbar.style.top = `${Math.min(last.bottom + 6, innerHeight - 48)}px`;
}
document.addEventListener("pointerup", () => setTimeout(offerHighlight));
document.addEventListener("selectionchange", () => getSelection()?.isCollapsed && (selbar.hidden = true));
$("pdf").addEventListener("scroll", () => ((selbar.hidden = true), document.querySelector(".menu")?.remove()), { passive: true }); // both are about the place that was there
selbar.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection
$("hlbtn").onclick = () => highlightSelection();
$("srcbtn").onclick = () => selectionToSource();
// a note where the selection starts, open for typing
$("notebtn").onclick = () => {
  const range = pdfSelection();
  const first = range && [...range.getClientRects()].find((r) => r.width >= 1 && r.height >= 1);
  const page = first && document.elementFromPoint(first.left + 1, first.top + first.height / 2)?.closest<HTMLElement>(".page");
  if (!first || !page || !previewPdf) return;
  const [pr, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  newNote(page, (first.left - pr.left) / sc, (first.top - pr.top) / sc);
};
// pdf.js's trick: while the mouse is down, the end of the text layer covers the page, so that dragging over the gaps
// between lines keeps the selection going instead of jumping
document.addEventListener("pointerdown", (e) => (e.target as Element).closest?.(".textLayer")?.classList.add("selecting"));
for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, () => document.querySelectorAll(".textLayer.selecting").forEach((l) => l.classList.remove("selecting")));

/** Keeps the selected text of the PDF marked: one highlight per page it touches. */
export function highlightSelection() {
  const range = pdfSelection();
  if (!range) return false;
  const made: Highlight[] = [];
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    const layer = page.querySelector<HTMLElement>(":scope > .textLayer");
    if (!layer || !range.intersectsNode(layer)) continue;
    const part = document.createRange(); // the part of the selection on this page
    part.selectNodeContents(layer);
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
    const [pr, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
    const boxes = [...part.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1 && r.height < pr.height / 2).map((r) => ({ x: (r.left - pr.left) / sc, y: (r.top - pr.top) / sc, w: r.width / sc, h: r.height / sc }));
    const copy = part.cloneContents();
    copy.querySelectorAll("br").forEach((b) => b.replaceWith(" "));
    const text = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
    if (boxes.length && text) made.push({ kind: "highlight", id: crypto.randomUUID(), page: Number(page.dataset.page), rects: lines(boxes), text, color: "#ffd400", created: Date.now(), main: previewMain ?? undefined, ctx: printedContext(part, layer) });
  }
  if (!made.length) return false;
  highlights.push(...made);
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  drawHighlights();
  saveNotes().catch(fail);
  return true;
}

/** Draws the saved highlights on the edit view's pages, in points, so a zoom needs no redrawing. */
function drawHighlights() {
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    page.querySelector(":scope > .hls")?.remove();
    const mine = highlights.filter((h) => h.page === Number(page.dataset.page) && inDoc(h));
    if (!mine.length) continue;
    const layer = el("div", "hls");
    for (const h of mine)
      for (const r of h.rects) {
        const m = el("div", h.note ? "hl noted" : "hl");
        m.style.background = safeColor(h.color); // the notes file may be written by a document
        m.title = h.note ?? "";
        m.dataset.id = h.id;
        Object.assign(m.style, at(r));
        layer.append(m);
      }
    page.append(layer);
  }
  renderMenu();
}

// a click (no drag) on a highlight asks what to do with it; the layer lets every click through, so the text under it stays selectable
$("pdf").addEventListener("click", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || e.metaKey || e.ctrlKey || !getSelection()?.isCollapsed) return;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const [x, y] = [(e.clientX - r.left) / sc, (e.clientY - r.top) / sc];
  const h = highlights.find((h) => inDoc(h) && h.page === Number(page.dataset.page) && h.rects.some((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h));
  if (h) openHighlight(h, page);
});

/** The note popover's little brother for a highlight: add a note to it, or remove it. */
function openHighlight(h: Highlight, page: HTMLElement) {
  document.querySelector(".notepop")?.remove();
  const pop = el("div", "notepop");
  pop.style.left = `min(calc(${h.rects[0].x} * var(--s) * 1px), calc(100% - 330px))`;
  pop.style.top = `calc(${h.rects[0].y + h.rects[0].h} * var(--s) * 1px + 6px)`;
  pop.innerHTML = `<q class="quote"></q><textarea rows="3" aria-label="Note" placeholder="Your note on this text (only on this computer)"></textarea>
    <div class="row"><span class="sp"></span><button class="add quiet">Add note</button><button class="del quiet">Remove</button><button class="ok primary">Done</button></div>`;
  pop.querySelector(".quote")!.textContent = h.text.length > 160 ? `${h.text.slice(0, 160)}…` : h.text;
  const ta = pop.querySelector("textarea")!;
  const add = pop.querySelector<HTMLButtonElement>(".add")!;
  ta.value = h.note ?? "";
  editing = { id: h.id, ta };
  ta.oninput = () => ((h.note = ta.value || undefined), saveSoon());
  ta.hidden = add.hidden = !!h.note;
  ta.hidden = !h.note;
  add.onclick = () => ((ta.hidden = false), (add.hidden = true), ta.focus());
  const close = async (remove: boolean) => {
    editing = null;
    if (remove) highlights = highlights.filter((x) => x !== h);
    else h.note = ta.value.trim() || undefined;
    pop.remove();
    drawHighlights();
    await saveNotes().catch(fail);
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(false);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(true);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && (e.metaKey || e.ctrlKey))) (e.preventDefault(), e.stopPropagation(), close(false));
  };
  pop.onclick = pop.ondblclick = (e) => e.stopPropagation();
  page.append(pop);
  if (h.note) ta.focus();
}

// ---- the highlights menu: every highlight and note of the project, in a list over the PDF ----
type Entry = { id: string; page: number; y: number; created: number; text: string; note?: string; hl?: Highlight; n?: Note };
const hlpanel = $("hlpanel");
const entries = (): Entry[] =>
  [
    ...highlights.filter(inDoc).map((h) => ({ id: h.id, page: h.page, y: h.rects[0]?.y ?? 0, created: h.created, text: h.text, note: h.note, hl: h })),
    ...notes.filter(inDoc).map((n) => ({ id: n.id, page: n.page, y: n.y, created: n.created, text: n.text, n })),
  ].sort((a, b) => a.page - b.page || a.y - b.y);
const day = (t: number) => new Date(t).toLocaleDateString("sv"); // 2026-12-21

/** The count on the menu's button, and the list itself when it is open. Called wherever highlights or notes are drawn. */
export function renderMenu() {
  const all = entries();
  $("hlcount").textContent = String(all.length);
  $("hlcount").hidden = !all.length; // a badge that says 0 is only noise
  if (hlpanel.hidden) return;
  $("hltools").hidden = !all.length; // nothing to filter or to copy yet
  const show = $<HTMLSelectElement>("hlshow").value;
  const rows = all.filter((x) => (show === "hl" ? x.hl : show === "note" ? x.n : true));
  const act = (label: string, title: string, on: () => void) => Object.assign(el("button", "quiet", label), { title, onclick: (e: Event) => (e.stopPropagation(), on()) });
  $("hllist").replaceChildren(
    ...(rows.length
      ? rows.map((x) => {
          const li = el("li", "hli");
          const sw = el("i", x.hl ? "swatch" : "swatch pin");
          if (x.hl) sw.style.background = safeColor(x.hl.color);
          const body = el("div");
          body.append(el("div", "meta", `${x.hl ? "Highlight" : "Note"} · page ${x.page} · ${day(x.created)}${x.n?.file ? ` · ${x.n.file}:${x.n.line}` : ""}`));
          const text = x.text.length > 220 ? `${x.text.slice(0, 220)}…` : x.text;
          body.append(el("div", "q", text || "(empty note)"));
          if (x.note) body.append(el("div", "n", x.note));
          const acts = el("div", "acts");
          acts.append(act(x.hl ? (x.note ? "Edit note" : "Add note") : "Edit", "Show it in the PDF and edit its note", () => goTo(x, true)), act("Remove", "Delete it", () => removeEntry(x)));
          li.append(sw, body, acts);
          li.onclick = () => goTo(x);
          return li;
        })
      : [el("li", "none", all.length ? "Nothing of this kind." : keys("Nothing yet. Select text in the PDF, then choose Highlight (⇧⌘H) or Note."))]),
  );
}

function removeEntry(x: Entry) {
  if (x.hl) (highlights = highlights.filter((h) => h !== x.hl)), drawHighlights();
  else (notes = notes.filter((n) => n !== x.n)), drawNotes();
  saveNotes().catch(fail);
}

/** Scrolls the PDF to the entry, flashes it, and with `edit` opens its note. */
async function goTo(x: Entry, edit = false) {
  const wasFolded = $("pdfpane").classList.contains("folded");
  editSplit.reveal($("pdfpane"));
  if (wasFolded) await new Promise((r) => setTimeout(r, 300)); // the pane is refitted to its width first
  const col = $("pdf");
  const marks = [...col.querySelectorAll<HTMLElement>(`[data-id="${CSS.escape(x.id)}"]`)];
  if (!marks[0]) return status("Compile first: there is no PDF to point at", true);
  const far = Math.abs(marks[0].getBoundingClientRect().top - col.getBoundingClientRect().top) > col.clientHeight * 3;
  marks[0].scrollIntoView({ block: "center", behavior: far ? "auto" : "smooth" });
  marks.forEach((m) => {
    m.classList.remove("flash");
    void m.offsetWidth; // restart the animation
    m.classList.add("flash");
  });
  if (edit) {
    const page = marks[0].closest<HTMLElement>(".page")!;
    if (x.hl) openHighlight(x.hl, page);
    else openNote(x.n!, page);
  }
}

/** All of it as Markdown: a heading per page, a quote per highlight with its note under it, a bullet per note. */
function menuText() {
  const out = [`# Highlights and notes: ${project!.name}`];
  let page = 0;
  for (const x of entries()) {
    if (x.page !== page) out.push("", `## Page ${(page = x.page)}`);
    if (x.hl) out.push("", `> ${x.text}`, ...(x.note ? ["", `Note: ${x.note}`] : []));
    else out.push("", `- Note${x.n?.file ? ` (${x.n.file}:${x.n.line})` : ""}: ${x.text || "(empty)"}`);
  }
  return `${out.join("\n")}\n`;
}

$("hlmenu").onclick = () => {
  hlpanel.hidden = !hlpanel.hidden;
  $("hlmenu").setAttribute("aria-pressed", String(!hlpanel.hidden));
  renderMenu();
  refitPdfs(); // the PDF column is shorter or taller now; its pages keep their width
};
$("hlshow").onchange = renderMenu;
async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // no clipboard access for the page: select it in a scratch field and copy as the browser did before
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}
$("hlcopy").onclick = async () => {
  await copyText(menuText());
  status(`Copied ${entries().length} highlights and notes as text`);
};

/** After a rebuild, puts each highlight on its text again, wherever the text has moved to; one whose text is gone stays. */
async function reanchorHighlights(live: () => boolean) {
  const d = pdfDocs.get($("pdf"));
  const mine = highlights.filter(inDoc); // another document's highlights say nothing about this one's pages
  if (!d || !mine.length) return;
  const pages = await pageTexts(d.doc);
  if (!live()) return;
  let moved = false;
  for (const h of mine) {
    // its printed neighbours, as they were when it was made: a place with none of them is not where it went, say
    // after its words were deleted and the same words stand elsewhere; it stays then
    const ctx = Array.isArray(h.ctx) && h.ctx.length === 2 && h.ctx.every((c) => Array.isArray(c) && c.every((w) => typeof w === "string")) ? h.ctx : undefined; // the file is not ours alone
    const now = locate(pages, h.text, h.page, h.rects[0].y, glyph, ctx, { minShared: 3 });
    if (!now) continue;
    const rects = lines(now.boxes);
    const same = now.page === h.page && rects.length === h.rects.length && rects.every((b, k) => ["x", "y", "w", "h"].every((c) => Math.abs(b[c as keyof Box] - h.rects[k][c as keyof Box]) < 1));
    if (same) continue;
    [h.page, h.rects, moved] = [now.page, rects, true];
  }
  if (moved) (drawHighlights(), await saveNotes());
}

/** Where a line is printed. SyncTeX knows a drawing or a command by the lines that use it, not by those that define it:
 * for a file that only defines, the first use that is in this PDF. */
async function printedAt(rel: string, line: number): Promise<(Box & { page: number }) | undefined> {
  // for a picture's line SyncTeX may name the text line above it too: the tallest of its boxes is the picture's
  const boxAt = async (f: string, l: number) => (await lineBoxes(previewPdf!, f, l)).reduce<Rect | undefined>((a, b) => (a && a.h >= b.h ? a : b), undefined);
  const drawn = rel !== asset && /\\includegraphics/.test((await read(rel)).split("\n")[line - 1] ?? "");
  const own = drawn ? await boxAt(rel, line) : (await lineBoxes(previewPdf!, rel, line))[0];
  if (own) return own;
  const all = await readAll();
  const name = definedAt(all.get(rel) ?? "", line);
  if (name && previewMain === rel) {
    // the sheet of the file's drawings: each has its name under or beside it
    const d = pdfDocs.get($("pdf"));
    const hit = d && locate(await pageTexts(d.doc), name, 1, 0, glyph);
    return hit ? { ...hit.boxes[0], page: hit.page } : undefined;
  }
  const seen = new Set([name]);
  // a picture, or a drawing SyncTeX has no line of: where it is loaded
  const uses = name ? usesOf([name], all) : loadsOf(rel, mainFile(), all, listed());
  let left = 40; // each asks SyncTeX, about 0.1 s
  for (const [f, l] of uses) { // grows while it is walked
    if (!left--) return;
    const b = await boxAt(f, l);
    if (b) return b;
    const outer = definedAt(all.get(f)!, l); // used inside another definition: where that one is used
    if (outer && !seen.has(outer)) (seen.add(outer), uses.push(...usesOf([outer], all)));
  }
}

/** "Show in PDF" for the cursor's line, or for the picture on screen. What is used in more than one place (a picture, a
 * drawing) is listed, to choose the place to see. */
export async function showInPdf() {
  const [rel, line] = [asset ?? file, asset ? 1 : view.state.doc.lineAt(view.state.selection.main.head).number];
  if (previewPdf && previewMain !== rel && !(await lineBoxes(previewPdf, rel, line)).length && (await showUses(rel, line))) return;
  await findInPdf(rel, line);
}

/** Shows where a line is printed in the preview, as of the last build. */
export async function findInPdf(rel: string, line: number) {
  editSplit.reveal($("pdfpane"));
  if (!previewPdf) return status("Compile first: there is no PDF to find the line in", true);
  const b = await printedAt(rel, line);
  const page = b && $("pdf").querySelector<HTMLElement>(`.page[data-page="${b.page}"]`);
  if (!page) return status(rel === asset ? `${rel} is not in this PDF` : `Line ${line} of ${rel} prints nothing in the PDF`);
  const sc = Number(page.dataset.scale);
  const width = page.clientWidth / sc;
  if (b.x < 0 || b.y < 0 || b.x + b.w > width) {
    // SyncTeX gives a scaled picture the size it had before; only its lower edge is right
    const [x, h] = [Math.max(b.x, 0), Math.min(b.h, 120)];
    Object.assign(b, { x, y: Math.max(b.y + b.h - h, 0), w: Math.min(b.w, width - x), h });
  }
  const m = el("div", "here");
  Object.assign(m.style, { left: `${b.x * sc}px`, top: `${b.y * sc}px`, width: `${b.w * sc}px`, height: `${b.h * sc}px` });
  page.append(m);
  m.scrollIntoView({ block: "center" });
  setTimeout(() => m.remove(), 1500);
}
$("topdf").onclick = () => (view.focus(), showInPdf().catch(fail)); // the cursor stays where the typing goes on

// selecting text in the editor marks where it is printed: SyncTeX finds the line's spot, the PDF's own text the words
let selTimer = 0;
let selRun = 0;
export function selectionMoved(fromPdf: boolean) {
  clearTimeout(selTimer);
  if (fromPdf) return void (selRun++, $("pdf").querySelectorAll(".selmark").forEach((e) => e.remove())); // the PDF shows it already
  selTimer = window.setTimeout(() => showSelection().catch(() => {}), 250);
}
async function showSelection() {
  const run = ++selRun;
  const col = $("pdf");
  col.querySelectorAll(".selmark").forEach((e) => e.remove());
  const r = view.state.selection.main;
  const d = pdfDocs.get(col);
  if (r.empty || !previewPdf || !d || $("pdfpane").classList.contains("folded")) return;
  // a footnote's words print at the page's foot, not between the words around them: each part is found on its own
  const parts = printedParts(view.state.sliceDoc(Math.max(0, r.from - 2000), r.from), view.state.sliceDoc(r.from, Math.min(r.to, r.from + 2000)))
    .map(sourceText)
    .filter((t) => t.replace(/\s/g, "").length >= 2);
  if (!parts.length) return;
  // the selection may begin on a line that prints nothing (a comment, \label): the first of its lines that does
  const l0 = view.state.doc.lineAt(r.from).number;
  const ls = Array.from({ length: Math.min(view.state.doc.lineAt(r.to).number - l0, 12) + 1 }, (_, k) => l0 + k);
  const b = (await linesBoxes(previewPdf, file, ls)).find((x) => x.length)?.[0];
  if (!b || run !== selRun) return;
  // its neighbours in the source pick the right one of several equal words (one in a footnote, say)
  const near = (a: number, z: number) => words(sourceText(dropNotes(view.state.sliceDoc(a, z))));
  const ctx: [string[], string[]] = [near(Math.max(0, r.from - 800), r.from).slice(-CTX), near(r.to, r.to + 800).slice(0, CTX)];
  const pages = await pageTexts(d.doc);
  if (run !== selRun) return;
  const hits = parts.map((t) => locate(pages, t, b.page, b.y, glyph, ctx, { near: 2 })).filter((h) => h !== null);
  const marks = (hits.length ? hits.map((h) => [h.page, lines(h.boxes)] as const) : [[b.page, [b]] as const]).flatMap(([n, boxes]) => {
    const page = col.querySelector<HTMLElement>(`.page[data-page="${n}"]`);
    return page
      ? boxes.map((x) => {
          const m = el("div", "selmark");
          Object.assign(m.style, at(x));
          page.append(m);
          return m;
        })
      : [];
  });
  if (!marks.length) return;
  const [c, m] = [col.getBoundingClientRect(), marks[0].getBoundingClientRect()];
  if (m.top < c.top || m.bottom > c.bottom) marks[0].scrollIntoView({ block: "center" }); // only when it is out of view
}

async function lineBoxes(pdf: string, file: string, line: number) {
  return (await linesBoxes(pdf, file, [line]))[0];
}

/** The boxes of each of `lines` of `file` (one call to SyncTeX for all of them), sorted by page and height. */
async function linesBoxes(pdf: string, file: string, lines: number[]) {
  const r = await invoke<Rect[]>("synctex_boxes", { path: project!.path, pdf, file, lines });
  return lines.map((l) => r.filter((b) => b.line === l).sort((a, b) => a.page - b.page || a.y - b.y));
}

function nearest(boxes: Rect[], n: Note) {
  const same = boxes.filter((b) => b.page === n.page);
  return same.sort((a, b) => Math.abs(a.y + a.h / 2 - n.y) - Math.abs(b.y + b.h / 2 - n.y))[0];
}

/** After a rebuild, moves each note to where its source line landed now (text above it may
 * have grown or shrunk). Notes without a source line, e.g. on a figure, stay put. */
async function reanchorNotes(pdf: string, live: () => boolean) {
  let moved = false;
  const anchored = notes.filter((n) => inDoc(n) && n.file && n.line && n.k !== undefined);
  // one SyncTeX call per file, with every line of its notes
  const found = new Map<string, Rect[]>();
  for (const f of new Set(anchored.map((n) => n.file!))) {
    const ls = [...new Set(anchored.filter((n) => n.file === f).map((n) => n.line!))];
    const boxes = await linesBoxes(pdf, f, ls);
    if (!live()) return;
    ls.forEach((l, i) => found.set(`${f}:${l}`, boxes[i]));
  }
  for (const n of anchored) {
    const boxes = found.get(`${n.file}:${n.line}`)!;
    const b = boxes[Math.min(n.k!, boxes.length - 1)];
    if (!b) continue;
    const y = b.y + (n.dy ?? 0);
    if (b.page !== n.page || Math.abs(y - n.y) > 0.5) {
      n.page = b.page;
      n.y = y;
      moved = true;
    }
  }
  if (moved) await saveNotes();
}

/** After a build, in the background: notes and highlights follow their text, then the pins are drawn again.
 * Stops when another build or project has taken the preview meanwhile. */
export async function reanchor(p: Project, run: number, pdf: string) {
  const live = () => p === project && run === pdfRun;
  await reanchorNotes(pdf, live).catch(() => {}); // keep notes where they were if SyncTeX fails
  await reanchorHighlights(live).catch(() => {});
  if (live()) drawNotes(); // a note being typed opens again with its text
}

