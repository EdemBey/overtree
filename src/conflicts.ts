// The conflict blocks git leaves in a file after a merge stopped, and what settling one makes of the text.
// No DOM in here: offsets are into the file's text, the editor's own.
import { diffWords, PIECE, type Tok } from "./compare.ts";

/** The lines of one side of a conflict, from the start of the first to the end of the last (no line break
 * after it); `from === to` when the side has no line. */
export type Side = { from: number; to: number; text: string; n: number }; // n: lines; a blank line is one, an empty side none
/** One of the lines git writes around the sides, as offsets without its line break. `base` is the original,
 * which only a diff3 conflict has. */
export type Mark = { from: number; to: number; kind: "start" | "base" | "sep" | "end" };
/** One block, `<<<<<<<` to `>>>>>>>`: `from..to` is all of it. */
export type Conflict = { from: number; to: number; eof: boolean; marks: Mark[]; mine: Side; theirs: Side };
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
