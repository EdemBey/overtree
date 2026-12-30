import { test } from "node:test";
import assert from "node:assert/strict";
import { followed, putBeside, sorted, timesOf } from "./order.ts";
import { movedBy } from "./source.ts";

const level = ["b.tex", "sections/", "a.tex", "figures/"];
test("sorted: by name and by time folders go first, one's own order mixes them", () => {
  assert.deepEqual(sorted(level, "name", new Map(), []), ["figures/", "sections/", "a.tex", "b.tex"]);
  const times = timesOf(["a.tex", "b.tex", "figures/x.png", "sections/deep/y.tex", "figures/"], [1, 5, 2, 9, 0]);
  assert.equal(times.get("sections/"), 9);
  assert.deepEqual(sorted(level, "time", times, []), ["sections/", "figures/", "b.tex", "a.tex"]);
  assert.deepEqual(sorted(level, "mine", new Map(), ["b.tex", "gone.tex", "sections/"]), ["b.tex", "sections/", "figures/", "a.tex"]); // the new ones last
});

test("putBeside: before, after, and from another folder; other folders keep theirs", () => {
  const now = sorted(level, "mine", new Map(), []);
  assert.deepEqual(putBeside(["figures/x.png"], now, "b.tex", "figures/", false), ["figures/x.png", "b.tex", "figures/", "sections/", "a.tex"]);
  assert.deepEqual(putBeside([], now, "figures/", "a.tex", true), ["sections/", "a.tex", "figures/", "b.tex"]);
  assert.deepEqual(putBeside(["old.tex"], ["a.tex", "old.tex"], "old.tex", "a.tex", false), ["old.tex", "a.tex"]);
});

test("followed: a new name keeps the place, another folder does not, what is in a moved folder does", () => {
  const mine = ["b.tex", "a/", "a/y.tex", "a/x/", "c/"];
  assert.deepEqual(followed(mine, movedBy("b.tex", "z.tex")), ["z.tex", "a/", "a/y.tex", "a/x/", "c/"]);
  assert.deepEqual(followed(mine, movedBy("b.tex", "a/b.tex")), ["a/", "a/y.tex", "a/x/", "c/"]);
  assert.deepEqual(followed(mine, movedBy("a", "c/a")), ["b.tex", "c/a/y.tex", "c/a/x/", "c/"]);
  assert.deepEqual(followed(mine, movedBy("a", "")), ["b.tex", "c/"]);
});
