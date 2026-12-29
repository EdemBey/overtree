import { test } from "node:test";
import assert from "node:assert/strict";
import { repoName } from "./repoName.ts";

test("a folder's name becomes one GitHub takes", () => {
  assert.equal(repoName("My paper (v2)"), "My-paper-v2");
  assert.equal(repoName("Thèse_2.0"), "These_2.0");
  assert.equal(repoName("Моя статья"), "paper");
  assert.equal(repoName("..."), "paper");
});
