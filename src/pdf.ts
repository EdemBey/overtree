// PDF columns (the preview and Compare): drawing pages, zoom, find in a PDF, and fitting them to their column.
import { invoke } from "@tauri-apps/api/core";
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs"; // for web views that are not the newest: without its polyfills an older one draws a PDF in the wrong fonts
import pdfWorker from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";
import { foldQuery, indexPage, search, type Hit as PdfHit, type PageText } from "./find";
import type { Box } from "./compare";
import { keys } from "./keys";
import { $, el, status } from "./util";
import { openSearch, project } from "./editor";
import { highlightSelection, pdfSelection } from "./preview";

pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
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
/** Draws the pages of a PDF of the project's own, a figure say, one under another in `box`, while `current()`; at most 30. Returns how many it has. */
export async function drawPages(box: HTMLElement, data: ArrayBuffer, current: () => boolean) {
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  try {
    const doc = await task.promise;
    const count = doc.numPages;
    const width = Math.max(box.clientWidth - 32, 200);
    for (let i = 1; i <= Math.min(count, 30); i++) {
      const page = await doc.getPage(i);
      if (!current()) break;
      const one = page.getViewport({ scale: 1 });
      const shown = Math.min(width / one.width, 3);
      const vp = page.getViewport({ scale: shown * devicePixelRatio });
      const canvas = Object.assign(document.createElement("canvas"), { width: vp.width, height: vp.height });
      canvas.style.width = `${one.width * shown}px`;
      box.append(canvas);
      await page.render({ canvas, viewport: vp }).promise;
    }
    return count;
  } finally {
    task.destroy();
  }
}
/** One page of a drawn PDF: `w`×`h` points at scale 1, `scale` pixels per point now, `shown` the scale its canvas was drawn at. */
type PageRec = { div: HTMLElement; page: pdfjs.PDFPageProxy; w: number; h: number; scale: number; shown: number; ver: number; task?: ReturnType<pdfjs.PDFPageProxy["render"]>; later?: ReturnType<NonNullable<Deco>>; first: boolean };
export const pdfDocs = new Map<HTMLElement, { tasks: ReturnType<typeof pdfjs.getDocument>[]; doc: pdfjs.PDFDocumentProxy; io: IntersectionObserver; zoom: number; recs: PageRec[] }>();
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
 * as a 2-page note. With `first`, only that many pages come from `pdf`, and the pages after them stay the ones on
 * screen. */
// shortcut: until the whole document is drawn again, a find in such a PDF looks only at `pdf`
export async function renderPdf(current: () => boolean, col: HTMLElement, pdf: string, deco?: Deco, first = Infinity) {
  const data = await invoke<ArrayBuffer>("read_pdf", { path: project!.path, pdf });
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  const doc = await task.promise;
  const recs: PageRec[] = [];
  const zoom = zooms.get(col) ?? 1;
  const width = Math.max(col.clientWidth - 16, 300) * zoom; // a hidden column has no width yet
  for (let i = 1; i <= Math.min(doc.numPages, first); i++) {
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
  const rest = recs.length === first ? (old?.recs.slice(first) ?? []) : []; // a document that ended before that is all there
  rest.forEach((r) => fitPage(r, width / r.w));
  recs.push(...rest);
  const [top, left] = [col.scrollTop, col.scrollLeft];
  const wrap = document.createElement("div");
  wrap.className = "pages"; // one box to scale during a zoom gesture
  wrap.append(...recs.map((r) => r.div));
  col.replaceChildren(wrap);
  // keep the reader's place: where the anchor says, after a recompile the same scroll offset
  if (!keepAnchor(col)) [col.scrollTop, col.scrollLeft] = [top, left];
  if (old) old.io.disconnect();
  if (!rest.length) old?.tasks.forEach((t) => t.destroy()); // its drawn canvases are gone with the old pages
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
  pdfDocs.set(col, { tasks: [task, ...(rest.length ? old!.tasks : [])], doc, io, zoom, recs });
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
export function pageTexts(doc: pdfjs.PDFDocumentProxy) {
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
    bar.append(input, count, btn("↑", keys("Previous match (⇧↵)"), () => stepFind(col, -1)), btn("↓", keys("Next match (↵)"), () => stepFind(col, 1)), btn("×", "Close (Esc)", () => closeFind(col)));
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
