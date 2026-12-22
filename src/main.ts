import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { EditorState } from "@codemirror/state";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { confirm } from "@tauri-apps/plugin-dialog";
import { foldQuery, indexPage, lines, locate, safeColor, search, words, type Hit as PdfHit, type PageText } from "./find";
import { bareWord, chooseSource, dropNotes, pickInLine, printedParts, rankSources, sourceText } from "./source";
import { autoResolve, findConflicts } from "./conflicts";
import { autoSyncDue, backoff, pausedReason, pollDue, type AutoState } from "./autosync";
import { commitMessage, type Box, type FileDiff, type Heading } from "./compare";
import type { GitState, Highlight, Note, Project, Rect } from "./types";
import { $, el, errorSeen, fail, oops, say, setErrorSeen, status } from "./util";
import { HALF_HOUR, checkAll, checkedAt, popup, refresh, typingInList } from "./home";
import { addComment, buildTree, compile, file, flash, fromDisk, isOpen, jump, lockSlot, mainKey, markActive, openFile, openSearch, pdfRun, project, save, setDirty, setIndex, setLocked, setTexFiles, show, showDiagnostics, texFiles, view } from "./editor";
import { showCompare, toCommit } from "./compareView";
import "./graph";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
/** Compare's way back: the project (or just `file`) becomes what version `value` (a commit, or "ol:<v>") had, in the
 * working copy only: no history is rewritten and nothing is pushed; the next Sync commits and publishes it. What is
 * there now is first committed locally by the backend, so a restore can itself be restored. */
export async function restoreVersion(value: string, name: string, file?: string) {
  const p = project;
  if (!p || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  const ok = await confirm(
    `${file ? `${file} becomes as it was in the ${name}; your other files stay.` : `Your files become the ${name}.`} Your current text is kept in history (commit "Before restoring…"). Nothing is published until you Sync.${autoBox.checked ? " Auto-sync is on, so it is published when you next pause." : ""}`,
    { title: "Restore", kind: "warning", okLabel: "Restore", cancelLabel: "Cancel" },
  ).catch(() => false);
  // the dialog took time: a sync (auto-sync too) or a merge may have started meanwhile
  if (!ok || !isOpen(p) || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  syncing = true; // no sync, and no auto-sync, while the files are being replaced
  syncBtn.disabled = gitChip.disabled = true;
  try {
    await save();
    const rev = await toCommit(value);
    const of = file ? `${file} from ${name}` : name;
    await invoke("restore_version", { path: p.path, rev, file: file ?? null, before: `Before restoring ${of}` });
    restored = { path: p.path, message: `Restore ${of}` };
    if (!isOpen(p)) return;
    showCompare(false);
    const note = await afterGit(p);
    const said = `Restored ${file ?? "all files"} to the ${name}. Sync publishes it${note ? `. ${note}` : ""}`;
    status(said, !!note);
    compile(false, said).catch(() => {});
  } catch (e) {
    fail(e);
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
}
const glyphs = new Map<string, number>();
const ruler = document.createElement("canvas").getContext("2d")!;
/** A character's width in the browser's stand-in for a PDF font, as a fraction of the font size. */
export function glyph(family: string, ch: string) {
  const k = `${family}\n${ch}`;
  let w = glyphs.get(k);
  if (w === undefined) {
    ruler.font = `100px ${family}`;
    glyphs.set(k, (w = ruler.measureText(ch).width / 100));
  }
  return w;
}
/** One page of a drawn PDF: `w`×`h` points at scale 1, `scale` pixels per point now, `shown` the scale its canvas was drawn at. */
type PageRec = { div: HTMLElement; page: pdfjs.PDFPageProxy; w: number; h: number; scale: number; shown: number; ver: number; task?: ReturnType<pdfjs.PDFPageProxy["render"]>; later?: ReturnType<NonNullable<Deco>>; first: boolean };
const pdfDocs = new Map<HTMLElement, { task: ReturnType<typeof pdfjs.getDocument>; doc: pdfjs.PDFDocumentProxy; io: IntersectionObserver; zoom: number; recs: PageRec[] }>();
const zooms = new Map<HTMLElement, number>(); // per PDF column, 1 = fit the column's width
/** Adds to a page (number, its element) what is known before it is drawn; may return what to add once it is
 * drawn. Positions are in points times the page's `--s` (see `at`), so a zoom moves them with no redrawing. */
export type Deco = (page: number, div: HTMLElement) => ((page: pdfjs.PDFPageProxy) => Promise<void>) | undefined;

/** The style that puts an element on a page at `b`, in points from its top-left. The page's `--s` is the pixels per point. */
export const at = (b: Partial<Box>) => Object.fromEntries(Object.entries({ left: b.x, top: b.y, width: b.w, height: b.h }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, `calc(${v} * var(--s) * 1px)`]));

function fitPage(r: PageRec, scale: number) {
  r.scale = scale;
  r.div.dataset.scale = String(scale);
  r.div.style.setProperty("--s", String(scale));
  r.div.style.width = `${r.w * scale}px`;
  r.div.style.height = `${r.h * scale}px`;
}

/** Lays out every page of `pdf` in `col` at once as sized placeholders, with `deco`'s marks on
 * them, and draws a page only when it scrolls near the view: a 175-page thesis shows up as fast
 * as a 2-page note. */
export async function renderPdf(current: () => boolean, col: HTMLElement, pdf: string, deco?: Deco) {
  const data = await invoke<ArrayBuffer>("read_pdf", { path: project!.path, pdf });
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  const doc = await task.promise;
  const recs: PageRec[] = [];
  const zoom = zooms.get(col) ?? 1;
  const width = Math.max(col.clientWidth - 16, 300) * zoom; // a hidden column has no width yet
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.page = String(i);
    const r: PageRec = { div, page, w: vp.width, h: vp.height, scale: 0, shown: 0, ver: 0, first: true };
    fitPage(r, width / vp.width);
    r.later = deco?.(i, div);
    recs.push(r);
  }
  if (!current()) return void (zoomAnchor.delete(col), task.destroy()); // the place kept for this drawing is not the next one's
  const old = pdfDocs.get(col);
  const [top, left] = [col.scrollTop, col.scrollLeft];
  const wrap = document.createElement("div");
  wrap.className = "pages"; // one box to scale during a zoom gesture
  wrap.append(...recs.map((r) => r.div));
  col.replaceChildren(wrap);
  // keep the reader's place: where the anchor says, after a recompile the same scroll offset
  if (!keepAnchor(col)) [col.scrollTop, col.scrollLeft] = [top, left];
  if (old) (old.io.disconnect(), old.task.destroy()); // its drawn canvases are gone with the old pages
  const byDiv = new Map(recs.map((r) => [r.div as Element, r]));
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const r = byDiv.get(e.target);
        if (!r) continue;
        if (e.isIntersecting) {
          if (r.shown !== r.scale) drawPage(r).catch(() => {}); // a page that fails to draw stays blank, the rest still work
        } else releasePage(r);
      }
    },
    { root: col, rootMargin: "1500px 0px" },
  );
  recs.forEach((r) => io.observe(r.div));
  pdfDocs.set(col, { task, doc, io, zoom, recs });
  findRefresh(col);
}

/** Draws a page at its current scale. The canvas is made off the page and swapped in when it is done, so what was
 * there (stretched, if the scale changed) is never blank in between. The text layer and `later` come once. */
async function drawPage(r: PageRec) {
  const [scale, ver] = [r.scale, ++r.ver];
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.width = r.w * scale * dpr;
  canvas.height = r.h * scale * dpr;
  r.task?.cancel(); // an older drawing of this page that nobody waits for
  const t = r.page.render({ canvas, viewport: r.page.getViewport({ scale: scale * dpr }) });
  r.task = t;
  await t.promise.catch(() => {}); // cancelled by a newer drawing
  if (r.ver !== ver) return;
  const was = r.div.querySelector(":scope > canvas");
  if (was) was.replaceWith(canvas);
  else r.div.prepend(canvas); // under the marks and note pins
  r.shown = scale;
  if (!r.first) return;
  r.first = false;
  try {
    // selectable text, in the page's own units: it follows `--s` and is never laid out again
    const layer = el("div", "textLayer");
    canvas.after(layer);
    await new pdfjs.TextLayer({ textContentSource: r.page.streamTextContent(), container: layer, viewport: r.page.getViewport({ scale: 1 }) }).render();
    layer.append(el("div", "endOfContent"));
  } catch {
    // a page whose text cannot be read is still drawn
  }
  await r.later?.(r.page); // a page whose text cannot be read keeps the marks it has
}

/** Frees a page's canvas when the page is far from the view (a canvas is megabytes); it is drawn again when it comes near. */
function releasePage(r: PageRec) {
  r.task?.cancel();
  r.ver++; // a drawing still in flight must not put its canvas back
  const c = r.div.querySelector<HTMLCanvasElement>(":scope > canvas");
  if (c) (c.width = 0, c.remove()); // width 0 lets the backing store go at once, not when the garbage collector gets to it
  r.shown = 0;
}

/** Sets every page of `col` to the column's width times its zoom, in place: nothing is loaded or built again. The
 * drawn canvases stay and stretch; the pages near the view are drawn again at the new size, the far ones when
 * they come near. Where the reader was (`zoomAnchor`, if set) stays under their eyes. */
function rescale(col: HTMLElement) {
  const d = pdfDocs.get(col);
  const wrap = col.querySelector<HTMLElement>(".pages");
  if (!d || !wrap) return;
  d.zoom = zooms.get(col) ?? 1;
  const width = Math.max(col.clientWidth - 16, 300) * d.zoom;
  for (const r of d.recs) {
    fitPage(r, width / r.w);
    d.io.unobserve(r.div); // observing again says who is near now
    d.io.observe(r.div);
  }
  wrap.style.transform = wrap.style.transformOrigin = ""; // the gesture's stand-in scaling ends where the real one begins
  keepAnchor(col);
}
refresh().then(checkAll).catch(oops);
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
  await invoke("save_notes", { path: p.path, notes: [...notes, ...highlights] });
}

export function drawNotes() {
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
  const src = pop.querySelector<HTMLButtonElement>(".src")!;
  src.hidden = !n.file;
  src.textContent = n.file ? `${n.file}:${n.line}` : "";
  src.title = "Show this place in the source";
  src.onclick = () => openFile(n.file!, n.line).catch(fail);
  const close = async (keep: boolean) => {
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
    if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) (e.preventDefault(), e.stopPropagation(), close(true));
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

// double-click a word: its place in the source, the same way ⌘-click finds it. ⌥-double-click leaves a note instead.
$("pdf").addEventListener("dblclick", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || !previewPdf || !project) return;
  const sel = getSelection();
  const range = sel?.rangeCount && sel.anchorNode && $("pdf").contains(sel.anchorNode) ? sel.getRangeAt(0) : null; // the double click selected the word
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
  sel?.removeAllRanges();
  selbar.hidden = true;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const [x, y] = [(e.clientX - r.left) / sc, (e.clientY - r.top) / sc];
  if (e.altKey) return newNote(page, x, y);
  sourceAt(Number(page.dataset.page), x, y, bareWord(word))
    .then(async (hit) => {
      if (!hit) return status("No source line for this spot: TeX made this part itself");
      await openFile(hit[0], hit[1]);
      const line = view.state.doc.line(Math.min(hit[1], view.state.doc.lines));
      // a footnote mark sticks to its word in the PDF's text ("simulator2", "2CARLA"); see `bareWord`
      const [w, col] = pickInLine(line.text, word, at, ctx);
      if (col >= 0) jump(line.number, col, w.length);
      flash(line.from);
    })
    .catch(fail);
});

/** The source line printed at (x, y) of the preview. SyncTeX (LuaTeX's especially) answers line 0 or a wrong line
 * for some spots, a footnote's first words or a footnote mark, so the line is asked for at several spots along the
 * printed line; the answer whose source line holds `word` wins, else the commonest. */
async function sourceAt(page: number, x: number, y: number, word = ""): Promise<[string, number] | null> {
  const pdf = previewPdf!;
  const xs = [0, -12, 12, -30, 30, -60, 60, -120, 120].map((d) => x + d).filter((v) => v > 0);
  const got = await Promise.all(xs.map((px) => invoke<[string, number] | null>("synctex_edit", { path: project!.path, pdf, page, x: px, y }).catch(() => null)));
  const ranked = rankSources(got, (f) => texFiles.includes(f));
  return chooseSource(ranked, word, async (h) => ((h[0] === file ? view.state.doc.toString() : await invoke<string>("read_file", { path: project!.path, rel: h[0] }).catch(() => "")).split("\n")[h[1] - 1] ?? ""));
}

// ⌘-click in the preview opens the source of what was clicked
$("pdf").addEventListener("click", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!(e.metaKey || e.ctrlKey) || !page || !previewPdf || !project) return;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  sourceAt(Number(page.dataset.page), (e.clientX - r.left) / sc, (e.clientY - r.top) / sc)
    // the table of contents and the like come from files TeX wrote itself
    .then((hit) => (hit ? openFile(...hit) : status("No source line for this spot: TeX made this part itself")))
    .catch(fail);
});

// ---- highlights: select text in the preview, keep it marked ----
const selbar = $("selbar");

/** The user's selection when it is text of the edit view's PDF. */
function pdfSelection() {
  const sel = getSelection();
  const [a, f] = [sel?.anchorNode, sel?.focusNode];
  const ok = sel && !sel.isCollapsed && sel.rangeCount && a && f && $("pdf").contains(a) && $("pdf").contains(f) && !$("work").hidden && !$("edit").hidden;
  return ok ? sel.getRangeAt(0) : null;
}

/** The little "Highlight" button, by the end of the selection, once the mouse is up. */
function offerHighlight() {
  const range = pdfSelection();
  const last = range && [...range.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1).pop();
  selbar.hidden = !last;
  if (!last) return;
  selbar.style.left = `${Math.max(8, Math.min(last.right, innerWidth - 260))}px`;
  selbar.style.top = `${Math.min(last.bottom + 6, innerHeight - 48)}px`;
}
document.addEventListener("pointerup", () => setTimeout(offerHighlight));
document.addEventListener("selectionchange", () => getSelection()?.isCollapsed && (selbar.hidden = true));
$("pdf").addEventListener("scroll", () => (selbar.hidden = true), { passive: true });
selbar.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection
$("hlbtn").onclick = () => highlightSelection();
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
function highlightSelection() {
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
  ta.hidden = add.hidden = !!h.note;
  ta.hidden = !h.note;
  add.onclick = () => ((ta.hidden = false), (add.hidden = true), ta.focus());
  const close = async (remove: boolean) => {
    if (remove) highlights = highlights.filter((x) => x !== h);
    else h.note = ta.value.trim() || undefined;
    pop.remove();
    drawHighlights();
    await saveNotes().catch(fail);
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(false);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(true);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) (e.preventDefault(), e.stopPropagation(), close(false));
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
      : [el("li", "none", all.length ? "Nothing of this kind." : "Nothing yet. Select text in the PDF, then choose Highlight (⇧⌘H) or Note.")]),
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
$("hlcopy").onclick = async () => {
  const text = menuText();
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

/** Shows where the cursor's line is printed in the preview, as of the last build. */
export async function findInPdf() {
  editSplit.reveal($("pdfpane"));
  if (!previewPdf) return status("Compile first: there is no PDF to find the line in", true);
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const b = (await lineBoxes(previewPdf, file, line))[0];
  const page = b && $("pdf").querySelector<HTMLElement>(`.page[data-page="${b.page}"]`);
  if (!page) return status(`Line ${line} of ${file} prints nothing in the PDF`);
  const sc = Number(page.dataset.scale);
  const m = el("div", "here");
  Object.assign(m.style, { left: `${b.x * sc}px`, top: `${b.y * sc}px`, width: `${b.w * sc}px`, height: `${b.h * sc}px` });
  page.append(m);
  m.scrollIntoView({ block: "center" });
  setTimeout(() => m.remove(), 1500);
}
$("topdf").onclick = () => (view.focus(), findInPdf().catch(fail)); // the cursor stays where the typing goes on

// selecting text in the editor marks where it is printed: SyncTeX finds the line's spot, the PDF's own text the words
let selTimer = 0;
let selRun = 0;
export function selectionMoved() {
  clearTimeout(selTimer);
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
  if (live() && !document.querySelector(".notepop")) drawNotes(); // a note being typed would be closed unsaved
}

// ---- git: one Sync commits what changed, merges the co-authors' commits and pushes ----
const gitChip = $<HTMLButtonElement>("gitstate");
const syncBtn = $<HTMLButtonElement>("gsync");
export let git: GitState | null = null; // as last read; null until then, and where the folder is no repository
export const setGit = (v: typeof git) => (git = v);
let syncing = false;
let fetching: Promise<unknown> = Promise.resolve(); // the fetch in the background; a sync waits for it, two would fight over the same refs
let fetchedAt = 0;
const FETCH_EVERY = 5 * 60_000; // back in the window after this long, the server is asked again: there is no Fetch button

/** The chip beside Sync: the branch, then what a sync would do. Nothing to do is not spelled out in zeros. */
function paintGit(s: GitState) {
  git = s;
  const arrows = el("span");
  if (s.ahead) arrows.append(`↑${s.ahead}`);
  if (s.behind) arrows.append(s.ahead ? " " : "", el("span", "theirs", `↓${s.behind}`)); // the one part that is news
  const bits = s.merging
    ? [el("span", "error", "unfinished merge")]
    : [s.upstream ? "" : "local only", arrows.textContent ? arrows : "", s.changed ? `${s.changed} changed` : ""].filter(Boolean);
  gitChip.replaceChildren(s.branch, ...(bits.length ? bits : ["up to date"]).flatMap((b) => [" · ", b]));
  gitChip.disabled = syncing || (!s.merging && !s.changed); // the commit message, or during a merge the way to undo it
  syncBtn.disabled = syncing;
  gitChip.title = s.merging
    ? "The merge with your co-authors' commits stopped at a conflict. In each conflict choose Keep mine, Keep theirs or Keep both (or edit the text and delete its <<<<<<<, ======= and >>>>>>> lines), then Sync. Click here to undo the merge instead."
    : s.changed
      ? "Read or edit the message your changes are committed with. Sync writes one by itself."
      : "Branch · ↑ your commits the server lacks · ↓ co-authors' commits you lack, as of the last check";
}

export async function refreshGit(fetchFirst = false) {
  const p = project;
  if (!p) return;
  try {
    if (fetchFirst && !syncing) {
      fetchedAt = Date.now();
      if (!git) gitChip.textContent = "checking…";
      await (fetching = invoke("git_run", { path: p.path, action: "fetch" }).catch(() => {})); // offline is fine
    }
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (isOpen(p)) paintGit(s);
  } catch (e) {
    if (!isOpen(p)) return;
    git = null;
    gitChip.textContent = "not a git repo?";
    gitChip.title = String(e);
    gitChip.disabled = syncBtn.disabled = true;
  }
}

/** A sync can delete the open file. Left in the editor, the next keystroke would save it back: show the main file instead (or nothing).
 * Says what it did, or nothing. */
async function closeIfGone(files: string[]) {
  const gone = file;
  if (!gone || files.includes(gone) || (await invoke("read_file", { path: project!.path, rel: gone }).then(() => true, () => false))) return "";
  const main = localStorage.getItem(mainKey());
  const next = main && files.includes(main) ? await invoke<string>("read_file", { path: project!.path, rel: main }).catch(() => null) : null;
  if (file !== gone) return ""; // the user opened something else meanwhile
  setDirty(false); // what was typed into a deleted file is not saved back
  if (next !== null) show(main!, next);
  else show("", "");
  showDiagnostics();
  return `The sync deleted ${gone}${next !== null ? `; showing ${main}` : ""}`;
}

/** After git rewrote files (a merge, an undone one): the open file as it is on disk now, the files it brought or
 * took away, and what happens to an open file that is gone. If the user typed meanwhile, the next save asks which
 * version of the open file to keep. Says what it did to the open file, or nothing. */
async function afterGit(p: Project) {
  await fromDisk();
  setIndex(null); // their labels and keys
  const now = await invoke<{ files: string[] }>("list_tex", { path: p.path }).catch(() => null);
  if (!now || !isOpen(p)) return "";
  if (String(now.files) !== String(texFiles)) (setTexFiles(now.files), buildTree(now.files), markActive());
  return closeIfGone(now.files);
}

let restored: { path: string; message: string } | null = null; // set by a restore, until the next sync has committed it

/** The message a sync commits with when the user wrote none: made from what changed since the commit `head`. */
async function autoMessage(p: Project, head: string) {
  if (restored?.path === p.path) return restored.message; // the sync that commits a restore says so
  try {
    const [files, outline] = await Promise.all([
      invoke<FileDiff[]>("diff_tex", { path: p.path, a: head, b: "work" }),
      invoke<Heading[]>("outline", { path: p.path, rev: "work", main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]), // without it the message goes by file
    ]);
    return commitMessage(files, outline);
  } catch {
    return "Update"; // a project without a first commit, say: the sync matters more than its message
  }
}

/** Sync: saves, commits what changed (with `message`, or one made from the changes), merges what the co-authors
 * pushed, pushes. The backend does it in three steps: the editor is held only for the middle one, which rewrites
 * files; the wait for the server, before and after it, leaves it free. */
// shortcut: the autosave is not held back while git merges. A save that lands before the merge makes git refuse
// it ("Sync again"), one that lands after it meets the disk guard; hold saves for the merge itself if the gap
// between that guard's check and its write ever bites
async function sync(message?: string, settled = "") { // `settled`: the words of conflicting paragraphs were merged just now, and this is the sync that finishes the merge
  const p = project;
  if (!p || syncing) return;
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  status("Syncing…");
  const hold = (on: boolean) => view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of(setLocked(on))) });
  const step = (action: string, done: string) => invoke<string>("git_run", { path: p.path, action, message, done });
  let said = ""; // what the sync did, shown again when the build after it has nothing to say
  let resume = ""; // set when a stopped merge was settled by merging words: sync again, which finishes it
  try {
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (!message?.trim() && s.changed && !s.merging) message = await autoMessage(p, s.head);
    let done = await step("sync-fetch", "");
    // the merge rewrites files, and typing then would be saved over their merged text: held until they are read back
    hold(true);
    const merged = await save()
      .then(() => step("sync-merge", done)) // commits first what was typed while the server answered
      .then((d) => ({ d }), (e) => ({ e }));
    let note = "";
    try {
      if (isOpen(p)) note = await afterGit(p);
    } finally {
      hold(false);
    }
    if ("e" in merged) throw merged.e;
    done = merged.d;
    said = await step("sync-push", done);
    [syncFails, retryAt] = [0, 0]; // a sync that went through, by hand too, ends auto-sync's waiting after a failure
    if (note) said += `. ${note}`;
    if (settled) said = `${settled}. ${said}`;
    status(said, !!note);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
      // the field names its host itself: a label beside it left the field 70 px wide in a 1000 pt window
      Object.assign($<HTMLInputElement>("gtok"), { placeholder: `Token for ${host}`, title: `Token for ${host}` }).dataset.host = host;
      $("gitgroup").hidden = true;
      $("gtokform").hidden = false;
      $("gtok").focus();
      status(
        why === "rejected"
          ? "Not synced: the server rejected the saved token"
          : why === "forbidden"
            ? "Not synced: the server refused access (403). The project may be read-only for you, or the token may not be allowed to write"
            : "Not synced: the server wants a token",
        true,
      );
    } else if (err.startsWith("CONFLICT:")) {
      if (isOpen(p)) {
        // the blocks whose words merge cleanly are settled here; only the rest is left to the user. Once, not again after the sync it starts
        const words = settled ? null : await mergeWords(p, err.slice("CONFLICT:".length), hold).catch(() => null);
        if (words?.note && !words.report.trim()) resume = words.note;
        else await showConflict(words?.note ? words.report : err.slice("CONFLICT:".length), words?.note).catch(fail);
      }
    } else status(err, true);
  } finally {
    syncing = false;
    restored = null; // its commit was made by the first step
    syncBtn.disabled = false;
    refreshGit();
    // what the sync brought in is in the PDF at once; when nothing came, the build cache answers without TeX
    if (said && isOpen(p)) compile(false, said).catch(() => {}); // a sync that failed keeps its message on screen; a conflict is not built
    if (resume && isOpen(p)) await sync(message, resume); // not if the user opened another project meanwhile
  }
}

/** A merge stopped at `report` (see `showConflict`). git merges lines, and a paragraph is one line: two authors who
 * changed different words of it collide. Each file with marks is read, every block whose words merge cleanly
 * (`autoResolve`) is settled, the others lose their base section and stay for Keep mine / theirs / both, and the file
 * is written back (the disk guard and the line ends as in `save`). A file that cannot be read as text, or changed
 * on disk meanwhile, stays as git left it. The editor is held (`hold`) while the files are rewritten.
 * Gives what the status line says of it (empty if no block merged) and the report of what is left to settle. */
async function mergeWords(p: Project, report: string, hold: (on: boolean) => void) {
  const [marked, plain] = report.split("\n\n");
  const [merged, left] = [[] as string[], [] as string[]];
  let wrote = false;
  hold(true);
  try {
    await save();
    for (const rel of marked.split("\n").filter(Boolean)) {
      try {
        const text = await invoke<string>("read_file", { path: p.path, rel });
        const r = autoResolve(text);
        if (r.text !== text) (await invoke("write_file", { path: p.path, rel, content: r.text, base: text }), (wrote = true));
        if (r.merged) merged.push(rel);
        if (!r.clean) left.push(rel);
      } catch {
        left.push(rel);
      }
    }
    if (wrote && isOpen(p)) await afterGit(p); // the open file as it is now
  } finally {
    hold(false);
  }
  const note = merged.length ? `Merged your and your co-authors' edits in the same paragraph (${merged.join(", ")})` : "";
  return { note, report: `${left.join("\n")}${plain ? `\n\n${plain}` : ""}` };
}

/** A merge stopped. `report` lists the files that hold git's marks, one per line, and after an empty line those
 * that hold none (a picture both sides changed, a file one side deleted). Says what to do, in the order that
 * survives a short status line: nothing is pushed, the instruction, then the files. Puts the cursor on the first
 * mark in the first file the editor can open. */
async function showConflict(report: string, merged = "") {
  const [marked, plain = []] = report.split("\n\n").map((l) => l.split("\n").filter(Boolean));
  const parts = [...(merged ? [`${merged}.`] : []), "Conflict, nothing was pushed."];
  conflictFiles = new Set(marked);
  if (marked.length) parts.push(`Choose Keep mine, Keep theirs or Keep both above each conflict (or edit the text and delete the <<<<<<<, ======= and >>>>>>> lines), then Sync: ${marked.join(", ")}.`);
  if (plain.length) parts.push(`Both sides changed ${plain.join(", ")}: Sync ${marked.length ? "" : "again "}keeps what is on your disk now.`);
  status(parts.join(" "), true);
  const rel = marked.find((f) => texFiles.includes(f)) ?? marked[0]; // a .gitignore or a .txt is no tree file, and opens all the same
  if (!rel) return;
  await openFile(rel);
  const doc = view.state.doc;
  const first = findConflicts(doc.toString())[0];
  if (first) return jump(doc.lineAt(first.from).number);
  for (let n = 1; n <= doc.lines; n++) if (/^(<{7}|={7}$|>{7})/.test(doc.line(n).text)) return jump(n); // a mark left alone, ======= too
}

export let conflictFiles = new Set<string>(); // the files a stopped merge left with marks, as far as the user has not settled them
export const setConflictFiles = (v: typeof conflictFiles) => (conflictFiles = v);
/** The open file holds no conflict block any more. */
export function settled() {
  if (!conflictFiles.delete(file) && !git?.merging) return;
  status(conflictFiles.size ? `Conflict settled in ${file}. Still to settle: ${[...conflictFiles].join(", ")}` : `Conflict settled in ${file}: you can Sync now`);
}

const closeTok = () => {
  $("gtokform").hidden = true;
  $("gitgroup").hidden = false;
  $<HTMLInputElement>("gtok").value = "";
};
$("gtokcancel").onclick = closeTok;
$("gtokform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("gtok").dataset.host, token: $<HTMLInputElement>("gtok").value });
  } catch (err) {
    return fail(err); // e.g. a broken tokens.toml: retrying would only hide this message
  }
  closeTok();
  await sync(); // what there was to commit is committed by now: this fetches, merges and pushes
};
syncBtn.onclick = () => sync();
// the chip opens the message the changes would be committed with, to read or to rewrite; Sync alone never asks
let autoBody = ""; // the lines under the subject: one per file, kept whatever the subject becomes
const cmsg = $<HTMLInputElement>("cmsg");
gitChip.onclick = async () => {
  const [p, s] = [project, git]; // as they are now: leaving the project meanwhile clears `git`
  if (!p || !s) return;
  if (s.merging) {
    // the way out of a merge the user does not want to settle: back to their own last commit
    const undo = await confirm("Undo the unfinished merge? Your files go back to how they were before the sync; the co-authors' changes stay on the server for the next sync.", { title: "Unfinished merge", kind: "warning", okLabel: "Undo merge", cancelLabel: "Keep resolving" }).catch(() => false);
    if (!undo || !isOpen(p)) return;
    const undone = await invoke<string>("git_run", { path: p.path, action: "abort" }).then((m) => (status(m), true), (e) => (fail(e), false));
    if (undone) conflictFiles.clear();
    const note = await afterGit(p).catch(() => ""); // the files the merge had brought are gone again, and the open one may be
    if (undone && note) status(note, true);
    return refreshGit();
  }
  gitChip.disabled = true; // until the next state is painted
  await save().catch(fail);
  const [subject, ...rest] = (await autoMessage(p, s.head)).split("\n");
  if (!isOpen(p)) return;
  autoBody = rest.length ? `\n${rest.join("\n")}` : "";
  cmsg.value = subject;
  $("gitgroup").hidden = true;
  $("commitform").hidden = false;
  cmsg.focus();
  cmsg.select(); // typing replaces it, Enter takes it as it is
};
const closeCommit = () => {
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
  refreshGit();
};
$("ccancel").onclick = closeCommit;
cmsg.onkeydown = (e) => {
  if (e.key === "Escape") closeCommit(); // a block, not an expression: a handler that returns false swallows the key
};
$("commitform").onsubmit = async (e) => {
  e.preventDefault();
  closeCommit();
  await sync(cmsg.value.trim() && `${cmsg.value.trim()}${autoBody}`);
};
// coming back to the window: a project shows its git state and the open file as they are now, and asks the
// server again if the last time is a while ago; the list is checked again if its last round is old
window.addEventListener("focus", () => (project ? (refreshGit(Date.now() - fetchedAt > FETCH_EVERY), fromDisk()) : checkedAt && Date.now() - checkedAt > HALF_HOUR && checkAll()));
window.addEventListener("blur", () => save().catch(fail)); // leaving the window saves at once

// ---- Auto-sync: a sync by itself when typing pauses and when co-authors push (off until switched on, per project) ----
// One timer looks every 10 s (autoSyncDue says whether now is the time); it also asks the server every POLL_MS.
// The sync is the manual one, as it is: its failures show in the status line, never in a dialog.
export const autoBox = $<HTMLInputElement>("autosync");
const autoBadge = $("autobadge");
export const autoKey = () => `autosync:${project!.path}`;
export let typedAt = 0; // the last keystroke
export const setTypedAt = (v: typeof typedAt) => (typedAt = v);
export let touched = false; // typed since git was last read: what git says about the changes is stale
export const setTouched = (v: typeof touched) => (touched = v);
export let syncFails = 0; // auto-syncs that failed in a row
export const setSyncFails = (v: typeof syncFails) => (syncFails = v);
export let retryAt = 0;
export const setRetryAt = (v: typeof retryAt) => (retryAt = v);
let autoTimer = 0;
let autoRunning = false;

const autoState = (): AutoState => ({
  on: autoBox.checked,
  now: Date.now(),
  typedAt,
  unsynced: !!git && (git.changed > 0 || git.ahead > 0),
  behind: git?.behind ?? 0,
  upstream: !!git?.upstream,
  busy: syncing || $<HTMLButtonElement>("compile").disabled || $<HTMLButtonElement>("runcmp").disabled,
  merging: !!git?.merging || conflictFiles.size > 0,
  hidden: document.hidden,
  offline: !navigator.onLine,
  prompt: !$("gtokform").hidden || !$("commitform").hidden,
  failures: syncFails,
  retryAt,
});

function paintAuto() {
  const on = autoBox.checked && !!project;
  const why = on ? pausedReason(autoState()) : "";
  autoBadge.hidden = !on;
  autoBadge.textContent = why ? "auto · paused" : "auto";
  autoBadge.classList.toggle("paused", !!why);
  autoBadge.title = why ? `Auto-sync paused: ${why}` : "Auto-sync is on: Sync runs by itself when you pause typing and when co-authors push";
}

export function armAuto() {
  clearInterval(autoTimer);
  autoTimer = project && autoBox.checked ? window.setInterval(() => autoTick().catch(() => {}), 10_000) : 0;
  paintAuto();
}

async function autoTick() {
  const p = project;
  if (!p || autoRunning || !autoBox.checked) return;
  autoRunning = true;
  try {
    if (autoState().busy) return;
    if (touched && Date.now() - typedAt >= 60_000) {
      touched = false; // git is read again once, after the pause: it knows what was typed and saved by now
      await save();
      await refreshGit();
    }
    if (pollDue(autoState(), fetchedAt)) await refreshGit(true); // a fetch that finds nothing new changes nothing
    if (!isOpen(p) || !autoSyncDue(autoState())) return;
    setErrorSeen("");
    await sync();
    if (!isOpen(p)) return;
    // a conflict or a token prompt has its own place on screen, and stops Auto-sync by itself; any other error is a failure to retry later
    if (errorSeen && !conflictFiles.size) retryAt = Date.now() + backoff(++syncFails);
    else [syncFails, retryAt] = [0, 0];
  } finally {
    autoRunning = false;
    paintAuto();
  }
}

autoBox.onchange = () => {
  if (!project) return;
  localStorage.setItem(autoKey(), autoBox.checked ? "1" : "0");
  [syncFails, retryAt] = [0, 0];
  armAuto();
  status(autoBox.checked ? "Auto-sync is on" : "Auto-sync is off");
};
// back in view or online again: catch up without waiting for the next look
document.addEventListener("visibilitychange", () => !document.hidden && autoTick().catch(() => {}));
window.addEventListener("online", () => autoTick().catch(() => {}));

// ---- zoom any PDF column with ⌘/Ctrl + wheel or a trackpad pinch (WebKit sends pinch as ctrl+wheel) ----
/** Where the cursor was when a zoom gesture began: page index, fraction inside that page, and the
 * cursor's position in the column, so the re-render puts that spot back under the cursor. */
type Anchor = { i: number; fx: number; fy: number; mx: number; my: number };
const zoomAnchor = new Map<HTMLElement, Anchor>();

/** Scrolls `col` so that the spot its anchor names is back where the reader had it; false when there is no anchor. */
function keepAnchor(col: HTMLElement) {
  const a = zoomAnchor.get(col);
  zoomAnchor.delete(col);
  const pg = a && col.querySelectorAll(".page")[a.i];
  if (!a || !pg) return false;
  const c = col.getBoundingClientRect();
  const r = pg.getBoundingClientRect();
  col.scrollTop += r.top - c.top + a.fy * r.height - a.my;
  col.scrollLeft += r.left - c.left + a.fx * r.width - a.mx;
  return true;
}

for (const id of ["pdf", "pa", "pb"]) {
  const col = $(id);
  let timer = 0;
  let gesture: Anchor | null = null;
  col.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const drawn = pdfDocs.get(col);
      const wrap = col.querySelector<HTMLElement>(".pages");
      if (!drawn || !wrap) return;
      // a mouse notch is ~100, a pinch step ~2: clamp so a notch is one gentle step, not ×2.7
      const d = Math.max(-25, Math.min(25, e.deltaY));
      const z = Math.min(4, Math.max(0.4, (zooms.get(col) ?? 1) * Math.exp(-d * 0.01)));
      zooms.set(col, z);
      if (!gesture) {
        const pages = [...wrap.children] as HTMLElement[];
        const dist = (p: HTMLElement) => {
          const r = p.getBoundingClientRect();
          return e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0;
        };
        const i = pages.reduce((best, p, k) => (dist(p) < dist(pages[best]) ? k : best), 0);
        const r = pages[i].getBoundingClientRect();
        const c = col.getBoundingClientRect();
        gesture = { i, fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height, mx: e.clientX - c.left, my: e.clientY - c.top };
        // scale around the cursor's spot in the content (transform doesn't move the scroll box)
        wrap.style.transformOrigin = `${col.scrollLeft + gesture.mx}px ${col.scrollTop + gesture.my}px`;
      }
      wrap.style.transform = `scale(${z / drawn.zoom})`; // instant; a sharp re-render follows
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        zoomAnchor.set(col, gesture!);
        gesture = null;
        rescale(col);
      }, 200);
    },
    { passive: false },
  );
}

// ---- ⌘F with the pointer or the focus on a PDF: a find bar over that PDF ----
type Find = { wrap: HTMLElement; input: HTMLInputElement; count: HTMLElement; hits: PdfHit[]; capped: boolean; cur: number; lit: number; els: HTMLElement[][]; run: number; timer: number };
const finds = new Map<HTMLElement, Find>(); // the PDF columns whose find bar is open
const texts = new Map<string, Promise<PageText[]>>(); // what each PDF says, by what identifies the document: a zoom, or the recompile of an unchanged file, reads nothing again
let pointerCol: HTMLElement | null = null;
document.addEventListener("pointerover", (e) => (pointerCol = (e.target as Element).closest?.<HTMLElement>(".pdfcol") ?? null));

/** The text of every page, read once per document; pages are read whether or not they are drawn. */
function pageTexts(doc: pdfjs.PDFDocumentProxy) {
  const key = `${doc.fingerprints[0]}`;
  let t = texts.get(key);
  if (!t) {
    const mine = (t = (async () => {
      const out: PageText[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const [tc, vp] = [await page.getTextContent(), page.getViewport({ scale: 1 })];
        out.push(indexPage(tc.items, (f) => tc.styles[f]?.fontFamily ?? "serif", (x, y) => vp.convertToViewportPoint(x, y)));
      }
      return out;
    })());
    texts.set(key, mine);
    if (texts.size > 6) texts.delete(texts.keys().next().value!);
    mine.catch(() => texts.get(key) === mine && texts.delete(key)); // a document destroyed meanwhile is read again next time
  }
  return t;
}

function openFind(col: HTMLElement) {
  if (!pdfDocs.has(col) || !col.querySelector(".page")) return status("There is no PDF here to search yet");
  let f = finds.get(col);
  if (!f) {
    const input = Object.assign(document.createElement("input"), { placeholder: "Find in PDF", spellcheck: false });
    input.setAttribute("aria-label", "Find in this PDF");
    const count = el("span", "cnt");
    count.setAttribute("role", "status");
    const btn = (label: string, title: string, on: () => void) => {
      const b = Object.assign(el("button", "quiet step", label), { title, onclick: on });
      b.setAttribute("aria-label", title);
      return b;
    };
    const [wrap, bar] = [el("div", "pfindwrap"), el("div", "pfind")];
    bar.append(input, count, btn("↑", "Previous match (⇧↵)", () => stepFind(col, -1)), btn("↓", "Next match (↵)", () => stepFind(col, 1)), btn("×", "Close (Esc)", () => closeFind(col)));
    wrap.append(bar);
    const mine: Find = { wrap, input, count, hits: [], capped: false, cur: -1, lit: -1, els: [], run: 0, timer: 0 };
    finds.set(col, (f = mine));
    input.oninput = () => (clearTimeout(mine.timer), (mine.timer = window.setTimeout(() => runFind(col, true), 120)));
    input.onkeydown = (e) => {
      if (e.key === "Enter") (e.preventDefault(), stepFind(col, e.shiftKey ? -1 : 1));
      else if (e.key === "Escape") (e.preventDefault(), closeFind(col));
    };
  }
  col.prepend(f.wrap);
  const sel = getSelection();
  const picked = sel?.toString().trim() ?? "";
  if (picked && picked.length <= 100 && !picked.includes("\n") && sel?.anchorNode && col.contains(sel.anchorNode)) f.input.value = picked;
  f.input.focus();
  f.input.select();
  runFind(col, true);
}

function closeFind(col: HTMLElement) {
  const f = finds.get(col);
  if (!f) return;
  f.run++;
  clearTimeout(f.timer);
  f.wrap.remove();
  col.querySelectorAll(".finds").forEach((e) => e.remove());
  finds.delete(col);
}
export const closeFinds = () => [...finds.keys()].forEach(closeFind);

/** A PDF was drawn anew (a recompile, a new version): the bar is put back and the matches are found on the new pages. */
function findRefresh(col: HTMLElement) {
  const f = finds.get(col);
  if (!f) return;
  col.prepend(f.wrap);
  runFind(col, false);
}

async function runFind(col: HTMLElement, fresh: boolean) {
  const [f, d] = [finds.get(col), pdfDocs.get(col)];
  if (!f || !d) return;
  const run = ++f.run;
  const q = f.input.value;
  let pages: PageText[] = [];
  if (foldQuery(q)) {
    if (!texts.has(`${d.doc.fingerprints[0]}`)) f.count.textContent = "Reading text…";
    try {
      pages = await pageTexts(d.doc);
    } catch {
      if (run === f.run) f.count.textContent = "Can't read the text of this PDF";
      return;
    }
    if (run !== f.run) return; // a newer search, or the bar was closed
  }
  const r = search(pages, q, 5000, glyph); // shortcut: 5000 matches, shown as "n / 5000+"; one letter in a thesis has more
  [f.hits, f.capped] = [r.hits, r.capped];
  const top = Number([...col.querySelectorAll<HTMLElement>(".page")].find((p) => p.getBoundingClientRect().bottom > col.getBoundingClientRect().top)?.dataset.page ?? 1);
  f.cur = !r.hits.length ? -1 : fresh ? Math.max(0, r.hits.findIndex((h) => h.page >= top)) : Math.min(Math.max(f.cur, 0), r.hits.length - 1); // a new search starts at what is in view
  paintFinds(col);
  showFind(col, fresh);
}

/** Puts a box on its page for every match. They are in points, so a zoom moves them, and the page need not be drawn. */
function paintFinds(col: HTMLElement) {
  col.querySelectorAll(".finds").forEach((e) => e.remove());
  const f = finds.get(col)!;
  const layers = new Map<number, HTMLElement>();
  const pages = new Map([...col.querySelectorAll<HTMLElement>(".page")].map((p) => [Number(p.dataset.page), p]));
  f.lit = -1;
  f.els = f.hits.map((h) => {
    const page = pages.get(h.page);
    if (!page) return [];
    let layer = layers.get(h.page);
    if (!layer) (layer = el("div", "finds"), page.append(layer), layers.set(h.page, layer));
    const into = layer;
    return h.boxes.map((b) => {
      const m = el("div", "find");
      Object.assign(m.style, at(b));
      into.append(m);
      return m;
    });
  });
}

/** Shows which match is the current one (the stronger mark), and "n / N"; `scroll` brings it to the middle of the view. */
function showFind(col: HTMLElement, scroll: boolean) {
  const f = finds.get(col)!;
  const asked = !!foldQuery(f.input.value);
  f.count.textContent = !asked ? "" : f.hits.length ? `${f.cur + 1} / ${f.hits.length}${f.capped ? "+" : ""}` : "No matches";
  f.input.classList.toggle("none", asked && !f.hits.length);
  f.els[f.lit]?.forEach((m) => m.classList.remove("on"));
  f.els[f.cur]?.forEach((m) => m.classList.add("on"));
  f.lit = f.cur;
  if (scroll) f.els[f.cur]?.[0]?.scrollIntoView({ block: "center", inline: "nearest" });
}

function stepFind(col: HTMLElement, by: number) {
  const f = finds.get(col)!;
  if (!f.hits.length) return;
  f.cur = (f.cur + by + f.hits.length) % f.hits.length;
  showFind(col, true);
}

// ⌘F (Ctrl+F) finds in the PDF the pointer or the focus is on; in the editor it stays CodeMirror's own search.
// ⇧⌘F searches all the files, ⇧⌘H highlights the selected PDF text. Capturing: before CodeMirror and the webview see them.
window.addEventListener(
  "keydown",
  (e) => {
    if ($("work").hidden || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    const t = e.target as HTMLElement;
    const stop = () => (e.preventDefault(), e.stopPropagation());
    if (e.code === "KeyF" && e.shiftKey) {
      if ($("cmp").hidden) (stop(), openSearch());
    } else if (e.code === "KeyH" && e.shiftKey) {
      if (pdfSelection() && highlightSelection()) stop();
    } else if (e.code === "KeyF") {
      if (t.closest?.(".cm-editor") || (t.closest?.("input, textarea, select") && !t.closest(".pfind"))) return;
      const col = t.closest?.<HTMLElement>(".pdfcol") ?? (pointerCol?.offsetParent ? pointerCol : null);
      if (col) (stop(), openFind(col));
    }
  },
  true,
);

// ---- draggable dividers between the panes; widths remembered per layout ----
let refitTimer = 0;
/** Fits every shown PDF to its column's new width in place (zoom stays relative to it); what
 * was at the top of the view stays there. */
export function refitPdfs() {
  clearTimeout(refitTimer);
  refitTimer = window.setTimeout(() => {
    for (const col of pdfDocs.keys()) {
      if (!col.isConnected || !col.offsetParent) continue;
      const c = col.getBoundingClientRect();
      const pages = [...col.querySelectorAll<HTMLElement>(".page")];
      const i = pages.findIndex((p) => p.getBoundingClientRect().bottom > c.top);
      if (i >= 0) {
        const r = pages[i].getBoundingClientRect();
        const gap = Math.max(0, r.top - c.top); // the view starts in the space above this page
        zoomAnchor.set(col, { i, fx: 0, fy: gap ? 0 : (c.top - r.top) / r.height, mx: r.left - c.left, my: gap });
      }
      rescale(col);
    }
  }, 150);
}
window.addEventListener("resize", refitPdfs);

/** Splits `container` into resizable panes (drag the gutters; widths are remembered) that fold into a thin strip
 * (the − in a header, or a click on the strip) so the others take the room. At least one stays open. Returns
 * `restore`, which lays the panes out again after one was shown or hidden, `toggle` (the nth shown pane) and
 * `reveal` (opens a pane if it is folded). */
function splitters(container: HTMLElement) {
  const all = () => [...container.children].filter((c) => !c.classList.contains("gutter")) as HTMLElement[];
  const panes = () => all().filter((p) => !p.hidden);
  const folded = (p: HTMLElement) => p.classList.contains("folded");
  all().slice(1).forEach((p) => {
    const g = document.createElement("div");
    g.className = "gutter";
    g.setAttribute("role", "separator");
    g.setAttribute("aria-orientation", "vertical");
    g.title = "Drag to resize";
    p.before(g);
  });
  // one layout per number of panes shown (Compare's old PDF comes and goes); widths also per set of folded panes
  const layout = () => `${container.id}${panes().length === all().length ? "" : `:${panes().length}`}`;
  const key = () => `split:${layout()}${panes().some(folded) ? `:f${panes().map((p) => +folded(p)).join("")}` : ""}`;
  const apply = (ws: number[]) => panes().forEach((p, i) => (p.style.flex = folded(p) ? "" : `${ws[i]} 1 0px`));
  const stored = (k: string): unknown => {
    try {
      return JSON.parse(localStorage.getItem(k) ?? "null");
    } catch {
      return null; // no saved layout: CSS defaults
    }
  };
  const store = (k: string, v: unknown) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      // storage off: the layout just isn't remembered
    }
  };
  const widths = () => {
    const saved = stored(key());
    if (Array.isArray(saved) && saved.length === panes().length) apply(saved);
  };

  // the scroll places inside a pane are lost when it is hidden: kept while it is folded
  const places = new WeakMap<HTMLElement, [HTMLElement, number, number][]>();
  const setFolded = (p: HTMLElement, on: boolean) => {
    if (folded(p) === on) return;
    if (on) places.set(p, [...p.querySelectorAll<HTMLElement>(".pdfcol, .cm-scroller, #tree, #diff, #psl, #hllist, #errlist")].map((e) => [e, e.scrollTop, e.scrollLeft]));
    p.classList.toggle("folded", on);
    if (!on) for (const [e, top, left] of places.get(p) ?? []) [e.scrollTop, e.scrollLeft] = [top, left];
  };
  const buttons = new Map<HTMLElement, HTMLButtonElement>();
  const sync = () => {
    const open = panes().filter((p) => !folded(p));
    for (const [p, b] of buttons) {
      const [on, title] = [folded(p), p.dataset.name ?? p.querySelector(".ptitle")?.textContent ?? "pane"]; // the editor's title is its file
      const last = !on && open.length === 1 && open[0] === p;
      b.textContent = on ? "+" : "−";
      b.disabled = last;
      b.title = last ? "The last open pane stays open" : `${on ? "Expand" : "Collapse"} ${title}`;
      b.setAttribute("aria-label", b.title);
      b.setAttribute("aria-expanded", String(!on));
    }
  };
  const toggle = (p: HTMLElement, on = !folded(p)) => {
    if (on && !panes().some((q) => q !== p && !folded(q))) return status("One pane always stays open"); // not the last one
    setFolded(p, on);
    store(`fold:${layout()}`, panes().map(folded));
    widths();
    sync();
    refitPdfs(); // the PDFs fit their new widths in place
  };
  for (const p of all()) {
    const head = p.querySelector<HTMLElement>(":scope > .panehead");
    if (!head) continue;
    const b = Object.assign(document.createElement("button"), { className: "quiet fold", type: "button", onclick: () => toggle(p) });
    head.append(b); // at the right end, where a window's own controls for this would be
    buttons.set(p, b);
  }
  container.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const p = all().find((q) => q.contains(t));
    if (p && folded(p) && t.closest(".panehead") && !t.closest(".fold")) toggle(p, false); // the strip opens the pane
  });

  const restore = () => {
    const list = panes();
    list.forEach((p) => (p.style.flex = ""));
    const saved = stored(`fold:${layout()}`);
    const want = Array.isArray(saved) && saved.length === list.length ? saved.map(Boolean) : list.map(() => false);
    if (want.every(Boolean)) want[0] = false;
    all().filter((p) => p.hidden).forEach((p) => setFolded(p, false));
    list.forEach((p, i) => setFolded(p, want[i]));
    widths();
    sync();
  };
  restore();
  container.addEventListener("pointerdown", (e) => {
    const g = e.target as HTMLElement;
    if (!g.classList.contains("gutter")) return;
    e.preventDefault();
    const items = panes();
    const ws = items.map((p) => p.getBoundingClientRect().width);
    const i = items.indexOf(g.nextElementSibling as HTMLElement) - 1; // the pane before it in the markup may be hidden
    if (i < 0) return;
    const [a, b, x0] = [ws[i], ws[i + 1], e.clientX];
    g.setPointerCapture(e.pointerId);
    g.classList.add("drag");
    const move = (m: PointerEvent) => {
      const d = Math.max(120 - a, Math.min(b - 120, m.clientX - x0)); // no pane narrower than 120px
      [ws[i], ws[i + 1]] = [a + d, b - d];
      apply(ws);
    };
    const up = () => {
      g.removeEventListener("pointermove", move);
      g.removeEventListener("pointerup", up);
      g.classList.remove("drag");
      store(key(), ws);
      refitPdfs();
    };
    g.addEventListener("pointermove", move);
    g.addEventListener("pointerup", up);
  });
  return { restore, toggle: (n: number) => panes()[n] && toggle(panes()[n]), reveal: (p: HTMLElement) => folded(p) && toggle(p, false) };
}
export const editSplit = splitters($("edit"));
export const cmpSplit = splitters($("cmp"));
// ⌥⌘1, ⌥⌘2, ⌥⌘3 fold or open the first, second, third pane of the layout on screen
window.addEventListener(
  "keydown",
  (e) => {
    const n = /^Digit([1-9])$/.exec(e.code)?.[1];
    if (!n || !e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey || $("work").hidden) return;
    e.preventDefault();
    e.stopPropagation();
    ($("cmp").hidden ? editSplit : cmpSplit).toggle(Number(n) - 1);
  },
  true,
);

// ---- people from Overleaf's own history (the git bridge books group edits on one person) ----
export async function readOverleafHistory(loud: boolean) {
  try {
    if (loud) say("Reading Overleaf history…");
    const n = await invoke<number>("overleaf_people", { force: loud }); // in the background, only the projects that changed
    if (loud) say(`Overleaf history: ${n} people across your projects`);
    olConnected(true);
    if (loud || !typingInList()) await refresh();
  } catch (e) {
    const err = String(e);
    if (err === "NO_SESSION") return olConnected(false);
    if (err.includes("OVERLEAF_LOGIN")) {
      olConnected(false);
      say("Overleaf signed you out — press Connect Overleaf to sign in again", true);
    } else if (loud) say(err, true);
  }
}
let olOn = false;
/** The button says whether Overleaf is linked; once it is, a click re-reads the history. */
function olConnected(on: boolean) {
  olOn = on;
  const b = $("olbtn");
  b.textContent = on ? "✓ Overleaf connected" : "Connect Overleaf";
  b.classList.toggle("ok", on);
  b.title = on
    ? "Signed in to Overleaf: authors include everyone in each project's Overleaf history. Click to read it again."
    : "Sign in to Overleaf once so overtree can read who edited each project from Overleaf's own history (the git bridge books group edits on one person)";
}
$("olbtn").onclick = () => (olOn ? readOverleafHistory(true) : invoke("overleaf_connect").catch(oops));
listen("overleaf-connected", () => readOverleafHistory(true));

// ---- the ⋯ menu: updates, and signing out of Overleaf and git ----
let releaseUrl = "";
const MS_DAY = 86_400_000;
/** Asks GitHub for the newest release. `loud` (the menu item) says what it found; the daily check says something only when there is news. */
async function checkUpdate(loud: boolean) {
  try {
    if (loud) say("Checking for updates…");
    const u = await invoke<{ current: string; latest: string; newer: boolean; url: string }>("check_update");
    try {
      localStorage.setItem("update-checked", String(Date.now()));
    } catch {
      // not remembered: it asks again next start
    }
    if (u.newer) {
      releaseUrl = u.url;
      $("updtext").textContent = `overtree ${u.latest} is available (this is ${u.current}).`;
      $("upd").hidden = false;
      if (loud) say("");
    } else if (loud) say(`You're up to date (overtree ${u.current}).`);
  } catch {
    if (loud) say("Couldn't reach GitHub to check for updates. Are you offline?");
  }
}
$("updopen").onclick = () => invoke("open_release", { url: releaseUrl }).catch(oops);
$("updx").onclick = () => ($("upd").hidden = true);
try {
  if (Date.now() - Number(localStorage.getItem("update-checked") ?? 0) > MS_DAY) checkUpdate(false);
} catch {
  // storage off: no daily check, the menu still works
}

$("acctbtn").onclick = async () => {
  const r = $("acctbtn").getBoundingClientRect();
  const hosts = await invoke<string[]>("git_token_hosts").catch(() => [] as string[]);
  const forget = (host: string | null) => async () => {
    const what = host ?? "every host";
    const sure = await confirm(
      `The saved token for ${what} is removed from this computer. The next Sync or Fetch to ${host ?? "any of them"} asks for a token again. The token itself stays valid on the server until you revoke it there.`,
      { title: host ? `Forget the token for ${host}?` : "Forget all git tokens?", kind: "warning", okLabel: "Forget", cancelLabel: "Keep" },
    ).catch(() => false);
    if (!sure) return;
    const n = await invoke<number>("forget_git_tokens", { host }).catch(oops);
    if (n !== undefined) say(n ? `Forgot ${n === 1 ? "1 git token" : `${n} git tokens`}. The next Sync or Fetch asks again.` : "No such token was saved.");
  };
  popup(r.right - 190, r.bottom + 4, [
    { label: "Check for updates", run: () => checkUpdate(true) },
    "-",
    {
      label: "Sign out of Overleaf…",
      disabled: !olOn,
      run: async () => {
        const sure = await confirm(
          "overtree forgets your Overleaf sign-in, including the cookies of its sign-in window. Authors and versions from Overleaf's history stop updating until you press Connect Overleaf and sign in again. Git tokens are kept.",
          { title: "Sign out of Overleaf?", kind: "warning", okLabel: "Sign out", cancelLabel: "Stay signed in" },
        ).catch(() => false);
        if (!sure) return;
        try {
          const warn = await invoke<string>("overleaf_signout");
          olConnected(false);
          say(warn || "Signed out of Overleaf.", !!warn);
        } catch (e) {
          oops(e);
        }
      },
    },
    "-",
    ...(hosts.length ? hosts.map((h) => ({ label: `Forget git token: ${h}…`, run: forget(h) })) : [{ label: "No saved git tokens", disabled: true }]),
    ...(hosts.length > 1 ? [{ label: "Forget all git tokens…", run: forget(null) }] : []),
  ]);
};
