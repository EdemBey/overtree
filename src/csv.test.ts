import { test } from "node:test";
import assert from "node:assert/strict";
import { besideMain, columnName, dataCode, fileCode, isNumbers, parseCsv } from "./csv.ts";

test("parseCsv: quotes, line ends, an empty cell, and the separator found by itself", () => {
  assert.deepEqual(parseCsv('﻿a,b\r\n"x, ""y""",\r\n'), { rows: [["a", "b"], ['x, "y"', ""]], more: false });
  assert.deepEqual(parseCsv('"a, b";c\n1,5;2').rows, [["a, b", "c"], ["1,5", "2"]]);
  assert.deepEqual(parseCsv("a\tb\n1\t2").rows, [["a", "b"], ["1", "2"]]);
  assert.deepEqual(parseCsv('a,"two\nlines"').rows, [["a", "two\nlines"]]);
  assert.deepEqual(parseCsv(""), { rows: [], more: false });
});

test("parseCsv: stops at the limit and says so", () => {
  assert.deepEqual(parseCsv("1\n2\n3\n", 2), { rows: [["1"], ["2"]], more: true });
  assert.equal(parseCsv("1\n2\n", 2).more, false);
  assert.equal(parseCsv("1\n2\n3", 2).more, true);
});

test("dataCode: the command says what was chosen and no more", () => {
  const names = ["model", "acc", "loss %", "acc", "2,5"];
  assert.equal(dataCode("a.csv", names, { kind: "table" }), "\\begin{center}\n  \\datatable{a.csv}\n\\end{center}");
  assert.equal(dataCode("d/my run.csv", names, { kind: "bar", x: 0, y: [1, 2], group: 4, caption: "50% of {all}" }), "\\plot[type=bar, x=model, y={acc, loss \\%}, group=5, caption={50\\% of all}, label=fig:my-run]{d/my run.csv}");
  assert.equal(dataCode("a.csv", names, { kind: "hist", y: [3], caption: "c" }), "\\plot[type=hist, y=4, caption={c}, label=fig:a]{a.csv}", "the second acc goes by its number");
});

test("columnName: a name the package finds, or a number no column is called", () => {
  const names = ["model", "acc %", "1", "2", " model", "a,b", "a_b", "", "a  b"];
  assert.deepEqual(names.map((_, i) => columnName(names, i)), ["model", "acc \\%", "1", "2", "5", "6", "a_b", "8", "9"], "TeX makes one space of two");
  assert.equal(columnName(["a,b", "1", "01"], 0), "001");
  assert.ok(isNumbers([["v"], ["1,234"], ["12,500.5"]], 0));
});

test("fileCode: what a file dropped in the text becomes", () => {
  assert.equal(fileCode("figures/a b.PNG"), "\\includegraphics[width=\\linewidth]{figures/a b.PNG}");
  assert.equal(fileCode("../runs.csv"), "\\begin{center}\n  \\plot{../runs.csv}\n\\end{center}");
  assert.equal(fileCode("sections/intro.tex"), "\\input{sections/intro}");
  assert.deepEqual(["a.svg", "refs.bib", "png", "notes/"].map(fileCode), ["", "", "", ""]);
});

test("isNumbers, besideMain", () => {
  const rows = [["a", "b", "c", "d"], ["1", "x", "", "0,5"], ["-2.5e3", "2", "NA", "NA"]];
  assert.deepEqual([0, 1, 2, 3].map((c) => isNumbers(rows, c)), [true, false, false, true]);
  assert.deepEqual([besideMain("a.csv", "main.tex"), besideMain("p/d/a.csv", "p/main.tex"), besideMain("d/a.csv", "p/q/main.tex"), besideMain("p/a.csv", "p/q/m.tex")], ["a.csv", "d/a.csv", "../../d/a.csv", "../a.csv"]);
});
