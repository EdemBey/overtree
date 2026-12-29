import { test } from "node:test";
import assert from "node:assert/strict";
import { allow, capabilitiesOf, compareVersions, describe, hiddenPath, ordered, requires } from "./pluginRpc.ts";

test("versions are compared as numbers, a release is above its pre-release", () => {
  const order = ["0.9.0", "0.10.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-alpha.beta", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0", "1.0.1", "2.0.0"];
  for (let i = 0; i + 1 < order.length; i++) {
    assert.equal(compareVersions(order[i], order[i + 1]), -1, `${order[i]} < ${order[i + 1]}`);
    assert.equal(compareVersions(order[i + 1], order[i]), 1);
  }
  assert.equal(compareVersions("1.2.3", "1.2.3+build.7"), 0);
  assert.equal(compareVersions("1.2.3-rc.1+a", "1.2.3-rc.1+b"), 0);
});

test("a call asks for what it touches", () => {
  assert.deepEqual(requires("files.read", ["main.tex"]), ["project:read"]);
  assert.deepEqual(requires("files.list", []), ["project:read"]);
  assert.deepEqual(requires("files.write", ["a/b.tex", "x"]), ["project:write"]);
  assert.deepEqual(requires("run", ["latexmk", ["-pdf"], { env: { MY_KEY: "1" } }]), ["run:latexmk", "env:MY_KEY"]);
  assert.deepEqual(requires("run", ["latexmk"]), ["run:latexmk"]);
  assert.deepEqual(requires("run", ["claude", [], { edits: true }]), ["run:claude", "project:write"]);
  assert.deepEqual([requires("install", ["opencode"]), requires("compare", []), requires("programs", [])], [["run:opencode"], ["project:read"], []]);
  assert.deepEqual([requires("backlog", []), requires("run", ["claude", [], { backlog: true }])], [["project:read"], ["run:claude", "project:write"]]);
  assert.throws(() => requires("install", ["/bin/sh"]), TypeError);
  assert.deepEqual(requires("editor.open", ["main.tex", 3]), ["project:read"]);
  assert.deepEqual(requires("files.picture", ["img/a.png"]), ["project:read"]);
  assert.deepEqual([requires("editor.get", []), requires("editor.replace", [1, 2, "x", [1, 2]]), requires("editor.replace", [0, 0, "x"])], [["project:read"], ["project:write"], ["project:write"]]);
  for (const wrong of [[2, 1, "x"], [-1, 1, "x"], [0, 1.5, "x"], [0, 1, 2], [0, 1, "x", [1]], [0, 1, "x", "all"]]) assert.throws(() => requires("editor.replace", wrong), TypeError);
  for (const free of [["link", ["https://a.b/c"]], ["project", []], ["stop", []], ["status", ["hi"]], ["storage.get", ["k"]], ["storage.set", ["k", 1]]] as const) assert.deepEqual(requires(free[0], [...free[1]]), [], free[0]);
});

test("a call that was not allowed is refused, whatever it names", () => {
  const read = ["project:read"];
  allow(read, "files.read", ["main.tex"]);
  assert.throws(() => allow(read, "files.write", ["main.tex", "x"]), /not allowed/);
  assert.throws(() => allow([], "files.list", []), /not allowed/);
  assert.throws(() => allow(read, "run", ["latexmk"]), /not allowed/);
  assert.throws(() => allow(["run:latexmk"], "run", ["sh"]), /not allowed/);
  assert.throws(() => allow(["run:latexmk"], "run", ["latexmk", [], { env: { SECRET: "x" } }]), /setting SECRET/);
  allow(["run:latexmk", "env:SECRET"], "run", ["latexmk", [], { env: { SECRET: "x" } }]);
  assert.throws(() => allow(["project:write"], "editor.open", ["main.tex"]), /not allowed/, "reading is not writing");
});

test("a badly formed call is refused before anything else", () => {
  const all = ["project:read", "project:write", "run:latexmk"];
  for (const [m, a] of [
    ["files.read", ["../x"]], ["files.read", [".git/config"]], ["files.read", ["builds/main.pdf"]], ["files.write", [".overtree/n.json", "x"]], ["files.read", ["/etc/passwd"]],
    ["files.read", ["a\\b"]], ["files.read", [5]], ["files.write", ["a.tex", 5]], ["files.read", ["a//b"]], ["files.read", ["sub/../.git/x"]],
    ["run", ["/bin/sh"]], ["run", ["../latexmk"]], ["run", ["latexmk", "-pdf"]], ["run", ["latexmk", [1]]], ["run", ["latexmk", [], { env: { lower: "x" } }]], ["run", ["latexmk", [], { env: { A: 1 } }]],
    ["files.picture", ["../x.png"]], ["link", ["file:///etc/passwd"]], ["link", ["javascript:1"]], ["link", ["https://a.b/ c"]], ["link", [5]], ["editor.open", ["main.tex", 0]], ["editor.open", ["main.tex", 1.5]], ["storage.get", [5]], ["nothing", []], ["__proto__", []], ["status", ["x".repeat(301)]],
  ] as [string, unknown[]][]) assert.throws(() => allow(all, m, a), TypeError, `${m} ${JSON.stringify(a)}`);
});

test("paths the plugin may never name", () => {
  for (const p of [".git/config", "a/.git/x", ".overtree/x", ".cache/x", "builds/x.pdf", "../x", "/x", "", "a/./b", "x\\y"]) assert.equal(hiddenPath(p), true, p);
  for (const p of ["main.tex", "sections/a.tex", "buildsx/a.tex", "a/builds/x", ".gitignore"]) assert.equal(hiddenPath(p), false, p);
});

test("a manifest's wishes, in one sorted list, and in words", () => {
  assert.deepEqual(capabilitiesOf({ permissions: ["run:latexmk", "project:read"], env: ["KEY"] }), ["env:KEY", "project:read", "run:latexmk"]);
  assert.deepEqual(ordered(["env:KEY", "run:b", "run:a", "project:write", "project:read"]), ["project:read", "project:write", "run:a", "run:b", "env:KEY"]);
  assert.match(describe("run:latexmk"), /latexmk/);
  assert.match(describe("project:write"), /Change the files/);
  assert.match(describe("env:KEY"), /KEY/);
});
