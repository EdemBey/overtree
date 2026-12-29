import { test } from "node:test";
import assert from "node:assert/strict";
import { bareWord, chooseSource, definedAt, dropNotes, fileAt, findPassage, findPrinted, holdsContext, movedBy, neededEngines, pickInLine, pickWord, inputOf, madeAt, nameAt, preambleFiles, printedParts, rankSources, reached, sourceText, usesOf, usesOfFile } from "./source.ts";

test("movedBy: a folder takes what is in it along, and no file of a like name", () => {
  const renamed = movedBy("ch", "parts/one");
  assert.deepEqual(["ch", "ch/", "ch/a.tex", "ch.tex", "chx/a.tex", "a/ch"].map(renamed), ["parts/one", "parts/one/", "parts/one/a.tex", "ch.tex", "chx/a.tex", "a/ch"]);
  assert.deepEqual(["ch/a.tex", "ch/", "ch.tex"].map(movedBy("ch", "")), ["", "", "ch.tex"]);
});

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

test("definedAt, usesOf: a drawing is found where it is used, not where it is defined", () => {
  const scene = "% \\newcommand{\\old}{}\n\\providecommand{\\scene}[1]{%\n\\pic at (0,0) {van top};\n}\n\\newcommand\\two{x}";
  const pics = "\\tikzset{\n  pics/car top/.style={code={\n  \\fill;}},\n  pics/car top/.default=red,\n  van top/.pic={}}";
  assert.deepEqual([1, 3, 5].map((l) => definedAt(scene, l)), ["\\scene", "\\scene", "\\two"]);
  assert.deepEqual([1, 3, 5].map((l) => definedAt(pics, l)), ["car top", "car top", "van top"]);
  assert.equal(definedAt("Text", 1), null);
  const files = new Map([["scene.tex", scene], ["pics.tex", pics], ["ch.tex", "% \\scene{2}\n\\scenery \\input{scene}\n\\scene{1}\n\\pic[red] at (1,2) {car top=blue};"]]);
  assert.deepEqual(usesOf(["\\scene"], files), [["ch.tex", 3, "\\scene"]]);
  assert.deepEqual(usesOf(["car top"], files), [["ch.tex", 4, "car top"]]);
  assert.deepEqual(usesOf(["van top"], files), [["scene.tex", 3, "van top"]]);
});

test("usesOfFile: pictures, chapters, styles and drawings, in any command; not a word or another file", () => {
  const names = ["main.tex", "ch.tex", "a/title.tex", "title.tex", "img/car one.png", "img/plot.pdf", "img/plot.tex", "img/lost.png", "my.sty", "scene.tex", "refs.bib", "data/x.csv"];
  const files = new Map([
    ["main.tex", "\\usepackage{other, my}\n\\input{title}\n\\include{./ch}\n\\bibliography{refs}\n% \\includegraphics{img/lost.png}\nlost plot title"],
    ["ch.tex", "\\includegraphics[width=1cm]{car one}\n\\twopics{img/plot}{img/car one.png}\n\\includegraphics{plot.pdf}\n\\plot[x=a]{data/x.csv}\n\\input{scene}\n\\scene{1}"],
    ["scene.tex", "\\newcommand{\\scene}[1]{\\begin{tikzpicture}\\end{tikzpicture}}"],
  ]);
  const of = (f: string) => usesOfFile(f, "main.tex", files, names).map(([g, l]) => `${g}:${l}`).join(" ");
  assert.deepEqual(names.slice(1).map(of), ["main.tex:3", "", "main.tex:2", "ch.tex:1 ch.tex:2", "ch.tex:2 ch.tex:3", "ch.tex:2", "", "main.tex:1", "ch.tex:5 ch.tex:6", "main.tex:4", "ch.tex:4"]);
});

test("usesOfFile: what is easily missed, what is no use, and big files", () => {
  const names = ["main.tex", "ch/one.tex", "img/plot.png", "pics.tex", "macros.tex"];
  const files = new Map([
    ["main.tex", "\\includeonly{ch/one}\n\\include{ch/one}\n\\import{ch/}{one}\n\\includegraphics[\n  width=3cm]{plot}\n\\draw (0,0) pic {car};\n\\node pic[red] at (1,1) {car};\n$\\R$ \\sketch"],
    ["pics.tex", "\\tikzset{car/.pic={}}"],
    ["macros.tex", "\\newcommand{\\R}{\\mathbb{R}}\n\\newcommand{\\sketch}{\\includegraphics{img/plot}}\n\\newcommand{\\Q}{\\mathbb{Q}}"],
  ]);
  const of = (f: string) => usesOfFile(f, "main.tex", files, names).map(([g, l]) => `${g}:${l}`).join(" ");
  assert.deepEqual(names.slice(1).map(of), ["main.tex:2 main.tex:3", "main.tex:5 macros.tex:2", "main.tex:6 main.tex:7", "main.tex:8"]);
  assert.deepEqual(reached("main.tex", files), ["main.tex"]);
  assert.deepEqual(reached("main.tex", new Map(files).set("ch/one.tex", "")), ["main.tex", "ch/one.tex"]);
  const t = performance.now();
  const preamble = Array.from({ length: 150 }, (_, i) => `\\newcommand{\\m${"abcdefghij"[i % 10]}${"x".repeat(i / 10)}}{x}`).join("\n") + "\n\\includegraphics{a}";
  const big = new Map([["pre.tex", preamble], ...Array.from({ length: 200 }, (_, i): [string, string] => [`c${i}.tex`, "\\ma \\mb text 1 2 3\n".repeat(1500)])]);
  usesOfFile("pre.tex", "main.tex", big, [...big.keys()]);
  definedAt("1 2 3 4 ".repeat(20000), 1);
  assert.ok(performance.now() - t < 3000);
});

test("nameAt, madeAt: from a \\ref or a \\cite to where its name is made", () => {
  const line = "see Section~\\ref{sec:a}, \\cref{fig:b, tab:c} and \\citep[p.~2]{knuth84,lamport}, \\href{x}{y}";
  const at = (word: string) => nameAt(line, line.indexOf(word) + 1);
  assert.deepEqual(["ref{sec", "sec:a", "tab:c", "cref"].map((w) => at(w)?.name), ["sec:a", "sec:a", "tab:c", "fig:b"]);
  assert.deepEqual([at("lamport"), at("p.~2"), at("href"), at("see")], [{ kind: "source", name: "lamport" }, { kind: "source", name: "knuth84" }, null, null]);
  const more = "\\hyperref[fig:a]{the figure} \\crefrange{a}{b} \\autocites[p.~1]{x}[p.~2]{y} \\crefname{figure}{Fig} \\citestyle{nature} \\nameref{sec:n} \\ref{one}{two}";
  assert.deepEqual(["hyperref", "fig:a", "{b}", "{y}", "figure}{F", "nature", "sec:n", "two"].map((w) => nameAt(more, more.indexOf(w) + 1)?.name), ["fig:a", "fig:a", "b", "y", undefined, undefined, "sec:n", undefined]);
  const files = new Map([
    ["old.tex", "\\label{sec:a}"],
    ["main.tex", "\\begin{document}\n% \\label{sec:a}\n\\input{ch}"],
    ["ch.tex", "\\section{A} \\label{sec:a}\n\\plot[x=t, label=fig:b]{d.csv}\n\\label{sec:a2}"],
    ["refs.bib", "@article{knuth84a,\n}\n@Book{ knuth84,\n}"],
  ]);
  assert.deepEqual(madeAt({ kind: "label", name: "sec:a" }, "main.tex", files), ["ch.tex", 1, 19, 5]);
  assert.deepEqual(madeAt({ kind: "label", name: "fig:b" }, "main.tex", files), ["ch.tex", 2, 17, 5]);
  assert.deepEqual(madeAt({ kind: "source", name: "knuth84" }, "main.tex", files), ["refs.bib", 3, 7, 7]);
  assert.equal(madeAt({ kind: "label", name: "gone" }, "main.tex", files), null);
});

test("fileAt: the file a command names, from anywhere in it", () => {
  const names = ["main.tex", "img/", "img/a.png", "img/flow.pdf", "img/flow.tex", "ch/one.tex", "x/one.tex", "refs.bib", "more.bib"];
  const at = (line: string, word: string) => fileAt(line, line.indexOf(word), "main.tex", names);
  const pic = "  \\includegraphics[width=\\linewidth]{img/a}\\caption{img/a}";
  assert.deepEqual(["includegraphics", "linewidth", "img/a", "  "].map((w) => at(pic, w)), ["img/a.png", "img/a.png", "img/a.png", null]);
  assert.equal(at("\\includegraphics{img/flow}", "flow"), "img/flow.pdf");
  assert.equal(at("{\\input{./img/flow}}", "flow"), "img/flow.tex");
  assert.equal(at("\\input{ch/one}", "one"), "ch/one.tex");
  assert.equal(at("\\includegraphics{a.png}", "a.png"), "img/a.png");
  assert.equal(at("\\bibliography{refs, more}", "more"), "more.bib");
  assert.equal(at("\\bibliography{refs, more}", "biblio"), "refs.bib");
  assert.equal(at("\\textbf{word} \\input{gone}", "gone"), null);
});

test("inputOf: the file and line that uses a file, and the main file for what the preamble loads", () => {
  const files = new Map([
    ["p/main.tex", "\\input{pre}\n\\begin{document}\n\\input{ch}\n\\end{document}"],
    ["p/pre.tex", "\\input{pics}"],
    ["p/pics.tex", ""],
    ["p/ch.tex", "Text\n% \\input{old}\n\\input{./grid}\n\\input{ch}"],
    ["p/grid.tex", ""],
    ["p/old.tex", ""],
  ]);
  const of = (f: string) => inputOf(f, "p/main.tex", files);
  assert.deepEqual(["p/grid.tex", "p/ch.tex", "p/pics.tex", "p/old.tex", "p/main.tex"].map(of), [["p/ch.tex", 3], ["p/main.tex", 3], ["p/main.tex", 1], null, ["p/main.tex", 1]]);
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

// ---- findPassage: the stretch of source a selection in the PDF stands for ----

const CHAPTER = [
  "\\section{Introduction}\\label{sec:intro}",
  "",
  "Sparse arrays are attractive wherever hardware is expensive: a nested layout can resolve more sources than it has elements \\citep{pal2010nested}. The price is \\emph{sensitivity}: the co-array is only as good as the assumed positions.",
  "",
  "In practice positions are never exact. Arrays mounted on a vehicle flex, and towed arrays sway.\\footnote{Ibarra measured this on the harbour data set.}",
  "Calibration with a known source removes % not all of it",
  "most of the error, but it needs the source, the angle $\\theta$ and an array that stays put afterwards.",
].join("\n");
const PAGE = "1 Introduction Sparse arrays are attractive wherever hardware is expensive: a nested layout can resolve more sour- ces than it has elements (Pal and Vaidyanathan, 2010). The price is sensitivity: the co-array is only as good as the assumed positions. In practice positions are never exact. Arrays mounted on a vehicle flex, and towed arrays sway.1 Calibration with a known source removes most of the error, but it needs the source, the angle θ and an array that stays put afterwards. 1Ibarra measured this on the harbour data set. 3";
/** The source selected for the printed text from `a` to the end of `z`. */
const passage = (a: string, z: string, lines: [number, number], [src, page] = [CHAPTER, PAGE]) => {
  const from = page.indexOf(a);
  const hit = findPassage(src, ...lines, page, from, page.indexOf(z, from) + z.length);
  return hit && src.slice(...hit);
};

test("findPassage: from the first to the last word, over commands, comments and lines", () => {
  assert.equal(passage("price is", "good as", [3, 3]), "price is \\emph{sensitivity}: the co-array is only as good as");
  assert.equal(passage("known source", "of the error", [6, 7]), "known source removes % not all of it\nmost of the error");
  assert.equal(passage("never exact", "it needs", [5, 7])?.split("\n").length, 3); // the footnote between them is not in the way
  assert.equal(passage("vehicle", "vehicle", [5, 5]), "vehicle");
  assert.equal(passage("ounted on a veh", "ounted on a veh", [5, 5]), "mounted on a vehicle"); // whole words
  assert.equal(passage("known source", "of the error", [4, 5]), "known source removes % not all of it\nmost of the error"); // SyncTeX a little off
});

test("findPassage: a word broken at the line's end", () => {
  assert.equal(passage("layout", "sour-", [3, 3]), "layout can resolve more sources");
  assert.equal(passage("ces than", "elements", [3, 3]), "sources than it has elements");
});

test("findPassage: a citation or a symbol at an end is left out, inside it does not matter", () => {
  assert.equal(passage("more", "Vaidyanathan, 2010", [3, 3]), "more sources than it has elements");
  assert.match(passage("than it has", "The price", [3, 3])!, /^than it has elements .*The price$/);
  assert.equal(passage("θ", "stays put", [7, 7]), "and an array that stays put");
  assert.equal(passage("Pal", "2010", [3, 3]), null);
  assert.equal(passage("θ", "θ", [7, 7]), null);
});

test("findPassage: a footnote alone, and never from the text into a footnote", () => {
  assert.equal(passage("1Ibarra", "harbour", [5, 5]), "Ibarra measured this on the harbour");
  assert.equal(passage("towed arrays", "sway.1", [5, 5]), "towed arrays sway");
  // the running text up to its end, its footnote inside the stretch
  assert.match(passage("In practice", "harbour data set.", [5, 5])!, /^In practice .*stays put afterwards$/s);
  assert.equal(passage("stays put", "harbour data set.", [7, 5]), null);
});

test("findPassage: nothing when it is not sure", () => {
  const twice = "one two three four five six\n\none two three four five six";
  assert.equal(passage("three", "four", [1, 1], [twice, "one two three four five six"]), null);
  assert.equal(passage("Sparse", "layout", [3, 3], ["Something else altogether is here", PAGE]), null);
  assert.equal(findPassage(CHAPTER, 3, 3, "a - b", 2, 3), null); // no word
  assert.equal(findPassage("", 1, 1, "word", 0, 4), null);
  // the sentence is gone from the source, one much like it is not
  const lake = "The boats went out at noon. The first network was trained on the lake data for four days. The second network was trained on the lake data for five weeks. All went well.";
  const now = "The boats went out at noon. The second network was trained on the lake data for five weeks. All went well.";
  assert.equal(passage("first", "lake data", [1, 1], [now, lake]), null);
  assert.equal(passage("trained", "four days", [1, 1], [now, lake]), null);
  // a table of contents names the chapters; it is not their text
  const body = (t: string) => `\\section{${t}}\n${"Many words stand in the text of this chapter and say much more. ".repeat(5)}\n`;
  const src = body("The first method of the paper") + body("A long list of the results") + body("What we learned from it all");
  const toc = "Contents 1 The first method of the paper 2 A long list of the results 3 What we learned from it all";
  assert.equal(passage("The first", "it all", [1, 5], [src, toc]), null);
});

test("findPassage: a macro's definition and what is switched off are not the text", () => {
  const src = "\\newcommand{\\sys}{Trident}\n\\iffalse\nTrident was trained on the harbour data in May.\n\\fi\n\\sys{} was trained on the harbour data in \\autocite{key} May.";
  const page = "Results Trident was trained on the harbour data in (Lee, 2020) May.";
  assert.equal(passage("Trident", "Trident", [5, 5], [src, page]), null);
  assert.match(passage("was trained", "data in", [5, 5], [src, page])!, /^was trained .* in$/);
  assert.ok(findPassage(src, 5, 5, page, page.indexOf("was"), page.length)![0] > src.indexOf("\\fi"));
});

test("findPassage: a decimal number is one word", () => {
  const src = "ours & 0.91 & 0.87 \\\\\ntheirs & 0.45 & 0.91 \\\\";
  assert.equal(passage("0.91", "0.87", [1, 1], [src, "ours 0.91 0.87 theirs 0.45 0.91"]), "0.91 & 0.87");
});

test("findPassage: a long file and a long selection are quick", () => {
  const many = Array.from({ length: 60000 }, (_, i) => `word${i % 977} the of`).join(" ");
  const t = performance.now();
  findPassage(many, 1, 1, many, 0, many.length);
  for (const bad of ["\\footnote{", "\\footnote[", "\\cite{", "\\cite[", "\\iffalse ", "\\def "]) findPassage(bad.repeat(20000), 1, 1, "a b c", 0, 5);
  assert.ok(performance.now() - t < 10000, `${performance.now() - t} ms`); // 1 s here, 3.6 s on a busy Intel Mac of GitHub; it is there for work that grows with the square
});
