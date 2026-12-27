import { test } from "node:test";
import assert from "node:assert/strict";
import { readLine, type AgentId } from "./agentEvents.ts";

const read = (a: AgentId, ...lines: object[]) => lines.flatMap((l) => readLine(a, JSON.stringify(l), "/p"));

// lines as the CLIs print them (Claude Code 2.1, OpenCode 2.5), cut to the fields that are read
test("claude", () => {
  assert.deepEqual(
    read(
      "claude",
      { type: "system", subtype: "init", session_id: "s" },
      { type: "assistant", message: { content: [{ type: "tool_use", name: "Edit", input: { file_path: "/p/sec/a.tex", old_string: "x" } }] } },
      { type: "user", message: { content: [{ type: "tool_result", content: "ok" }] } },
      { type: "assistant", message: { content: [{ type: "text", text: "Done." }] } },
      { type: "result", subtype: "success", is_error: false, result: "Done." },
    ),
    [{ kind: "session", id: "s" }, { kind: "tool", text: "Edit sec/a.tex" }, { kind: "text", text: "Done.", part: undefined }],
  );
  assert.deepEqual(read("claude", { type: "result", is_error: true, result: "no quota" }), [{ kind: "error", text: "no quota" }]);
});
test("opencode", () => {
  assert.deepEqual(read("opencode", { type: "tool_use", sessionID: "s", part: { tool: "read", state: { status: "error", input: { path: "/etc/hosts" } } } }), [
    { kind: "session", id: "s" },
    { kind: "tool", text: "read (refused) /etc/hosts" },
  ]);
  assert.deepEqual(read("opencode", { type: "error", sessionID: "s", error: { type: "provider.no-route", message: "Model unavailable" } })[1], { kind: "error", text: "Model unavailable" });
});
// these two from the CLIs' documentation
test("codex", () => {
  assert.deepEqual(
    read(
      "codex",
      { type: "thread.started", thread_id: "t" },
      { type: "item.started", item: { type: "command_execution", command: "ls" } },
      { type: "item.completed", item: { type: "file_change", changes: [{ path: "/p/a.tex", kind: "update" }] } },
      { type: "item.completed", item: { type: "agent_message", text: "Hi" } },
      { type: "turn.failed", error: { message: "limit" } },
    ),
    [{ kind: "session", id: "t" }, { kind: "tool", text: "Edit a.tex" }, { kind: "text", text: "Hi", part: undefined }, { kind: "error", text: "limit" }],
  );
});
test("antigravity: a message in pieces", () => {
  const step = (state: string, text_delta: string) => ({ event: "step_update", step_update: { step_index: 2, state, step_type: "agent_response", text_delta } });
  assert.deepEqual(read("agy", { event: "init", conversation_id: "c" }, step("ACTIVE", "app"), step("DONE", "le"), { event: "result", result: { status: "ERROR", error: "quota" } }), [
    { kind: "session", id: "c" },
    { kind: "text", text: "app", part: "2" },
    { kind: "text", text: "le", part: "2" },
    { kind: "error", text: "quota" },
  ]);
});
test("what is no event is passed over", () => {
  for (const a of ["claude", "codex", "agy", "opencode"] as const) for (const l of ["", "warning: x", "null", "3", "{}"]) assert.deepEqual(readLine(a, l, "/p"), []);
});
