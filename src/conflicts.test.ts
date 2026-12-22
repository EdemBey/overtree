import { test } from "node:test";
import assert from "node:assert/strict";
import { differing, findConflicts, replacement, type How } from "./conflicts.ts";

const para = (w: string) => `The turtle study began in 1972 and ${w} later guided conservation of the species.`;
const file = `\\section{A}\n<<<<<<< HEAD\n${para("findings")}\n=======\n${para("results")}\n>>>>>>> origin/main\nafter\n`;

/** The text with `c` settled as `how`. */
const settle = (text: string, i: number, how: How) => {
  const r = replacement(findConflicts(text)[i], how);
  return text.slice(0, r.from) + r.insert + text.slice(r.to);
};

test("finds the blocks, their sides and their marks", () => {
  const [c, ...more] = findConflicts(file);
  assert.equal(more.length, 0);
  assert.equal(c.mine.text, para("findings"));
  assert.equal(c.theirs.text, para("results"));
  assert.deepEqual(c.marks.map((m) => file.slice(m.from, m.to)), ["<<<<<<< HEAD", "=======", ">>>>>>> origin/main"]);
  assert.equal(file.slice(c.mine.from, c.mine.to), c.mine.text);
  assert.equal(file.slice(c.from, c.to), file.slice(file.indexOf("<<<<<<<"), file.indexOf("\nafter")));
});

test("keep mine, keep theirs, keep both leave no mark and nothing else changed", () => {
  const around = (mid: string) => `\\section{A}\n${mid}\nafter\n`;
  assert.equal(settle(file, 0, "mine"), around(para("findings")));
  assert.equal(settle(file, 0, "theirs"), around(para("results")));
  assert.equal(settle(file, 0, "both"), around(`${para("findings")}\n${para("results")}`));
});

test("two blocks settle one at a time, and an empty side takes its line with it", () => {
  const text = "a\n<<<<<<< HEAD\nx\n=======\n>>>>>>> origin/main\nb\n<<<<<<< HEAD\n=======\ny\n>>>>>>> origin/main";
  assert.equal(findConflicts(text).length, 2);
  assert.equal(settle(text, 0, "mine"), "a\nx\nb\n<<<<<<< HEAD\n=======\ny\n>>>>>>> origin/main");
  assert.equal(settle(text, 0, "theirs"), "a\nb\n<<<<<<< HEAD\n=======\ny\n>>>>>>> origin/main");
  assert.equal(settle(text, 1, "mine"), "a\n<<<<<<< HEAD\nx\n=======\n>>>>>>> origin/main\nb"); // at the end of the file: no blank line either
  assert.equal(settle(text, 1, "theirs"), text.replace(/<<<<<<< HEAD\n=======\ny\n>>>>>>> origin\/main$/, "y"));
});

test("a diff3 conflict has its original out of both sides; an unfinished block is no block", () => {
  const text = "<<<<<<< HEAD\nmine\n||||||| base\nold\n=======\ntheirs\n>>>>>>> origin/main\n";
  const [c] = findConflicts(text);
  assert.deepEqual([c.mine.text, c.theirs.text], ["mine", "theirs"]);
  assert.deepEqual(c.marks.map((m) => m.kind), ["start", "base", "sep", "end"]);
  assert.equal(settle(text, 0, "both"), "mine\ntheirs\n");
  assert.deepEqual(findConflicts("<<<<<<< HEAD\nmine\n=======\ntheirs\n"), []);
  assert.deepEqual(findConflicts("x\n=======\ny\n>>>>>>> a\n"), []);
  assert.deepEqual(findConflicts("Title\n=======\n"), []);
  assert.equal(findConflicts("<<<<<<< a\nlost\n<<<<<<< HEAD\nm\n=======\nt\n>>>>>>> b").length, 1); // the second start wins
});

test("only the words that differ are marked, on each side", () => {
  const [c] = findConflicts(file);
  const d = differing(c);
  assert.deepEqual(d.mine.map(([a, b]) => file.slice(a, b)), ["findings"]);
  assert.deepEqual(d.theirs.map(([a, b]) => file.slice(a, b)), ["results"]);
  const [added] = findConflicts("<<<<<<< HEAD\nOne two three\n=======\nOne two NEW three\n>>>>>>> o\n");
  assert.deepEqual(differing(added).mine, []); // an insertion has no word on the other side to mark
});

test("a side of one blank line is kept: it is a paragraph break", () => {
  const text = "a\n<<<<<<< HEAD\n\n=======\nB\n>>>>>>> o\nz\n";
  const [c] = findConflicts(text);
  const apply = (how: "mine" | "theirs" | "both") => {
    const r = replacement(c, how);
    return text.slice(0, r.from) + r.insert + text.slice(r.to);
  };
  assert.equal(apply("mine"), "a\n\nz\n");
  assert.equal(apply("both"), "a\n\nB\nz\n");
  assert.equal(apply("theirs"), "a\nB\nz\n");
});
