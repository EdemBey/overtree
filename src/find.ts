// Searching the text of a PDF: what pdf.js reads from a page is folded into one string per page,
// a match in it is mapped back to the text items it came from, and from there to boxes on the page.
import type { Box } from "./compare";

type RawItem = { str?: string; transform: number[]; width: number; height: number; fontName: string; hasEOL?: boolean };
type Item = { str: string; family: string; x: number; y: number; w: number; h: number };

/** One page's text: `s` is folded (see `fold`); its char k came from char `ci[k]` (a UTF-16 index) of item `it[k]`. */
export type PageText = { s: string; it: Uint32Array; ci: Uint32Array; items: Item[] };
/** A match: its page (from 1) and a box per text item it touches, in points from the page's top-left. */
export type Hit = { page: number; boxes: Box[] };

// compatibility folding makes "ﬁ" match "fi" and "²" match "2"
/** How well two runs of words agree next to a spot, nearest word first: the k-th word of one has to be within one
 * place of the k-th of the other. Numbers are left out, since footnote marks stick to the printed words only.
 * `before`: both runs are in reading order and end at the spot. */
export function nearScore(x: string[], y: string[], before: boolean, n = 6) {
  const prep = (w: string[]) => (before ? [...w].reverse() : w).filter((t) => !/^\d+$/.test(t)).slice(0, n + 1);
  const [a, b] = [prep(x), prep(y)];
  let score = 0;
  for (let k = 0; k < Math.min(n, a.length); k++) if (b.slice(Math.max(0, k - 1), k + 2).includes(a[k])) score++;
  return score;
}

/** Folded words, as in a page's `s`. */
export const words = (t: string) => [...t].map(fold).join("").match(/[\p{L}\p{N}]+/gu) ?? [];
const fold = (c: string) => c.normalize("NFKC").toLowerCase();
export const foldQuery = (q: string) => [...q].map(fold).join("").replace(/\s+/g, " ").trim();

/** `at` turns pdf.js's coordinates into points from the page's top-left, `family` names the font of a text item. */
export function indexPage(raw: unknown[], family: (font: string) => string, at: (x: number, y: number) => number[]): PageText {
  let s = "";
  const it: number[] = [];
  const ci: number[] = [];
  const items: Item[] = [];
  let prev: { end: number; base: number; eol: boolean } | null = null;
  const put = (c: string, k: number, i: number) => (s += c, it.push(k), ci.push(i));
  for (const r of raw as RawItem[]) {
    if (!r.str) continue; // marked-content markers
    const [, , c, d, e, f] = r.transform;
    const fs = Math.hypot(c, d) || r.height;
    const [x0, base] = at(e, f);
    // items are runs of a line: a new line or a gap between them is a space
    if (prev && s && !s.endsWith(" ") && (prev.eol || Math.abs(base - prev.base) > fs * 0.3 || x0 - prev.end > fs * 0.15)) put(" ", it[it.length - 1], ci[ci.length - 1]);
    const k = items.push({ str: r.str, family: family(r.fontName), x: x0, y: base - fs * 0.8, w: r.width, h: fs }) - 1;
    let i = 0;
    for (const ch of r.str) {
      for (const n of fold(ch)) {
        if (!/\s/.test(n)) put(n, k, i);
        else if (s && !s.endsWith(" ")) put(" ", k, i);
      }
      i += ch.length;
    }
    prev = { end: x0 + r.width, base, eol: !!r.hasEOL };
  }
  return { s, it: Uint32Array.from(it), ci: Uint32Array.from(ci), items };
}

/** The boxes of chars [a, b) of the page's text: each text item gives one run of letters, cut out of the item by
 * the width every letter has in the stand-in font (`glyph`, as in `pageWords`). */
function boxesOf(p: PageText, a: number, b: number, glyph: (family: string, ch: string) => number): Box[] {
  const out: Box[] = [];
  for (let k = a; k < b; ) {
    const item = p.items[p.it[k]];
    const [a0, id] = [p.ci[k], p.it[k]];
    let a1 = a0;
    for (; k < b && p.it[k] === id; k++) a1 = p.ci[k] + 1;
    let [pre, mid, total, i] = [0, 0, 0, 0];
    for (const ch of item.str) {
      const g = glyph(item.family, ch);
      if (i < a0) pre += g;
      if (i < a1) mid += g;
      total += g;
      i += ch.length;
    }
    out.push(total ? { x: item.x + (item.w * pre) / total, y: item.y, w: (item.w * (mid - pre)) / total, h: item.h } : { x: item.x, y: item.y, w: item.w, h: item.h });
  }
  return out;
}

/** Every place `query` is on the pages (case-insensitive, literal), at most `cap` of them. */
export function search(pages: PageText[], query: string, cap: number, glyph: (family: string, ch: string) => number): { hits: Hit[]; capped: boolean } {
  const want = foldQuery(query);
  const hits: Hit[] = [];
  if (!want) return { hits, capped: false };
  // inside a word, the hyphen of a line break ("detec- tor" is "detector"); not a bare space, or "into" would count "in to"
  const re = new RegExp(want.split(" ").map((w) => [...w].map((c) => c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&")).join("(?:- ?)?")).join(" "), "gu");
  for (let n = 0; n < pages.length; n++) {
    const p = pages[n];
    for (const m of p.s.matchAll(re)) {
      if (hits.length >= cap) return { hits, capped: true };
      hits.push({ page: n + 1, boxes: boxesOf(p, m.index, m.index + m[0].length, glyph) });
    }
  }
  return { hits, capped: false };
}

/** Joins the boxes that sit on one printed line and touch each other into one box per line. */
export function lines(boxes: Box[]): Box[] {
  const out: Box[] = [];
  for (const b of [...boxes].sort((p, q) => p.y - q.y || p.x - q.x)) {
    const o = out.find((o) => Math.min(o.y + o.h, b.y + b.h) - Math.max(o.y, b.y) > 0.5 * Math.min(o.h, b.h) && b.x <= o.x + o.w + b.h * 0.5 && b.x + b.w >= o.x - b.h * 0.5);
    if (!o) out.push({ ...b });
    else {
      const [x1, y1] = [Math.max(o.x + o.w, b.x + b.w), Math.max(o.y + o.h, b.y + b.h)];
      [o.x, o.y] = [Math.min(o.x, b.x), Math.min(o.y, b.y)];
      [o.w, o.h] = [x1 - o.x, y1 - o.y];
    }
  }
  return out;
}

const LONG = 24;
export type Limits = { near?: number; spots?: number; ms?: number; minShared?: number };
/** Where the text of a highlight is now: the place of `text` that is nearest to where it was (`page`, `y`), spaces
 * and line breaks ignored. null when the text is not in the document any more. */
/** With `ctx` (the source's words just before and after `text`), the place whose printed neighbours share the most
 * of them wins before the nearest one: a word in a footnote is printed far from its source line's other words.
 * `lim` bounds the work: `near` searches only that many pages on each side of `page`, `spots` stops after that many
 * matches (nearest pages first), `ms` is the time after which the best place so far is taken, and `minShared`
 * refuses a place whose neighbours share fewer words than that with `ctx` (null then: the caller stays put). */
export function locate(pages: PageText[], text: string, page: number, y: number, glyph: (family: string, ch: string) => number, ctx: [string[], string[]] = [[], []], lim: Limits = {}): Hit | null {
  const { near = Infinity, spots: maxSpots = 400, ms = 500, minShared = 0 } = lim;
  const stop = performance.now() + ms;
  const late = () => performance.now() > stop;
  const ws = words(text);
  if (!ws.length) return null;
  const esc = (c: string) => c.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  // inside a word: a stray space where pdf.js split a run, or a hyphen where TeX broke the line ("condi- tions");
  // between words: any punctuation, which the source writes otherwise (``quotes'', --, ~), and at most one footnote
  // mark ("tor 1 was"), but only before a word that is not a number itself: a run of equal numbers (a table of zeros)
  // would else let every gap swallow a number or not, and a failing search tries every combination
  const gap = (w: string) => "[^\\p{L}\\p{N}]*" + (/^\p{N}+$/u.test(w) ? "" : "(?:\\p{N}{1,3}[^\\p{L}\\p{N}]+)??");
  const pattern = (w: string[]) => new RegExp(w.map((x, k) => (k ? gap(x) : "") + [...x].map(esc).join("-? ?")).join(""), "gu");
  // the pages to search, the ones nearest to `page` first
  const order = pages.map((_, n) => n).filter((n) => Math.abs(n + 1 - page) <= near).sort((a, b) => Math.abs(a + 1 - page) - Math.abs(b + 1 - page));
  const spots: { n: number; a: number; z: number }[] = [];
  // a pattern of many words costs about a millisecond a word just to compile, more than the search itself: past
  // LONG words the selection is found by its first and last words only, which gives the same place
  const full = ws.length <= LONG ? pattern(ws) : null;
  for (const n of order) {
    if (!full || spots.length >= maxSpots) break;
    for (const m of pages[n].s.matchAll(full)) if (spots.push({ n, a: m.index, z: m.index + m[0].length }) >= maxSpots) break;
    if (late()) break; // after the nearest page at least
  }
  // what the source writes and the PDF prints differently (a \cite and its "(Author, 2023)", a macro) breaks the whole;
  // a long selection is then found by its first and last words, in order and close together
  // (the first and last four words that are printed as written: the selection may begin or end in a citation)
  const found = (re: RegExp) => order.some((n) => (re.lastIndex = 0, re.test(pages[n].s)));
  const firstFour = (from: (k: number) => string[]) => {
    for (let k = 0; k + 4 <= Math.min(ws.length, 16) && !late(); k++) {
      const re = pattern(from(k));
      if (found(re)) return ((re.lastIndex = 0), re);
    }
    return null;
  };
  const head = !spots.length && ws.length >= 5 ? firstFour((k) => ws.slice(k, k + 4)) : null;
  const tail = head ? firstFour((k) => ws.slice(ws.length - 4 - k, ws.length - k)) : null;
  if (head && tail) {
    for (const n of order) {
      if (spots.length >= maxSpots) break;
      const p = pages[n];
      for (const h of p.s.matchAll(head)) {
        tail.lastIndex = h.index; // the two may overlap in a short selection
        const t = tail.exec(p.s);
        if (t && t.index - h.index < text.length * 3) spots.push({ n, a: h.index, z: Math.max(t.index + t[0].length, h.index + h[0].length) });
        if (spots.length >= maxSpots) break;
      }
      if (late()) break;
    }
  }
  const need = Math.min(minShared, nearScore(ctx[0], ctx[0], true) + nearScore(ctx[1], ctx[1], false));
  let best: { hit: Hit; d: number } | null = null;
  for (const { n, a, z } of spots) {
    if (best && late()) break;
    const p = pages[n];
    const boxes = boxesOf(p, a, z, glyph);
    const [b, f] = [words(p.s.slice(Math.max(0, a - 150), a)), words(p.s.slice(z, z + 150))];
    const shared = nearScore(b, ctx[0], true) + nearScore(f, ctx[1], false);
    if (shared < need) continue;
    const d = Math.abs(n + 1 - page) * 1e5 + Math.abs(boxes[0].y - y) - shared * 1e7;
    if (!best || d < best.d) best = { hit: { page: n + 1, boxes }, d };
  }
  return best?.hit ?? null;
}

/** A highlight's colour as it may go into a style: a hex colour, else the app's own yellow. The notes file can be
 * written by a document, and `url(…)` in a background would make the window fetch any address. */
export const safeColor = (c: unknown) => (typeof c === "string" && /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(c) ? c : "#ffd400");
