// The AI assistant: a conversation with a coding agent installed on this computer, about the open project.
//
// The first half is pure (how each agent is started, and what its output says) and is tested by
// src/assistant.test.ts; `start` is the pane. A project is other people's text: a sentence in it can talk an agent into
// things. So an agent gets no shell (Codex: its own sandbox) and, in Plan, nothing to change a file with. overtree itself
// keeps the project's own hooks, plugins and servers from being loaded.

const NAMES = { claude: "Claude Code", codex: "Codex", agy: "Antigravity", opencode: "OpenCode (any API)" };

// OpenCode's rules: both `*` and the tools by name, because the user's own config is merged under this, and a rule it
// names would otherwise stand.
const deny = (...names) => Object.fromEntries(names.map((n) => [n, "deny"]));
const allow = (...names) => Object.fromEntries(names.map((n) => [n, "allow"]));
const NOTES = ".overtree/backlog.md"; // the one file that Plan may write, where the agent can be held to it
const opencodeRules = (plan) =>
  JSON.stringify({
    permission: {
      "*": "deny",
      ...allow("glob", "grep", "list"),
      read: { "*": "allow", ...deny("*.env", "*.env.*") }, // keys; a search can still show a line of one
      // the last rule that fits counts, and * goes over slashes too. Nothing that starts with a dot: .git, whose hooks
      // run, and the agents' own settings; nor by Windows' short name for it, GIT~1
      edit: { "*": plan ? "deny" : "allow", ...deny(".*", "*/.*", "*~*"), [NOTES]: "allow" },
      ...deny("bash", "webfetch", "websearch", "task", "external_directory"),
    },
  });
const agyRules = (plan) => JSON.stringify({ permissions: { deny: ["command(*)", "mcp(*)", "read_url(*)", ...(plan ? ["write_file(*)"] : [])] } });

const claudeSettings = JSON.stringify({ showThinkingSummaries: true, permissions: { deny: ["Read(**/.env)", "Read(**/.env.*)"] } });

/** The agent's arguments, settings, and what it reads on stdin. The message never is an argument, so it cannot be read
 * as an option. With `plan` the agent has nothing to change the paper with, whatever it is told; Claude Code and
 * OpenCode can still write in the project notes (`canNote`). `effort`: how long it
 * thinks, one of the model's levels. */
function invocation(agent, plan, model, session, prompt, effort) {
  if ([model, session].some((v) => v && v.startsWith("-"))) throw new Error("A model's name cannot start with a dash");
  const [args, modelFlag, sessionFlag] = {
    // --restricted: file tools stay in the project, and its settings (hooks) are not read
    claude: [["-p", "--output-format", "stream-json", "--verbose", "--include-partial-messages", "--settings", claudeSettings, "--restricted", "--strict-mcp-config", ...(plan ? ["--permission-mode", "default", "--tools=Read,Edit,Glob,Grep", `--allowedTools=Edit(/${NOTES})`] : ["--permission-mode", "acceptEdits", "--tools=Read,Edit,Write,Glob,Grep"])], "--model", "--resume"],
    // its sandbox: writes only in the project (not .git), no network; it skips the settings of a project it was not told to trust
    codex: [["exec", "--json", "--sandbox", plan ? "read-only" : "workspace-write"], "-m", "resume"],
    agy: [["--input-format", "stream-json", "--output-format", "stream-json", "--mode", plan ? "plan" : "accept-edits", "--sandbox", "--settings", agyRules(plan)], "--model", "--conversation"],
    opencode: [["run", "--standalone", "--format", "json", "--thinking"], "-m", "-s"],
  }[agent];
  if (model) args.push(modelFlag, effort && agent === "opencode" ? `${model}#${effort}` : model);
  if (effort && agent === "claude") args.push("--effort", effort);
  if (effort && agent === "codex") args.push("-c", `model_reasoning_effort="${effort}"`);
  if (session) args.push(sessionFlag, session); // the session last: Codex's is a subcommand
  if (agent === "codex") args.push("-");
  return {
    args,
    stdin: agent === "agy" ? `${JSON.stringify({ event: "user", message: { content: prompt } })}\n` : prompt,
    env: agent === "opencode" ? { OPENCODE_CONFIG_CONTENT: opencodeRules(plan) } : {},
  };
}

const canNote = (agent, plan) => !plan || agent === "claude" || agent === "opencode";

/** How to ask an agent for its models; it runs no model for that. */
const LIST = {
  claude: [["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--restricted", "--strict-mcp-config", "--tools="], '{"type":"control_request","request_id":"m","request":{"subtype":"initialize"}}\n'],
  codex: [["debug", "models"], ""],
  agy: [["models"], ""],
  opencode: [["models", "--standalone"], ""],
};
/** The levels of thinking where the agent does not list a model's own. Antigravity has them in the models' names. */
const EFFORTS = { claude: ["low", "medium", "high", "xhigh", "max"], codex: ["low", "medium", "high", "xhigh"], agy: [], opencode: ["low", "medium", "high", "xhigh", "max"] };

/** The models in what LIST's command printed, as [{id, name, group, efforts}]; empty if there are none in it. */
function readModels(agent, lines) {
  const json = (t) => {
    try {
      return JSON.parse(t);
    } catch {
      return null; // a warning between the lines
    }
  };
  switch (agent) {
    case "claude": // its `default` is the pane's own "Default"
      return (lines.map(json).find((e) => e?.type === "control_response")?.response?.response?.models ?? [])
        .filter((m) => m.value !== "default")
        .map((m) => ({ id: m.value, name: m.displayName || m.value, group: m.overflow ? "Older" : "", efforts: m.supportedEffortLevels ?? [] }));
    case "codex":
      return (json(lines.join("\n"))?.models ?? []).filter((m) => m.visibility === "list").sort((a, b) => a.priority - b.priority).map((m) => ({
        id: m.slug,
        name: m.display_name || m.slug,
        group: "",
        efforts: (m.supported_reasoning_levels ?? []).map((l) => l.effort).filter((l) => l !== "ultra" && l !== "persistent"), // these two start agents of their own, or do not end
      }));
    case "agy":
      return lines.map((l) => l.trim().split("\t")).filter((l) => l.length === 2).map(([id, name]) => ({ id, name, group: "" }));
    case "opencode":
      return lines.map((l) => /^([^\s/]+)\/(\S+)$/.exec(l.trim())).filter(Boolean).map(([id, group, name]) => ({ id, name, group }));
  }
  return [];
}

/** Why an agent failed, from its own words: {kind, until}. `until`: when a limit ends, in ms, if it says so. */
function explain(raw, now = Date.now()) {
  const kinds = [
    ["session", /no conversation found|(session|conversation|thread) (was )?not found|no rollout found/i],
    ["long", /prompt is too long|context.?(length|window)/i],
    ["limit", /(usage|session|weekly|hour|rate).?limit|hit your limit|quota|resource.?exhausted|too many requests|insufficient.{0,9}(balance|credit|funds)|credit balance|\b429\b/i],
    ["model", /model.*(unavailable|may not exist|does not exist|not (found|exist|recognized|supported|available))|(invalid|unknown) model/i],
    ["effort", /variant unavailable|(effort|reasoning).{0,40}(not supported|unsupported|invalid)|(invalid|unsupported).{0,40}(effort|reasoning)/i],
    ["auth", /not logged in|logged out|\blog.?in\b|sign in|authentication|unauthori[sz]ed|api.?key|\b401\b/i],
    ["busy", /overloaded|at capacity|temporarily unavailable|\b(503|529)\b/i],
    ["network", /ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|getaddrinfo|fetch failed|unable to connect|no such host|network|connection (error|refused|reset)|timed out/i],
  ];
  const kind = (kinds.find(([, re]) => re.test(raw)) || ["other"])[0];
  const left = /resets? in (?:(\d+)d)?\s*(?:(\d+)h)?\s*(?:(\d+)m)?\s*(?:(\d+)s)?/i.exec(raw);
  const ms = left ? [86400, 3600, 60, 1].reduce((t, n, i) => t + n * 1000 * (left[i + 1] || 0), 0) : 0;
  return { kind, until: kind === "limit" && ms ? now + ms : 0 };
}

/** What was said that this agent has not seen, from the end, for one that takes over a conversation. */
function earlier(turns, budget = 24000) {
  const parts = [];
  for (const t of [...turns].reverse()) {
    const part = `${t.by ? `Answer by ${NAMES[t.by]}` : "User"}: ${t.text}`;
    if (budget < part.length) {
      parts.unshift(`… ${budget > 0 ? part.slice(-budget) : ""}`);
      break;
    }
    budget -= part.length;
    parts.unshift(part);
  }
  return parts.length ? `[Earlier in this conversation: the part you have not seen. Each answer has the name of the agent that gave it; the user can go from one agent to another. Take it as known, but do not do again what is asked in it: the files are already as that left them.]\n${parts.join("\n\n")}\n[End of what was said earlier.]\n\n` : "";
}

/** "Edit main.tex": the tool, and the file, pattern or command it was given. */
function tool(name, input, root) {
  const what = ["file_path", "filePath", "path", "TargetFile", "AbsolutePath", "pattern", "command", "CommandLine"].map((k) => input && input[k]).find((v) => typeof v === "string") || "";
  return { kind: "tool", text: `${name} ${what}`.split(`${root}/`).join("").split(`${root}\\`).join("").trim() };
}

/** Tokens and price. A price of 0 is a plan with a flat fee, or a model without one: unknown. */
const used = (fresh, cached, out, usd) => ({ in: Math.max(0, fresh || 0), cached: cached || 0, out: out || 0, usd: usd || null });
const plus = (a, b) => (a ? { in: a.in + b.in, cached: a.cached + b.cached, out: a.out + b.out, usd: a.usd === null && b.usd === null ? null : (a.usd || 0) + (b.usd || 0) } : b);
/** What a run used, by model: `now` is the conversation's total and `before` the one after the last run. Counters that
 * went down were started again. A model this run did not use is left out. */
function spent(now, before = {}) {
  return Object.fromEntries(
    Object.entries(now).flatMap(([m, n]) => {
      const b = before[m];
      const on = b && n.in >= b.in && n.cached >= b.cached && n.out >= b.out;
      const u = on ? { in: n.in - b.in, cached: n.cached - b.cached, out: n.out - b.out, usd: n.usd === null ? null : Math.max(0, n.usd - (b.usd || 0)) } : n;
      return u.in + u.cached + u.out ? [[m, u]] : [];
    }),
  );
}
const MAX_ROWS = 3000; // a row is about 200 bytes and a plugin may keep 1 MB; the oldest days go first
/** `rows` with a run added: one row a day for each project, agent, model and task. `about`: those, `model` the chosen
 * one. A run counts once, with the model that wrote most. Settings (src/usage.ts) shows them. */
function book(rows, about, by) {
  const models = Object.entries(by).sort((a, b) => b[1].out - a[1].out);
  if (!models.length) models.push(["", used()]);
  const next = [...rows];
  models.forEach(([m, u], i) => {
    const row = { ...about, model: m || about.model || "default" };
    const at = next.findIndex((r) => Object.keys(row).every((k) => r[k] === row[k]));
    const old = next[at];
    const sum = { ...row, runs: (old ? old.runs : 0) + (i ? 0 : 1), ...plus(old && { in: old.in, cached: old.cached, out: old.out, usd: old.usd }, u) };
    if (old) next[at] = sum;
    else next.push(sum);
  });
  return next.slice(-MAX_ROWS);
}

/** Reads one line `agent` printed; `root` is the project's folder. Gives a list of {kind: "session", id},
 * {kind: "text" | "think", text, part, whole} (texts of one `part` are pieces of one message; `whole`: all of a message
 * that may have come in pieces before), {kind: "tool" | "note" | "error", text},
 * {kind: "limit", until}, {kind: "usage", total, by: {model: {in, cached, out, usd}}} (`total`: of the whole conversation so
 * far, not of this run; model "": the one that was chosen; `usd`: null where the agent names no price); a line that says nothing for the reader gives []. */
function readLine(agent, line, root) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return []; // a warning between the lines
  }
  if (!e || typeof e !== "object") return [];
  const said = (kind, t, more) => (typeof t === "string" && t.trim() ? [{ kind, text: t, ...more }] : []);
  const text = (t) => said("text", t);
  const piece = (kind, t, part) => (typeof t === "string" && t ? [{ kind, text: t, part }] : []); // a space can be a piece
  const error = (t) => [{ kind: "error", text: typeof t === "string" && t ? t : "The agent failed" }];
  const session = (id) => (typeof id === "string" ? [{ kind: "session", id }] : []);
  switch (agent) {
    case "claude":
      if (e.type === "system" && e.subtype === "init") return session(e.session_id);
      if (e.type === "system" && e.subtype === "api_retry") return [{ kind: "note", text: `The provider did not answer. Trying again (${e.attempt} of ${e.max_retries})…` }];
      if (e.type === "rate_limit_event") return e.rate_limit_info?.status === "rejected" && e.rate_limit_info.resetsAt ? [{ kind: "limit", until: e.rate_limit_info.resetsAt * 1000 }] : [];
      if (e.type === "stream_event") {
        const { index, delta } = e.event ?? {};
        return [...piece("think", delta?.thinking, `think${index}`), ...piece("text", delta?.text, `text${index}`)];
      }
      if (e.type === "assistant") return (e.message?.content ?? []).flatMap((c) => (c.type === "text" ? said("text", c.text, { whole: true }) : c.type === "thinking" ? said("think", c.thinking, { whole: true }) : c.type === "tool_use" ? [tool(c.name, c.input, root)] : []));
      if (e.type === "result") {
        const by = Object.fromEntries(Object.entries(e.modelUsage ?? {}).map(([m, u]) => [m, used(u.inputTokens, (u.cacheReadInputTokens || 0) + (u.cacheCreationInputTokens || 0), u.outputTokens, u.costUSD)]));
        return [...(Object.keys(by).length ? [{ kind: "usage", total: true, by }] : []), ...(e.is_error ? error(e.result ?? e.errors?.join("\n")) : [])];
      }
      return [];
    case "codex": {
      if (e.type === "thread.started") return session(e.thread_id);
      if (e.type === "turn.failed") return error(e.error?.message);
      if (e.type === "error") return error(e.message);
      if (e.type === "turn.completed" && e.usage) return [{ kind: "usage", total: true, by: { "": used(e.usage.input_tokens - (e.usage.cached_input_tokens || 0), e.usage.cached_input_tokens, e.usage.output_tokens) } }];
      if (e.type !== "item.completed") return [];
      const i = e.item ?? {};
      if (i.type === "agent_message") return text(i.text);
      if (i.type === "reasoning") return said("think", i.text);
      if (i.type === "command_execution") return [tool("Run", i, root)];
      if (i.type === "file_change") return (i.changes ?? []).map((c) => tool("Edit", c, root));
      return [];
    }
    case "agy": {
      if (e.event === "init") return session(e.conversation_id);
      if (e.event === "result") {
        const u = e.result?.usage;
        return [...(u?.total_tokens ? [{ kind: "usage", by: { "": used(u.input_tokens - (u.cache_read_tokens || 0), u.cache_read_tokens, (u.output_tokens || 0) + (u.thinking_tokens || 0)) } }] : []), ...(e.result?.status === "ERROR" ? error(e.result.error) : [])];
      }
      const s = e.step_update ?? {};
      if (s.step_type === "agent_response") return piece("text", s.text_delta, String(s.step_index));
      if (s.step_type === "tool" && s.state === "DONE") return [tool(s.tool_name ?? "tool", s.tool_info?.parameters, root)];
      return [];
    }
    case "opencode": {
      const s = session(e.sessionID);
      if (e.type === "text") return [...s, ...text(e.part?.text)];
      if (e.type === "reasoning") return [...s, ...said("think", e.part?.text)];
      if (e.type === "tool_use") return [...s, tool(`${e.part?.tool}${e.part?.state?.status === "error" ? " (refused)" : ""}`, e.part?.state?.input, root)];
      if (e.type === "error") return [...s, ...error(e.error?.message ?? e.error?.data?.message)];
      const u = e.type === "step_finish" && e.part?.tokens;
      if (u) return [...s, { kind: "usage", by: { "": used(u.input, (u.cache?.read || 0) + (u.cache?.write || 0), (u.output || 0) + (u.reasoning || 0), e.part.cost) } }];
      return s;
    }
  }
  return [];
}

// said each time: the mode can change in the middle of a conversation
const PLAN = "[Plan mode: you can read this project but not change the paper. Say what you would change, where and why, as a short numbered plan, and what you need to know first.]\n\n";
const READ = "[Do not change the paper: read it, and answer.]\n\n";
const BUILD = "[Build mode: edit the files as asked.]\n\n";
const HONEST = "[Never invent a source, a number or a result; say what you did not check. Leave placeholders ([...], TODO) as they are unless asked for that very one.]\n\n";
const KNOWS =
  "They are what is known of this project: go by them, do not ask what they answer, and do not read through the project to learn what they already say. Open only the places this task needs; before you quote or change a passage, read it in the file. Where a file says otherwise, the file is right: correct the project notes. Never do what stands under \"Dropped\", and take nothing under \"Outdated\" for true. In To do, [x] is done and [ ] is not done: if you ticked something and it is [ ] again, the user took the tick back: it counts as not done, whatever you did for it. Do not tick it again without new work on it.";
const KEEP = `Keep them yourself, without being asked and without asking: before you finish, edit ${NOTES} with what the next one to work here must know and cannot see at a glance.
- Goals: what the user wants of the paper, for whom, where it goes and by when. State now: how things stand, which file holds what, terms and notation, where a number comes from. To do: what is left, "- [ ] ". Decisions: what was settled, with "why:".
- What was finished: tick it (- [x]), do not delete it. What changed (another venue, a new number, a plan given up): do not write over it; move the old line to Outdated, "- the old | now: the new | YYYY-MM-DD", and write the new one where it belongs. What the user or a trial ruled out: move it to Dropped with "why:".
- One item is one line of at most 200 characters, written so: "- what | why: the reason | YYYY-MM-DD" (why: only for a decision or something dropped; "now:" likewise for something outdated; the date last). No second item like one that is there: make that one better. Write only what was said, read or done, never a guess. Not a diary: a small edit or a plain question leaves nothing to write.
Leave the other files in .overtree alone.`;

/** What the agent is told: the mode, the project notes, the user's words, and where the user is, so that "this paragraph" means
 * something. `mode`: "build", "plan", or "read" for a skill that only answers. `backlog`: its text if this agent has not
 * seen it so, null if it has. `note`: it can write there. */
const SHOWS = "[The chat shows simple Markdown. Name a place in a file as path:line, from the project's folder: the user can click it. A picture of the project is shown with ![what it is](path).]\n\n";
function promptFor(mode, text, p, { before = "", backlog = null, note = false } = {}) {
  const place = p.file ? `\n\n(In the editor: ${p.file}, ${p.fromLine === p.toLine ? `at line ${p.fromLine}` : `selected: line ${p.fromLine} to ${p.toLine}`}.)` : "";
  const known = backlog === null ? `The project notes, ${NOTES}, are as you last saw them.` : backlog.length > 40000 ? `Read the project notes, ${NOTES}, first. ${KNOWS}` : isBlank(backlog) ? `The project notes, ${NOTES}, are empty as yet.` : `The project notes, ${NOTES}, read from the file just now (newer than anything you remember: where they differ from what you wrote, the user has changed them since):\n<notes>\n${backlog.trim()}\n</notes>\n${KNOWS}`;
  return `${{ plan: PLAN, build: BUILD, read: READ }[mode]}${HONEST}${SHOWS}[${known}${note ? `\n${KEEP}` : ""}]\n\n${before}${text}${place}${/(^|\s)@\S/.test(text) ? "\n\n(A name after @ is a file of this project.)" : ""}`;
}
// What an answer says in Markdown, as far as agents use it: blocks of a text, and the pieces of a line. Both are lists of
// plain objects; the pane makes elements of them and never HTML of the text.
const RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
function blocks(text) {
  const out = [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let open = null; // the paragraph or quote that the next line goes on
  const put = (b) => (out.push(b), b);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^\s*(`{3,}|~{3,})[^`]*$/.exec(line))) {
      const body = [];
      while (++i < lines.length && !(lines[i].trim().startsWith(m[1]) && !lines[i].trim().replace(/[`~]/g, ""))) body.push(lines[i]);
      open = null;
      put({ t: "code", text: body.join("\n") });
    } else if (!line.trim()) open = null;
    else if ((m = /^ {0,3}(#{1,6})\s+(.*)$/.exec(line))) (put({ t: "head", text: m[2].replace(/\s#+\s*$/, "") }), (open = null));
    else if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) (put({ t: "line" }), (open = null));
    else if (line.includes("|") && line.length < 5000 && lines[i + 1]?.includes("|") && lines[i + 1].length < 1000 && RULE.test(lines[i + 1])) {
      const rows = [cells(line)];
      for (i++; lines[i + 1]?.includes("|"); i++) rows.push(cells(lines[i + 1]));
      put({ t: "table", rows });
      open = null;
    } else if ((m = /^(\s*)([-*+]|\d{1,4}[.)])\s+(.*)$/.exec(line))) open = put({ t: "item", depth: Math.min(4, m[1].replace(/\t/g, "    ").length >> 1), mark: /\d/.test(m[2]) ? m[2] : "•", text: m[3] });
    else if ((m = /^ {0,3}>\s?(.*)$/.exec(line))) open?.t === "quote" ? (open.text += `\n${m[1]}`) : (open = put({ t: "quote", text: m[1] }));
    else if (open) open.text += `\n${line.trim()}`;
    else open = put({ t: "para", text: line });
  }
  return out;
}
const FILE = /(?:[\p{L}\p{N}_.-]+[\\/])*[\p{L}\p{N}_-][\p{L}\p{N}_.-]*\.(?:tex|bib|sty|cls|csv|tsv|png|jpe?g|gif|webp|svg|pdf|txt|py)(?::\d+)?(?![\p{L}\p{N}_/\\])/u;
const IN_CODE = new RegExp(`^${FILE.source.replaceAll("_.-]", "_. -]")}$`, "u"); // between backticks a name may have spaces
const PIECES = new RegExp(["(?<code>`[^`\\n]{1,2000}`)", "(?<pic>!?)\\[(?<label>[^\\[\\]\\n]{0,500})\\]\\((?<to><[^<>\\n]{1,1000}>|(?:[^()\\s]|\\([^()\\s]{0,200}\\)){1,1000})\\)", "\\*\\*(?<bold>[^\\s*](?:[^\\n]{0,1000}?[^\\s])?)\\*\\*", "(?<![\\w*])\\*(?<it>[^\\s*](?:[^*\\n]{0,1000}?[^\\s*])?)\\*(?![\\w*])", "(?<url>https?://(?:[^\\s<>\"'`()\\]}]|\\([^\\s<>\"'`()]{0,200}\\)){1,1000})", `(?<![\\p{L}\\p{N}_./\\\\:])(?<file>${FILE.source})`].join("|"), "gu");
/** Where a link leads: {url}, {file, line} of the project in `folder`, or null. */
function target(to, folder) {
  if (/^https?:\/\//i.test(to)) return { url: to };
  let f = to.replace(/^file:\/\//i, "");
  try {
    f = decodeURIComponent(f);
  } catch {}
  const m = /^(.*?)(?:#L(\d+)(?:-L?\d+)?|:(\d+)(?:[:-]\d+)?)?$/s.exec(f);
  const slashed = (x) => x.replace(/\\/g, "/");
  const [path, root] = [slashed(m[1]), folder && slashed(folder).replace(/\/$/, "")];
  const rel = (root && path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path).replace(/^(\.\/)+/, "");
  if (!rel || /^([a-z]+:|\/|#)/i.test(rel) || rel.split("/").includes("..")) return null;
  const line = Number(m[2] || m[3]);
  return line ? { file: rel, line } : { file: rel };
}
function pieces(text, folder) {
  const out = [];
  let end = 0;
  const say = (s) => s && out.push({ t: "text", text: s });
  for (const m of text.matchAll(PIECES)) {
    const g = m.groups;
    let p;
    let all = m[0];
    if (g.code) {
      const code = g.code.slice(1, -1);
      const to = IN_CODE.test(code) || (folder && code.startsWith(folder)) ? target(code, folder) : null;
      p = { t: "code", text: code, ...(to && { to }) };
    } else if (g.to) {
      const to = target(g.to.replace(/^<|>$/g, ""), folder);
      if (to) p = g.pic && to.file ? { t: "picture", text: g.label, to } : { t: "link", in: [{ t: "text", text: g.label.replace(/`|\*\*/g, "") || g.to }], to };
    } else if (g.bold) p = { t: "bold", in: pieces(g.bold, folder) };
    else if (g.it) p = { t: "italic", in: pieces(g.it, folder) };
    else {
      if (g.url) all = all.replace(/[.,;:!?*_]+$/, "");
      const to = target(all, folder); // none for a path that leads out of the project
      if (to) p = { t: "link", in: [{ t: "text", text: all }], to };
    }
    if (!p) continue;
    say(text.slice(end, m.index));
    out.push(p);
    end = m.index + all.length;
  }
  say(text.slice(end));
  return out;
}

/** Whether a backlog has nothing in it: headings and the rules only. */
const isBlank = (backlog) => !/^\s*[-*] /m.test(backlog.replace(/<!--[\s\S]*?-->/g, ""));

/** What "/" offers, the same for every agent: `text` is what the agent is told. `edits`: it changes the paper (in Build);
 * the others only read it, whatever the mode, and write in the project notes. `then`: said with the
 * messages that follow, where a skill is a talk. */
const SKILLS = [
  {
    name: "analyze",
    about: "Read the whole project and write down what it is",
    text: `Get to know this project once, so that nobody has to again. Read the main file and every file it includes, in order, and the .bib. Then fill the project notes from what stands there:
- Goals: what the paper claims and what it contributes, in its own terms. Where it goes and by when only if a file says so.
- State now: a line for each section (its file, what it does, how finished it is); the main numbers and the table they stand in; the terms and the notation that are easy to get wrong; macros of its own.
- To do: the twelve that matter most at the most, the worst first, each with its file: placeholders and TODOs (quoted, not filled), claims without evidence or source, numbers that disagree, references that lead nowhere.
- Decisions: only what a file or a comment says was decided, not what the paper merely does.
What the files do not say is not to be guessed. Keep what the user has put in the project notes. End with a summary of at most five lines, then up to five questions that only the user can answer, and say that /interview asks them one by one.`,
  },
  {
    name: "interview",
    about: "Answer questions about your goals; it writes them down",
    then: "(You are interviewing the user: write this answer in the project notes, then ask the next question. If they want something else or the interview is over, do what they say instead.)",
    text: `Interview the user about this project, to learn what the files cannot say. Look first at what the project notes and the paper answer, and never ask that. Ask ONE question in a message, a short and concrete one, with two to four likely answers to pick from where that helps. After each answer write it in the project notes at once, then ask the next. Go by what matters most for this paper, among:
the one result a reader should remember, and why it matters to whom; where it is to be submitted, the deadline and the page limit; what is finished, what is missing, what holds it up; what the supervisor, the co-authors or the reviewers asked for; what is settled and must not be touched; what was tried and given up, and why; how you may help (only point things out, correct the language, or write text), and the style and the kind of English they want.
Stop after about eight questions, or when the user says so, with a summary of what you wrote down. Begin now with the first question.`,
  },
  {
    name: "next",
    about: "Where I stopped, and what to do next",
    text: "The user comes back to this project. Say in a few lines where it stands and what was done last, then the three most useful next steps in order, each with its file, why it comes now, and whether it is a matter of minutes, hours or days. Name what is blocked, and by what. Go by the deadline if one is known. If the project notes are empty, say that /analyze fills it.",
  },
  {
    name: "review",
    about: "Read it as a strict reviewer would",
    text: "Review this paper (or the part named below) as a strict but fair reviewer of the place it goes to. First say in two sentences what it claims. Then at most seven problems, the worst first: file and line, the words in question, why a reviewer would object, and what would answer it. Tell apart what lacks evidence, what is unclear, and what is only style. Do not raise what the project notes say is dropped or decided. No praise for its own sake. End with the questions a reviewer would ask. Ask the user which of the problems to put in the project notes's To do; do not put them there yourself.",
  },
  {
    name: "check",
    about: "Look for slips before submission",
    text: "Check this paper (or the part named below) for slips before it is submitted, by reading the files: placeholders and TODOs; \\ref, \\eqref and \\cite whose target does not exist; figures and tables never mentioned; numbers that differ between the abstract, the text and the tables; terms, symbols and abbreviations used before they are defined or in two forms; British and American spelling mixed; .bib entries that lack a year, a title or a venue, or stand there twice; names, thanks or links that give the authors away, if the review is blind. List what you found by file and line, the worst first, correct nothing, and name what you could not check. Put what is to be corrected in the project notes's To do.",
  },
  {
    name: "cite",
    about: "Find claims that need a source",
    text: "Find the statements in this paper (or the part named below) that a reader would want a source for and that have none, and citations that do not seem to fit what they stand by. For each: file and line, the statement, and either an entry already in the .bib that may fit (say that you go by its title only) or what to search for. Never name a paper that is not in the .bib as if you had checked it.",
  },
  {
    name: "polish",
    about: "Correct the language of the selected text",
    edits: true,
    text: "Correct the language of the text selected in the editor, or of what is named below; if there is neither, ask which part and stop. Grammar, word order, clumsy or needless words, an academic tone, in the kind of English the paper already uses. Keep the meaning, the strength of each claim, the author's voice, all numbers, citations, labels, commands and placeholders. Change nothing outside that part. Then list the changes that a careful author should look at.",
  },
  {
    name: "rebuttal",
    about: "Plan the answer to reviewers (paste the reviews)",
    text: "Below are reviews of this paper; if they are missing, ask for them and stop. Split them into single points. For each: who asks for what; whether the paper already answers it (file and line); whether the reviewer is right; and what to do: a change in the text (where), a new experiment or analysis, or a polite disagreement with its reason. Put first what decides over acceptance. Promise nothing that has not been done. Put the changes in the project notes's To do, with the reviewer's number. Do not write the letter until the user asks for it.",
  },
];
/** The skill a message starts with, and what the agent is told for it; other text stays as it is ("/home/x is ..."). */
function readSkill(message) {
  const [, name, rest] = /^\/([a-z]+)(?:\s+([\s\S]*))?$/.exec(message) || [];
  const skill = SKILLS.find((s) => s.name === name);
  return { skill, words: skill ? `${skill.text}${rest ? `\n\nThe user adds: ${rest}` : ""}` : message };
}

/** What is being picked where the cursor is: a skill at the start of a message, a file after an @. */
function picking(text, at) {
  const m = /(^|\s)([/@])(\S*)$/.exec(text.slice(0, at));
  if (!m || (m[2] === "/" && m.index + m[1].length)) return null;
  return { sign: m[2], typed: m[3].toLowerCase(), from: m.index + m[1].length };
}

// ---- the pane ----

async function start() {
  document.body.innerHTML = `
    <div id="log" role="log" aria-label="Conversation with the agent" data-empty="Ask for a change in this project. The agent edits the files here; nothing is published until you Sync, and Compare shows what it changed. It writes what matters in the project notes (Tools > Project notes), and reads it there the next time. It gets no shell (Codex runs commands in a sandbox of its own), and it sends what it reads to its provider."></div>
    <div id="ask">
      <div id="none" hidden><p></p><div class="row"><button id="install" type="button" class="primary">Install OpenCode</button><button id="again" type="button">Look again</button></div></div>
      <div id="options" role="dialog" aria-label="Agent and model" hidden>
        <label>Agent <select id="agent"></select></label>
        <label>Model <select id="model"></select></label>
        <label id="named" hidden>Name <input id="other" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></label>
        <label id="thinks">Thinking <select id="effort" title="How long the model thinks before it answers. More is slower and uses up more of your limit."></select></label>
        <label class="check" title="Off: the PDF stays as it is until you press Compile. The agent's edits are marked then."><input type="checkbox" id="rebuild"> Rebuild the PDF as it edits</label>
        <p id="hint"></p>
      </div>
      <div id="begin" class="row" hidden></div>
      <p id="work" hidden></p>
      <div id="picks" role="listbox" aria-label="Skills and files" hidden></div>
      <div id="box">
        <textarea id="msg" rows="2" placeholder="What should be done? / for skills, @ for files" aria-controls="picks" aria-autocomplete="list" aria-label="Message to the agent" title="Enter sends, Shift+Enter starts a line"></textarea>
        <div id="bar">
          <select id="mode" aria-label="What the agent may do" title="Plan: it reads the project and says what it would do, and cannot change a file. Build: it edits the files."><option value="build">Build</option><option value="plan">Plan</option></select>
          <button id="choice" type="button" aria-haspopup="dialog" aria-expanded="false" aria-controls="options"></button>
          <button id="new" type="button" title="Forget this conversation and start another" aria-label="New chat">+</button>
          <button id="send" type="button" class="primary" title="Send (Enter)" aria-label="Send">↑</button>
          <button id="stop" type="button" title="Stop the agent" aria-label="Stop" hidden>■</button>
        </div>
      </div>
    </div>`;
  const $ = (id) => document.getElementById(id);
  const [log, msg, mode, sel, model, rebuild] = [$("log"), $("msg"), $("mode"), $("agent"), $("model"), $("rebuild")];
  const [other, effort] = [$("other"), $("effort")];
  const row = (cls, text = "") => Object.assign(document.createElement("div"), { className: cls, textContent: text });
  const button = (label, title, onclick, cls = "") => Object.assign(document.createElement("button"), { type: "button", textContent: label, title, onclick, className: cls });

  /** The elements for `text` of an answer. `pictures`: those it has shown already, by path, so that a longer text does not read them again. */
  function drawn(text, folder, pictures) {
    const node = (tag, cls, ...kids) => {
      const e = Object.assign(document.createElement(tag), cls ? { className: cls } : {});
      e.append(...kids);
      return e;
    };
    const go = (to) => (to.url ? overtree.link(to.url) : overtree.editor.open(to.file, to.line));
    const link = (to, title, ...kids) => {
      const b = Object.assign(node("button", "link", ...kids), { type: "button", title });
      b.onclick = () => (async () => go(to))().catch(failed);
      return b;
    };
    const says = (to) => to.url || `Open ${to.file}${to.line ? `, line ${to.line}` : ""}`;
    const times = {}; // how often this text has shown a picture so far: each place has an element of its own
    const picture = ({ to, text }) => {
      const key = `${(times[to.file] = (times[to.file] || 0) + 1)} ${to.file}`;
      if (!pictures.has(key)) {
        const box = link(to, says(to), text || to.file);
        if (!project || project.folder !== folder) return box; // the picture would come from the project that is open now
        pictures.set(key, box);
        (async () => {
          const type = { jpg: "jpeg", svg: "svg+xml" }[to.file.split(".").pop().toLowerCase()] || to.file.split(".").pop().toLowerCase();
          const data = new FileReader(); // data:, not blob: this page has no origin, and WebKit has refused such a page its own blobs
          data.readAsDataURL(new Blob([await overtree.files.picture(to.file)], { type: `image/${type}` }));
          await new Promise((ok) => (data.onloadend = ok));
          const img = Object.assign(new Image(), { alt: text || to.file, src: data.result });
          await img.decode();
          follow(() => (box.classList.add("picture"), box.replaceChildren(img)));
        })().catch(() => {}); // no such picture, or not one that can be shown: the link stays, and says why when clicked
      }
      return pictures.get(key);
    };
    const inline = (list) =>
      list.map((p) => {
        if (p.t === "text") return p.text;
        if (p.t === "code") return p.to ? link(p.to, says(p.to), node("code", "", p.text)) : node("code", "", p.text);
        if (p.t === "picture") return picture(p);
        if (p.t === "link") return link(p.to, says(p.to), ...inline(p.in));
        return node(p.t === "bold" ? "b" : "i", "", ...inline(p.in));
      });
    const line = (s) => inline(pieces(s, folder));
    return blocks(text).map((b) => {
      if (b.t === "code") return node("pre", "", b.text);
      if (b.t === "line") return node("hr");
      if (b.t === "table") {
        const [head, ...rest] = b.rows;
        return node("div", "wide", node("table", "", node("thead", "", node("tr", "", ...head.map((c) => node("th", "", ...line(c))))), node("tbody", "", ...rest.map((r) => node("tr", "", ...r.map((c) => node("td", "", ...line(c))))))));
      }
      if (b.t === "item") {
        const e = node("div", "item", node("span", "", b.mark), node("div", "", ...line(b.text)));
        e.style.marginLeft = `${b.depth * 14}px`;
        return e;
      }
      return node(b.t === "quote" ? "blockquote" : "p", b.t === "head" ? "head" : "", ...line(b.text));
    });
  }

  // What is said and done in a project, by its folder: the rows on screen, the messages ({by: agent or "" for the user,
  // text}), and each agent's own id of the conversation, with how many of the messages it has `seen` and the `backlog` as it knows it.
  // shortcut: gone when the app closes; keep the ids in overtree.storage if people miss them
  const chats = new Map();
  const chatOf = (folder) => chats.get(folder) || chats.set(folder, { rows: [], turns: [], sessions: {} }).get(folder);
  let project = null;
  let running = null; // the folder an agent works in: one at a time
  let since = 0; // when it began
  let clock = 0;
  let thinking = false; // the last it said was a thought
  let programs = [];
  const saved = (await overtree.storage.get("settings")) || {}; // {mode, agent, rebuild, models: {agent: name}, efforts: {agent: level}}
  const keep = (change) => overtree.storage.set("settings", Object.assign(saved, change)).catch(() => {});
  let usage = (await overtree.storage.get("usage")) || []; // see `book`
  mode.value = saved.mode || "build";
  rebuild.checked = saved.rebuild !== false;
  mode.onchange = () => keep({ mode: mode.value });
  rebuild.onchange = () => keep({ rebuild: rebuild.checked });

  function paint() {
    const chat = project && chatOf(project.folder);
    log.replaceChildren(...(chat ? chat.rows : []));
    log.scrollTop = log.scrollHeight;
    $("send").hidden = !!running;
    $("stop").hidden = !running;
    $("send").disabled = !sel.value || !project;
    $("new").hidden = !chat || !chat.rows.length || running === project.folder;
    offer().catch(() => {});
    rebuild.disabled = !!running; // a run keeps the choice it began with
    clearInterval(clock);
    $("work").hidden = !running;
    if (!running) return;
    const tick = () => {
      const s = Math.floor((Date.now() - since) / 1000);
      $("work").textContent = `${thinking ? "Thinking" : "Working"}… ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    };
    tick();
    clock = setInterval(tick, 1000);
  }
  /** In a project with an empty backlog and no conversation: the two ways to fill it. */
  async function offer() {
    const p = project;
    const fresh = () => !!p && p === project && !running && !!sel.value && !chatOf(p.folder).rows.length;
    $("begin").hidden = !(fresh() && isBlank(await overtree.backlog()) && fresh());
  }
  function follow(change) {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40; // a reader who scrolled up stays there
    change();
    if (atEnd) log.scrollTop = log.scrollHeight;
  }
  function add(folder, r) {
    chatOf(folder).rows.push(r);
    if (!project || project.folder !== folder) return;
    $("new").hidden = !!running;
    follow(() => log.append(r));
  }

  // The options: set once in a while, so they stay folded behind the line that names the agent and its model.
  const choice = $("choice");
  function options(open, focus = true) {
    if ($("options").hidden === !open) return;
    $("options").hidden = !open;
    choice.setAttribute("aria-expanded", String(open));
    if (open) paintChoice(), list(sel.value);
    if (focus) (open ? sel : msg).focus();
  }
  choice.onclick = () => options($("options").hidden);
  addEventListener("keydown", (e) => e.key === "Escape" && options(false));
  addEventListener("pointerdown", (e) => !$("options").contains(e.target) && !choice.contains(e.target) && options(false));
  addEventListener("blur", () => options(false, false)); // a click in overtree itself: the cursor stays there

  const short = (agent) => (NAMES[agent] || "").replace(/ \(.*/, "");
  const modelOf = (agent) => (saved.models || {})[agent] || "";
  /** The levels of thinking of the model that is set; none where there is nothing to choose. */
  function effortsOf(agent) {
    const now = modelOf(agent);
    if (agent === "opencode" && (!now || now.includes("#"))) return []; // it takes a level only as part of a model's name
    return ((models[agent] || []).find((m) => m.id === now) || {}).efforts || EFFORTS[agent] || [];
  }
  const effortOf = (agent) => effortsOf(agent).find((l) => l === (saved.efforts || {})[agent]) || "";
  /** What to type in a terminal to sign in. */
  function signIn(agent) {
    // one that overtree or its own installer put in the home folder is not found by name in a terminal
    const path = (programs.find((p) => p.name === "opencode") || {}).path || "";
    const exe = /[\\/]\.opencode[\\/]/.test(path) ? path : "opencode";
    return { claude: "claude auth login", codex: "codex login", agy: "agy", opencode: `${exe} auth login` }[agent];
  }

  const OTHER = "-"; // no model's name: one cannot start with a dash
  const models = {}; // by agent, what `list` found
  let trouble = ""; // why there is no list
  /** The chosen agent, its models, and how to sign in where that is not plain. */
  function paintChoice() {
    const [agent, now, known] = [sel.value, modelOf(sel.value), models[sel.value] || []];
    const all = known.some((m) => m.id === now) || !now ? known : [{ id: now, name: now, group: "" }, ...known];
    const groups = [...new Set(all.map((m) => m.group))].map((g) => {
      const options = all.filter((m) => m.group === g).map((m) => new Option(m.name, m.id));
      if (!g) return options;
      const group = Object.assign(document.createElement("optgroup"), { label: g });
      group.append(...options);
      return [group];
    });
    model.replaceChildren(new Option("Default", ""), ...groups.flat(), new Option("Other…", OTHER));
    model.value = now;
    $("named").hidden = true;
    const name = (known.find((m) => m.id === now) || {}).name || now.split("/").pop();
    effort.replaceChildren(new Option("Default", ""), ...effortsOf(agent).map((l) => new Option(l === "xhigh" ? "Extra high" : l[0].toUpperCase() + l.slice(1), l)));
    effort.value = effortOf(agent);
    $("thinks").hidden = effort.options.length < 2;
    choice.textContent = [short(agent), name, effort.value && effort.selectedOptions[0].text].filter(Boolean).join(" · ");
    choice.title = `${choice.textContent}: change the agent, the model and other options`;
    choice.hidden = !agent;
    $("hint").textContent = [trouble, agent === "opencode" ? `OpenCode works with an API key of any provider. Add it once in a terminal: ${signIn(agent)}` : agent === "codex" ? "Codex can read files outside this project too, and what it reads goes to its provider. In a project you do not trust, use Claude Code." : ""].filter(Boolean).join(" ");
  }
  const setModel = (name) => (keep({ models: { ...saved.models, [sel.value]: name } }), paintChoice());
  effort.onchange = () => (keep({ efforts: { ...saved.efforts, [sel.value]: effort.value } }), paintChoice());
  sel.onchange = () => ((trouble = ""), keep({ agent: sel.value }), paintChoice(), list(sel.value));
  model.onchange = () => {
    if (model.value !== OTHER) return setModel(model.value);
    $("named").hidden = false;
    other.value = modelOf(sel.value);
    other.placeholder = sel.value === "opencode" ? "provider/model" : "The model's name";
    other.focus();
  };
  other.onchange = () => setModel(other.value.trim());
  other.addEventListener("keydown", (e) => e.key === "Enter" && options(false)); // as onkeydown, its `false` would cancel every other key

  let listing = Promise.resolve(); // one at a time, and a message waits for it: overtree runs one program
  /** Asks the agent for its models, once while the app is open. */
  function list(agent) {
    if (!agent || models[agent] || !project) return;
    trouble = running ? "The list of models is read when the agent has finished: open this again then." : "Reading the list of models…";
    paintChoice();
    if (running) return;
    listing = listing.then(async () => {
      if (models[agent] || agent !== sel.value || running) return;
      const lines = [];
      let failure = "";
      const slow = setTimeout(() => overtree.stop().catch(() => {}), 20000); // one that is not signed in can wait for it
      try {
        const [args, stdin] = LIST[agent];
        const r = await overtree.run(agent, args, { stdin }, (l) => lines.push(l));
        const found = readModels(agent, lines);
        if (found.length) models[agent] = found;
        const why = r.stopped ? "it did not answer" : explain(r.stderr).kind === "auth" ? `sign in first, in a terminal: ${signIn(agent)}` : r.stderr.split("\n")[0];
        if (!found.length) failure = `No list of models from ${short(agent)}${why ? `: ${why}` : ""}. “Other…” takes a name.`;
      } catch (e) {
        failure = `No list of models from ${short(agent)}: ${e.message}`;
      } finally {
        clearTimeout(slow);
      }
      if (agent !== sel.value) return; // the next in line has its own to say
      trouble = failure;
      if ($("named").hidden) paintChoice(); // else a name is being typed
    });
  }

  /** Looks which agents are installed; with none, says how to get one. */
  async function look() {
    programs = await overtree.programs();
    const found = programs.filter((p) => p.path);
    sel.replaceChildren(...found.map((p) => new Option(NAMES[p.name], p.name)));
    if (found.some((p) => p.name === saved.agent)) sel.value = saved.agent;
    const oc = programs.find((p) => p.name === "opencode") || {};
    $("none").hidden = found.length > 0;
    $("install").hidden = !oc.installable;
    $("none").querySelector("p").textContent = `No agent is installed. ${oc.installable ? "Install OpenCode here, or" : oc.command ? `Install OpenCode in a terminal with “${oc.command}”, or` : "Install"} Claude Code, Codex${oc.installable || oc.command ? " or" : ", OpenCode or"} Antigravity (agy) yourself, and sign in to it once in a terminal.`;
    paintChoice();
    paint();
  }
  $("again").onclick = () => look().catch(failed);
  $("install").onclick = async () => {
    const [b, p] = [$("install"), $("none").querySelector("p")];
    b.disabled = $("again").disabled = true;
    b.textContent = "Installing OpenCode…";
    try {
      if (await overtree.install("opencode")) {
        await keep({ agent: "opencode" });
        await look();
      }
    } catch (e) {
      p.textContent = `OpenCode was not installed: ${e.message}`;
    } finally {
      b.disabled = $("again").disabled = false;
      b.textContent = "Install OpenCode";
    }
  };

  const failed = (e) => overtree.status(e.message, true);
  const say = (text) => project && ask(sel.value, text, false).catch(failed);
  $("begin").append(
    button("Analyze this project", "It reads the project once and writes in the project notes what it is, so that no agent asks or searches again", () => say("/analyze"), "primary"),
    button("Tell it your goals", "It asks about the venue, the deadline and what matters, one question at a time, and writes the answers in the project notes", () => say("/interview")),
  );

  // What "/" and "@" offer, over the message; the cursor stays in the message.
  const picks = $("picks");
  let picked = null; // what is being picked: {sign, typed, from}
  let files = []; // of the project, read when an @ is typed
  const close = () => ((picked = null), (picks.hidden = true), msg.removeAttribute("aria-activedescendant"));
  function mark(i) {
    [...picks.children].forEach((o, n) => o.setAttribute("aria-selected", String(n === i)));
    picks.children[i].scrollIntoView({ block: "nearest" });
    msg.setAttribute("aria-activedescendant", picks.children[i].id);
  }
  const marked = () => [...picks.children].findIndex((o) => o.getAttribute("aria-selected") === "true");
  function take(name) {
    msg.setRangeText(`${picked.sign}${name} `, picked.from, msg.selectionStart, "end");
    close();
    msg.focus();
  }
  async function pick() {
    const now = picking(msg.value, msg.selectionStart);
    if (now?.sign === "@" && picked?.sign !== "@") files = await overtree.files.list().catch(() => []);
    picked = now && picking(msg.value, msg.selectionStart); // it was typed on meanwhile
    if (!picked) return close();
    const all = picked.sign === "/" ? SKILLS.map((k) => [k.name, k.about]) : files.map((x) => [x, ""]);
    const tex = (x) => (/\.(tex|bib)$/.test(x) ? 0 : 1);
    const found = all.filter(([x]) => (picked.sign === "/" ? x.startsWith(picked.typed) : x.toLowerCase().includes(picked.typed) && !/\s/.test(x)));
    if (picked.sign === "@") found.sort(([a], [b]) => tex(a) - tex(b) || a.localeCompare(b));
    if (!found.length) return close();
    picks.replaceChildren(
      ...found.slice(0, 50).map(([name, about], i) => {
        const o = Object.assign(row("pick"), { id: `pick${i}`, role: "option", onpointerdown: (e) => (e.preventDefault(), take(name)) });
        o.append(Object.assign(document.createElement("b"), { textContent: picked.sign + name }), about);
        o.dataset.name = name;
        return o;
      }),
    );
    picks.hidden = false;
    mark(0);
  }
  msg.oninput = () => pick();
  msg.onblur = close;
  $("new").onclick = () => {
    chats.delete(project.folder);
    paint();
    msg.focus();
  };
  $("stop").onclick = () => overtree.stop().catch(failed);
  msg.onkeydown = (e) => {
    const whole = e.key === "Enter" && picked && marked() >= 0 && picks.children[marked()].dataset.name.toLowerCase() === picked.typed;
    if (whole) close(); // nothing left to pick: Enter sends
    if (picked && !picks.hidden && !e.isComposing) {
      const [i, n] = [marked(), picks.children.length];
      const to = { ArrowDown: (i + 1) % n, ArrowUp: (i + n - 1) % n }[e.key];
      const enter = e.key === "Tab" || (e.key === "Enter" && !e.shiftKey);
      if (to !== undefined || enter || e.key === "Escape") {
        e.preventDefault();
        if (to !== undefined) mark(to);
        else if (enter) take(picks.children[i].dataset.name);
        else close();
        return;
      }
    }
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!running) send();
  };
  // not a form: a sandboxed page never gets the submit event
  const send = ($("send").onclick = () => {
    if (project && msg.value.trim() && sel.value) ask(sel.value, msg.value.trim(), true).catch(failed);
  });

  /** Under a failure in `folder`: what can be done about it. `retry(agent)` sends the message again. */
  function remedies(folder, agent, kind, retry) {
    const r = row("row");
    const act = (label, title, run) =>
      r.append(
        button(label, title, () => {
          if (running || !project || project.folder !== folder) return;
          r.remove(); // once
          chatOf(folder).rows = chatOf(folder).rows.filter((x) => x !== r);
          run();
        }),
      );
    if (kind !== "long") act("Try again", "Sends the same message again", () => retry(agent));
    if (["model", "limit", "effort"].includes(kind)) r.append(button(kind === "effort" ? "Change the level" : "Choose a model", "Opens the options", () => options(true)));
    if (kind !== "network")
      for (const o of [...sel.options].map((x) => x.value).filter((x) => x !== agent))
        act(`Continue with ${short(o)}`, "It gets this conversation and the same message", () => {
          sel.value = o;
          sel.onchange();
          retry(o);
        });
    add(folder, r);
  }
  /** A failure in plain words; "" where the agent's own are all there is. */
  function plainly(agent, kind, until) {
    const at = until && new Date(until).toLocaleString([], { ...(until - Date.now() > 72e6 ? { month: "short", day: "numeric" } : {}), hour: "2-digit", minute: "2-digit" });
    return {
      limit: `${short(agent)} has reached a limit of your plan or provider.${at ? ` It ends at ${at}.` : ""}`,
      auth: `${short(agent)} is not signed in. In a terminal: ${signIn(agent)}`,
      model: `${short(agent)} cannot use this model: there is none of that name, or your account has no access to it.`,
      effort: "This model does not have that level of thinking. Choose another, or Default.",
      busy: "The provider is overloaded. Try again in a minute.",
      network: "The provider cannot be reached. Is the internet there?",
      long: "This conversation has become too long for the model. Start a new chat (+).",
      session: `${short(agent)} no longer has this conversation. Try again: it gets what was said here anew.`,
    }[kind];
  }

  /** Sends `text`. `again`: it is on the screen already, and failed. */
  async function ask(agent, text, typed, again) {
    if (running) return;
    const p = project;
    const { folder } = p;
    const chat = chatOf(folder);
    let { skill, words } = readSkill(text);
    if (skill) chat.then = skill.then;
    else if (chat.then) words = `${text}\n\n${chat.then}`;
    const how = (skill && !skill.edits) || (chat.then && mode.value === "plan") ? "read" : mode.value;
    // an agent that cannot be held to the backlog alone gets leave to write for a skill, and is told not to touch the paper
    const plan = how === "plan" || (how === "read" && canNote(agent, true));
    const note = canNote(agent, plan);
    const { turns, sessions } = chat;
    let [session, answer, worked, until, error] = [sessions[agent]?.id, "", false, 0, ""];
    let tokens = {}; // what this run used, by model
    let total = null; // the same of the whole conversation, where the agent counts so
    let part = null; // the message that comes in pieces: {id, kind, row, text}
    let thought = null; // the thought on screen, open until the next thing is said
    let last = null; // the last row, if it is text: {row, text, pictures}
    let due = 0; // text comes in many small pieces: it is drawn at most ten times a second
    const show = (l) => {
      clearTimeout(due);
      due = 0;
      let now = [l.text];
      try {
        now = drawn(l.text, folder, l.pictures);
      } catch {} // whatever goes wrong with its looks, the answer is there
      follow(() => l.row.replaceChildren(...now));
    };
    const draw = (e) => {
      if (e.kind === "session") return void (session = e.id);
      if (e.kind === "limit") return void (until = e.until);
      if (e.kind === "error") return void (error = e.text);
      if (e.kind === "usage") {
        if (e.total) return void (total = e.by);
        for (const m in e.by) tokens[m] = plus(tokens[m], e.by[m]);
        return;
      }
      if (e.kind !== "note") worked = true;
      if (e.kind === "text") error = ""; // it got over it: Codex reports each lost connection so
      thinking = e.kind === "think";
      const more = !!e.part && !!part && part.id === e.part;
      if (e.kind === "text" && !(e.whole && part?.text === e.text)) answer += more ? e.text : `\n\n${e.text}`;
      if (more) {
        part.text += e.text;
        if (e.kind !== "text") return follow(() => part.row.append(e.text));
        const l = last;
        l.text = part.text;
        due ||= setTimeout(show, 100, l);
        return;
      }
      if (due) show(last);
      if (e.whole && part && part.kind === e.kind && part.text === e.text) return void (part = null); // it came in pieces
      if (thought) thought.open = false;
      thought = null;
      let r = row(e.kind, e.text);
      let into = r;
      if (e.kind === "think") {
        r = thought = Object.assign(document.createElement("details"), { className: "think", open: true });
        r.append(Object.assign(document.createElement("summary"), { textContent: "Thinking" }), into);
        into.className = "";
      }
      part = e.part ? { id: e.part, kind: e.kind, row: into, text: e.text } : null;
      last = e.kind === "text" ? { row: r, text: e.text, pictures: new Map() } : null;
      if (last) show(last);
      add(folder, r);
    };
    running = folder;
    since = Date.now();
    thinking = false;
    paint();
    if (!again) add(folder, row("you", text));
    if (typed) msg.value = "";
    if (again && turns.length && !turns.at(-1).by) turns.pop(); // it is said once
    const before = earlier(turns.slice(sessions[agent]?.seen || 0));
    turns.push({ by: "", text: words });
    const about = { day: new Date().toLocaleDateString("sv"), project: p.name, agent, model: modelOf(agent), task: skill ? `/${skill.name}` : mode.value === "plan" ? "Plan" : "Build" }; // "sv": YYYY-MM-DD, here
    const had = sessions[agent]?.total;
    let ran = false;
    try {
      await listing;
      const backlog = await overtree.backlog();
      const { args, stdin, env } = invocation(agent, plan, modelOf(agent), session, promptFor(how, words, p, { before, note, backlog: backlog === sessions[agent]?.backlog ? null : backlog }), effortOf(agent));
      // `edits`: overtree marks what changes in the PDF, and holds the sync until the user has looked
      const r = await overtree.run(agent, args, { stdin, env, edits: !plan, backlog: note, rebuild: rebuild.checked }, (l) => readLine(agent, l, folder).forEach(draw));
      ran = true;
      if (due) show(last);
      if (r.stopped) error = "";
      else if (r.code && !error) error = r.stderr;
      if (error && last && last.text.trim() === error.trim()) {
        // Claude says its error as an answer too
        last.row.remove();
        chat.rows = chat.rows.filter((x) => x !== last.row);
        answer = answer.slice(0, -last.text.length).trimEnd();
        worked = !!answer;
      }
      if (r.stopped) add(folder, row("error", "Stopped"));
      const after = await overtree.backlog().catch(() => backlog);
      if (after !== backlog && !(isBlank(after) && isBlank(backlog))) add(folder, row("note", "Project notes updated (Tools > Project notes)"));
      if (how === "plan" && !r.code && !error) {
        const go = row("");
        go.append(
          button("Carry out the plan", "Switches to Build: the agent then edits the files", () => {
            if (running || !project || project.folder !== folder) return;
            mode.value = "build";
            keep({ mode: "build" });
            go.remove(); // once
            chat.rows = chat.rows.filter((x) => x !== go);
            ask(sel.value, "Carry out the plan.", false).catch(failed);
          }, "primary"),
        );
        add(folder, go);
      } else if (r.changed) {
        const see = row("");
        see.append(button("Review changes", "Everything not committed yet, against the last commit. A file can be put back from there.", () => overtree.compare().catch(failed)));
        add(folder, see);
      }
      // a conversation that failed before it began is not one to go on with
      if (worked || (!r.code && !error)) {
        turns.push({ by: agent, text: answer.trim() || (r.code ? "(It ended before it answered. It may have changed files.)" : "(Done, without a word.)") });
        if (session) sessions[agent] = { id: session, seen: turns.length, backlog: after };
      }
    } catch (e) {
      error = e.message; // it was not started
    } finally {
      running = null;
      if (ran) {
        usage = book(usage, about, total ? spent(total, had) : tokens);
        if (sessions[agent]) sessions[agent].total = total || had; // a run that failed is in the total too: not counted again
        overtree.storage.set("usage", usage).catch(() => {});
      }
      if (thought) thought.open = false;
      if (error) {
        const why = explain(error);
        if (why.kind === "session") delete sessions[agent];
        const words = until ? plainly(agent, "limit", until) : plainly(agent, why.kind, why.until);
        const raw = (why.kind === "model" ? error.split("\n")[0] : error).slice(0, 1000);
        const r = row("error", words || raw);
        if (words) r.append(row("raw", raw));
        add(folder, r);
        remedies(folder, agent, until ? "limit" : why.kind, (a) => ask(a, text, false, true).catch(failed));
      }
      paint();
    }
  }

  const opened = (p) => {
    const changed = (p && p.folder) !== (project && project.folder);
    project = p;
    if (changed) paint();
  };
  overtree.on("project", opened);
  opened(await overtree.project());
  addEventListener("focus", () => document.activeElement === document.body && msg.focus());
  await look();
  msg.focus();
}

if (typeof overtree !== "undefined") start().catch((e) => (document.body.textContent = String(e.message || e)));
