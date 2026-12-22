// The conflict blocks git leaves in a file after a merge stopped, and what settling one makes of the text.
// No DOM in here: offsets are into the file's text, the editor's own.
import { diffWords, PIECE, type Tok } from "./compare.ts";

/** The lines of one side of a conflict, from the start of the first to the end of the last (no line break
 * after it); `from === to` when the side has no line. */
export type Side = { from: number; to: number; text: string; n: number }; // n: lines; a blank line is one, an empty side none
/** One of the lines git writes around the sides, as offsets without its line break. `base` is the original,
 * which only a diff3 conflict has. */
export type Mark = { from: number; to: number; kind: "start" | "base" | "sep" | "end" };
/** One block, `<<<<<<<` to `>>>>>>>`: `from..to` is all of it. `base` is the original, in a diff3 block only. */
export type Conflict = { from: number; to: number; eof: boolean; marks: Mark[]; mine: Side; theirs: Side; base?: Side };
export type How = "mine" | "theirs" | "both";

const isMark = (line: string, m: string) => line === m || line.startsWith(`${m} `);

/** The blocks in `text`, in order. A block that is not closed, or whose `=======` is missing, is not one. */
export function findConflicts(text: string): Conflict[] {
  const out: Conflict[] = [];
  if (!text.includes("<<<<<<<")) return out; // keeps a keystroke in an ordinary file cheap
  type Line = { from: number; to: number; text: string };
  let open: Line[] = []; // the lines of the block being read, from its first mark on
  let sep = -1; // index in `open` of the `=======` line
  let pos = 0;
  for (const line of text.split("\n")) {
    const l: Line = { from: pos, to: pos + line.length, text: line };
    pos = l.to + 1;
    if (isMark(line, "<<<<<<<")) {
      open = [l];
      sep = -1;
    } else if (!open.length) continue;
    else if (line === "=======" && sep < 0) {
      open.push(l);
      sep = open.length - 1;
    } else if (isMark(line, ">>>>>>>") && sep > 0) {
      open.push(l);
      const base = open.findIndex((x, i) => i > 0 && i < sep && isMark(x.text, "|||||||")); // diff3: the original is no side
      const mineEnd = base > 0 ? base : sep;
      const side = (a: number, b: number): Side => {
        const lines = open.slice(a, b);
        const from = open[a].from; // an empty side starts where the next mark does
        return { from, to: lines.length ? lines[lines.length - 1].to : from, text: lines.map((x) => x.text).join("\n"), n: lines.length };
      };
      const mark = (i: number, kind: Mark["kind"]): Mark => ({ from: open[i].from, to: open[i].to, kind });
      out.push({
        from: open[0].from,
        to: l.to,
        eof: l.to >= text.length,
        marks: [mark(0, "start"), ...(base > 0 ? [mark(base, "base")] : []), mark(sep, "sep"), mark(open.length - 1, "end")],
        mine: side(1, mineEnd),
        theirs: side(sep + 1, open.length - 1),
        base: base > 0 ? side(base + 1, sep) : undefined,
      });
      open = [];
    } else open.push(l);
  }
  return out;
}

/** The change that settles `c` as `how`: the block becomes one side, or both (mine, then theirs), marks gone. */
export function replacement(c: Conflict, how: How): { from: number; to: number; insert: string } {
  const keep = how === "mine" ? [c.mine] : how === "theirs" ? [c.theirs] : [c.mine, c.theirs];
  const kept = keep.filter((s) => s.n > 0); // a side of one blank line is kept: in LaTeX it is a paragraph break
  const insert = kept.map((s) => s.text).join("\n");
  if (kept.length) return { from: c.from, to: c.to, insert };
  // nothing is kept: the block's own line goes with it, and no blank line is left
  return c.eof ? { from: Math.max(0, c.from - 1), to: c.to, insert } : { from: c.from, to: c.to + 1, insert };
}

/** The stretches of each side that the other side has not got, as offsets: only the words that differ. */
export function differing(c: Conflict): { mine: [number, number][]; theirs: [number, number][] } {
  const read = (s: Side) => {
    const spans: [number, number][] = [];
    const toks = [...s.text.matchAll(PIECE)].map((m): Tok => (spans.push([s.from + m.index!, s.from + m.index! + m[0].length]), { t: m[0], sp: true, line: 0 }));
    return { toks, spans };
  };
  const [a, b] = [read(c.mine), read(c.theirs)];
  const [mine, theirs]: [number, number][][] = [[], []];
  for (const r of diffWords(a.toks, b.toks)) {
    if (r.a1 > r.a0) mine.push([a.spans[r.a0][0], a.spans[r.a1 - 1][1]]);
    if (r.b1 > r.b0) theirs.push([b.spans[r.b0][0], b.spans[r.b1 - 1][1]]);
  }
  return { mine, theirs };
}

// ---- word-level merge of a diff3 block: git merges by line, and a LaTeX paragraph is one line ----

const TOKEN = new RegExp(`\\s+|${PIECE.source}`, "gu"); // words and the blanks between them: the pieces joined are the text again
const tokens = (s: string): Tok[] => [...s.matchAll(TOKEN)].map((m) => ({ t: m[0], sp: false, line: 0 }));
// what an edit must not add or remove: a comment starts or ends (it swallows what the other side wrote after it on the
// line), a line breaks, math or an environment opens or closes
const RISKY = /^(%|\$+|\\(begin|end|\[|\]|\(|\)))$|\n/;

type Edit = { a0: number; a1: number; text: string; toks: Tok[] }; // base tokens a0..a1 become `text`; toks: those and the new ones

/** The text both `mine` and `theirs` make of `base` when their edits are in different places, or null: any doubt
 * (edits that overlap, touch with no word between, insert at the same point, one side deleting what the other
 * edited, a `%`, a `$` or a line break added or removed) is a real conflict, for a person to settle.
 * An edit both sides made the same way is taken once. */
export function mergeWords(base: string, mine: string, theirs: string): string | null {
  const [b, m, t] = [base, mine, theirs].map(tokens);
  if (!b.some((k) => /\S/.test(k.t))) return null; // nothing to anchor either side's edit to
  const edits = (x: Tok[]): Edit[] => diffWords(b, x).map((r) => ({ a0: r.a0, a1: r.a1, text: x.slice(r.b0, r.b1).map((k) => k.t).join(""), toks: [...b.slice(r.a0, r.a1), ...x.slice(r.b0, r.b1)] }));
  const [em, et] = [edits(m), edits(t)];
  const apply = (es: Edit[]) => {
    let [out, at] = ["", 0];
    for (const e of es) {
      if (e.a0 < at) return null;
      out += b.slice(at, e.a0).map((k) => k.t).join("") + e.text;
      at = e.a1;
    }
    return out + b.slice(at).map((k) => k.t).join("");
  };
  if (apply(em) !== mine || apply(et) !== theirs) return null; // the diff must replay exactly, or it is not trusted
  if ([...em, ...et].some((e) => e.toks.some((k) => RISKY.test(k.t)))) return null;
  const same = (x: Edit, y: Edit) => x.a0 === y.a0 && x.a1 === y.a1 && x.text === y.text;
  for (const x of em)
    for (const y of et) {
      if (same(x, y)) continue;
      const [lo, hi] = x.a0 <= y.a0 ? [x, y] : [y, x];
      if (hi.a0 < lo.a1 || !b.slice(lo.a1, hi.a0).some((k) => /\S/.test(k.t))) return null; // overlap, or no word between
    }
  const out = apply([...em, ...et.filter((y) => !em.some((x) => same(x, y)))].sort((x, y) => x.a0 - y.a0 || x.a1 - y.a1));
  return out?.trim() ? out : null;
}

/** Whether `text` still holds one of the lines git writes around the sides of a conflict (a lone `=======` too). */
export const hasMarks = (text: string) => /^(<{7}|>{7}|\|{7})( .*)?\r?$|^={7}\r?$/m.test(text);

/** `text`, a file git left in conflict, with every block both sides' words merge into settled, and the base
 * section taken out of the blocks that remain (so that Keep mine / theirs / both work on them as on any block).
 * `merged` counts the blocks settled; `clean` says that no conflict mark is left. The line ends stay as they were. */
export function autoResolve(text: string): { text: string; merged: number; clean: boolean } {
  const crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text); // as the editor reads a file
  let out = crlf ? text.replace(/\r\n/g, "\n") : text;
  let merged = 0;
  for (const c of findConflicts(out).reverse()) { // from the end, so that the offsets before stay right
    const text = c.base && c.base.n && c.mine.n && c.theirs.n ? mergeWords(c.base.text, c.mine.text, c.theirs.text) : null;
    if (text !== null) (out = out.slice(0, c.from) + text + out.slice(c.to), merged++);
    else if (c.base) out = out.slice(0, c.marks.find((k) => k.kind === "base")!.from) + out.slice(c.marks.find((k) => k.kind === "sep")!.from);
  }
  return { text: crlf ? out.replace(/\n/g, "\r\n") : out, merged, clean: !hasMarks(out) };
}
