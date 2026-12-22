// What changed between two versions as a reader sees it: changes of words rather than of lines,
// each under its section heading, and where each one is printed. No DOM in here.

export type DiffLine = [string, number | null, number | null, string];
export type FileDiff = { old_path: string | null; new_path: string | null; lines: DiffLine[] };
/** From `line` of `file` on, the text is under the headings `path`, outermost first. */
export type Heading = { file: string; line: number; path: string[] };
/** Where a source line is printed, in PDF points from the page's top-left. `file` is the index
 * into the files asked for, `bx` the left edge of the printed line, `solid` an image or a rule,
 * `near` the nearest printed line when the line itself prints nothing. */
export type Span = { file: number; line: number; page: number; x: number; y: number; w: number; h: number; bx: number; solid: boolean; near: boolean };
export type Box = { x: number; y: number; w: number; h: number };

/** A piece of the source (a word, a command, a brace or a punctuation mark), whether a blank
 * stood before it, and the line it is on; `run` is set when the other version lacks it. */
export type Tok = { t: string; sp: boolean; line: number; run?: number };
/** A stretch that differs: the old words `a0..a1` were replaced by the new words `b0..b1`
 * (either may be empty). */
export type Run = { a0: number; a1: number; b0: number; b1: number };
/** One place where the two versions differ: a stretch of removed and added source lines. */
export type Change = {
  oldFile: string | null;
  newFile: string | null;
  del: number[];
  add: number[];
  /** Its line in the old and in the new file; on a side that has none of its lines, the line next to it. */
  at: [number, number];
  a: Tok[];
  b: Tok[];
  runs: Run[];
  /** The headings it is under in the new version, outermost first. */
  section: string[];
};

// shortcut: past 4 million cells of its table an alignment pairs nothing, so a huge rewrite
// counts as all new; use a linear-space diff if such rewrites ever need their unchanged words found
const CAP = 4e6;

/** For each of `p` the index of its partner in `s` in a longest common subsequence, or -1. */
function align(p: string[], s: string[]) {
  const out = new Int32Array(p.length).fill(-1);
  if (p.length * s.length > CAP) return out;
  const w = s.length + 1;
  const t = new Uint16Array((p.length + 1) * w);
  for (let i = p.length - 1; i >= 0; i--)
    for (let j = s.length - 1; j >= 0; j--) t[i * w + j] = p[i] === s[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  for (let i = 0, j = 0; i < p.length && j < s.length; ) {
    if (p[i] === s[j]) out[i++] = j++;
    else if (t[i * w + j + 1] >= t[(i + 1) * w + j]) j++;
    else i++;
  }
  return out;
}

/** The runs of words that differ between `a` (old) and `b` (new); their words get `run` set. */
export function diffWords(a: Tok[], b: Tok[]): Run[] {
  let lo = 0;
  while (lo < a.length && lo < b.length && a[lo].t === b[lo].t) lo++;
  let [ea, eb] = [a.length, b.length];
  while (ea > lo && eb > lo && a[ea - 1].t === b[eb - 1].t) (ea--, eb--);
  const keep = align(a.slice(lo, ea).map((t) => t.t), b.slice(lo, eb).map((t) => t.t));
  // kept stretches and the runs between them, as ranges of both word lists
  type Seg = { eq: boolean; a0: number; a1: number; b0: number; b1: number };
  const segs: Seg[] = [];
  for (let i = lo, j = lo; i < ea || j < eb; ) {
    if (i < ea && keep[i - lo] >= 0 && lo + keep[i - lo] === j) {
      const last = segs[segs.length - 1];
      if (last?.eq) (last.a1++, last.b1++);
      else segs.push({ eq: true, a0: i, a1: i + 1, b0: j, b1: j + 1 });
      i++, j++;
      continue;
    }
    const r = { eq: false, a0: i, a1: i, b0: j, b1: j };
    while (i < ea && keep[i - lo] < 0) i++;
    j = i < ea ? lo + keep[i - lo] : eb;
    segs.push({ ...r, a1: i, b1: j });
  }
  // a comma or a word or two that survive inside a rewritten sentence ("the", "of") are part
  // of the rewrite, not two rewrites with a word between them
  const rewrite = (r: Seg) => r.a1 > r.a0 && r.b1 > r.b0 && Math.max(wordsIn(a, r.a0, r.a1), wordsIn(b, r.b0, r.b1)) >= 3;
  for (let k = 1; k + 1 < segs.length; k++) {
    const [p, e, n] = [segs[k - 1], segs[k], segs[k + 1]];
    if (!e.eq || !rewrite(p) || !rewrite(n) || wordsIn(a, e.a0, e.a1) > 2) continue;
    [p.a1, p.b1] = [n.a1, n.b1];
    segs.splice(k--, 2);
  }
  return segs
    .filter((r) => !r.eq)
    .map(({ a0, a1, b0, b1 }, run) => {
      for (let i = a0; i < a1; i++) a[i].run = run;
      for (let j = b0; j < b1; j++) b[j].run = run;
      return { a0, a1, b0, b1 };
    });
}

/** How many of `toks[from..to]` are words, not commands or punctuation. */
export function wordsIn(toks: Tok[], from = 0, to = toks.length) {
  let n = 0;
  for (let i = from; i < to; i++) if (/^[\p{L}\p{N}]/u.test(toks[i].t)) n++;
  return n;
}

/** The source text of `toks[from..to]`. */
export const textOf = (toks: Tok[], from = 0, to = toks.length) => toks.slice(from, to).map((t, i) => (i && t.sp ? " " : "") + t.t).join("");

type Lines = [number, string][];
/** Removed and added lines with no kept line between them; `at` is the kept line next to them. */
type Stretch = { del: Lines; add: Lines; at: [number, number] };

// commands, words ("neural-network", "3.5", "don't") and every other character on its own
export const PIECE = /\\[a-zA-Z@]+\*?|\\[^a-zA-Z@]|[\p{L}\p{N}]+(?:[-.,'’][\p{L}\p{N}]+)*|\S/gu;
const tokens = (lines: Lines) => lines.flatMap(([line, text]) => [...text.matchAll(PIECE)].map((m): Tok => ({ t: m[0], sp: m.index === 0 || /\s/.test(text[m.index - 1]), line })));

/** A line diff pairs paragraphs by position, so where one was added or dropped, or blank lines
 * pile up, it pairs a paragraph with a neighbour of the one it was rewritten from, and a light
 * rewrite reads as "all removed here, all added there". Among stretches that only blank lines
 * separate, this puts the removed lines of one with the added lines of another when those share
 * most of their words. */
function repair(block: Stretch[]): Stretch[] {
  const n = block.length;
  const [U, V] = [block.map((s) => tokens(s.del)), block.map((s) => tokens(s.add))];
  const [a, b] = [U.flat(), V.flat()];
  if (n < 2 || a.length * b.length > CAP) return block;
  const unit = (sides: Tok[][]) => sides.flatMap((ts, k) => ts.map(() => k));
  const [ia, jb] = [unit(U), unit(V)];
  // long words only: short ones ("the", "of") line up between any two paragraphs
  const long = (t: Tok) => /^[\p{L}\p{N}]{5}/u.test(t.t);
  const longs = (ts: Tok[]) => ts.filter(long).length;
  const shared = block.map(() => new Array<number>(n).fill(0));
  align(a.map((t) => t.t), b.map((t) => t.t)).forEach((p, k) => p >= 0 && long(a[k]) && shared[ia[k]][jb[p]]++);
  const pairs: [number, number][] = [];
  shared.forEach((row, i) => row.forEach((m, j) => m >= Math.max(3, Math.min(longs(U[i]), longs(V[j])) / 2) && pairs.push([i, j])));
  if (pairs.every(([i, j]) => i === j)) return block; // the line diff had them right
  // sides that belong together: node k is stretch k's removed side, n + k its added side
  const root = [...Array(2 * n).keys()];
  const find = (x: number): number => (root[x] === x ? x : (root[x] = find(root[x])));
  for (const [i, j] of pairs) root[find(i)] = find(n + j);
  // the two sides of a stretch stay together when neither found a partner
  block.forEach((_, k) => pairs.some(([i, j]) => i === k || j === k) || (root[find(k)] = find(n + k)));
  const out = new Map<number, Stretch>();
  block.forEach((s, k) => {
    const at: [number, number] = [s.del[0]?.[0] ?? s.at[0], s.add[0]?.[0] ?? s.at[1]];
    const of = (node: number) => out.get(find(node)) ?? out.set(find(node), { del: [], add: [], at }).get(find(node))!;
    of(k).del.push(...s.del);
    of(n + k).add.push(...s.add);
  });
  const groups = [...out.values()].filter((s) => s.del.length + s.add.length);
  // a paragraph left without a partner sits, in the other version, right after the partner of
  // the last paired paragraph before it
  const paired = groups.filter((g) => g.del.length && g.add.length);
  const after = (g: Stretch, own: "del" | "add", other: "del" | "add") => {
    const ends = paired.filter((p) => p[own][0][0] < g[own][0][0]).map((p) => p[other][p[other].length - 1][0]);
    return ends.length ? Math.max(...ends) + 1 : undefined;
  };
  for (const g of groups) {
    if (!g.add.length) g.at = [g.at[0], after(g, "del", "add") ?? g.at[1]];
    if (!g.del.length) g.at = [after(g, "add", "del") ?? g.at[0], g.at[1]];
  }
  return groups;
}

/** The changes in a line diff, in the order the document is read (`outline` is the new
 * version's). A stretch of lines whose words all stayed, only wrapped differently, is no change:
 * those are counted in `reflowed`. */
export function changesOf(files: FileDiff[], outline: Heading[]) {
  const changes: Change[] = [];
  let reflowed = 0;
  for (const f of files) {
    let block: Stretch[] = []; // stretches with only blank lines between them
    let del: Lines = [];
    let add: Lines = [];
    let before: [number, number] = [1, 1]; // the unchanged line above the stretch being read
    const flush = (after?: [number, number]) => {
      if (del.length + add.length) block.push({ del, add, at: after ?? before });
      [del, add] = [[], []];
    };
    const close = () => {
      for (const s of repair(block)) {
        const [a, b] = [tokens(s.del), tokens(s.add)];
        const runs = diffWords(a, b);
        const at: [number, number] = [s.del[0]?.[0] ?? s.at[0], s.add[0]?.[0] ?? s.at[1]];
        if (runs.length) changes.push({ oldFile: f.old_path, newFile: f.new_path, del: s.del.map((l) => l[0]), add: s.add.map((l) => l[0]), at, a, b, runs, section: [] });
        else reflowed++;
      }
      block = [];
    };
    for (const [o, ol, nl, text] of f.lines) {
      if (o === "-") del.push([ol!, text]);
      else if (o === "+") add.push([nl!, text]);
      else {
        const here: [number, number] | undefined = o === " " ? [ol!, nl!] : undefined; // not a hunk header
        flush(here);
        if (!here || text.trim()) close(); // a blank line does not end the block
        before = here ?? [1, 1]; // past a hunk header, what is above is far away
      }
    }
    flush();
    close();
  }
  // the outline lists the stretches of text in the order they are read: a change belongs to
  // the last one that starts at or above it (the first time round, for a file read twice)
  const place = new Map<Change, number>();
  for (const c of changes) {
    let best = -1;
    for (let i = 0, last = 0; i < outline.length; i++) {
      const h = outline[i];
      if (h.file !== c.newFile) continue;
      if (h.line < last) break; // the lines start over: the file is read again
      last = h.line;
      if (h.line <= c.at[1]) best = i;
    }
    place.set(c, best < 0 ? 1e9 : best); // files the document never reads come last
    c.section = outline[best]?.path ?? [];
  }
  const file = (c: Change) => c.newFile ?? c.oldFile ?? "";
  changes.sort((x, y) => place.get(x)! - place.get(y)! || file(x).localeCompare(file(y)) || x.at[1] - y.at[1]);
  return { changes, reflowed };
}

/** A commit message for `files`, the diff of the last commit against the folder, written without asking
 * anybody. The subject names the sections that were edited, in reading order (the file where there is no
 * heading), then the files added, removed and renamed; the body has one line for each file. */
export function commitMessage(files: FileDiff[], outline: Heading[]): string {
  const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);
  const { changes } = changesOf(files, outline);
  const title = (c: Change) => c.section[c.section.length - 1] ?? base(c.newFile ?? c.oldFile ?? "");
  // the sections first: `changes` come in the order the document is read
  const edited = new Set(changes.filter((c) => c.oldFile !== null && c.newFile !== null).map(title));
  const added: string[] = [];
  const removed: string[] = [];
  const renamed: string[] = [];
  const lines: string[] = [];
  for (const f of files) {
    const mine = changes.filter((c) => c.oldFile === f.old_path && c.newFile === f.new_path);
    const words = (of: (c: Change, r: Run) => number) => mine.reduce((n, c) => n + c.runs.reduce((m, r) => m + of(c, r), 0), 0);
    const [plus, minus] = [words((c, r) => wordsIn(c.b, r.b0, r.b1)), words((c, r) => wordsIn(c.a, r.a0, r.a1))];
    const count = plus + minus ? ` (+${plus} −${minus} words)` : "";
    if (f.old_path === null) {
      added.push(base(f.new_path ?? ""));
      lines.push(`${f.new_path}: new${count}`);
    } else if (f.new_path === null) {
      removed.push(base(f.old_path));
      lines.push(`${f.old_path}: removed`);
    } else {
      const moved = f.old_path !== f.new_path;
      // a file moved to another folder keeps its name: only the folders tell the two apart
      if (moved) renamed.push(base(f.old_path) === base(f.new_path) ? `${f.old_path} → ${f.new_path}` : `${base(f.old_path)} → ${base(f.new_path)}`);
      else if (!mine.length) edited.add(base(f.new_path)); // a picture, or text whose spacing alone changed
      const what = mine.length ? [...new Set(mine.map(title))].join(", ") + count : moved ? "renamed" : f.lines.length ? "spacing only" : "changed";
      lines.push(`${moved ? `${f.old_path} → ` : ""}${f.new_path}: ${what}`);
    }
  }
  const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + "…" : s);
  const list = (names: string[]) => names.slice(0, 3).map((n) => clip(n, 32)).join(", ") + (names.length > 3 ? ` +${names.length - 3} more` : "");
  const group = (verb: string, names: string[]) => (names.length ? `${verb} ${list(names)}` : "");
  const parts = [list([...edited]), group("add", added), group("remove", removed), group("rename", renamed)].filter(Boolean);
  if (!parts.length) return "Update";
  const subject = parts.join("; ");
  // "add", "remove" and "rename" start a sentence; a heading or a file name keeps its own case
  const first = edited.size ? subject : subject[0].toUpperCase() + subject.slice(1);
  return [clip(first, 72), "", ...lines.slice(0, 30), ...(lines.length > 30 ? [`… and ${lines.length - 30} more files`] : [])].join("\n");
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
/** Commands whose {argument} names something instead of printing it. */
const NAMES = /^\\(?:ref|eqref|autoref|[cC]ref|pageref|nameref|label|[a-zA-Z]*cite[a-zA-Z]*|includegraphics|input|include|begin|end|bibliography|bibliographystyle|usepackage|documentclass|vspace|hspace|color|textcolor)\*?$/;

/** The words of source tokens as they would print, each with the index of its token: commands,
 * braces, comments and the names in `\ref{...}` or `\cite{...}` dropped. */
export function sourceWords(toks: Tok[]) {
  const body: { norm: string; tok: number }[] = [];
  const notes: typeof body = [];
  // \footnote{...} text prints at the bottom of the page, so it goes after the paragraph, in
  // the order the PDF reads; otherwise the alignment pairs footnote words with body words
  let note = 0; // brace depth inside the current footnote, 0 = in the body
  let noteNext = false; // a \footnote was read, its "{" not yet
  let name = 0; // brace depth inside an argument that is a name
  let nameNext = false;
  let option = false; // inside the [options] before such an argument
  let comment = 0; // the line whose rest is a comment
  toks.forEach(({ t, line }, tok) => {
    if (line === comment) return;
    if (t === "%") return void (comment = line);
    if (name > 0) return void (name += t === "{" ? 1 : t === "}" ? -1 : 0);
    if (nameNext) {
      if (option) return void (option = t !== "]");
      if (t === "[") return void (option = true);
      nameNext = false;
      if (t === "{") return void (name = 1);
    }
    if (t[0] === "\\") {
      if (NAMES.test(t)) nameNext = true;
      else if (t === "\\footnote" || t === "\\footnotetext") noteNext = true;
      return;
    }
    if (t === "{" && (note > 0 || noteNext)) return void (note++, (noteNext = false));
    if (t === "}" && note > 0) return void note--;
    const n = norm(t);
    if (n) (note > 0 ? notes : body).push({ norm: n, tok });
  });
  return [...body, ...notes];
}

export type Word = { norm: string; rects: Box[] };
type TextItem = { str?: string; transform: number[]; width: number; height: number; fontName: string };

/** The words printed on a page, in reading order, each with a rectangle per printed line (a word
 * hyphenated across lines is joined back together). `items` are pdf.js text items, `at` turns
 * their coordinates into points from the page's top-left, `glyph` is a character's width in the
 * browser's stand-in for a font, as a fraction of the font size. */
export function pageWords(items: unknown[], family: (font: string) => string, at: (x: number, y: number) => number[], glyph: (family: string, ch: string) => number): Word[] {
  type Ch = { c: string; x: number; y: number; w: number; h: number };
  const chars: Ch[] = [];
  const space = () => chars.length && chars[chars.length - 1].c !== " " && chars.push({ c: " ", x: 0, y: 0, w: 0, h: 0 });
  let prev: { end: number; base: number } | null = null;
  for (const it of items as TextItem[]) {
    if (!it.str) continue;
    const [, , c, d, e, f] = it.transform;
    const fs = Math.hypot(c, d) || it.height;
    const [x0, base] = at(e, f);
    if (prev) {
      const newLine = Math.abs(base - prev.base) > fs * 0.3;
      const last = chars[chars.length - 1]?.c;
      if (newLine ? last !== "-" : x0 - prev.end > fs * 0.15) space(); // "detec-" + "tor" stays one word
    }
    // PDF text comes a line at a time with only the line's width. The letters are as wide as
    // the stand-in font says; what is left over is the spaces, which is where a justified line
    // stretches. A space that would then be no space at all, or a hole, means the stand-in's
    // letters are wider or narrower than the font's: then the letters scale, around a usual space.
    const cs = [...it.str];
    const blank = cs.map((ch) => /\s/.test(ch));
    const ws = cs.map((ch, i) => (blank[i] ? 0 : glyph(family(it.fontName), ch) * fs));
    const ink = ws.reduce((x, y) => x + y, 0);
    const gaps = blank.filter(Boolean).length;
    const slack = gaps ? (it.width - ink) / gaps : 0;
    const gap = !gaps ? 0 : slack > fs * 0.2 && slack < fs * 0.6 ? slack : Math.min(fs / 3, it.width / gaps / 2);
    const k = (it.width - gap * gaps) / (ink || 1);
    let x = x0;
    cs.forEach((ch, i) => {
      const w = blank[i] ? gap : ws[i] * k;
      chars.push({ c: blank[i] ? " " : ch, x, y: base - fs * 0.8, w, h: fs });
      x += w;
    });
    prev = { end: x0 + it.width, base };
  }
  const out: Word[] = [];
  let cur: Ch[] = [];
  const flush = () => {
    const n = norm(cur.map((c) => c.c).join(""));
    if (n) {
      const rects: Box[] = [];
      for (const ch of cur) {
        const r = rects[rects.length - 1];
        if (r && Math.abs(r.y - ch.y) < 1) r.w = ch.x + ch.w - r.x;
        else rects.push({ x: ch.x, y: ch.y, w: ch.w, h: ch.h });
      }
      out.push({ norm: n, rects });
    }
    cur = [];
  };
  for (const ch of chars) ch.c === " " ? flush() : cur.push(ch);
  flush();
  return out;
}

/** The marks of one change on one page of one version (`side` 0: old, 1: new): `tints` cover the
 * printed words this version has and the other lacks, `gaps` are the places where the other
 * version has words and this one has none. `spans` are where the change's lines are printed. */
export function wordMarks(printed: Word[], spans: Span[], toks: Tok[], runs: Run[], side: 0 | 1) {
  const mid = (w: Word) => [w.rects[0].x + w.rects[0].w / 2, w.rects[0].y + w.rects[0].h / 2];
  const here = printed.filter((w) => spans.some((s) => mid(w)[0] >= s.x - 2 && mid(w)[0] <= s.x + s.w + 2 && mid(w)[1] >= s.y - 1 && mid(w)[1] <= s.y + s.h + 1));
  const src = sourceWords(toks);
  const partner = align(here.map((w) => w.norm), src.map((s) => s.norm));
  const tints: { run: number; box: Box }[] = [];
  const paint = (i: number, run: number) => {
    for (const r of here[i].rects) {
      const last = tints[tints.length - 1];
      // neighbouring words of one run on one printed line are one mark
      if (last && last.run === run && Math.abs(last.box.y - r.y) < 1 && r.x - (last.box.x + last.box.w) < r.h * 0.8 && r.x >= last.box.x) last.box.w = r.x + r.w - last.box.x;
      else tints.push({ run, box: { ...r } });
    }
  };
  let done = 0; // source words up to here have been passed
  let loose: number[] = []; // printed words with no partner since the last one that had one
  const settle = (upto: number) => {
    // a citation or a formula prints as other words than it is typed with: it has changed if
    // all the source between its neighbours has
    const between = src.slice(done, upto);
    if (loose.length && between.length && between.every((s) => toks[s.tok].run !== undefined)) loose.forEach((i) => paint(i, toks[between[0].tok].run!));
    loose = [];
  };
  partner.forEach((s, i) => {
    if (s < 0) return void loose.push(i);
    settle(s);
    done = s + 1;
    const run = toks[src[s].tok].run;
    if (run !== undefined) paint(i, run);
  });
  settle(src.length);

  // token → its printed words on this page
  const of = new Map<number, number[]>();
  const typed = new Set(src.map((s) => s.tok));
  partner.forEach((s, i) => s >= 0 && of.set(src[s].tok, [...(of.get(src[s].tok) ?? []), i]));
  /** The edge of the nearest printed word at or beyond token `k`, looking `step` way; null if
   * that word is printed on another page. */
  const edge = (k: number, step: 1 | -1) => {
    for (let n = 0; n < 4 && k >= 0 && k < toks.length; n++, k += step) {
      const ws = of.get(k);
      if (!ws) {
        if (typed.has(k)) return null;
        continue; // a command that prints nothing
      }
      const w = here[step < 0 ? ws[ws.length - 1] : ws[0]];
      const r = step < 0 ? w.rects[w.rects.length - 1] : w.rects[0];
      return { x: step < 0 ? r.x + r.w : r.x, y: r.y, h: r.h };
    }
  };
  const gaps: { run: number; x: number; y: number; h: number }[] = [];
  runs.forEach((r, run) => {
    if (side ? r.b1 > r.b0 : r.a1 > r.a0) return;
    const k = (side ? r.b0 : r.a0) - 1; // the word before the gap
    // after that word; with no such word, before the word after it
    const back = k >= 0 ? edge(k, -1) : undefined;
    const at = back === undefined ? edge(k + 1, 1) : back;
    if (at) gaps.push({ run, ...at });
  });
  return { tints, gaps };
}

/** Change bars for the spans of one change on one page: one per column, as tall as the lines
 * it runs along (`x` is the left edge of those lines). */
export function barsOf(spans: Span[]) {
  const out: { x: number; y: number; h: number }[] = [];
  let col: Span[] = [];
  const flush = () => {
    if (!col.length) return;
    const x = col[0].bx;
    col.sort((a, b) => a.y - b.y);
    let [top, bottom] = [col[0].y, col[0].y + col[0].h];
    for (const s of col.slice(1)) {
      // the lines of one change belong together even when double spaced
      if (s.y <= bottom + Math.max(8, Math.min(s.h, 20) * 1.5)) bottom = Math.max(bottom, s.y + s.h);
      else (out.push({ x, y: top, h: bottom - top }), ([top, bottom] = [s.y, s.y + s.h]));
    }
    out.push({ x, y: top, h: bottom - top });
    col = [];
  };
  for (const s of [...spans].sort((a, b) => a.bx - b.bx)) {
    if (col.length && s.bx - col[0].bx > 60) flush(); // the next column of a two-column page
    col.push(s);
  }
  flush();
  return out;
}

/** How a restored version is named in a commit message: "version of Dec 3, 2026 (ab12cd3)", or without the date
 * where the menu did not know the version's time. `ref` is the short commit id or "Overleaf v5". */
export const versionName = (date: string, ref: string) => `version ${date ? `of ${date} ` : ""}(${ref})`;
