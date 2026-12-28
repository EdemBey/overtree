import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCsv } from "./csv.ts";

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
