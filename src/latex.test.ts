import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { closingEnvironment, commands, COMMON, ENVIRONMENTS, openEnvironment, ownNames, DATA, DATA_OPTIONS, dataPlace, READS_DATA } from "./latex.ts";

test("commands: a snippet with a field for each argument, LaTeX's own braces kept", () => {
  assert.equal(commands.get("\\frac"), "\\frac{${1}}{${2}}");
  assert.equal(commands.get("\\section*"), "\\section*{${1}}");
  assert.equal(commands.get("\\alpha"), "\\alpha");
  assert.ok(commands.has("\\leftarrow") && commands.has("\\leftrightarrow"));
  assert.equal(commands.get("\\begin"), "\\begin{${1}}");
  assert.equal(commands.get("\\left\\"), "\\left\\\\{${1}\\right\\\\}");
  assert.ok(commands.size > 250);
  assert.deepEqual(COMMON.filter((c) => !commands.has(c)), []);
  assert.equal(new Set(ENVIRONMENTS).size, ENVIRONMENTS.length);
});

test("ownNames: what the project defines and uses, not what is commented out", () => {
  const { used, envs } = ownNames("\\newcommand{\\RQ}[1]{#1} \\RQ{a}\n% \\old\n\\begin{mybox}\\end{mybox}\\newtheorem{claim}{Claim}");
  assert.ok(used.has("\\RQ") && !used.has("\\old"));
  assert.deepEqual([...envs], ["mybox", "claim"]);
});

test("openEnvironment, closingEnvironment: the ones around the cursor", () => {
  assert.equal(openEnvironment("\\begin{figure}\\begin{center}\\end{center}\n%\\begin{x}\n"), "figure");
  assert.equal(openEnvironment("\\begin{a}\\end{a}"), null);
  assert.equal(closingEnvironment("\\begin{a}\\end{a} text \\end{figure} \\end{document}"), "figure");
  assert.equal(closingEnvironment("text"), null);
});

test("dataPlace: options, their values, the file, a column", () => {
  const at = (s: string) => {
    const [before, after] = s.split("|");
    const p = dataPlace(before, after ?? "");
    return p && [p.command, p.at, p.option, p.typed, p.file];
  };
  assert.deepEqual(at("a \\plot[ty|]{d/x.csv}"), ["plot", "option", "", "ty", "d/x.csv"]);
  assert.deepEqual(at("\\plot[type=ba|]{x.csv}"), ["plot", "value", "type", "ba", "x.csv"]);
  assert.deepEqual(at("\\dataplot[type=bar, y={acc, f|}]{x.csv}"), ["plot", "value", "y", "f", "x.csv"]);
  assert.deepEqual(at("\\plot[y={a, b}, x=|"), ["plot", "value", "x", "", null]);
  assert.deepEqual(at("\\plot[y={a, b}, gr|"), ["plot", "option", "", "gr", null]);
  assert.deepEqual(at("\\datatable[sort=-ac|]{x.csv}"), ["datatable", "value", "sort", "ac", "x.csv"]);
  assert.deepEqual(at("\\plot{ke|"), ["plot", "file", "", "ke", null]);
  assert.deepEqual(at("\\plot[y={a, b}]{ke|"), ["plot", "file", "", "ke", null]);
  assert.deepEqual(at("\\datastat{x.csv}{ac|"), ["datastat", "column", "", "ac", "x.csv"]);
  assert.deepEqual(at("\\datastat[digits=2]{x.csv}{acc}{me|"), ["datastat", "stat", "", "me", "x.csv"]);
  assert.deepEqual(at("\\datastat{x.csv}{acc \\%}{me|"), ["datastat", "stat", "", "me", "x.csv"]);
  for (const none of ["\\plot{x.csv} a|", "\\plots[a|", "\\plot|", "\\cite{a|"]) assert.equal(at(none), null, none);
});
test("READS_DATA: a command with its file, nothing less", () => {
  for (const s of ["\\plot{a.csv}", "\\datatable[sort=x,\n y={a, b}]{d/a b.TSV}", "\\datastat{a.csv}{x}{mean}", "\\plot[caption={Loss [nats] of {A}}, y=a]{a.csv}"]) assert.ok(READS_DATA.test(s), s);
  for (const s of ["\\plot{a", "\\plots{a.csv}", "\\addplot table{a.csv}", "\\plot{(0,1)}"]) assert.ok(!READS_DATA.test(s), s);
});
test("every option of the package is offered, and no other", () => {
  const sty = readFileSync(new URL("./overtree-data.sty", import.meta.url), "utf8");
  const keys = (name: string) => [...sty.split(`\\keys_define:nn { otd / ${name} }`)[1].split("\n  }")[0].matchAll(/^ {4}(\w+)\s+\.(?:\w+_set:N|code:n)/gm)].map((m) => m[1]);
  assert.deepEqual([...DATA_OPTIONS.plot].sort(), [...keys("all"), ...keys("plot")].sort());
  assert.deepEqual([...DATA_OPTIONS.datatable].sort(), [...keys("all"), ...keys("table")].sort());
  for (const c of DATA) assert.ok(commands.has(c), c);
});
