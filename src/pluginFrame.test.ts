import { test } from "node:test";
import assert from "node:assert/strict";
import { CSP, frameDoc, inlined } from "./pluginFrame.ts";

test("the policy comes first, and lets a plugin run but not reach out", () => {
  const doc = frameDoc("1;", null, { "--fg": "#000" });
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<script>") && doc.indexOf("Content-Security-Policy") < doc.indexOf("<style"));
  assert.match(CSP, /^default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:/);
  assert.ok(!/connect-src|frame-src|unsafe-eval|https?:|\*/.test(CSP), CSP);
  assert.ok(doc.includes("--fg:#000"));
});

test("a plugin's text cannot end its own script or style early", () => {
  const evil = 'var a = "</script><script>alert(1)</script>"; // <!-- </SCRIPT >';
  const doc = frameDoc(evil, "a{} </style><script>x</script>", {});
  assert.equal(doc.match(/<\/script/gi)?.length, 2, "only the host's two scripts end");
  assert.equal(doc.match(/<\/style/gi)?.length, 3, "theme, base and the plugin's");
  assert.ok(!doc.includes("<!--"));
  assert.equal(inlined("a<\\/b"), "a<\\/b");
});

test("the script the host writes is valid JavaScript and is the only global it makes", () => {
  const boot = /<script>(\(function\(\)\{[\s\S]*?\}\)\(\);)<\/script>/.exec(frameDoc("", null, {}))![1];
  new Function(boot); // parses
  assert.ok(boot.includes('Object.defineProperty(window, "overtree"') && boot.includes("e.source !== parent"));
});
