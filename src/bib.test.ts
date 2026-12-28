import { test } from "node:test";
import assert from "node:assert/strict";
import { mergeBib, parseBib } from "./bib.ts";

const item = (id: string, bibtex: string) => ({ id, bibtex: `\n${bibtex}\n` });
const known = (id: string, cite: string, bibtex: string) => ({ ...item(id, bibtex), cite });
const curie = "@article{curie_pure_2001,\n\ttitle = {On {Pure} Radium},\n\tdoi = {10.1/AB},\n\tyear = {2001},\n}";
const book = "@book{new_2020,\n\ttitle = {New},\n\tyear = {2020},\n}";
const cites = (r: { cites: { cite: string }[] }) => r.cites.map((c) => c.cite);

test("a paper that is there keeps its key and its text; a new one goes in by key, comments stay where they are", () => {
  const bib = "@string{x = {y}}\n@article{Curie01, title=\"On pure radium\", year=2001} % mine\n% theirs\n@book{other, title={Other}}\n";
  const items = [item("a", curie), item("b", book)];
  const r = mergeBib(bib, items, []);
  assert.equal(r.bib, bib.replace("% mine\n", `% mine\n\n${book}\n`));
  assert.deepEqual(cites(r), ["Curie01", "new_2020"]);
  assert.deepEqual([r.added, r.updated], [1, 0]);
  assert.equal(mergeBib(r.bib, items, r.cites).bib, r.bib); // again: nothing changes
});

test("new entries into an empty file, and behind the last one", () => {
  assert.equal(mergeBib("", [item("b", book), item("a", curie)], []).bib, `${curie}\n\n${book}\n`);
  assert.equal(mergeBib("@book{a, title={A}}", [item("b", book)], []).bib, `@book{a, title={A}}\n\n${book}\n`);
  assert.equal(mergeBib("@book{a, title={A}}\n", [item("b", book)], []).bib, `@book{a, title={A}}\n\n${book}\n`);
});

test("an edit in Zotero rewrites that entry only, under the key it has", () => {
  const bib = "@article{Curie01, title={On pure radium}, year={2001}}\n@book{other, title={Other}}\n";
  const edited = curie.replace("Radium", () => "$& $1 Polonium"); // $ in a title is no replacement pattern
  const r = mergeBib(bib, [item("a", edited)], [known("a", "Curie01", curie)]);
  assert.equal(r.bib, `${edited.replace("curie_pure_2001", "Curie01")}\n@book{other, title={Other}}\n`);
  assert.equal(r.updated, 1);
});

test("what a co-author wrote into the entry stays while Zotero says the same, under any key", () => {
  const bib = "@article{Curie01, title={On pure radium}, year={2001}, note={by hand}}\n";
  assert.equal(mergeBib(bib, [item("a", curie.replace("curie_pure_2001", "curie2001"))], [known("a", "Curie01", curie)]).bib, bib);
});

test("another paper under the key of one of mine is left alone", () => {
  const theirs = "@article{curie_pure_2001, title={Something else}, year={2001}}\n";
  const r = mergeBib(theirs, [item("a", curie.replace("Pure", "Purest"))], [known("a", "curie_pure_2001", curie)]);
  assert.ok(r.bib.startsWith(theirs.trimEnd()));
  assert.deepEqual(cites(r), ["curie_pure_2001-1"]);
});

test("two papers with one key both get in, a second copy of one paper does not", () => {
  const second = "@article{Curie_pure_2001,\n\ttitle = {Another},\n\tyear = {2001},\n}";
  const r = mergeBib("", [item("a", curie), item("b", second), item("c", curie), item("note", "\n")], []);
  assert.deepEqual(cites(r), ["curie_pure_2001", "Curie_pure_2001-1", "curie_pure_2001"]);
  assert.equal(parseBib(r.bib).length, 2);
});

test("an entry someone deleted comes back under its old key", () => {
  assert.match(mergeBib("", [item("a", curie)], [known("a", "Curie01", curie)]).bib, /^@article\{Curie01,/);
});

test("same title, but other DOI, year, author or address: another paper", () => {
  const add = (bib: string, mine: string) => mergeBib(bib, [item("a", mine)], []).added;
  assert.equal(add("@article{x, title={On pure radium}, doi={https://doi.org/10.1/zz}, year={2001}}\n@article{y, title={On pure radium}, year={1999}}\n", curie), 1);
  assert.equal(add("@misc{x, title={Documentation}, url={http://a}}\n", "@misc{y,\n\ttitle = {Documentation},\n\turl = {http://b},\n}"), 1);
  assert.equal(add("@article{x, title={Editorial}, year=2020, author={Ann Lee}}\n", "@article{y,\n\ttitle = {Editorial},\n\tauthor = {Berg, Jan},\n\tyear = {2020},\n}"), 1);
  assert.equal(add("@article{x, title={Editorial}, year=2020, author={Jan van der Berg}}\n", "@article{y,\n\ttitle = {Editorial},\n\tauthor = {van der Berg, Jan},\n\tyear = {2020},\n}"), 0);
});

test("a quoted title that starts with braces is read whole", () => {
  const mine = "@article{y,\n\ttitle = {{BERT}: Pre-training},\n\tauthor = {Devlin, Jacob},\n\tyear = {2019},\n}";
  const r = mergeBib('@article{bert, title = "{BERT}: Pre-training", author = "Devlin, Jacob", year = "2019"}\n', [item("a", mine)], []);
  assert.deepEqual([r.added, cites(r)], [0, ["bert"]]);
});

test("a paper without a title is known by its key", () => {
  const untitled = "@misc{noauthor_notitle_nodate,\n\turl = {http://x},\n}";
  assert.equal(mergeBib(`${untitled}\n`, [item("a", untitled)], []).added, 0);
});

test("reads fields of the entry, not of its abstract, and entries in parentheses", () => {
  const [a, b] = parseBib("@article{a, abstract={x, year = 1999}, year={2001}, doi={10.1/4{\\_}28}}\n@book(b, title={B (2)}, year=2002)");
  assert.deepEqual([a.year, a.doi, b.key, b.year], ["2001", "10.1/4_28", "b", "2002"]);
});

test("a file with an unclosed brace is refused, an item with one is left out", () => {
  assert.throws(() => mergeBib("\n@book{a, title={x}\n", [item("a", curie)], []), /line 2/);
  const r = mergeBib("", [item("bad", "@book{a,\n\turl = {x{y},\n}"), item("b", book)], []);
  assert.deepEqual([r.skipped, r.bib], [1, `${book}\n`]);
});
