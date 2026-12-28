import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { csp, frameDoc, inlined } from "./pluginFrame.ts";

const hex = async (t: string) => createHash("sha256").update(t).digest("hex");

test("the policy comes first, and lets a plugin run but not reach out", async () => {
  const doc = await frameDoc("let a = 'é';\r\n", null, { "--fg": "#000" }, hex);
  const CSP = /Policy" content="([^"]*)"/.exec(doc)![1];
  assert.ok(doc.indexOf("Content-Security-Policy") < doc.indexOf("<script>") && doc.indexOf("Content-Security-Policy") < doc.indexOf("<style"));
  const scripts = [...doc.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(CSP, csp(scripts.map((s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`).join(" ")));
  assert.ok(scripts.length === 2 && scripts.every((s) => s.startsWith('["RTCPeerConnection"') && !s.includes("\r")), "none runs with WebRTC there");
  assert.match(CSP, /^default-src 'none'; script-src 'sha256-[^;]*; style-src 'unsafe-inline'; img-src data: blob:/);
  assert.ok(!/connect-src|frame-src|unsafe-eval|https?:|\*/.test(CSP), CSP);
  assert.ok(doc.includes("--fg:#000"));
});

test("a plugin's text cannot end its own script or style early", async () => {
  const evil = 'var a = "</script><script>alert(1)</script>"; // <!-- </SCRIPT >';
  const doc = await frameDoc(evil, "a{} </style><script>x</script>", {}, hex);
  assert.equal(doc.match(/<\/script/gi)?.length, 2, "only the host's two scripts end");
  assert.equal(doc.match(/<\/style/gi)?.length, 3, "theme, base and the plugin's");
  assert.ok(!doc.includes("<!--"));
  assert.equal(inlined("a<\\/b"), "a<\\/b");
});

test("the script the host writes is valid JavaScript and is the only global it makes", async () => {
  const boot = /<script>([^\n]*\(function\(\)\{[\s\S]*?\}\)\(\);)<\/script>/.exec(await frameDoc("", null, {}, hex))![1];
  new Function(boot); // parses
  assert.ok(boot.includes('Object.defineProperty(window, "overtree"') && boot.includes("e.source !== parent"));
});
