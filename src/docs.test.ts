import { test } from "node:test";
import assert from "node:assert/strict";
import { argumentIn, commandDoc, environmentDoc, helpAt, insideOf, openArgument, optionDoc, valueDoc } from "./docs.ts";
import { commands, DATA_OPTIONS, DATA_VALUES, definitions, ENVIRONMENTS, STATS } from "./latex.ts";

test("everything that is offered is explained", () => {
  assert.deepEqual([...commands.keys()].filter((c) => !commandDoc(c)?.text), []);
  assert.deepEqual(ENVIRONMENTS.filter((e) => !environmentDoc(e)?.text), []);
  assert.deepEqual(Object.values(DATA_OPTIONS).flat().filter((o) => !optionDoc(o)?.text), []);
  assert.deepEqual(DATA_VALUES.type.filter((v) => !valueDoc("type", v)), []);
  assert.deepEqual(STATS.filter((v) => !valueDoc("stat", v)), []);
});

test("openArgument: the command around the cursor, and its arguments so far", () => {
  const at = (s: string) => {
    const a = openArgument(s);
    return a && [a.command, a.kinds.join(""), a.from];
  };
  assert.deepEqual(at("a \\plot{"), ["\\plot", "{", 2]);
  assert.deepEqual(at("\\plot[y={a, "), ["\\plot", "[", 0]);
  assert.deepEqual(at("\\plot[y={a, b}, caption={x [n]}]{r"), ["\\plot", "[{", 0]);
  assert.deepEqual(at("\\multirow{2}{*}{"), ["\\multirow", "{{{", 0]);
  assert.deepEqual(at("\\begin{tabular}[t]{l|p{3cm}"), ["\\begin{tabular}", "{[{", 0]);
  assert.deepEqual(at("\\footnote{see \\cite{"), ["\\cite", "{", 14]);
  assert.deepEqual(at("\\footnote{in (0,1] \\cite{a} and "), ["\\footnote", "{", 0]);
  assert.deepEqual(at("a [0, \\{"), null);
  assert.deepEqual(at("\\\\[2pt"), null);
  assert.deepEqual(at("\\cite{a} b"), null);
});

test("insideOf: also from within another command", () => {
  assert.ok(insideOf("a \\plot[caption={\\textbf{b", 2));
  assert.ok(insideOf("a \\plot[caption={\\textbf{b} c", 2));
  assert.ok(!insideOf("a \\plot[x=a]{b.csv} \\cite{", 2));
});

test("argumentIn: optional arguments may be missing", () => {
  const part = (sig: string, kinds: ("{" | "[")[]) => {
    const r = argumentIn(sig, kinds);
    return r && sig.slice(...r);
  };
  const plot = commandDoc("\\plot")!.sig;
  assert.equal(part(plot, ["{"]), "{file.csv}");
  assert.equal(part(plot, ["["]), "[options]");
  assert.equal(part(commandDoc("\\begin{tabular}")!.sig, ["{", "{"]), "{columns}");
  assert.equal(part(plot, ["{", "{"]), null);
});

test("helpAt: where there is something to say", () => {
  const at = (s: string) => {
    const [before, after] = s.split("|");
    const h = helpAt(before, after ?? "");
    return h && [h.command, h.doc.sig.slice(...h.active), h.option?.sig];
  };
  assert.deepEqual(at("\\plot{|}"), ["\\plot", "{file.csv}", undefined]);
  assert.deepEqual(at("\\plot[type=ba|]{a.csv}"), ["\\plot", "[options]", "type"]);
  assert.deepEqual(at("\\plot[type=bar, \n  y={a, |}]{a.csv}"), ["\\plot", "[options]", "y"]);
  assert.deepEqual(at("\\dataplot[|"), ["\\dataplot", "[options]", undefined]);
  assert.deepEqual(at("\\plot[x=a, caption={\\cite{|"), ["\\cite", "{keys}", undefined]);
  assert.deepEqual(at("\\citep[p. 3|]{a}"), ["\\citep", "[after]", undefined]);
  assert.deepEqual(at("\\citep[see|][p. 3]{a}"), ["\\citep", "[before]", undefined]);
  assert.deepEqual(at("\\citep[p. 3]{a|"), ["\\citep", "{keys}", undefined]);
  assert.deepEqual(at("\\cmidrule(lr){2|"), ["\\cmidrule", "{columns}", undefined]);
  assert.deepEqual(at("\\vspace*{|"), ["\\vspace*", "{length}", undefined]);
  for (const none of ["\\textbf{a|", "\\frac{a|", "\\section{a|", "% \\plot{|", "\\mine{|", "\\plot{a.csv} |", "\\plot{a\n\nb|"]) assert.equal(at(none), null, none);
});

test("definitions: a command of the project's own is explained by its own line", () => {
  const d = definitions("\\newcommand{\\RQ}[1]{Question #1}\n  \\def\\plot#1{x}\n% \\newcommand{\\old}{}\n\\newtheorem{claim}{Claim}\n\\newcommand*\\x{y}\n\\def\\cite@x#1{}");
  assert.deepEqual([...d.keys()], ["\\RQ", "\\plot", "\\x", "\\begin{claim}"]);
  assert.equal(d.get("\\plot"), "\\def\\plot#1{x}");
});
