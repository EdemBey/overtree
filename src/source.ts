// The rules that map between the PDF and the source: which printed words a selection of source stands for, and
// which source line and word a click in the PDF means. Pure text in, text out, so that node can test them.
import { nearScore, words } from "./find.ts";

/** What a path is called after the file or folder `from` became `to`, or nothing if `to` is empty: it was deleted. */
export const movedBy = (from: string, to: string) => (f: string) => (f === from ? to : f.startsWith(`${from}/`) ? to && to + f.slice(from.length) : f);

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

/** Whether `line` holds enough of the words printed around a place to be its source, though the word itself is not in it
 * (a macro printed it: `\\gls{av}`). */
export function holdsContext(line: string, ctx: [string[], string[]]) {
  const near = [...ctx[0], ...ctx[1]];
  const has = new Set(words(sourceText(line)));
  return near.length > 0 && near.filter((w) => has.has(w)).length >= Math.min(5, Math.ceil(near.length / 2));
}

/** Each file `main` is made of, itself first, with the file and line that first inputs it. */
function inputs(main: string, files: Map<string, string>) {
  const dir = main.slice(0, main.lastIndexOf("/") + 1);
  const out = new Map<string, [string, number] | null>([[main, null]]);
  for (const f of out.keys()) { // grows while it is walked
    const text = uncommented(files.get(f) ?? "");
    for (const m of text.matchAll(/\\(?:input|include|subfile|(?:sub)?import[ \t]{0,20}\{([^{}]{0,500})\})[ \t]{0,20}\{([^{}]{1,500})\}/g)) {
      const name = dir + ((m[1] ?? "") + m[2]).trim().replace(/^\.\//, "");
      for (const n of [name, `${name}.tex`]) if (files.has(n) && !out.has(n)) out.set(n, [f, text.slice(0, m.index).split("\n").length]);
    }
  }
  return out;
}

/** The files `main` is made of, itself first: what it inputs, and what those do. */
export const reached = (main: string, files: Map<string, string>) => [...inputs(main, files).keys()].filter((f) => files.has(f));

/** The file and line that inputs `part`: `main` itself for one its preamble loads, which the whole document uses. Null
 * when nothing does. */
export function inputOf(part: string, main: string, files: Map<string, string>): [string, number] | null {
  const preamble = (files.get(main) ?? "").split(/^[ \t]*\\begin\{document\}/m)[0];
  if (inputs(main, new Map(files).set(main, preamble)).has(part)) return [main, 1];
  return inputs(main, files).get(part) ?? null;
}

const uncommented = (text: string) => text.replace(/(^|[^\\])%.*$/gm, "$1");

/** The commands (`\scene`) and TikZ pictures (`car top`) a file defines, with their lines. */
function defined(text: string) {
  text = uncommented(text);
  return [...text.matchAll(/\\(?:new|renew|provide)command\*?[ \t]*\{?[ \t]*(\\[a-zA-Z]+)|pics\/([^/{},\n]+)\/\.style|([^/{},\n]{1,80})\/\.pic\b/g)].map((m) => ({ name: (m[1] ?? m[2] ?? m[3]).trim(), line: text.slice(0, m.index).split("\n").length }));
}

/** What the file defines at `line` or last before it, else first. */
export function definedAt(text: string, line: number): string | null {
  const defs = defined(text);
  return (defs.filter((d) => d.line <= line).pop() ?? defs[0])?.name ?? null;
}

/** The lines that use what `defined` names: `[file, line, the name]`. A command where it is defined is no use of it. */
export function usesOf(names: string[], files: Map<string, string>): [string, number, string][] {
  const uses = names.map((name) => {
    const esc = name.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
    return { name, is: new RegExp(name.startsWith("\\") ? `(?<!command\\*?[ \\t]*\\{?[ \\t]*)${esc}(?![a-zA-Z])` : `(?<![a-zA-Z])pic(?![a-zA-Z])[^;]*\\{[ \\t]*${esc}[ \\t]*[}=]`) };
  });
  return [...files].flatMap(([f, text]) => {
    const here = uses.filter((u) => text.includes(u.name));
    if (!here.length) return [];
    return uncommented(text).split("\n").flatMap((l, i) => here.filter((u) => l.includes(u.name) && u.is.test(l)).map((u): [string, number, string] => [f, i + 1, u.name]));
  });
}

/** Every place that loads the file `rel`: `[file, line, the words that do]`. Its name counts in any command, the project's
 * own too, when it has a folder or an ending (`img/a.png`, `img/a`); a bare `a` only in a command that loads files.
 * `names`: every file of the project. */
export function loadsOf(rel: string, main: string, files: Map<string, string>, names: string[]): [string, number, string][] {
  const esc = (t: string) => t.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  const stem = (f: string) => f.replace(/\.[^./]+$/, "");
  const dir = main.slice(0, main.lastIndexOf("/") + 1);
  const isTex = rel.endsWith(".tex");
  // from the root, the main file's folder, or one that \graphicspath or \subfile looks in
  const paths = [rel, ...[...rel.matchAll(/\//g)].map((m) => rel.slice(m.index + 1))].flatMap((p) => [p, stem(p)]);
  const named = new RegExp(`(?<![^{,=\\s"[])(?:\\.{1,2}/)*(${paths.map(esc).join("|")})(?![^},\\]\\s"])`, "g");
  const uses: [string, number, string][] = [];
  for (const [f, text] of files) {
    uncommented(text).split("\n").forEach((l, i, lines) => {
      const hit = [...l.matchAll(named)].find((m) => {
        // the command may have begun a few lines above
        const before = `${lines.slice(Math.max(0, i - 3), i).join(" ")} ${l.slice(0, m.index)}`.slice(-2000);
        const cmd = /\\([a-zA-Z]+)\*?\s*(?:(?:\[[^\]]*\]|\{[^{}]*\})\s*)*\{[^{}]*$/.exec(before)?.[1] ?? "";
        if (cmd === "includeonly") return false; // it picks among the chapters, and loads none
        const whole = m[1] !== stem(m[1]); // with its ending
        if (!whole && (isTex ? /graphics|pdf|svg/i.test(cmd) : /^(input|include|subfile)$/.test(cmd))) return false; // that command loads another kind
        if (!whole && !m[1].includes("/") && !/input|include|subfile|graphics|package|class|bibliography|import|standalone/i.test(cmd)) return false; // a word
        return m[1] === rel || stem(rel) === m[1] || !names.some((n) => n !== rel && (n === dir + m[1] || (!whole && stem(n) === dir + m[1]))); // not a file that is really there
      });
      if (hit) uses.push([f, i + 1, hit[0]]);
    });
  }
  return uses;
}

/** The project's file that the command at column `at` of `line` names: `\input{ch/one}`, `\includegraphics[…]{img/a}`.
 * Anywhere in the command counts; among several names (`\bibliography{a,b}`) the one at `at`, else the first. */
export function fileAt(line: string, at: number, main: string, names: string[]): string | null {
  const dir = main.slice(0, main.lastIndexOf("/") + 1);
  const stem = (f: string) => f.replace(/\.[^./]+$/, "");
  const files = names.filter((n) => !n.endsWith("/"));
  for (const m of line.matchAll(/\\([a-zA-Z]+)\*?(?:[ \t]*\[[^\]]*\])*(?:[ \t]*\{[^{}]*\})+/g)) {
    if (at < m.index || at > m.index + m[0].length) continue;
    const graphics = /graphics|pdf|svg/i.test(m[1]);
    const found: [boolean, string][] = [];
    for (const g of m[0].matchAll(/[^{},]+(?=[^{}]*\})/g)) {
      const p = g[0].trim().replace(/^(\.{1,2}\/)+/, "");
      const from = m.index + g.index;
      if (!p) continue;
      // as TeX looks for it, then in a folder that \graphicspath or \subfile looks in
      const hits = [(n: string) => n === dir + p || stem(n) === dir + p, (n: string) => n.endsWith(`/${p}`) || stem(n).endsWith(`/${p}`)].map((is) => files.filter(is)).find((h) => h.length);
      if (hits) found.push([at >= from && at <= from + g[0].length, hits.find((n) => graphics !== /\.(tex|sty|cls|bib)$/.test(n)) ?? hits[0]]);
    }
    return (found.find(([here]) => here) ?? found[0])?.[1] ?? null;
  }
  return null;
}

/** The label or the source that the command at column `at` of `line` names: `\ref{fig:a}`, `\cite[p.~2]{key}`. Among
 * several names the one at `at`, else the first. */
export function nameAt(line: string, at: number): { kind: "label" | "source"; name: string } | null {
  // \hyperref has its label in brackets; \crefrange{a}{b} and \autocites{a}{b} have several groups
  for (const m of line.matchAll(/\\(hyperref)\[([^\][]*)\]|\\([a-zA-Z]{0,20}(?:refrange|cites))\*?(?:\[[^\]]*\]|\{[^{}]*\})+|\\([a-zA-Z]{0,20}(?:ref|cite)[a-zA-Z]{0,20})\*?(?:[ \t]*\[[^\]]*\])*[ \t]*\{[^{}]*\}/g)) {
    const cmd = m[1] ?? m[3] ?? m[4];
    if (/^(?:href|[cC]refname|crefalias|citetext|\w*format|\w*style)$/.test(cmd) || at < m.index || at > m.index + m[0].length) continue;
    const groups = m[1] ? [{ text: m[2], from: m.index + m[0].length - 1 - m[2].length }] : [...m[0].matchAll(/\{([^{}]*)\}/g)].map((g) => ({ text: g[1], from: m.index + g.index + 1 }));
    const names = groups.flatMap((g) => [...g.text.matchAll(/[^,]+/g)].map((n) => ({ name: n[0].trim(), from: g.from + n.index, len: n[0].length }))).filter((n) => n.name);
    const name = (names.find((n) => at >= n.from && at <= n.from + n.len) ?? names[0])?.name;
    return name ? { kind: /cite/i.test(cmd) ? "source" : "label", name } : null;
  }
  return null;
}

/** Where a label or a source is made: file, line, column and length. The files the document is made of go first: an old
 * copy of a chapter has the same labels. */
export function madeAt(what: { kind: "label" | "source"; name: string }, main: string, files: Map<string, string>): [string, number, number, number] | null {
  const esc = what.name.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
  const made = what.kind === "label" ? new RegExp(`\\\\label\\{\\s*(${esc})\\s*\\}|\\blabel\\s*=\\s*\\{?(${esc})(?=[},\\]\\s])`) : new RegExp(`^\\s*@\\w+\\s*\\{\\s*(${esc})\\s*,|\\\\bibitem(?:\\[[^\\]]*\\])?\\{(${esc})\\}`);
  const first = reached(main, files);
  for (const f of new Set([...first, ...files.keys()])) {
    const text = files.get(f)!;
    if (!text.includes(what.name)) continue;
    const lines = (f.endsWith(".bib") ? text : uncommented(text)).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].includes(what.name) && made.exec(lines[i]);
      if (m) return [f, i + 1, m.index + m[0].lastIndexOf(what.name), what.name.length];
    }
  }
  return null;
}

/** Every place that uses the file `rel`: those that load it and, for a file of drawings, those that draw them. */
export function usesOfFile(rel: string, main: string, files: Map<string, string>, names: string[]): [string, number, string][] {
  const uses = loadsOf(rel, main, files, names);
  const own = files.get(rel) ?? "";
  // of its commands those that draw: a preamble has a hundred others
  const lines = own.split("\n");
  const drawn = defined(own).filter((d, i, all) => !d.name.startsWith("\\") || /\{tikzpicture\}|\\includegraphics/.test(lines.slice(d.line - 1, Math.max(d.line, (all[i + 1]?.line ?? Infinity) - 1)).join("\n")));
  uses.push(...usesOf([...new Set(drawn.map((d) => d.name))], files));
  return [...new Map(uses.map((u): [string, typeof u] => [`${u[0]}:${u[1]}`, u]).reverse()).values()].reverse(); // a line once, by its first
}

/** Where in the project's files `word` stands between the words printed around it (`ctx`): the file and line whose
 * neighbours agree best, for a place SyncTeX names wrongly or not at all (LuaLaTeX's title pages). Null when too few
 * agree to tell. */
export function findPrinted(files: [string, string][], word: string, ctx: [string[], string[]]): [string, number] | null {
  const w = word.normalize("NFKC");
  if (!w) return null;
  const need = Math.min(3, nearScore(ctx[0], ctx[0], true) + nearScore(ctx[1], ctx[1], false));
  const re = new RegExp(`(?<![\\p{L}\\p{N}])${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`, "giu");
  let best: { file: string; text: string; at: number; score: number } | null = null;
  let ties = 0;
  const until = performance.now() + 500; // a common word in a file of one long line
  for (const [file, text] of files)
    for (const { index: at } of text.matchAll(re)) {
      if (performance.now() > until) return null; // the best is not known
      if (/(^|[^\\])%/.test(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))) continue; // in a comment
      const near = (t: string) => words(sourceText(dropNotes(t)));
      const score = nearScore(near(text.slice(Math.max(0, at - 300), at)), ctx[0], true) + nearScore(near(text.slice(at + w.length, at + w.length + 300)), ctx[1], false);
      if (score < need || (best && score < best.score)) continue;
      ties = best?.score === score ? ties + 1 : 0;
      if (!ties) best = { file, text, at, score };
    }
  return best && (need || !ties) ? [best.file, best.text.slice(0, best.at).split("\n").length] : null;
}

/** The engines that can build a document whose preamble (its files one after another, the main one first) is `texts`,
 * the best first; none when any will do. A `% !TEX program = lualatex` line decides, as in TeXShop and VS Code, else the
 * packages that stop pdfLaTeX. A preamble that asks which engine runs (`\ifluatex`) is made for more than one. */
export function neededEngines(texts: string[]): string[] {
  for (const t of texts) {
    const m = /^[ \t]*%[ \t]*![ \t]*TEX[ \t]+(?:TS-)?program[ \t]*=[ \t]*(\w+)/im.exec(t.split("\n", 20).join("\n"))?.[1].toLowerCase();
    if (m && ["pdflatex", "xelatex", "lualatex"].includes(m)) return [m];
  }
  const code = texts.map(preamble).join("\n");
  if (/\\if(?:pdf|xe|lua)(?:la)?tex|\\iftutex|\\if(?:x|defined)[ \t]*\\(?:XeTeX|directlua|luatex|pdftex)|\{(?:xe|lua|pdf)tex\}|sys_if_engine_/i.test(code)) return [];
  const used = new Set([...code.matchAll(LOADS)].filter((m) => /package/i.test(m[1])).flatMap((m) => m[2].split(",").map((x) => x.trim())));
  const has = (...names: string[]) => names.some((n) => used.has(n));
  if (has("luacode", "luatexja", "luatexja-fontspec")) return ["lualatex"];
  if (has("xeCJK", "xltxtra", "mathspec")) return ["xelatex"];
  return has("fontspec", "unicode-math", "polyglossia") ? ["lualatex", "xelatex"] : [];
}
// every part is bounded: a project's file must not hold up the window
const LOADS = /\\(input|include|documentclass|usepackage|RequirePackage)[ \t]{0,20}(?:\[[^\][]{0,2000}\])?[ \t]{0,20}\{([^{}]{0,500})\}/g;
/** What stands before the text, without the comments. */
const preamble = (t: string) => t.split(/^[ \t]*\\begin\{document\}/m, 1)[0].replace(/(^|[^\\])%.*$/gm, "$1");

/** The files a document reads before its text begins, as it names them: inputs, and a class or packages of its own. */
export const preambleFiles = (text: string) =>
  [...preamble(text).matchAll(LOADS)].flatMap(([, how, names]) => {
    const ext = how.endsWith("package") || how === "RequirePackage" ? ".sty" : how === "documentclass" ? ".cls" : ".tex";
    return names.split(",").map((n) => n.trim().replace(/^\.\//, "")).filter(Boolean).map((f) => (/\.\w+$/.test(f) ? f : f + ext));
  });

const NOTE = /\\(?:footnote|marginpar|thanks)\*?(?:\[[^\]]{0,500}\])?\{/y;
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

/** Where the whole \footnote{…} (and \marginpar, \thanks) groups of `t` are. */
function noteSpans(t: string) {
  const re = new RegExp(NOTE.source, "g");
  const out: [number, number][] = [];
  for (let m = re.exec(t); m; m = re.exec(t)) {
    let [i, depth] = [m.index + m[0].length, 1];
    for (; i < t.length && depth; i++) if (t[i] === "{" && t[i - 1] !== "\\") depth++; else if (t[i] === "}" && t[i - 1] !== "\\") depth--;
    if (depth) break; // not closed in this stretch: keep it, it may be the one the selection is in
    out.push([m.index, (re.lastIndex = i)]);
  }
  return out;
}

/** Drops those groups: they print elsewhere, not beside the words around them. */
export function dropNotes(t: string) {
  let out = "";
  let last = 0;
  for (const [from, to] of noteSpans(t)) (out += t.slice(last, from)), (last = to);
  return out + t.slice(last);
}

const COMMENT = /(^|[^\\])(%.*)$/gm;
// these print as something else; bounded like `LOADS`
const REFERS = /\\(?:[a-zA-Z]{0,20}cite|(?:eq|auto|page|name|[cCvV])?ref|label)\w*\*?(?:\[[^\]]{0,500}\]){0,3}\{[^}]{0,2000}\}/g;
/** What prints nothing where it stands: a macro's definition, a part that is switched off. */
const UNPRINTED = /\\(?:(?:new|renew|provide)command|[gex]?def|DeclareMathOperator)(?![a-zA-Z]).*$|\\iffalse(?![a-zA-Z])[^]{0,5000}?\\fi(?![a-zA-Z])/gm;

/** What a stretch of LaTeX prints, roughly: no comments, command names, braces or math dollars. */
export function sourceText(t: string) {
  return t.replace(COMMENT, "$1").replace(REFERS, " ").replace(/\\([%&$#_{}])|\\[a-zA-Z@]+\*?|[{}$~&]/g, (_, c) => c ?? " "); // \% prints %
}

type Word = { w: string; from: number; to: number };
const wordsAt = (t: string): Word[] => [...t.matchAll(/\p{N}+(?:\.\p{N}+)+|[\p{L}\p{N}]+/gu)].map((m) => ({ w: m[0].normalize("NFKC").toLowerCase(), from: m.index, to: m.index + m[0].length }));

/** The words `text` prints and where they are in it, in runs that print together: the running text first, then each
 * footnote. */
function printedRuns(text: string): Word[][] {
  const blank = (s: string) => " ".repeat(s.length); // what does not print keeps its length, and the places stay right
  const code = text.replace(COMMENT, (_, a: string, c: string) => a + blank(c)).replace(UNPRINTED, blank);
  const notes = noteSpans(code);
  const runs: Word[][] = [[], ...notes.map(() => [])];
  let n = 0;
  for (const w of wordsAt(code.replace(REFERS, blank).replace(/\\\\|\\[a-zA-Z@]+/g, blank))) {
    while (n < notes.length && notes[n][1] <= w.from) n++;
    runs[n < notes.length && notes[n][0] <= w.from ? n + 1 : 0].push(w);
  }
  return runs;
}

const NEAR_LINES = 30; // SyncTeX may name another line of the paragraph
/** The stretch of `text` that prints what is selected in the PDF: chars `from` to `to` of the printed text `printed`.
 * SyncTeX says that it begins about line `a` and ends about line `b`. Whole words are taken. A word at either end that
 * has no certain place in the source (a citation, a symbol, a page's head) is left out. Null when the ends are not
 * certain, or when what lies between them is mostly not what is selected. */
export function findPassage(text: string, a: number, b: number, printed: string, from: number, to: number): [number, number] | null {
  const runs = printedRuns(text);
  const known = new Set(runs.flatMap((r) => r.map((x) => x.w)));
  const all: Word[] = [];
  for (const x of wordsAt(printed)) {
    const p = all[all.length - 1];
    // the hyphen of a line break: "detec- tor" is "detector", if the source has that word
    if (p && /^[-\u00ad\u2010]\s+$/.test(printed.slice(p.to, x.from)) && known.has(p.w + x.w)) (p.w += x.w), (p.to = x.to);
    else all.push(x);
  }
  for (const x of all) if (!known.has(x.w)) x.w = bareWord(x.w);
  const picked = all.filter((x) => x.to > from && x.from < to);
  if (!picked.length) return null;
  const lo = all.indexOf(picked[0]);
  const hi = lo + picked.length - 1;

  const starts = [0, ...[...text.matchAll(/\n/g)].map((m) => m.index + 1)];
  const around = (line: number) => {
    const [first, last] = [starts[Math.max(0, line - 1 - NEAR_LINES)] ?? text.length, starts[line + NEAR_LINES] ?? text.length];
    return runs.flatMap((run, r) => run.flatMap((x, i) => (x.from >= first && x.from < last ? [{ ...x, r, i }] : [])));
  };
  const side = (ws: Word[], k: number): [string[], string[]] => [ws.slice(Math.max(0, k - 10), k).map((x) => x.w), ws.slice(k + 1, k + 11).map((x) => x.w)];
  const alike = (x: [string[], string[]], y: [string[], string[]]) => nearScore(x[0], y[0], true) + nearScore(x[1], y[1], false);
  const until = performance.now() + 500; // a file of one long line, as in `findPrinted`
  /** The one place where printed word `k` stands among the words printed around it. */
  const place = (k: number, among: ReturnType<typeof around>) => {
    if (performance.now() > until) return null;
    const ctx = side(all, k);
    let score = Math.min(4, Math.ceil(alike(ctx, ctx) / 2));
    let best: (typeof among)[number] | null = null;
    for (const c of among) {
      if (c.w !== all[k].w) continue;
      const s = alike(side(runs[c.r], c.i), ctx);
      if (s > score || (s === score && !best)) [best, score] = [c, s];
      else if (s === score) best = { ...c, r: -1 }; // two places alike
    }
    return best && best.r >= 0 ? best : null;
  };

  const half = (hi - lo) / 2; // with more than that left out, the rest is not the passage
  let first: ReturnType<typeof place> = null;
  let last: ReturnType<typeof place> = null;
  let k = lo;
  for (const near = around(a); !first && k <= lo + half; k++) first = place(k, near);
  if (!first) return null;
  // both ends in the running text, or both in one footnote
  const near = around(b).filter((x) => x.r === first.r && x.i >= first.i);
  let j = hi;
  for (; !last && j >= k - 1 && j >= hi - half; j--) last = place(j, near);
  if (!last) return null;
  // words were left out at an end: the source goes on there as the print does, or it is another sentence much like it
  const [before, after] = [runs[first.r][first.i - 1], runs[last.r][last.i + 1]];
  if (k - 1 > lo && before && !side(all, k - 1)[0].includes(before.w)) return null;
  if (j + 1 < hi && after && !side(all, j + 1)[1].includes(after.w)) return null;

  // most of what is selected is in the stretch, and most of the stretch is selected: a table of contents names every
  // chapter, and does not stand for their text
  const wordy = (ws: Word[]) => ws.map((x) => x.w).filter((w) => !/^\d+$/.test(w));
  const share = (ws: string[], of: string[]) => {
    const left = new Map<string, number>();
    for (const w of of) left.set(w, (left.get(w) ?? 0) + 1);
    const n = ws.filter((w) => (left.get(w) ?? 0) > 0 && left.set(w, left.get(w)! - 1)).length;
    return ws.length ? n / ws.length : 0;
  };
  const chosen = wordy(picked);
  const inside = runs.flatMap((r) => r.filter((x) => x.from >= first.from && x.to <= last.to));
  if (share(chosen, wordy(inside)) < 0.5 || share(wordy(runs[first.r].slice(first.i, last.i + 1)), chosen) < 0.5) return null;
  return [first.from, last.to];
}
