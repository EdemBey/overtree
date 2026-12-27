// The pure half of plugins/assistant/main.js: how each agent is started, and what its output says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Agent = "claude" | "codex" | "agy" | "opencode";
const code = readFileSync(new URL("../plugins/assistant/main.js", import.meta.url), "utf8");
const { invocation, readLine, promptFor } = new Function(`${code}\nreturn { invocation, readLine, promptFor };`)();
const manifest = JSON.parse(readFileSync(new URL("../plugins/assistant/plugin.json", import.meta.url), "utf8"));
const AGENTS: Agent[] = ["claude", "codex", "agy", "opencode"];

test("a message is never an argument", () => {
  for (const a of AGENTS) {
    const { args, stdin, env } = invocation(a, false, "m1", "s1", '--help "me"');
    assert.ok(!args.some((x: string) => x.includes("--help")), a);
    assert.ok(stdin.includes("--help") && args.includes("m1") && args.includes("s1"), a);
    assert.throws(() => invocation(a, false, "--yolo", "", "x"));
    assert.throws(() => invocation(a, false, "", "-x", "x"));
    assert.ok(manifest.permissions.includes(`run:${a}`) && Object.keys(env).every((k) => manifest.env.includes(k)), a);
  }
  assert.deepEqual(invocation("codex", false, "", "s1", "x").args.slice(-3), ["resume", "s1", "-"]);
});
test("a plan has nothing to write with", () => {
  const args = (a: Agent, plan: boolean) => invocation(a, plan, "", "", "x").args.join(" ");
  assert.ok(args("claude", true).includes("--tools=Read,Glob,Grep") && !args("claude", true).includes("Edit,"));
  assert.ok(args("codex", true).includes("--sandbox read-only") && args("agy", true).includes("write_file(*)"));
  const rules = (plan: boolean) => JSON.parse(invocation("opencode", plan, "", "", "x").env.OPENCODE_CONFIG_CONTENT).permission;
  assert.deepEqual([rules(true).edit, rules(true).write, rules(true)["*"], rules(false).edit["*"], rules(false).edit[".git/**"]], ["deny", "deny", "deny", "allow", "deny"]);
  for (const plan of [true, false]) assert.deepEqual([rules(plan).bash, rules(plan).webfetch, rules(plan).external_directory], ["deny", "deny", "deny"]);
});
test("the agent is told of the backlog, and to keep it only when it may write", () => {
  const p = { file: "a.tex", fromLine: 3, toLine: 5 };
  assert.match(promptFor(false, "Do it", p), /backlog\.md[\s\S]*Before you finish[\s\S]*Do it[\s\S]*line 3 to 5/);
  assert.doesNotMatch(promptFor(true, "Do it", { file: null }), /Before you finish|In the editor/);
});

const read = (a: Agent, ...lines: object[]) => lines.flatMap((l) => readLine(a, JSON.stringify(l), "/p"));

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
