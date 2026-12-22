import { test } from "node:test";
import assert from "node:assert/strict";
import { indexPage, locate, nearScore, safeColor, search, words } from "./find.ts";
import { sourceText } from "./source.ts";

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

test("locate: a footnote mark between words, and one stuck to a word, do not break the match", () => {
  // "detec- tor 1 was trained": the mark 1 sits where the source has nothing
  const a = page(item("the detec-", 0, 20, true), item("tor 1 was trained on fog", 0, 32));
  const h = locate([a], "detector was trained", 1, 20, glyph)!;
  assert.equal(h.boxes.length, 2);
  // "simulator2 was": the mark is glued to the word
  const b = page(item("in the simulator2 was run", 0, 20));
  assert.ok(locate([b], "the simulator was run", 1, 20, glyph));
  // but only one mark, not any digits
  assert.equal(locate([page(item("the simulator 1234 was", 0, 20))], "the simulator was", 1, 20, glyph), null);
});

test("locate: a \\citep inside a selection is found by its first and last words", () => {
  const p = page(item("We train the detector on rendered images (Dosovitskiy et al., 2017) and then evaluate every run on the test split.", 0, 20));
  const t = sourceText("We train the detector on rendered images~\\citep{dosovitskiy} and then evaluate every run on the test split.");
  const h = locate([p], t, 1, 20, glyph)!;
  assert.equal(h.page, 1);
  const [first, last] = [h.boxes[0], h.boxes[h.boxes.length - 1]];
  assert.ok(first.x < 1 && last.x + last.w > 100, "the box runs from the first word to the last");
});

test("locate: a table of equal numbers does not hang", () => {
  // the old gap let every one of these numbers be a footnote mark or not: 22 of them took about ten seconds
  const zeros = Array.from({ length: 100 }, (_, i) => item("0", (i % 20) * 20, 40 + Math.floor(i / 20) * 12));
  const p = page(item("Table 3", 0, 20), ...zeros);
  for (const n of [12, 22, 24, 32, 60]) {
    const sel = sourceText(Array.from({ length: n }, () => "0 &").join(" ") + " \\\\\n\\end{tabular}");
    const t0 = performance.now();
    assert.ok(locate([p], sel, 1, 40, glyph), `${n} zeros are found by their first and last words`);
    assert.ok(performance.now() - t0 < 500, `${n} zeros took ${performance.now() - t0} ms`);
  }
  // a mark is still allowed before a word that is not a number
  assert.ok(locate([page(item("0 0 7 results", 0, 20))], "0 0 results", 1, 20, glyph));
});

test("locate: `near` searches only the pages around the given one", () => {
  const [a, b] = [page(item("the same phrase here", 0, 20)), page(item("other words", 0, 20))];
  const book = [a, b, b, b, b, b, b, b, b, a];
  assert.equal(locate(book, "same phrase", 10, 20, glyph)!.page, 10);
  assert.equal(locate(book, "same phrase", 10, 20, glyph, [[], []], { near: 2 })!.page, 10);
  assert.equal(locate(book, "same phrase", 5, 20, glyph, [[], []], { near: 2 }), null);
  assert.equal(locate(book, "same phrase", 5, 20, glyph, [[], []], { near: 4 })!.page, 1);
});

test("locate: a cap on the matches and a time budget still give the nearest place", () => {
  const a = page(item("the same phrase here", 0, 20));
  const book = Array.from({ length: 30 }, () => a);
  assert.equal(locate(book, "same phrase", 20, 20, glyph, [[], []], { spots: 1 })!.page, 20); // nearest pages are read first
  assert.equal(locate(book, "same phrase", 20, 20, glyph, [[], []], { ms: -1 })!.page, 20); // out of time: the first place scored is kept
});

test("locate: with `minShared`, a place whose neighbours are not the old ones is not taken", () => {
  // the highlighted words were deleted from page 1; the same words stand on page 3, in other sentences
  const moved = page(item("in a different chapter the red fox sleeps all day long", 0, 20));
  const book = [page(item("nothing of it is left", 0, 20)), page(item("x", 0, 20)), moved];
  const old: [string[], string[]] = [["it", "was", "late", "when"], ["jumped", "over", "the", "fence"]];
  assert.equal(locate(book, "red fox", 1, 20, glyph, old)!.page, 3); // as before: the nearest other place
  assert.equal(locate(book, "red fox", 1, 20, glyph, old, { minShared: 3 }), null); // it stays
  // text that moved with its sentence is followed
  const same = page(item("it was late when the red fox jumped over the fence", 0, 300));
  assert.equal(locate([page(item("x", 0, 20)), same], "red fox", 1, 20, glyph, old, { minShared: 3 })!.page, 2);
  // no context stored (an older highlight): nothing is refused
  assert.equal(locate(book, "red fox", 1, 20, glyph, undefined, { minShared: 3 })!.page, 3);
});

test("safeColor lets hex colours through and nothing else", () => {
  assert.equal(safeColor("#ffd400"), "#ffd400");
  assert.equal(safeColor("#FA0"), "#FA0");
  for (const bad of ["url(http://evil.example/?k=1)", "red", "#ffd40", "#ffd4000", "#ffd400; background: url(x)", "#ggg", "", null, 5, undefined, { a: 1 }]) assert.equal(safeColor(bad), "#ffd400", String(bad));
});
