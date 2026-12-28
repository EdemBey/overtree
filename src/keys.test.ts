import assert from "node:assert/strict";
import { test } from "node:test";
import { keys } from "./keys.ts";

test("names the keys as the keyboard has them", () => {
  const text = "⌘↵ ⇧⌘↵ (⇧⌘F) ⌥⌘J ⌘-click ⌥-double-click ⌘/ ⇧↵ ⋯ →";
  assert.equal(keys(text, true), text);
  assert.equal(keys(text, false), "Ctrl+Enter Ctrl+Shift+Enter (Ctrl+Shift+F) Ctrl+Alt+J Ctrl+click Alt+double-click Ctrl+/ Shift+Enter ⋯ →");
});
