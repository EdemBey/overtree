import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildIndex, checkManifest, safePath } from "../plugins/build-index.mjs";

const manifest = (o: object = {}) => JSON.stringify({ id: "demo", name: "Demo", version: "1.0.0", api: 1, description: "d", author: "a", main: "main.js", permissions: ["project:read"], ...o });
/** A registry folder with one plugin `demo` whose files are given. */
function registry(files: Record<string, string | Buffer>, plugin = manifest()) {
  const root = mkdtempSync(join(tmpdir(), "overtree-index-"));
  mkdirSync(join(root, "demo"));
  for (const [name, text] of Object.entries({ "plugin.json": plugin, "main.js": "1;\n", ...files })) {
    mkdirSync(join(root, "demo", ...name.split("/").slice(0, -1)), { recursive: true });
    writeFileSync(join(root, "demo", name), text);
  }
  return root;
}
const fails = (files: Record<string, string | Buffer>, plugin: string | undefined, pattern: RegExp) => {
  const root = registry(files, plugin);
  try {
    assert.throws(() => buildIndex(root), pattern);
  } finally {
    rmSync(root, { recursive: true });
  }
};

test("the folder's files go into the index with their size and checksum", () => {
  const root = registry({ "sub/a.css": "a{}\n" });
  try {
    const { plugins } = JSON.parse(buildIndex(root));
    assert.equal(plugins.length, 1);
    assert.deepEqual(plugins[0].files.map((f: { path: string }) => f.path), ["main.js", "plugin.json", "sub/a.css"]);
    assert.deepEqual(plugins[0].files[0], { path: "main.js", size: 3, sha256: createHash("sha256").update("1;\n").digest("hex") });
    assert.deepEqual(Object.keys(plugins[0]).slice(0, 3), ["id", "name", "version"]);
  } finally {
    rmSync(root, { recursive: true });
  }
});

test("what the app would refuse is refused here first", () => {
  fails({}, manifest({ id: "other" }), /folder is called/);
  fails({}, manifest({ version: "1.0" }), /version/);
  fails({}, manifest({ api: 3 }), /api must be 1 or 2/);
  fails({}, manifest({ place: "bar" }), /with api 2/);
  fails({}, manifest({ permissions: ["network"] }), /network/);
  fails({}, manifest({ permissions: ["run:/bin/sh"] }), /unknown permission/);
  fails({}, manifest({ permissions: ["run:a..b"] }), /bare program/);
  fails({}, manifest({ permisions: [] }), /unknown field/);
  fails({}, manifest({ env: ["PATH"] }), /env/);
  fails({}, manifest({ homepage: "http://x.example" }), /https/);
  fails({}, manifest({ main: "../main.js" }), /plain path/);
  fails({}, manifest({ style: "nope.css" }), /not in the folder/);
  fails({ ".hidden": "x" }, undefined, /not a plain file name/);
  fails({ "CON.js": "x" }, undefined, /not a plain file name/);
  fails({ "a b.js": "x" }, undefined, /not a plain file name/);
  if (process.platform === "linux") fails({ "Main.js": "x" }, undefined, /letter case/); // macOS and Windows cannot hold both files to begin with
  fails({ "main.js": "1;\r\n" }, undefined, /CR line ends/);
  fails(Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`f${i}.js`, "x"])), undefined, /40 at most/);
  fails({ "big.bin": Buffer.alloc((5 << 20) + 1) }, undefined, /more than 5 MB/);
});

test("path rules agree with the app's", () => {
  for (const ok of ["main.js", "a/b.css", "dist/main-1.0.js", "console.js", "com10.js"]) assert.equal(safePath(ok), true, ok);
  for (const bad of ["", "../x", "/etc", "a\\b", ".x", "a/.x", "C:/x", "a//b", "a.", "nul", "Aux.txt", "lpt1", "x:y", "ä.js"]) assert.equal(safePath(bad), false, bad);
  assert.throws(() => checkManifest("demo", "{"), /not JSON/);
});

test("the list in the repository is what its folders say", () => {
  const dir = new URL("../plugins/", import.meta.url);
  assert.equal(readFileSync(new URL("index.json", dir), "utf8"), buildIndex(dir.pathname.replace(/^\/([A-Za-z]:)/, "$1")));
});
