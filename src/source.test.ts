import { test } from "node:test";
import assert from "node:assert/strict";
import { bareWord, chooseSource, dropNotes, findPrinted, holdsContext, neededEngines, pickInLine, pickWord, preambleFiles, printedParts, rankSources, reached, sourceText } from "./source.ts";

// ---- printedParts: the stretches of a selection that print together ----

test("printedParts: a footnote inside a selection is a part of its own", () => {
  assert.deepEqual(printedParts("", "The walker was a child by default, because the blueprint\\footnote{CARLA's template for a simulated person.} the rest"), [
    "The walker was a child by default, because the blueprint the rest",
    "CARLA's template for a simulated person.",
  ]);
});

test("printedParts: a selection across several footnotes, with braces and escapes in them", () => {
  const parts = printedParts("", "A\\footnote{one \\textbf{bold} and \\} brace}B\\footnote[2]{two}C\\thanks{three}");
  assert.deepEqual(parts, ["ABC", "one \\textbf{bold} and \\} brace", "two", "three"]);
});

test("printedParts: a selection that starts inside a footnote", () => {
  const before = "Against CARLA's depth buffer\\footnote{The simulator's own record of ";
  const sel = "the distance from the camera.}, which serves only as a reference";
  assert.deepEqual(printedParts(before, sel), [", which serves only as a reference", "the distance from the camera."]);
  // and one that ends inside it: what is cut off is a part too
  assert.deepEqual(printedParts("", "buffer\\footnote{The simulator's own"), ["buffer", "The simulator's own"]);
});

test("printedParts: a commented-out \\footnote{ opens no note, in the text or after a note", () => {
  assert.deepEqual(printedParts("", "Alpha % \\footnote{hidden\nbeta gamma"), ["Alpha beta gamma"]);
  // a comment's braces inside a note don't count either
  assert.deepEqual(printedParts("", "x\\footnote{note % }\n still the note}y"), ["xy", "note  still the note"]);
  // \% is a percent sign, not a comment
  assert.deepEqual(printedParts("", "50\\% of \\footnote{a}runs"), ["50\\% of runs", "a"]);
  // \\ then footnote is a line break and a word, not a note
  assert.deepEqual(printedParts("", "line\\\\footnote{ is a word}"), ["line\\\\footnote{ is a word}"]);
});

// ---- dropNotes, sourceText ----

test("dropNotes removes whole footnotes and keeps one that is not closed", () => {
  assert.equal(dropNotes("a\\footnote{x {y} \\} z}b\\marginpar{m}c"), "abc");
  assert.equal(dropNotes("a\\footnote{open"), "a\\footnote{open");
});

test("sourceText: what a stretch of LaTeX prints", () => {
  const t = "CARLA~\\cite{dosovitskiy, rebling}, version 0.9.15~\\citep[p.~3]{CARLASimulator} serves \\emph{well} % hidden\nat 50\\% $x$ (Table~\\ref{tab:a}).";
  assert.deepEqual(sourceText(t).split(/\s+/).filter(Boolean), ["CARLA", ",", "version", "0.9.15", "serves", "well", "at", "50%", "x", "(Table", ")."]);
});

// ---- pickWord, pickInLine: which of several equal words in a source line ----

test("pickWord: the printed words around a word pick the right 'their' of two", () => {
  const line = "Whether the runs count depends on which component is taken as their object, and the detector keeps their promise in the end.";
  const [first, second] = [line.indexOf("their"), line.lastIndexOf("their")];
  const before = ["and", "the", "detector", "keeps"]; // the printed words before the second one, nearest last
  const after = ["promise", "in", "the", "end"];
  // `at` alone says "the start of the line": the first one
  assert.equal(pickWord(line, "their", 0.1), first);
  // the context says the second, though `at` still points to the first
  assert.equal(pickWord(line, "their", 0.1, [before, after]), second);
  // and with the context of the first, the first
  assert.equal(pickWord(line, "their", 0.9, [["component", "is", "taken", "as"], ["object", "and", "the", "detector"]]), first);
});

test("pickWord: 'CARLA' in the footnote or in the paragraph, by what is printed around it", () => {
  const line = "The walker was a child, because the blueprint\\footnote{CARLA's template for a simulated person; it fixes size.} the engine of CARLA places walkers.";
  const [note, para] = [line.indexOf("CARLA"), line.lastIndexOf("CARLA")];
  // the footnote prints at the page foot: nothing before it, "s template for a simulated" after it
  assert.equal(pickWord(line, "CARLA", 0.9, [[], ["s", "template", "for", "a", "simulated"]]), note);
  assert.equal(pickWord(line, "CARLA", 0.1, [["the", "engine", "of"], ["places", "walkers"]]), para);
});

test("pickWord: whole words and the same case come before parts of words and other cases", () => {
  assert.equal(pickWord("scarlat CARLA carla", "carla", 0.5), "scarlat ".length + "CARLA ".length); // same case, whole
  assert.equal(pickWord("scarlat CARLA", "carla", 0.5), "scarlat ".length); // no whole word in the same case: the whole word in another case, not the "carla" inside "scarlat"
  assert.equal(pickWord("a b", "z", 0.5), -1);
});

test("pickInLine: a footnote mark stuck to a word ('simulator2', '2CARLA') is not in the source", () => {
  const line = "Success in a simulator can therefore reflect a calibration of the system, against CARLA's depth buffer.";
  assert.deepEqual(pickInLine(line, "simulator2", 0.5), ["simulator", line.indexOf("simulator")]);
  assert.deepEqual(pickInLine(line, "2CARLA", 0.5), ["CARLA", line.indexOf("CARLA")]);
  assert.equal(bareWord("simulator2"), "simulator");
  assert.equal(bareWord("2CARLA"), "CARLA");
  assert.equal(bareWord("YOLO26"), "YOLO"); // the caller looks for the word as it is first
});

test("pickInLine: a word that really ends in digits (YOLO26) is found as it is", () => {
  const line = "We train YOLO26 and compare it with YOLO.";
  assert.deepEqual(pickInLine(line, "YOLO26", 0.5), ["YOLO26", line.indexOf("YOLO26")]);
  // not in the line as written: the word without the digits
  assert.deepEqual(pickInLine("We train YOLO and compare.", "YOLO26", 0.5), ["YOLO", 9]);
  assert.equal(pickInLine("nothing here", "nope", 0.5)[1], -1);
  assert.equal(pickInLine("nothing here", "", 0.5)[1], -1);
});

// ---- sourceAt's choice ----

test("rankSources: the commonest line first, a tie to the one asked first; no line 0, no other file", () => {
  const A: [string, number] = ["a.tex", 10];
  const B: [string, number] = ["b.tex", 5];
  const got: ([string, number] | null)[] = [null, B, A, ["a.tex", 0], ["x.cls", 3], A, B, ["a.tex", 11]];
  // A and B were seen twice: B was asked first
  assert.deepEqual(rankSources(got, (f) => f.endsWith(".tex")), [B, A, ["a.tex", 11]]);
  assert.deepEqual(rankSources([null, ["a.tex", 0]], () => true), []);
});

test("chooseSource: of several lines, the one that holds the word wins, else the commonest", async () => {
  const A: [string, number] = ["a.tex", 10];
  const B: [string, number] = ["b.tex", 5];
  const text: Record<string, string> = { "a.tex:10": "\\section{Results}", "b.tex:5": "the detector 1 was trained" }; // SyncTeX answers the heading line for a footnote's words
  const lineOf = (h: [string, number]) => text[`${h[0]}:${h[1]}`];
  assert.deepEqual(await chooseSource([A, B], "detector", lineOf), B);
  assert.deepEqual(await chooseSource([A, B], "DETEC", lineOf), B); // the start of a word, any case
  assert.deepEqual(await chooseSource([A, B], "", lineOf), A);
  assert.deepEqual(await chooseSource([A, B], "absent", lineOf), A);
  assert.deepEqual(await chooseSource([A, B], "ector", lineOf), A); // not the start of a word
  let asked = 0;
  assert.deepEqual(await chooseSource([A], "detector", (h) => (asked++, lineOf(h))), A); // a single answer is not read
  assert.equal(asked, 0);
  assert.equal(await chooseSource([], "x", lineOf), null);
  assert.deepEqual(await chooseSource([A, B], "a.b(", () => "a.b( x"), A); // regex characters in a word mean nothing
});

test("findPrinted: the place whose neighbours are the printed ones", () => {
  const files: [string, string][] = [
    ["a.tex", "The validity of a model.\n% Simulation Validity, Perception Transfer\n"],
    ["title.tex", "\\centering\n{\\large \\textit{Simulation Validity,\nPerception Transfer, and Risk}}\\\\[2cm]"],
  ];
  const ctx: [string[], string[]] = [["real", "roads", "simulation"], ["perception", "transfer", "and"]];
  assert.deepEqual(findPrinted(files, "Validity", ctx), ["title.tex", 2]);
  assert.equal(findPrinted(files, "Validity", [["nothing", "like", "it"], ["here", "at", "all"]]), null);
  assert.equal(findPrinted([["a.tex", "one two\ntwo one"]], "one", [[], []]), null); // nothing around it, and it is there twice
  assert.deepEqual(findPrinted([["a.tex", "\n(Abstract)"]], "Abstract", [[], []]), ["a.tex", 2]);
});

test("findPrinted: a file that would take too long gives no answer, soon", () => {
  const t = performance.now();
  findPrinted([["a.tex", "the ".repeat(100000)]], "the", [["one", "two", "three"], []]);
  assert.ok(performance.now() - t < 1500);
});

test("holdsContext: a line whose macro printed the word is still its source", () => {
  const ctx: [string[], string[]] = [["the", "brakes", "of", "an"], ["must", "stop", "in", "time"]];
  assert.ok(holdsContext("The brakes of an \\gls{av} must stop in time.", ctx));
  assert.ok(!holdsContext("\\usepackage{tikz} the of", ctx));
  assert.ok(!holdsContext("", [[], []]));
});

test("reached: what the main file is made of, not an old copy beside it", () => {
  const files = new Map([["p/main.tex", "\\input{title}\n% \\input{old}\n\\include{ch/one}"], ["p/title.tex", ""], ["p/old.tex", ""], ["p/ch/one.tex", "\\input{./ch/two.tex}"], ["p/ch/two.tex", "\\input{main}"]]);
  assert.deepEqual(reached("p/main.tex", files), ["p/main.tex", "p/title.tex", "p/ch/one.tex", "p/ch/two.tex"]);
  assert.deepEqual(reached("no.tex", files), []);
});

test("neededEngines: the comment editors read, in the first lines only", () => {
  assert.deepEqual(neededEngines(["\\input{preamble}", "% !TEX program = lualatex\n\\usepackage{fontspec}"]), ["lualatex"]);
  assert.deepEqual(neededEngines(["\\documentclass{book}\r\n%!TeX TS-program=XeLaTeX\r\n"]), ["xelatex"]);
  assert.deepEqual(neededEngines(["% !TEX program = rm\n"]), []);
  assert.deepEqual(neededEngines(["% !TEX program = latex\n"]), []); // builds with pdfLaTeX too
  assert.deepEqual(neededEngines([`${"\n".repeat(30)}% !TEX program = lualatex`]), []);
});

test("neededEngines: packages pdfLaTeX cannot load, unless the preamble asks which engine runs", () => {
  assert.deepEqual(neededEngines(["\\usepackage{amsmath, fontspec}"]), ["lualatex", "xelatex"]);
  assert.deepEqual(neededEngines(["\\usepackage[AutoFakeBold]{xeCJK}"]), ["xelatex"]);
  assert.deepEqual(neededEngines(["\\RequirePackage{fontspec}\\usepackage{luacode}"]), ["lualatex"]);
  assert.deepEqual(neededEngines(["% \\usepackage{fontspec}\n\\usepackage{graphicx}"]), []);
  assert.deepEqual(neededEngines(["\\usepackage{iftex}\\ifPDFTeX\\usepackage[T1]{fontenc}\\else\\usepackage{fontspec}\\fi"]), []);
  for (const guard of ["\\ifdefined\\XeTeXversion", "\\ifx\\directlua\\undefined", "\\ifboolexpr{bool{xetex} or bool{luatex}}", "\\sys_if_engine_pdftex:TF", "\\ifxetexorluatex"]) assert.deepEqual(neededEngines([`${guard}\n\\usepackage{fontspec}`]), [], guard);
  assert.deepEqual(neededEngines(["\\begin{document}\n\\usepackage{fontspec}"]), []);
});

test("neededEngines, preambleFiles: a hostile file does not hold up the window", () => {
  const t = performance.now();
  for (const bad of ["\\usepackage{\n", "\\usepackage[\n", "\n", "\\input{ ", " ", "%", "\\input{" + " ".repeat(50)]) (neededEngines([bad.repeat(40000)]), preambleFiles(bad.repeat(40000)));
  assert.ok(performance.now() - t < 3000, `${performance.now() - t} ms`);
});

test("preambleFiles: what is read before the text begins", () => {
  assert.deepEqual(preambleFiles("\\documentclass[a4paper]{thesis}\n\\input{preamble}\n% \\input{old}\n\\usepackage{style, other}\n\\input{./sty/a.tex}\n\\begin{document}\n\\include{ch1}"), ["thesis.cls", "preamble.tex", "style.sty", "other.sty", "sty/a.tex"]);
});
