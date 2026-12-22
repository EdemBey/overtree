import { test } from "node:test";
import assert from "node:assert/strict";
import { barsOf, changesOf, commitMessage, diffWords, pageWords, sourceWords, textOf, versionName, wordMarks, wordsIn, type FileDiff, type Span, type Tok } from "./compare.ts";

/** Tokens of a line of source, split on blanks (enough for plain words). */
const toks = (text: string, line = 1): Tok[] => text.split(" ").map((t, i) => ({ t, sp: i > 0, line }));

test("diffWords: a changed word is one run, and the words in it are marked", () => {
  const [a, b] = [toks("the quick brown fox"), toks("the quick red fox")];
  const runs = diffWords(a, b);
  assert.deepEqual(runs, [{ a0: 2, a1: 3, b0: 2, b1: 3 }]);
  assert.deepEqual(a.map((t) => t.run), [undefined, undefined, 0, undefined]);
  assert.deepEqual(b.map((t) => t.run), [undefined, undefined, 0, undefined]);
});

test("diffWords: an added and a removed word are runs with an empty side", () => {
  assert.deepEqual(diffWords(toks("a b c"), toks("a c")), [{ a0: 1, a1: 2, b0: 1, b1: 1 }]);
  assert.deepEqual(diffWords(toks("a c"), toks("a b c")), [{ a0: 1, a1: 1, b0: 1, b1: 2 }]);
  assert.deepEqual(diffWords(toks("a b"), toks("a b")), []);
});

test("diffWords: a word that survives in a rewritten sentence does not split the rewrite", () => {
  const runs = diffWords(toks("we saw many old cats and big dogs here today"), toks("they met several young birds and tiny fish there now"));
  assert.equal(runs.length, 1);
});

test("wordsIn counts words, not commands or punctuation; textOf puts the blanks back", () => {
  const t = toks("\\emph { word } , 42");
  assert.equal(wordsIn(t), 2);
  assert.equal(wordsIn(t, 0, 2), 0);
  assert.equal(textOf(toks("a b c"), 1), "b c");
});

const diff = (lines: [string, number | null, number | null, string][]): FileDiff => ({ old_path: "main.tex", new_path: "main.tex", lines });

test("changesOf: a replaced line is one change under the section it is in", () => {
  const { changes, reflowed } = changesOf(
    [diff([[" ", 1, 1, "\\section{Intro}"], ["-", 2, null, "The quick brown fox."], ["+", null, 2, "The quick red fox."], [" ", 3, 3, "End."]])],
    [{ file: "main.tex", line: 1, path: ["Intro"] }],
  );
  assert.equal(reflowed, 0);
  assert.equal(changes.length, 1);
  const c = changes[0];
  assert.deepEqual([c.del, c.add, c.at, c.section], [[2], [2], [2, 2], ["Intro"]]);
  assert.equal(textOf(c.a), "The quick brown fox.");
  assert.equal(c.runs.length, 1);
});

test("changesOf: a paragraph that is only wrapped differently is reflowed, not a change", () => {
  const { changes, reflowed } = changesOf([diff([["-", 1, null, "one two"], ["-", 2, null, "three"], ["+", null, 1, "one"], ["+", null, 2, "two three"]])], []);
  assert.deepEqual([changes.length, reflowed], [0, 1]);
});

test("changesOf: changes come in reading order of the outline, not of the files", () => {
  const files: FileDiff[] = [
    { old_path: "b.tex", new_path: "b.tex", lines: [["-", 1, null, "old b"], ["+", null, 1, "new b"]] },
    { old_path: "a.tex", new_path: "a.tex", lines: [["-", 1, null, "old a"], ["+", null, 1, "new a"]] },
  ];
  const outline = [{ file: "b.tex", line: 1, path: ["B"] }, { file: "a.tex", line: 1, path: ["A"] }];
  assert.deepEqual(changesOf(files, outline).changes.map((c) => c.newFile), ["b.tex", "a.tex"]);
});

const edit = (path: string, line: number, was: string, now: string): FileDiff => ({ old_path: path, new_path: path, lines: [["-", line, null, was], ["+", null, line, now]] });

test("commitMessage: the sections edited, in reading order, then the files added; a line per file", () => {
  const files: FileDiff[] = [
    edit("sections/limits.tex", 3, "It fails in fog.", "It fails in dense fog and in rain."),
    edit("sections/range.tex", 8, "At 40 m an adult spans 27 pixels.", "At 40 m an adult spans about 27 pixels."),
    { old_path: null, new_path: "img/range_sketch.pdf", lines: [] },
  ];
  const outline = [
    { file: "sections/range.tex", line: 1, path: ["Results", "Detection range"] },
    { file: "sections/limits.tex", line: 1, path: ["Limits"] },
  ];
  assert.equal(
    commitMessage(files, outline),
    ["Detection range, Limits; add range_sketch.pdf", "", "sections/limits.tex: Limits (+4 −0 words)", "sections/range.tex: Detection range (+1 −0 words)", "img/range_sketch.pdf: new"].join("\n"),
  );
});

test("commitMessage: whole files are added, removed and renamed; text above the first heading goes by its file", () => {
  const files: FileDiff[] = [
    { old_path: null, new_path: "sections/method.tex", lines: [["+", null, 1, "We count pixels."]] },
    { old_path: "old.tex", new_path: null, lines: [["-", 1, null, "Gone."]] },
    { old_path: "a.tex", new_path: "b.tex", lines: [] },
  ];
  const [subject, , ...body] = commitMessage(files, []).split("\n");
  assert.equal(subject, "Add method.tex; remove old.tex; rename a.tex → b.tex");
  assert.deepEqual(body, ["sections/method.tex: new (+3 −0 words)", "old.tex: removed", "a.tex → b.tex: renamed"]);
  // moved to another folder under the same name: only the folders tell the two apart
  assert.equal(commitMessage([{ old_path: "fig/plot.pdf", new_path: "img/plot.pdf", lines: [] }], []).split("\n")[0], "Rename fig/plot.pdf → img/plot.pdf");
  assert.equal(commitMessage([edit("main.tex", 2, "A title", "A better title")], [{ file: "main.tex", line: 9, path: ["Intro"] }]).split("\n")[0], "main.tex");
});

test("commitMessage: spacing alone and pictures go by file name; long lists are cut; nothing changed is Update", () => {
  const rewrapped: FileDiff = { old_path: "intro.tex", new_path: "intro.tex", lines: [["-", 1, null, "one two"], ["-", 2, null, "three"], ["+", null, 1, "one"], ["+", null, 2, "two three"]] };
  assert.equal(commitMessage([rewrapped, { old_path: "fig.png", new_path: "fig.png", lines: [] }], []), "intro.tex, fig.png\n\nintro.tex: spacing only\nfig.png: changed");
  const many = [1, 2, 3, 4, 5].map((n) => edit(`s${n}.tex`, 1, "old words", "new words"));
  const outline = many.map((f, i) => ({ file: f.new_path!, line: 1, path: [i ? `Section ${i}` : "A heading that goes on for far longer than a subject line has room for"] }));
  const subject = commitMessage(many, outline).split("\n")[0];
  assert.equal(subject, "A heading that goes on for far…, Section 1, Section 2 +2 more");
  const pictures = Array.from({ length: 40 }, (_, i): FileDiff => ({ old_path: null, new_path: `img/a-rather-long-picture-name-${i}.png`, lines: [] }));
  const message = commitMessage(pictures, []).split("\n");
  assert.ok(message[0].length <= 72 && message[0].startsWith("Add a-rather-long-picture-name-0.png, ") && message[0].endsWith("…"), message[0]);
  assert.deepEqual([message.length, message[32]], [33, "… and 10 more files"]);
  assert.equal(commitMessage([], []), "Update");
});

test("sourceWords: names, comments and commands are not printed; a footnote comes after its paragraph", () => {
  const t: Tok[] = [];
  const add = (s: string, line = 1) => s.split(" ").forEach((x) => t.push({ t: x, sp: true, line }));
  add("See \\ref { fig:a } and text \\footnote { Small note } more words");
  add("% a comment", 2);
  const w = sourceWords(t).map((s) => s.norm);
  assert.deepEqual(w, ["see", "and", "text", "more", "words", "small", "note"]);
});

// ---- the printed side ----
const glyph = () => 0.5;
const at = (x: number, y: number) => [x, y];
const font = () => "f";
const item = (str: string, x: number, y: number) => ({ str, transform: [10, 0, 0, 10, x, y], width: str.length * 5, height: 10, fontName: "g" });

test("pageWords: a word hyphenated at a line end is one word with a rectangle per line", () => {
  const w = pageWords([item("a detec-", 0, 20), item("tor works", 0, 32)], font, at, glyph);
  assert.deepEqual(w.map((x) => x.norm), ["a", "detector", "works"]);
  assert.equal(w[1].rects.length, 2);
  assert.deepEqual(w[1].rects.map((r) => r.y), [12, 24]);
  // the words of one line are apart by a space, not run together
  assert.ok(w[1].rects[0].x > w[0].rects[0].x + w[0].rects[0].w - 0.01);
});

test("pageWords: two items on one line a gap apart are two words, touching ones are one", () => {
  assert.deepEqual(pageWords([item("ab", 0, 20), item("cd", 20, 20)], font, at, glyph).map((x) => x.norm), ["ab", "cd"]);
  assert.deepEqual(pageWords([item("ab", 0, 20), item("cd", 10, 20)], font, at, glyph).map((x) => x.norm), ["abcd"]);
});

const span = (o: Partial<Span>): Span => ({ file: 0, line: 1, page: 1, x: 0, y: 0, w: 200, h: 12, bx: 0, solid: false, near: false, ...o });

test("wordMarks: the printed words of a changed run get a tint, the others none", () => {
  const [a, b] = [toks("the quick brown fox"), toks("the quick red fox")];
  const runs = diffWords(a, b);
  const printed = pageWords([item("the quick red fox", 0, 20)], font, at, glyph);
  const { tints, gaps } = wordMarks(printed, [span({ y: 10 })], b, runs, 1);
  assert.equal(tints.length, 1);
  assert.equal(tints[0].run, 0);
  // "red" is chars 10-12 of the line: five pt a letter, so the mark starts at 50 and is three letters wide
  assert.ok(Math.abs(tints[0].box.x - 50) < 1 && Math.abs(tints[0].box.w - 15) < 1);
  assert.deepEqual(gaps, []);
});

test("wordMarks: where the other version has words and this one none, there is a gap", () => {
  const [a, b] = [toks("the quick brown fox"), toks("the fox")];
  const runs = diffWords(a, b);
  const printed = pageWords([item("the fox", 0, 20)], font, at, glyph);
  const { tints, gaps } = wordMarks(printed, [span({ y: 10 })], b, runs, 1);
  assert.equal(tints.length, 0);
  assert.equal(gaps.length, 1);
  assert.ok(Math.abs(gaps[0].x - 15) < 1); // right after "the"
});

test("barsOf: lines close together are one bar, a far one starts another, a column is its own bar", () => {
  const bars = barsOf([span({ y: 10, bx: 5 }), span({ y: 24, bx: 5 }), span({ y: 300, bx: 5 }), span({ y: 10, bx: 400 })]);
  assert.deepEqual(bars, [{ x: 5, y: 10, h: 26 }, { x: 5, y: 300, h: 12 }, { x: 400, y: 10, h: 12 }]);
  assert.deepEqual(barsOf([]), []);
});

test("versionName: with the date when it is known, without it otherwise", () => {
  assert.equal(`Restore ${versionName("Dec 3, 2026", "ab12cd3")}`, "Restore version of Dec 3, 2026 (ab12cd3)");
  assert.equal(versionName("", "Overleaf v5"), "version (Overleaf v5)");
});
