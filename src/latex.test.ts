import { test } from "node:test";
import assert from "node:assert/strict";
import { closingEnvironment, commands, COMMON, ENVIRONMENTS, openEnvironment, ownNames } from "./latex.ts";

test("commands: a snippet with a field for each argument, LaTeX's own braces kept", () => {
  assert.equal(commands.get("\\frac"), "\\frac{${1}}{${2}}");
  assert.equal(commands.get("\\section*"), "\\section*{${1}}");
  assert.equal(commands.get("\\alpha"), "\\alpha");
  assert.ok(commands.has("\\leftarrow") && commands.has("\\leftrightarrow"));
  assert.equal(commands.get("\\begin"), "\\begin{${1}}");
  assert.equal(commands.get("\\left\\"), "\\left\\\\{${1}\\right\\\\}");
  assert.ok(commands.size > 250);
  assert.deepEqual(COMMON.filter((c) => !commands.has(c)), []);
  assert.equal(new Set(ENVIRONMENTS).size, ENVIRONMENTS.length);
});

test("ownNames: what the project defines and uses, not what is commented out", () => {
  const { used, envs } = ownNames("\\newcommand{\\RQ}[1]{#1} \\RQ{a}\n% \\old\n\\begin{mybox}\\end{mybox}\\newtheorem{claim}{Claim}");
  assert.ok(used.has("\\RQ") && !used.has("\\old"));
  assert.deepEqual([...envs], ["mybox", "claim"]);
});

test("openEnvironment, closingEnvironment: the ones around the cursor", () => {
  assert.equal(openEnvironment("\\begin{figure}\\begin{center}\\end{center}\n%\\begin{x}\n"), "figure");
  assert.equal(openEnvironment("\\begin{a}\\end{a}"), null);
  assert.equal(closingEnvironment("\\begin{a}\\end{a} text \\end{figure} \\end{document}"), "figure");
  assert.equal(closingEnvironment("text"), null);
});
