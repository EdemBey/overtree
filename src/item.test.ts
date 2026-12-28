import { test } from "node:test";
import assert from "node:assert/strict";
import { citeInsert, creatorsText, cslType, fromCsl, parseCreators, toDoi } from "./item.ts";

test("creators survive the form", () => {
  const list = [
    { creatorType: "author", lastName: "van der Berg", firstName: "Jan, Jr." },
    { creatorType: "author", name: "CERN" },
    { creatorType: "author", lastName: "Plato", firstName: "" },
    { creatorType: "editor", lastName: "Curie", firstName: "Marie" },
    { creatorType: "seriesEditor", name: "ACM (US) Board" },
  ];
  assert.deepEqual(parseCreators(creatorsText(list)), list);
  assert.deepEqual(parseCreators("\n  \n"), []);
  // one line edited: the others stay what they were, a comma or brackets in a name included
  const odd = [{ creatorType: "author", name: "University of Oslo, Dept. of Physics" }, { creatorType: "author", name: "ACM (US)" }];
  assert.deepEqual(parseCreators(`${creatorsText(odd)}\nLee, Ann`, odd), [...odd, { creatorType: "author", lastName: "Lee", firstName: "Ann" }]);
  assert.deepEqual(parseCreators("ACM (US)"), [odd[1]]);
});

test("finds the DOI in what is pasted", () => {
  assert.equal(toDoi("https://doi.org/10.1038/nature14539"), "10.1038/nature14539");
  assert.equal(toDoi("see 10.1016/S0140-6736(97)11096-0."), "10.1016/S0140-6736(97)11096-0");
  assert.equal(toDoi("https://arxiv.org/pdf/1706.03762v5.pdf"), "10.48550/arXiv.1706.03762");
  assert.equal(toDoi("1706.03762"), "10.48550/arXiv.1706.03762");
  assert.equal(toDoi("https://arxiv.org/abs/hep-th/9901001"), "10.48550/arXiv.hep-th/9901001");
  assert.equal(toDoi("https://onlinelibrary.wiley.com/doi/10.1002/abc.123/full#citeas"), "10.1002/abc.123");
  assert.equal(toDoi("(10.1002/abc.123)"), "10.1002/abc.123");
  assert.equal(toDoi("deep learning 2015"), "");
});

test("fills only the fields the type has", () => {
  const csl = {
    type: "proceedings-article",
    title: "R &amp; D",
    "container-title": "CVPR",
    publisher: "IEEE",
    page: "770-778",
    issued: { "date-parts": [[2016, 6]] },
    author: [{ family: "He", given: "Kaiming" }, { name: "Team" }],
    abstract: "<jats:p>Deep</jats:p>",
  };
  assert.equal(cslType(csl), "conferencePaper");
  assert.deepEqual(fromCsl(csl, { itemType: "conferencePaper", title: "", proceedingsTitle: "", date: "", pages: "", abstractNote: "" }), {
    itemType: "conferencePaper",
    title: "R & D",
    proceedingsTitle: "CVPR",
    date: "2016-06",
    pages: "770-778",
    abstractNote: "Deep",
    creators: [
      { creatorType: "author", lastName: "He", firstName: "Kaiming" },
      { creatorType: "author", name: "Team" },
    ],
  });
});

test("a key goes into the \\cite under the cursor, or into a new one", () => {
  const put = (s: string) => {
    const col = s.indexOf("|");
    const line = s.replace("|", "");
    const { at, insert } = citeInsert(line, col, "k");
    return line.slice(0, at) + insert + line.slice(at);
  };
  assert.equal(put("as shown| here"), "as shown\\cite{k} here");
  assert.equal(put("\\citep[p. 3]{|}"), "\\citep[p. 3]{k}");
  assert.equal(put("\\cite{a|b, c}"), "\\cite{ab, k, c}");
  assert.equal(put("\\cite{a, |}"), "\\cite{a, k}");
  assert.equal(put("\\cite{a}|"), "\\cite{a}\\cite{k}");
  assert.equal(put("\\cite{a,\n  b|\n}"), "\\cite{a,\n  b, k\n}");
});
