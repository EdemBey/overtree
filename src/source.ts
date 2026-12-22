// The rules that map between the PDF and the source: which printed words a selection of source stands for, and
// which source line and word a click in the PDF means. Pure text in, text out, so that node can test them.
import { nearScore, words } from "./find.ts";

const isWord = (c?: string) => !!c && /[\p{L}\p{N}]/u.test(c);
export const isWholeAt = (t: string, i: number, w: string) => !isWord(t[i - 1]) && !isWord(t[i + w.length]) && t.slice(i, i + w.length).toLowerCase() === w.toLowerCase();

/** Where in `text` the word sits that the reader double-clicked: whole words before parts of words, the same case
 * before any case, and of several the one nearest to `at` (0..1 across the printed line). -1: not there. */
export function pickWord(text: string, word: string, at: number, ctx: [string[], string[]] = [[], []]) {
  const find = (hay: string, w: string, whole: boolean) => {
    const out: number[] = [];
    for (let i = hay.indexOf(w); i >= 0; i = hay.indexOf(w, i + 1)) if (!whole || (!isWord(hay[i - 1]) && !isWord(hay[i + w.length]))) out.push(i);
    return out;
  };
  const [low, lw] = [text.toLowerCase(), word.toLowerCase()];
  const found = [find(text, word, true), find(low, lw, true), find(text, word, false), find(low, lw, false)].find((f) => f.length);
  if (!found) return -1;
  const mid = (i: number) => Math.abs(i + word.length / 2 - at * text.length);
  // the printed words around it decide first: a source line is often a whole paragraph, so `at` alone guesses wrong
  const src = (t: string) => words(t.replace(/\\[a-zA-Z]+/g, " "));
  const score = (i: number) => nearScore(src(text.slice(Math.max(0, i - 300), i)), ctx[0], true) + nearScore(src(text.slice(i + word.length, i + word.length + 300)), ctx[1], false);
  return found.reduce((best, i) => ((score(i) - score(best) || mid(best) - mid(i)) > 0 ? i : best));
}

/** A footnote mark sticks to its word in the PDF's text ("simulator2", "2CARLA"), and the source has no such digits. */
export const bareWord = (word: string) => word.replace(/^\d+(?=\p{L})|(?<=\p{L})\d+$/gu, "");

/** The word and its place in the source line that a double-click on `word` means; col -1: not in the line. A word
 * that really ends in digits (YOLO26) is looked for as it is first. */
export function pickInLine(line: string, word: string, at: number, ctx: [string[], string[]] = [[], []]): [string, number] {
  let [w, col] = [word, word ? pickWord(line, word, at, ctx) : -1];
  const bare = bareWord(word);
  if (bare !== word && (col < 0 || !isWholeAt(line, col, w))) [w, col] = [bare, pickWord(line, bare, at, ctx)];
  return [w, col];
}

/** SyncTeX answers for several spots along one printed line: the distinct source lines among them (those of
 * `ok` files, from line 1), the commonest first, a tie to the one asked first. */
export function rankSources(got: ([string, number] | null)[], ok: (file: string) => boolean): [string, number][] {
  const count = new Map<string, { hit: [string, number]; n: number; first: number }>();
  got.forEach((h, k) => {
    if (!h || h[1] < 1 || !ok(h[0])) return;
    const key = `${h[0]}:${h[1]}`;
    const c = count.get(key) ?? { hit: h, n: 0, first: k };
    c.n++;
    count.set(key, c);
  });
  return [...count.values()].sort((a, b) => b.n - a.n || a.first - b.first).map((c) => c.hit);
}

/** Of the ranked source lines, the first one that holds `word` (at the start of a word, any case) wins, else the
 * commonest. `lineOf` gives a line's text. */
export async function chooseSource(ranked: [string, number][], word: string, lineOf: (hit: [string, number]) => string | Promise<string>) {
  if (word && ranked.length > 1) {
    const re = new RegExp(`(^|[^\\p{L}])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "iu");
    for (const hit of ranked) if (re.test(await lineOf(hit))) return hit;
  }
  return ranked[0] ?? null;
}

const NOTE = /\\(?:footnote|marginpar|thanks)\*?(?:\[[^\]]*\])?\{/y;
/** Splits `sel` into the stretches that print together: the running text, and each footnote's words (a selection may
 * start inside one, which `before`, the source just before it, tells). A comment is skipped, braces and all. */
export function printedParts(before: string, sel: string): string[] {
  const scan = (t: string, from: { note: boolean; depth: number }, main: string[], notes: string[]) => {
    let { note, depth } = from;
    let cur = "";
    for (let i = 0; i < t.length; i++) {
      if (!note) {
        NOTE.lastIndex = i;
        const m = NOTE.exec(t);
        if (m) {
          [note, depth, i] = [true, 1, i + m[0].length - 1];
          continue;
        }
        if (t[i] === "\\") (main.push(t[i] + (t[i + 1] ?? "")), i++); // \% and \\ are text, not a comment or a command
        else if (t[i] === "%") for (; i < t.length && t[i] !== "\n"; i++);
        else main.push(t[i]);
      } else if (t[i] === "\\") (cur += t[i] + (t[i + 1] ?? ""), i++); // \} and \\ are text, not a brace
      else if (t[i] === "%") for (; i < t.length && t[i] !== "\n"; i++); // a comment's braces don't count
      else if (t[i] === "{") (depth++, (cur += t[i]));
      else if (t[i] === "}" && --depth === 0) (notes.push(cur), (cur = ""), (note = false));
      else cur += t[i];
    }
    if (cur) notes.push(cur);
    return { note, depth };
  };
  const state = scan(before, { note: false, depth: 0 }, [], []);
  const [main, notes]: [string[], string[]] = [[], []];
  scan(sel, state, main, notes);
  return [main.join(""), ...notes];
}

/** Drops whole \footnote{…} (and \marginpar, \thanks) groups: they print elsewhere, not beside the words around them. */
export function dropNotes(t: string) {
  const re = /\\(?:footnote|marginpar|thanks)\*?(?:\[[^\]]*\])?\{/g;
  let out = "";
  let last = 0;
  for (let m = re.exec(t); m; m = re.exec(t)) {
    let [i, depth] = [m.index + m[0].length, 1];
    for (; i < t.length && depth; i++) if (t[i] === "{" && t[i - 1] !== "\\") depth++; else if (t[i] === "}" && t[i - 1] !== "\\") depth--;
    if (depth) break; // not closed in this stretch: keep it, it may be the one the selection is in
    out += t.slice(last, m.index);
    last = re.lastIndex = i;
  }
  return out + t.slice(last);
}

/** What a stretch of LaTeX prints, roughly: no comments, command names, braces or math dollars. */
export function sourceText(t: string) {
  return t.replace(/(^|[^\\])%.*$/gm, "$1").replace(/\\(?:cite|ref|eqref|label)\w*\*?(?:\[[^\]]*\])*\{[^}]*\}/g, " ").replace(/\\([%&$#_{}])|\\[a-zA-Z@]+\*?|[{}$~&]/g, (_, c) => c ?? " "); // \cite and \ref print as something else; \% prints %
}
