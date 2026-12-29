// The pure half of plugins/text-format/main.js: the change each button makes to the text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const code = readFileSync(new URL("../plugins/text-format/main.js", import.meta.url), "utf8");
const { DO, headingAt } = new Function(`${code}\nreturn { DO, headingAt };`)();

/** `[` and `]` mark the selection in `text`, `|` the cursor; so does the answer. A sentence comes back as it is. */
function run(kind: string, what: string, marked: string): string {
  const bare = marked.replace(/[«»|]/g, "");
  const from = marked.search(/[«|]/);
  const to = marked.includes("»") ? marked.indexOf("»") - 1 : from;
  const c = DO[kind]({ text: bare, from, to }, what);
  if (typeof c === "string") return `! ${c}`;
  const after = bare.slice(0, c.from) + c.insert + bare.slice(c.to);
  const [a, b] = c.select;
  assert.ok(a >= 0 && b >= a && b <= after.length);
  return a === b ? `${after.slice(0, a)}|${after.slice(a)}` : `${after.slice(0, a)}«${after.slice(a, b)}»${after.slice(b)}`;
}
const bold = (t: string) => run("mark", "textbf", t);

test("bold: on, off again, by the word at the cursor, and an empty one to type in", () => {
  assert.equal(bold("a «big» dog"), "a \\textbf{«big»} dog");
  assert.equal(bold("a \\textbf{«big»} dog"), "a «big» dog");
  assert.equal(bold("a «\\textbf{big}» dog"), "a «big» dog");
  assert.equal(bold("a \\textbf{\\textit{b|ig}} dog"), "a \\textit{b|ig} dog");
  assert.equal(bold("a b|ig dog"), "a \\textbf{«big»} dog");
  assert.equal(bold("a «big »dog"), "a \\textbf{«big»} dog");
  assert.equal(bold("a | dog"), "a \\textbf{|} dog");
  assert.equal(bold("10\\% «of \\{it\\}»"), "10\\% \\textbf{«of \\{it\\}»}");
});

test("bold: each paragraph and each item on its own, since a command ends with its paragraph", () => {
  assert.equal(bold("«one\n\ntwo»"), "«\\textbf{one}\n\n\\textbf{two}»");
  assert.equal(bold("«\\item one\n  \\item two»"), "«\\item \\textbf{one}\n  \\item \\textbf{two}»");
});

test("bold: never inside a command, a name, or across half a group", () => {
  assert.match(bold("\\sec|tion{A}"), /^! Put the cursor/);
  assert.match(bold("\\ref{fig|ure}"), /^! This is a name in \\ref/);
  assert.match(bold("see «\\emph{a» b}"), /^! The selection ends inside/);
  assert.match(bold("\\emph{a «b} c»"), /^! The selection ends inside/);
  assert.equal(bold("«see \\ref{a}»"), "\\textbf{«see \\ref{a}»}");
});

test("a comment never takes the closing brace with it", () => {
  assert.match(bold("«a % b»"), /^! There is a comment/);
  assert.match(bold("a % «b»"), /^! There is a comment/);
  assert.equal(bold("«10\\% a»"), "\\textbf{«10\\% a»}");
  assert.equal(run("heading", "section", "Intro| % todo"), "\\section{Intro|} % todo");
  assert.match(run("heading", "section", "% to|do"), /^! This line is a comment/);
  assert.equal(run("heading", "subsection", "\\section[Short]{Long|}"), "\\subsection[Short]{Long|}");
});

test("size: put on, changed and taken off", () => {
  assert.equal(run("size", "large", "a «big» dog"), "a {\\large «big»} dog");
  assert.equal(run("size", "tiny", "a {\\large «big»} dog"), "a {\\tiny «big»} dog");
  assert.equal(run("size", "normalsize", "a {\\large b|ig} dog"), "a «big» dog");
  assert.match(run("size", "normalsize", "a «big» dog"), /^! /);
  assert.match(run("size", "large", "a | dog"), /^! Select/);
  assert.equal(run("size", "large", "{\\largeskip «a»}"), "{\\largeskip {\\large «a»}}");
});

test("heading: a line becomes one, changes its level, and is text again; its label stays", () => {
  assert.equal(run("heading", "section", "x\nMy ti|tle\ny"), "x\n\\section{My title|}\ny");
  assert.equal(run("heading", "subsection", "\\section*{A \\emph{b}|}\\label{s}"), "\\subsection*{A \\emph{b}|}\\label{s}");
  assert.equal(run("heading", "", "\\section{A|}"), "A|");
  assert.equal(run("heading", "section", "a\n|\nb"), "a\n\\section{|}\nb");
  assert.match(run("heading", "section", "«a\nb»"), /^! A heading is one line/);
  assert.match(run("heading", "section", "\\begin{fig|ure}"), /^! /);
  assert.deepEqual(["\\paragraph{x} a", "plain", "\\sectionmark{x}"].map((text) => headingAt({ text, from: 3, to: 3 })?.level), ["paragraph", undefined, undefined]);
});

test("insert: lists of the lines, blocks, notes and formulas", () => {
  assert.equal(run("insert", "itemize", "«- one\n- two»"), "\\begin{itemize}\n  \\item one\n  \\item two|\n\\end{itemize}");
  assert.equal(run("insert", "enumerate", "a\n|\nb"), "a\n\\begin{enumerate}\n  \\item |\n\\end{enumerate}\nb");
  assert.equal(run("insert", "quote", "«a\n\nb\n»c"), "\\begin{quote}\n  a\n\n  b|\n\\end{quote}\nc");
  assert.equal(run("insert", "footnote", "a wo|rd here"), "a word\\footnote{|} here");
  assert.equal(run("insert", "footnote", "a «word» here"), "a word\\footnote{|} here");
  assert.equal(run("insert", "math", "is «x+1» here"), "is $x+1|$ here");
  assert.equal(run("insert", "math", "is | here"), "is $|$ here");
  assert.equal(run("insert", "equation", "te|xt\nmore"), "text\n\\begin{equation}\n  |\n\\end{equation}\nmore");
  assert.match(run("insert", "table", "|"), /^\\begin\{table\}[^]*\| & & \\\\[^]*\\end\{table\}$/);
});

test("a long file is no trouble", () => {
  const text = "word {\\em x} \\cite{a} ".repeat(100000);
  const t = performance.now();
  for (const kind of ["mark", "heading"]) DO[kind]({ text, from: 1100001, to: 1100001 }, kind === "mark" ? "textbf" : "section");
  assert.ok(performance.now() - t < 500);
});
