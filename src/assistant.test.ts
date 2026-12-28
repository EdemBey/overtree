// The pure half of plugins/assistant/main.js: how each agent is started, and what its output says.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

type Agent = "claude" | "codex" | "agy" | "opencode";
const code = readFileSync(new URL("../plugins/assistant/main.js", import.meta.url), "utf8");
const { invocation, readLine, promptFor, readModels, explain, earlier, LIST, readSkill, picking, isBlank, SKILLS, spent, book, blocks, pieces, target } = new Function(`${code}\nreturn { invocation, readLine, promptFor, readModels, explain, earlier, LIST, readSkill, picking, isBlank, SKILLS, spent, book, blocks, pieces, target };`)();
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
test("a plan can write in the backlog at most", () => {
  const args = (a: Agent, plan: boolean) => invocation(a, plan, "", "", "x").args.join(" ");
  const c = args("claude", true);
  assert.ok(c.includes("--permission-mode default --tools=Read,Edit,Glob,Grep --allowedTools=Edit(/.overtree/backlog.md)") && !c.includes("acceptEdits") && !c.includes("Write"));
  assert.ok(args("codex", true).includes("--sandbox read-only") && args("agy", true).includes("write_file(*)"));
  const rules = (plan: boolean) => JSON.parse(invocation("opencode", plan, "", "", "x").env.OPENCODE_CONFIG_CONTENT).permission;
  assert.deepEqual([rules(true).edit, rules(true).write, rules(true)["*"], rules(false).edit["*"]], [{ ...rules(false).edit, "*": "deny" }, undefined, "deny", "allow"]);
  // OpenCode's way: the last rule that fits
  const may = (what: Record<string, string>, f: string) => Object.entries(what).filter(([k]) => new RegExp(`^${k.replace(/[.]/g, "\\.").replace(/\*/g, ".*")}$`, "s").test(f)).pop()![1];
  for (const f of [".git/hooks/pre-commit", ".GIT/config", "sub/.git/config", "GIT~1/hooks/x", ".claude/settings.json", ".gitignore"]) assert.equal(may(rules(false).edit, f), "deny", f);
  for (const f of ["main.tex", "sec/a.b.tex", ".overtree/backlog.md"]) assert.equal(may(rules(false).edit, f), "allow", f);
  assert.deepEqual([".env", "a/.env.local", "main.tex"].map((f) => may(rules(true).read, f)), ["deny", "deny", "allow"]);
  assert.ok(c.includes("Read(**/.env)"));
  for (const plan of [true, false]) assert.deepEqual([rules(plan).bash, rules(plan).webfetch, rules(plan).external_directory], ["deny", "deny", "deny"]);
});
test("the agent is given the backlog, and keeps it only where it may write", () => {
  const p = { file: "a.tex", fromLine: 3, toLine: 5 };
  const full = "# Backlog\n<!-- - rules -->\n## Goals\n- CVPR\n";
  assert.match(promptFor("build", "Do it", p, { backlog: full, note: true }), /<notes>[\s\S]*- CVPR[\s\S]*before you finish[\s\S]*Do it[\s\S]*line 3 to 5/);
  assert.doesNotMatch(promptFor("plan", "Do it", { file: null }, { backlog: full }), /before you finish|In the editor/);
  assert.match(promptFor("plan", "Do it", p, { backlog: null }), /as you last saw them/);
  assert.match(promptFor("plan", "Look at @a.tex", p, { backlog: full.replace("- CVPR", "") }), /empty as yet[\s\S]*after @ is a file/);
  assert.ok(isBlank("") && !isBlank(full));
});
test("skills and files are picked in the message", () => {
  assert.equal(readSkill("/review the method section").skill.name, "review");
  assert.match(readSkill("/review the method section").words, /strict[\s\S]*The user adds: the method section$/);
  for (const t of ["/home/x is wrong", "/nothing", "do /review", "/reviewer"]) assert.deepEqual(readSkill(t), { skill: undefined, words: t });
  assert.deepEqual(SKILLS.filter((k: { edits?: boolean }) => k.edits).map((k: { name: string }) => k.name), ["polish"]);
  assert.deepEqual(picking("/Re", 3), { sign: "/", typed: "re", from: 0 });
  assert.deepEqual(picking("see @sec/In and", 11), { sign: "@", typed: "sec/in", from: 4 });
  for (const [t, at] of [["and/or", 6], ["a /re", 5], ["me@x.org", 8], ["/review it", 10]] as const) assert.equal(picking(t, at), null, t);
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
  assert.match(promptFor("build", "Now this", { file: null }, { before: earlier(turns) }), /shorter\n\[End[^\]]*\]\n\nNow this$/);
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

test("what a run used: Claude counts the whole conversation, OpenCode each step", () => {
  const read = (a: string, e: object) => readLine(a, JSON.stringify(e), "/p").filter((x: { kind: string }) => x.kind === "usage");
  const claude = (i: number, r: number, w: number, o: number, usd: number) => read("claude", { type: "result", is_error: false, modelUsage: { "claude-haiku-5-5": { inputTokens: i, cacheReadInputTokens: r, cacheCreationInputTokens: w, outputTokens: o, costUSD: usd } } })[0];
  // two messages of one conversation, as Claude Code 2.1.346 counted them
  const [first, second] = [claude(2, 649, 2725, 35, 0.00056919), claude(4, 4022, 2792, 53, 0.00062552)];
  assert.equal(first.total, true);
  assert.deepEqual(spent(first.by), first.by);
  const now = spent(second.by, first.by)["claude-haiku-5-5"];
  assert.deepEqual([now.in, now.cached, now.out, now.usd.toFixed(8)], [2, 3440, 18, "0.00005633"]);
  assert.deepEqual(spent(first.by, second.by), first.by); // started again from nothing
  assert.deepEqual(spent({ ...second.by, other: first.by["claude-haiku-5-5"] }, { ...first.by, other: first.by["claude-haiku-5-5"] }), spent(second.by, first.by)); // "other" was not used this time
  const [step] = read("opencode", { type: "step_finish", sessionID: "s", part: { cost: 0, tokens: { input: 5086, output: 13, reasoning: 1, cache: { read: 4352, write: 0 } } } });
  assert.deepEqual(step, { kind: "usage", by: { "": { in: 5086, cached: 4352, out: 14, usd: null } } });
  assert.equal(read("codex", { type: "turn.completed", usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 3 } })[0].by[""].in, 6);
  assert.equal(readLine("claude", JSON.stringify({ type: "result", is_error: true, result: "no", modelUsage: { m: {} } }), "/p").length, 2);
});
test("runs are booked by day, project, agent, model and task", () => {
  const about = { day: "2026-12-28", project: "P", agent: "claude", model: "opus", task: "Build" };
  const u = { in: 1, cached: 2, out: 3, usd: 0.5 };
  let rows = book([], about, { "claude-opus-5-5": u, helper: { ...u, out: 1, usd: null } });
  assert.deepEqual(rows.map((r: { model: string; runs: number }) => [r.model, r.runs]), [["claude-opus-5-5", 1], ["helper", 0]]);
  rows = book(rows, about, { "claude-opus-5-5": u });
  assert.deepEqual([rows.length, rows[0].runs, rows[0].out, rows[0].usd], [2, 2, 6, 1]);
  assert.equal(book([], { ...about, model: "" }, {})[0].model, "default"); // stopped before it said anything
});
test("an answer's Markdown, in blocks", () => {
  const got = blocks("# Plan #\n\nFirst line\nsecond\n- one\n  - two\n    more\n3. three\n\n> so\n> it is\n\n```tex\n\\a{*x*}\n\n# no\n```\n| A | B |\n|---|:-:|\n| 1 | 2 |\n\n---\n```\nnot closed");
  assert.deepEqual(got, [
    { t: "head", text: "Plan" }, { t: "para", text: "First line\nsecond" }, { t: "item", depth: 0, mark: "•", text: "one" }, { t: "item", depth: 1, mark: "•", text: "two\nmore" },
    { t: "item", depth: 0, mark: "3.", text: "three" }, { t: "quote", text: "so\nit is" }, { t: "code", text: "\\a{*x*}\n\n# no" }, { t: "table", rows: [["A", "B"], ["1", "2"]] }, { t: "line" }, { t: "code", text: "not closed" },
  ]);
});
test("the pieces of a line: links lead to the web or into the project, nowhere else", () => {
  const kinds = (s: string) => pieces(s, "/p").map((x: any) => [x.t, x.to ?? x.text ?? x.in[0].text]);
  assert.deepEqual(kinds("See **it** and *this* in `x_y`, a*b*c"), [["text", "See "], ["bold", "it"], ["text", " and "], ["italic", "this"], ["text", " in "], ["code", "x_y"], ["text", ", a*b*c"]]);
  assert.deepEqual(kinds("https://a.b/c. (sec/a_b.tex:12)"), [["link", { url: "https://a.b/c" }], ["text", ". ("], ["link", { file: "sec/a_b.tex", line: 12 }], ["text", ")"]]);
  assert.deepEqual(kinds("![Fig](img/a.png) `main.tex:3` [m](/p/main.tex#L7)"), [["picture", { file: "img/a.png" }], ["text", " "], ["code", { file: "main.tex", line: 3 }], ["text", " "], ["link", { file: "main.tex", line: 7 }]]);
  assert.deepEqual(kinds("![x](https://a.b/i.png)"), [["link", { url: "https://a.b/i.png" }]], "nothing is loaded from the web");
  assert.deepEqual(kinds("[x](javascript:x) [y](../a.tex) [z](/etc/a)").map((k: any) => k[0]).filter((t: string) => t !== "text"), []);
  assert.deepEqual([target("C:\\p\\a b.tex:4", "C:\\p"), target("a%20b.tex", "/p"), target("file:///p/x.tex", "/p"), target("/q/x.tex", "/p"), target("%", "/p")], [{ file: "a b.tex", line: 4 }, { file: "a b.tex" }, { file: "x.tex" }, null, { file: "%" }]);
});
test("names and addresses that are easy to cut short", () => {
  const links = (s: string) => pieces(s, "/p").filter((x: any) => x.to).map((x: any) => [x.text ?? x.in[0].text, x.to.url ?? x.to.file, x.to.line].filter(Boolean));
  assert.deepEqual(links("(https://doi.org/10.1016/S0022-5193(03)00123-4)."), [["https://doi.org/10.1016/S0022-5193(03)00123-4", "https://doi.org/10.1016/S0022-5193(03)00123-4"]]);
  assert.deepEqual(links("[p](https://a.b/x(03)y)"), [["p", "https://a.b/x(03)y"]]);
  assert.deepEqual(links("глава1.tex:5, Einführung.tex:12, `my chapter.tex:3`"), [["глава1.tex:5", "глава1.tex", 5], ["Einführung.tex:12", "Einführung.tex", 12], ["my chapter.tex:3", "my chapter.tex", 3]]);
  assert.deepEqual(links("[line 12 of main.tex](main.tex:12) [**Sec 2** in `main`](main.tex:3)"), [["line 12 of main.tex", "main.tex", 12], ["Sec 2 in main", "main.tex", 3]]);
  assert.deepEqual(pieces("\\input{../common/m.tex}", "/p").filter((x: any) => x.t !== "text"), []);
});
test("a hostile answer does not hold up the pane", () => {
  const t = performance.now();
  for (const bad of ["[", "![", "*", "**a", "`", "a.", "a/", "|-", "- ", "```\n", "> ", "https://", "https://(", "[a](", "[a](b(", "a.tex:"]) for (const b of blocks(bad.repeat(20000))) if (b.text) pieces(b.text, "/p");
  assert.ok(performance.now() - t < 3000, `${performance.now() - t} ms`);
});
