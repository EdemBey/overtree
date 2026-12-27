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
const opencodeRules = (plan) =>
  JSON.stringify({
    permission: {
      "*": "deny",
      ...allow("read", "glob", "grep", "list"),
      ...(plan ? deny("edit", "write") : { edit: { "*": "allow", ".git/**": "deny", "**/.git/**": "deny" } }),
      ...deny("bash", "webfetch", "websearch", "task", "external_directory"),
    },
  });
const agyRules = (plan) => JSON.stringify({ permissions: { deny: ["command(*)", "mcp(*)", "read_url(*)", ...(plan ? ["write_file(*)"] : [])] } });

/** The agent's arguments, settings, and what it reads on stdin. The message never is an argument, so it cannot be read
 * as an option. With `plan` the agent has nothing to change a file with, whatever it is told. */
function invocation(agent, plan, model, session, prompt) {
  if ([model, session].some((v) => v && v.startsWith("-"))) throw new Error("A model's name cannot start with a dash");
  const [args, modelFlag, sessionFlag] = {
    // --restricted: file tools stay in the project, and its settings (hooks) are not read
    claude: [["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--restricted", "--strict-mcp-config", plan ? "--tools=Read,Glob,Grep" : "--tools=Read,Edit,Write,Glob,Grep"], "--model", "--resume"],
    // its sandbox: writes only in the project (not .git), no network; it skips the settings of a project it was not told to trust
    codex: [["exec", "--json", "--sandbox", plan ? "read-only" : "workspace-write"], "-m", "resume"],
    agy: [["--input-format", "stream-json", "--output-format", "stream-json", "--mode", plan ? "plan" : "accept-edits", "--sandbox", "--settings", agyRules(plan)], "--model", "--conversation"],
    opencode: [["run", "--standalone", "--format", "json"], "-m", "-s"],
  }[agent];
  if (model) args.push(modelFlag, model);
  if (session) args.push(sessionFlag, session); // the session last: Codex's is a subcommand
  if (agent === "codex") args.push("-");
  return {
    args,
    stdin: agent === "agy" ? `${JSON.stringify({ event: "user", message: { content: prompt } })}\n` : prompt,
    env: agent === "opencode" ? { OPENCODE_CONFIG_CONTENT: opencodeRules(plan) } : {},
  };
}

/** "Edit main.tex": the tool, and the file, pattern or command it was given. */
function tool(name, input, root) {
  const what = ["file_path", "filePath", "path", "TargetFile", "AbsolutePath", "pattern", "command", "CommandLine"].map((k) => input && input[k]).find((v) => typeof v === "string") || "";
  return { kind: "tool", text: `${name} ${what}`.split(`${root}/`).join("").split(`${root}\\`).join("").trim() };
}

/** Reads one line `agent` printed; `root` is the project's folder. Gives a list of {kind: "session", id},
 * {kind: "text", text, part} (texts of one `part` are pieces of one message), {kind: "tool" | "error", text}; a line
 * that says nothing for the reader gives []. */
function readLine(agent, line, root) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return []; // a warning between the lines
  }
  if (!e || typeof e !== "object") return [];
  const text = (t, part) => (typeof t === "string" && t ? [{ kind: "text", text: t, part }] : []);
  const error = (t) => [{ kind: "error", text: typeof t === "string" && t ? t : "The agent failed" }];
  const session = (id) => (typeof id === "string" ? [{ kind: "session", id }] : []);
  switch (agent) {
    case "claude":
      if (e.type === "system" && e.subtype === "init") return session(e.session_id);
      if (e.type === "assistant") return (e.message?.content ?? []).flatMap((c) => (c.type === "text" ? text(c.text) : c.type === "tool_use" ? [tool(c.name, c.input, root)] : []));
      if (e.type === "result" && e.is_error) return error(e.result ?? e.errors?.join("\n"));
      return [];
    case "codex": {
      if (e.type === "thread.started") return session(e.thread_id);
      if (e.type === "turn.failed") return error(e.error?.message);
      if (e.type === "error") return error(e.message);
      if (e.type !== "item.completed") return [];
      const i = e.item ?? {};
      if (i.type === "agent_message") return text(i.text);
      if (i.type === "command_execution") return [tool("Run", i, root)];
      if (i.type === "file_change") return (i.changes ?? []).map((c) => tool("Edit", c, root));
      return [];
    }
    case "agy": {
      if (e.event === "init") return session(e.conversation_id);
      if (e.event === "result") return e.result?.status === "ERROR" ? error(e.result.error) : [];
      const s = e.step_update ?? {};
      if (s.step_type === "agent_response") return text(s.text_delta, String(s.step_index));
      if (s.step_type === "tool" && s.state === "DONE") return [tool(s.tool_name ?? "tool", s.tool_info?.parameters, root)];
      return [];
    }
    case "opencode": {
      const s = session(e.sessionID);
      if (e.type === "text") return [...s, ...text(e.part?.text)];
      if (e.type === "tool_use") return [...s, tool(`${e.part?.tool}${e.part?.state?.status === "error" ? " (refused)" : ""}`, e.part?.state?.input, root)];
      if (e.type === "error") return [...s, ...error(e.error?.message ?? e.error?.data?.message)];
      return s;
    }
  }
  return [];
}

// said each time: the mode can change in the middle of a conversation
const PLAN = "[Plan mode: you can read this project but not change it. Say what you would change, where and why, as a short numbered plan, and what you need to know first.]\n\n";
const BUILD = "[Build mode: edit the files as asked.]\n\n";
const BACKLOG = '[If .overtree/backlog.md exists, read it before anything else in the project: it says what the project is, how things stand and what not to try. Never do what stands under "Dropped", and take nothing under "Outdated" for true.';
const KEEP = " Before you finish, bring it up to date with what you did or learned, by the rules at its top; a finished to-do is ticked (- [x]), not deleted. Do not create it, and leave the other files in .overtree alone.";

/** What the agent is told: the mode, the backlog, the user's words, and where the user is, so that "this paragraph" means something. */
function promptFor(plan, text, p) {
  const place = p.file ? `\n\n(In the editor: ${p.file}, ${p.fromLine === p.toLine ? `at line ${p.fromLine}` : `selected: line ${p.fromLine} to ${p.toLine}`}.)` : "";
  return `${plan ? PLAN : BUILD}${BACKLOG}${plan ? "" : KEEP}]\n\n${text}${place}`;
}

// ---- the pane ----

async function start() {
  document.body.innerHTML = `
    <div id="log" role="log" aria-label="Conversation with the agent" data-empty="Ask for a change in this project. The agent edits the files here; nothing is published until you Sync, and Compare shows what it changed. It gets no shell (Codex runs commands in a sandbox of its own), and it sends what it reads to its provider."></div>
    <div id="ask">
      <div id="none" hidden><p></p><div class="row"><button id="install" type="button" class="primary">Install OpenCode</button><button id="again" type="button">Look again</button></div></div>
      <div id="options" role="dialog" aria-label="Agent and model" hidden>
        <label>Agent <select id="agent"></select></label>
        <label>Model <input id="model" spellcheck="false" autocomplete="off" autocorrect="off" autocapitalize="off"></label>
        <label class="check" title="Off: the PDF stays as it is until you press Compile. The agent's edits are marked then."><input type="checkbox" id="rebuild"> Rebuild the PDF as it edits</label>
        <p id="hint"></p>
      </div>
      <div id="box">
        <textarea id="msg" rows="2" placeholder="What should be done?" aria-label="Message to the agent" title="Enter sends, ⇧Enter starts a line"></textarea>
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
  const row = (cls, text = "") => Object.assign(document.createElement("div"), { className: cls, textContent: text });
  const button = (label, title, onclick, cls = "") => Object.assign(document.createElement("button"), { type: "button", textContent: label, title, onclick, className: cls });

  // What is said and done in a project, by its folder, and each agent's own id of the conversation.
  // shortcut: gone when the app closes; keep the ids in overtree.storage if people miss them
  const chats = new Map();
  const chatOf = (folder) => chats.get(folder) || chats.set(folder, { rows: [], sessions: {} }).get(folder);
  let project = null;
  let running = null; // the folder an agent works in: one at a time
  let programs = [];
  const saved = (await overtree.storage.get("settings")) || {}; // {mode, agent, rebuild, models: {agent: name}}
  const keep = (change) => overtree.storage.set("settings", Object.assign(saved, change)).catch(() => {});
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
    rebuild.disabled = !!running; // a run keeps the choice it began with
  }
  function add(folder, r) {
    chatOf(folder).rows.push(r);
    if (!project || project.folder !== folder) return;
    $("new").hidden = !!running;
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40; // a reader who scrolled up stays there
    log.append(r);
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  // The options: set once in a while, so they stay folded behind the line that names the agent and its model.
  const choice = $("choice");
  function options(open, focus = true) {
    if ($("options").hidden === !open) return;
    $("options").hidden = !open;
    choice.setAttribute("aria-expanded", String(open));
    if (focus) (open ? sel : msg).focus();
  }
  choice.onclick = () => options($("options").hidden);
  addEventListener("keydown", (e) => e.key === "Escape" && options(false));
  addEventListener("pointerdown", (e) => !$("options").contains(e.target) && !choice.contains(e.target) && options(false));
  addEventListener("blur", () => options(false, false)); // a click in overtree itself: the cursor stays there

  /** The chosen agent's model, and how to sign in where that is not plain. */
  function paintChoice() {
    model.value = (saved.models || {})[sel.value] || "";
    model.placeholder = sel.value === "opencode" ? "provider/model" : "Model (its default)";
    choice.textContent = [(NAMES[sel.value] || "").replace(/ \(.*/, ""), model.value.split("/").pop()].filter(Boolean).join(" · ");
    choice.title = `${choice.textContent}: change the agent, the model and other options`;
    choice.hidden = !sel.value;
    // one that overtree or its own installer put in the home folder is not found by name in a terminal
    const path = (programs.find((p) => p.name === "opencode") || {}).path || "";
    const exe = /[\\/]\.opencode[\\/]/.test(path) ? path : "opencode";
    $("hint").textContent = sel.value === "opencode" ? `OpenCode works with an API key of any provider. Add it once in a terminal: ${exe} auth login` : "";
  }
  sel.onchange = () => (keep({ agent: sel.value }), paintChoice());
  model.onchange = () => (keep({ models: { ...saved.models, [sel.value]: model.value.trim() } }), paintChoice());
  model.addEventListener("keydown", (e) => e.key === "Enter" && options(false)); // as onkeydown, its `false` would cancel every other key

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
  $("new").onclick = () => {
    chats.delete(project.folder);
    paint();
    msg.focus();
  };
  $("stop").onclick = () => overtree.stop().catch(failed);
  msg.onkeydown = (e) => {
    if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    if (!running) send();
  };
  // not a form: a sandboxed page never gets the submit event
  const send = ($("send").onclick = () => {
    if (project && msg.value.trim() && sel.value) ask(sel.value, msg.value.trim(), true).catch(failed);
  });

  async function ask(agent, text, typed) {
    if (running) return;
    const p = project;
    const { folder } = p;
    const plan = mode.value === "plan";
    const chat = chatOf(folder);
    let said = false; // the agent told its error itself
    let part = null;
    const draw = (e) => {
      if (e.kind === "session") return void (chat.sessions[agent] = e.id);
      if (e.kind === "text" && e.part && part && part.id === e.part) return part.row.append(e.text);
      const r = row(e.kind, e.text);
      part = e.kind === "text" && e.part ? { id: e.part, row: r } : null;
      said = said || e.kind === "error";
      add(folder, r);
    };
    running = folder;
    paint();
    add(folder, row("you", text));
    if (typed) msg.value = "";
    try {
      const { args, stdin, env } = invocation(agent, plan, model.value.trim(), chat.sessions[agent], promptFor(plan, text, p));
      // `edits`: overtree marks what changes in the PDF, and holds the sync until the user has looked
      const r = await overtree.run(agent, args, { stdin, env, edits: !plan, rebuild: rebuild.checked }, (l) => readLine(agent, l, folder).forEach(draw));
      if (r.code && !said) draw({ kind: "error", text: r.stopped ? "Stopped" : r.stderr });
      if (plan && !r.code) {
        const go = row("");
        go.append(
          button("Carry out the plan", "Switches to Build: the agent then edits the files", () => {
            if (running || !project || project.folder !== folder) return;
            mode.value = "build";
            keep({ mode: "build" });
            go.remove(); // once
            chat.rows = chat.rows.filter((x) => x !== go);
            ask(agent, "Carry out the plan.", false).catch(failed);
          }, "primary"),
        );
        add(folder, go);
      } else if (r.changed) {
        const see = row("");
        see.append(button("Review changes", "Everything not committed yet, against the last commit. A file can be put back from there.", () => overtree.compare().catch(failed)));
        add(folder, see);
      }
    } catch (e) {
      draw({ kind: "error", text: e.message }); // it was not started
    } finally {
      running = null;
      paint();
    }
  }

  const opened = (p) => {
    const other = (p && p.folder) !== (project && project.folder);
    project = p;
    if (other) paint();
  };
  overtree.on("project", opened);
  opened(await overtree.project());
  addEventListener("focus", () => document.activeElement === document.body && msg.focus());
  await look();
  msg.focus();
}

if (typeof overtree !== "undefined") start().catch((e) => (document.body.textContent = String(e.message || e)));
