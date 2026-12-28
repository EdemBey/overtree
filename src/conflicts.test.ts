import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoResolve, differing, findConflicts, hasMarks, mergeWords, replacement, type How } from "./conflicts.ts";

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

// ---- the word-level merge ----

const BASE = "Natural history studies patterns of animal behaviour in the wild. Its methods rest on careful field notes, repeated over many seasons, and on direct observation.";
const swap = (text: string, from: string, to: string) => (text.includes(from) ? text.replace(from, to) : assert.fail(`no "${from}" in the paragraph`));

test("different sentences of one paragraph merge", () => {
  const mine = swap(BASE, "in the wild", "in the field");
  const theirs = swap(BASE, "careful field notes", "careful, dated field notes");
  assert.equal(mergeWords(BASE, mine, theirs), swap(mine, "careful field notes", "careful, dated field notes"));
});

test("different words of one sentence merge, in either order", () => {
  const mine = swap(BASE, "patterns", "regularities");
  const theirs = swap(BASE, "behaviour", "behavior");
  const both = swap(mine, "behaviour", "behavior");
  assert.equal(mergeWords(BASE, mine, theirs), both);
  assert.equal(mergeWords(BASE, theirs, mine), both);
});

test("the same word changed to the same text is taken once", () => {
  const mine = swap(swap(BASE, "wild", "field"), "careful", "meticulous");
  const theirs = swap(swap(BASE, "wild", "field"), "seasons", "years");
  assert.equal(mergeWords(BASE, mine, theirs), swap(mine, "seasons", "years"));
});

test("the same word changed differently is a conflict", () => {
  const b = "Natural history studies patterns of behaviour with direct observation.";
  assert.equal(mergeWords(b, b.replace("history", "HU1"), b.replace("history", "HU").replace("observation", "observation1")), null);
  assert.equal(mergeWords(BASE, swap(BASE, "wild", "field"), swap(BASE, "wild", "forest")), null);
});

test("an insert at the same point from both sides is a conflict, even the same text", () => {
  assert.equal(mergeWords(BASE, swap(BASE, "behaviour in", "behaviour, mostly, in"), swap(BASE, "behaviour in", "behaviour, often, in")), null);
  const same = swap(BASE, "wild.", "wild. New.");
  assert.equal(mergeWords(BASE, same, same.replace("seasons", "years")), same.replace("seasons", "years")); // identical insert: once
});

test("edits with no word between them are a conflict; one word between is enough", () => {
  assert.equal(mergeWords(BASE, swap(BASE, "animal", "wild"), swap(BASE, "behaviour", "habits")), null);
  assert.equal(mergeWords(BASE, swap(BASE, "of animal", "of wild"), swap(BASE, "in the wild.", "in the field.")), swap(swap(BASE, "of animal", "of wild"), "in the wild.", "in the field."));
  assert.equal(mergeWords(BASE, swap(BASE, "patterns", "regularities"), swap(BASE, " of animal", ", animal")), null); // a blank edited next to a word
});

test("a deleted sentence and an edit inside it is a conflict; an edit outside it merges", () => {
  const cut = swap(BASE, " Its methods rest on careful field notes, repeated over many seasons, and on direct observation.", "");
  assert.equal(mergeWords(BASE, cut, swap(BASE, "careful", "meticulous")), null);
  assert.equal(mergeWords(BASE, cut, swap(BASE, "wild", "field")), "Natural history studies patterns of animal behaviour in the field.");
});

test("footnotes and comments in the paragraph", () => {
  const b = "Turtles nest on the beach.\\footnote{Counted by \\citet{ng19} in 2019, see Table~\\ref{tab:n}.} % TODO: check the 2019 count\nThe nests are guarded by volunteers every night.";
  assert.equal(mergeWords(b, swap(b, "Counted by", "Surveyed by"), swap(b, "volunteers", "rangers")), swap(swap(b, "Counted by", "Surveyed by"), "volunteers", "rangers"));
  assert.equal(mergeWords(b, swap(b, "2019, see", "2020, see"), swap(b, "every night", "each night")), swap(swap(b, "2019, see", "2020, see"), "every night", "each night"));
  assert.equal(mergeWords(b, swap(b, "nest on", "lay eggs on"), swap(b, "% TODO: check the 2019 count", "% done")) !== null, true);
  // adding or removing a % can comment out what the other side wrote after it; so can a new line
  assert.equal(mergeWords(b, swap(b, "guarded by", "% guarded by"), swap(b, "every night", "each night")), null);
  assert.equal(mergeWords(b, swap(b, "% TODO: check the 2019 count\n", ""), swap(b, "volunteers", "rangers")), null);
  assert.equal(mergeWords(b, swap(b, "beach.", "beach.\n\\footnote{New.}"), swap(b, "volunteers", "rangers")), null);
  assert.equal(mergeWords(b, swap(b, "beach", "$beach$"), swap(b, "volunteers", "rangers")), null);
});

test("CRLF text merges and stays CRLF", () => {
  const crlf = (s: string) => s.replace(/\n/g, "\r\n");
  const lf = "First, the sea was calm.\nSecond, the wind rose slowly over the bay.\nThird, the boats came home.";
  const b = crlf(lf);
  assert.equal(mergeWords(b, swap(b, "calm", "flat"), swap(b, "bay", "harbour")), swap(swap(b, "calm", "flat"), "bay", "harbour"));
  const file = `intro\r\n<<<<<<< HEAD\r\n${swap(b, "calm", "flat")}\r\n||||||| base\r\n${b}\r\n=======\r\n${swap(b, "bay", "harbour")}\r\n>>>>>>> origin/main\r\nafter\r\n`;
  const r = autoResolve(file);
  assert.deepEqual([r.merged, r.clean], [1, true]);
  assert.equal(r.text, crlf(`intro\n${swap(swap(lf, "calm", "flat"), "bay", "harbour")}\nafter\n`));
});

test("a block whose base is empty, or missing a side, is a conflict", () => {
  assert.equal(mergeWords("", "A new first sentence.", "A different first sentence."), null);
  assert.equal(mergeWords("", "", ""), null);
  assert.equal(mergeWords("  ", "a b", "a c"), null);
  assert.equal(mergeWords(BASE, "", swap(BASE, "wild", "field")), null);
  const empty = "<<<<<<< HEAD\nMine.\n||||||| base\n=======\nTheirs.\n>>>>>>> o\n";
  assert.deepEqual(autoResolve(empty), { text: "<<<<<<< HEAD\nMine.\n=======\nTheirs.\n>>>>>>> o\n", merged: 0, clean: false });
});

const block = (mine: string, base: string, theirs: string) => `<<<<<<< HEAD\n${mine}\n||||||| aaaaaaa\n${base}\n=======\n${theirs}\n>>>>>>> origin/main\n`;

test("a file settles the blocks that merge and strips the base of the others", () => {
  const b2 = "Results follow in Section 3.";
  const text = `\\section{Intro}\n${block(swap(BASE, "wild", "field"), BASE, swap(BASE, "seasons", "years"))}\\section{More}\n${block("Mine one.", b2, "Theirs one.")}end\n`;
  const r = autoResolve(text);
  assert.equal(r.merged, 1);
  assert.equal(r.clean, false);
  assert.equal(r.text, `\\section{Intro}\n${swap(swap(BASE, "wild", "field"), "seasons", "years")}\n\\section{More}\n<<<<<<< HEAD\nMine one.\n=======\nTheirs one.\n>>>>>>> origin/main\nend\n`);
  assert.equal(findConflicts(r.text).length, 1); // the Keep buttons still work on what is left
  assert.equal(settle(r.text, 0, "theirs").includes("Theirs one.\nend"), true);
  assert.equal(autoResolve(r.text).text, r.text); // nothing more to do on a file that has no base
  assert.equal(autoResolve("no marks here\n").clean, true);
  assert.equal(hasMarks("a\n=======\nb"), true);
});

// the whole way, with real git: two clones of one bare remote edit different words of the same one-line paragraph
test("git merges two clones' edits of one paragraph into a conflict, and the word merge settles it", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "overtree-words-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.org", "-c", "commit.gpgsign=false", "-c", "core.autocrlf=false", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const [server, me, them] = ["server.git", "me", "them"].map((n) => join(dir, n));
  mkdirSync(server);
  git(server, "init", "-q", "--bare", "-b", "main");
  git(dir, "clone", "-q", server, "me");
  writeFileSync(join(me, "main.tex"), `\\section{Intro}\n${BASE}\n`);
  git(me, "add", "-A");
  git(me, "commit", "-q", "-m", "first");
  git(me, "push", "-q", "-u", "origin", "main");
  git(dir, "clone", "-q", server, "them");
  writeFileSync(join(them, "main.tex"), `\\section{Intro}\n${swap(BASE, "seasons", "years")}\n`);
  git(them, "commit", "-q", "-am", "theirs");
  git(them, "push", "-q");
  writeFileSync(join(me, "main.tex"), `\\section{Intro}\n${swap(BASE, "patterns", "regularities")}\n`);
  git(me, "commit", "-q", "-am", "mine");
  git(me, "fetch", "-q");
  assert.throws(() => git(me, "-c", "merge.conflictStyle=diff3", "merge", "--no-edit", "--ff", "origin/main"));
  const marked = readFileSync(join(me, "main.tex"), "utf8");
  assert.equal(findConflicts(marked)[0].base?.text, BASE); // diff3 hands over the original
  const r = autoResolve(marked);
  assert.deepEqual([r.merged, r.clean], [1, true]);
  writeFileSync(join(me, "main.tex"), r.text);
  git(me, "commit", "-q", "-a", "--no-edit");
  git(me, "push", "-q");
  assert.equal(git(server, "show", "main:main.tex"), `\\section{Intro}\n${swap(swap(BASE, "patterns", "regularities"), "seasons", "years")}\n`);
});
