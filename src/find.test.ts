import { test } from "node:test";
import assert from "node:assert/strict";
import { indexPage, locate, nearScore, search, words } from "./find.ts";

const glyph = () => 0.5; // every letter is half the font size wide
const at = (x: number, y: number) => [x, y]; // y is the baseline, from the top
const font = () => "f";
/** A text item of 10 pt text whose baseline is at `y`; its width is that of its letters. */
const item = (str: string, x: number, y: number, eol = false) => ({ str, transform: [10, 0, 0, 10, x, y], width: str.length * 5, height: 10, fontName: "g", hasEOL: eol });
const page = (...items: ReturnType<typeof item>[]) => indexPage(items, font, at);

test("indexPage folds case, ligatures and spaces; a new line is a space", () => {
  const p = page(item("The ﬁrst  Line", 0, 20, true), item("next", 0, 32));
  assert.equal(p.s, "the first line next");
  assert.equal(p.it.length, p.s.length);
  assert.equal(p.items.length, 2);
});

test("indexPage skips marked-content markers", () => {
  const p = indexPage([{ transform: [1, 0, 0, 1, 0, 0], width: 0, height: 0, fontName: "g" }, item("a", 0, 10)], font, at);
  assert.equal(p.s, "a");
  assert.equal(p.items.length, 1);
});

test("search: plain matches, case-insensitive, a box per text item", () => {
  const p = page(item("Alpha beta", 0, 20), item("gamma", 80, 20));
  const r = search([p], "BETA gam", 10, glyph);
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].page, 1);
  assert.equal(r.hits[0].boxes.length, 2);
  // "beta" is chars 6-10 of the 10-letter item: 5 pt per letter
  assert.deepEqual(r.hits[0].boxes[0], { x: 30, y: 12, w: 20, h: 10 });
  assert.equal(r.hits[0].boxes[1].x, 80);
});

test("search: the empty query and a missing word find nothing", () => {
  const p = page(item("alpha", 0, 20));
  assert.deepEqual(search([p], "  ", 10, glyph), { hits: [], capped: false });
  assert.deepEqual(search([p], "omega", 10, glyph), { hits: [], capped: false });
});

test("search: a word hyphenated over two lines is found, boxes on both lines", () => {
  const p = page(item("the detec-", 0, 20, true), item("tor works", 0, 32));
  assert.equal(p.s, "the detec- tor works");
  const r = search([p], "detector", 10, glyph);
  assert.equal(r.hits.length, 1);
  assert.equal(r.hits[0].boxes.length, 2);
  assert.deepEqual(r.hits[0].boxes.map((b) => b.y), [12, 24]);
  // the box of the first line starts at "detec", not at "the"
  assert.equal(r.hits[0].boxes[0].x, 20);
});

test("search: the same word printed whole and hyphenated counts twice, on each page", () => {
  const a = page(item("detector and de-", 0, 20, true), item("tector", 0, 32));
  const b = page(item("a detector", 0, 20));
  const r = search([a, b], "detector", 10, glyph);
  assert.deepEqual(r.hits.map((h) => h.page), [1, 1, 2]);
  assert.equal(r.capped, false);
});

test("search: a query with a hyphen or a space in it is still literal", () => {
  const p = page(item("state-of-the-art and state of the art", 0, 20));
  assert.equal(search([p], "state-of-the-art", 10, glyph).hits.length, 1);
  assert.equal(search([p], "state of the art", 10, glyph).hits.length, 1);
  assert.equal(search([p], "(", 10, glyph).hits.length, 0); // regex characters mean nothing
  assert.equal(search([page(item("f(x) = a+b", 0, 20))], "f(x) = a+b", 10, glyph).hits.length, 1);
});

test("search: hits stop at the cap", () => {
  const p = page(item("aa aa aa aa", 0, 20));
  const r = search([p], "aa", 3, glyph);
  assert.equal(r.hits.length, 3);
  assert.equal(r.capped, true);
  assert.equal(search([p], "aa", 4, glyph).capped, false);
});

test("locate finds a hyphenated word and ignores spaces and breaks in it", () => {
  const p = page(item("the detec-", 0, 20, true), item("tor works", 0, 32));
  const h = locate([p], "detector", 1, 20, glyph);
  assert.equal(h?.page, 1);
  assert.equal(h?.boxes.length, 2);
  assert.equal(locate([p], "omega", 1, 20, glyph), null);
  assert.equal(locate([p], "", 1, 20, glyph), null);
});

test("locate: the nearest place wins, and printed neighbours beat nearness (a footnote)", () => {
  // the body sentence is at the top, the footnote that repeats the word at the bottom
  const p = page(item("we show the result of the experiment clearly", 0, 100, true), item("1 see result in appendix", 0, 700));
  const ctx: [string[], string[]] = [["we", "show", "the"], ["of", "the", "experiment", "clearly"]];
  // the source line was last printed near the bottom: without context the footnote is the nearest
  assert.ok(locate([p], "result", 1, 700, glyph)!.boxes[0].y > 600);
  // with the words around it in the source, the body wins although it is far
  assert.ok(locate([p], "result", 1, 700, glyph, ctx)!.boxes[0].y < 200);
  // and a word on another page loses to one on the page it was on
  const q = page(item("result", 0, 50));
  assert.equal(locate([q, p], "result", 2, 100, glyph)!.page, 2);
});

test("locate: a long selection with a citation in it is found by its first and last words", () => {
  const p = page(item("the quick brown fox (Smith, 2020) jumps over the lazy dog", 0, 20));
  const h = locate([p], "the quick brown fox \\cite{smith} jumps over the lazy dog", 1, 20, glyph);
  assert.equal(h?.page, 1);
});

test("words and nearScore", () => {
  assert.deepEqual(words("Das ﬁne Haus, 2 Mal"), ["das", "fine", "haus", "2", "mal"]);
  // numbers are left out; the k-th word of each has to agree within one place
  assert.equal(nearScore(["a", "b", "c"], ["a", "b", "c"], false), 3);
  assert.equal(nearScore(["x", "a", "b"], ["y", "a", "b"], true), 2); // read from the spot backwards: b, a, x against b, a, y
  assert.equal(nearScore(["a"], ["z", "y", "a"], false), 0); // two places off
  assert.equal(nearScore(["1", "a"], ["a"], false), 1);
  assert.equal(nearScore(["x", "y"], ["p", "q"], false), 0);
});
