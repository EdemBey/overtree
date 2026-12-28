// The pure half of plugins/assistant/main.js: how each agent is started, and what its output says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Agent = "claude" | "codex" | "agy" | "opencode";
const code = readFileSync(new URL("../plugins/assistant/main.js", import.meta.url), "utf8");
const { invocation, readLine, promptFor, readModels, explain, earlier, LIST } = new Function(`${code}\nreturn { invocation, readLine, promptFor, readModels, explain, earlier, LIST };`)();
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
  assert.deepEqual(invocation("codex", false, "", "s1", "x", "high").args.slice(-5), ["-c", 'model_reasoning_effort="high"', "resume", "s1", "-"]);
  assert.ok(invocation("opencode", false, "a/b", "", "x", "high").args.includes("a/b#high") && invocation("claude", false, "", "", "x", "high").args.join(" ").includes("--effort high"));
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
    [{ kind: "session", id: "s" }, { kind: "tool", text: "Edit sec/a.tex" }, { kind: "text", text: "Done.", whole: true }],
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
    [{ kind: "session", id: "t" }, { kind: "tool", text: "Edit a.tex" }, { kind: "text", text: "Hi" }, { kind: "error", text: "limit" }],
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

// what `LIST` made each CLI print, shortened (Claude Code 2.1, Codex 0.180, Antigravity 1.6, OpenCode 2.5)
test("the models of each agent", () => {
  const claude = { type: "control_response", response: { subtype: "success", request_id: "m", response: { models: [{ value: "default", displayName: "Default (recommended)" }, { value: "opus", displayName: "Opus 5.5", supportedEffortLevels: ["low", "max"] }, { value: "claude-opus-5", displayName: "Opus 5", overflow: true }] } } };
  assert.deepEqual(readModels("claude", ["a warning", JSON.stringify(claude), ""]), [{ id: "opus", name: "Opus 5.5", group: "", efforts: ["low", "max"] }, { id: "claude-opus-5", name: "Opus 5", group: "Older", efforts: [] }]);
  const codex = { models: [{ slug: "b", display_name: "B", visibility: "list", priority: 2 }, { slug: "h", display_name: "H", visibility: "hide", priority: 0 }, { slug: "a", display_name: "A", visibility: "list", priority: 1, supported_reasoning_levels: [{ effort: "low" }, { effort: "ultra" }] }] };
  assert.deepEqual(readModels("codex", JSON.stringify(codex, null, 1).split("\n")).map((m: { id: string; efforts: string[] }) => [m.id, m.efforts]), [["a", ["low"]], ["b", []]]);
  assert.deepEqual(readModels("agy", ["gemini-4-neon-high\tGemini Neon (High)\r", ""]), [{ id: "gemini-4-neon-high", name: "Gemini Neon (High)", group: "" }]);
  assert.deepEqual(readModels("opencode", ["opencode-go/deepseek-v4-pro", "openrouter/z-ai/glm-5", "Some notice"]), [
    { id: "opencode-go/deepseek-v4-pro", name: "deepseek-v4-pro", group: "opencode-go" },
    { id: "openrouter/z-ai/glm-5", name: "z-ai/glm-5", group: "openrouter" },
  ]);
  for (const a of AGENTS) assert.deepEqual(readModels(a, ["", "null", "{}", "oops"]), []);
});
test("why an agent failed", () => {
  const cases: [string, string][] = [
    ["There's an issue with the selected model (nope). It may not exist or you may not have access to it.", "model"],
    ["Model unavailable: opencode-go/nope", "model"],
    ['invalid model selection (--model "x" --effort ""): model x is not recognized as a known model or custom model in settings', "model"],
    ["Not logged in · Please run /login", "auth"],
    ["Error: Not logged in. Run `codex login` or set CODEX_API_KEY.", "auth"],
    ["Authentication required. Please visit the URL to log in: https://x", "auth"],
    ["Subscription quota exceeded.", "limit"],
    ["You've hit your usage limit. Try again at 3:05 PM.", "limit"],
    ["RESOURCE_EXHAUSTED (code 429): no capacity. Resets in 4m42s.", "limit"],
    ["API Error: 529 Overloaded", "busy"],
    ["getaddrinfo ENOTFOUND api.example.com", "network"],
    ["prompt is too long: 210000 tokens > 200000 maximum", "long"],
    ["No conversation found with session ID: 1", "session"],
    ["Variant unavailable for opencode-go/deepseek-v4-pro: medium", "effort"],
    ["It failed without saying why", "other"],
  ];
  for (const [raw, kind] of cases) assert.equal(explain(raw).kind, kind, raw);
  assert.equal(explain("Quota. Resets in 1h2m3s", 0).until, 3723000);
  assert.equal(explain("Subscription quota exceeded.").until, 0);
  const limit = (status: string) => read("claude", { type: "rate_limit_event", rate_limit_info: { status, resetsAt: 100 } });
  assert.deepEqual([limit("rejected"), limit("allowed_warning")], [[{ kind: "limit", until: 100000 }], []]);
  assert.match(read("claude", { type: "system", subtype: "api_retry", attempt: 2, max_retries: 10 })[0].text, /2 of 10/);
});
test("an agent that takes over is told what was said", () => {
  assert.equal(earlier([]), "");
  const turns = [{ by: "", text: "a".repeat(30000) }, { by: "claude", text: "I made it shorter" }];
  assert.match(earlier(turns), /^\[Earlier[^\]]*\]\n… a+\n\nAnswer by Claude Code: I made it shorter\n\[End/);
  assert.ok(earlier(turns).length < 24500);
  assert.match(promptFor(false, "Now this", { file: null }, earlier(turns)), /shorter\n\[End[^\]]*\]\n\nNow this$/);
});
test("what an agent thinks", () => {
  const delta = (index: number, delta: object) => ({ type: "stream_event", event: { type: "content_block_delta", index, delta } });
  assert.deepEqual(read("claude", delta(0, { type: "thinking_delta", thinking: " so" }), delta(0, { type: "signature_delta", signature: "x" }), delta(1, { type: "text_delta", text: "Hi" }), { type: "assistant", message: { content: [{ type: "thinking", thinking: "" }] } }), [
    { kind: "think", text: " so", part: "think0" },
    { kind: "text", text: "Hi", part: "text1" },
  ]);
  assert.deepEqual(read("opencode", { type: "reasoning", sessionID: "s", part: { text: "Hm" } })[1], { kind: "think", text: "Hm" });
  assert.deepEqual(read("codex", { type: "item.completed", item: { type: "reasoning", text: "Hm" } }), [{ kind: "think", text: "Hm" }]);
});
test("OpenCode never goes through its background service, which would run the project's plugins", () => {
  assert.ok(LIST.opencode[0].includes("--standalone") && invocation("opencode", true, "", "", "x").args.includes("--standalone"));
});
