// The agent pane: a conversation with a coding agent installed on this computer, about the open project.
import { Channel, invoke } from "@tauri-apps/api/core";
import { readLine, type AgentEvent, type AgentId } from "./agentEvents";
import { changesOf, textOf, type Change, type FileDiff, type Heading } from "./compare";
import { noteBacklogChange } from "./backlog";
import type { Project } from "./types";
import { $, el, fail, status } from "./util";
import { compile, compileEdited, file, fromDisk, isOpen, project, save, view } from "./editor";
import { afterGit, armAuto, refreshGit, syncing } from "./sync";
import { enterCompare, marksIn, placesIn, reveal } from "./compareView";
import { editSplit } from "./layout";
import { type Deco, refitPdfs } from "./pdf";

const NAMES: Record<AgentId, string> = { claude: "Claude Code", codex: "Codex", agy: "Antigravity", opencode: "OpenCode (any API)" };
/** What is said and done in a project, and each agent's own id of the conversation. */
// shortcut: gone when the app closes; keep the ids in localStorage if people miss them
type Chat = { rows: HTMLElement[]; sessions: Partial<Record<AgentId, string>> };
const chats = new Map<string, Chat>();
let running: string | null = null; // the path of the project an agent works in: one at a time

export const agentBusy = (path: string) => running === path;
/** Set while a project holds an agent's edits that no sync by the user has published: Auto-sync waits. The value is
 * the snapshot from before those edits, which the PDF's marks are made against, or "1" for no marks. */
export const unreviewedKey = (path: string) => `unreviewed:${path}`;

const [sel, model, msg, log] = [$<HTMLSelectElement>("agentsel"), $<HTMLInputElement>("agentmodel"), $<HTMLTextAreaElement>("agentmsg"), $("agentlog")];
const mode = $<HTMLSelectElement>("agentmode");
const build = $<HTMLInputElement>("agentbuild"); // whether the PDF follows the agent's edits
mode.value = localStorage.getItem("agentmode") ?? "build";
build.checked = localStorage.getItem("agentbuild") !== "0";
mode.onchange = () => localStorage.setItem("agentmode", mode.value);
build.onchange = () => localStorage.setItem("agentbuild", build.checked ? "1" : "0");
const chatOf = (path: string) => chats.get(path) ?? chats.set(path, { rows: [], sessions: {} }).get(path)!;

/** Shows the open project's conversation and what can be done now. */
export function paintAgent() {
  if (!project) return;
  log.replaceChildren(...chatOf(project.path).rows);
  log.scrollTop = log.scrollHeight;
  $("agentsend").hidden = !!running;
  $("agentstop").hidden = !running;
  $<HTMLButtonElement>("agentsend").disabled = !sel.value;
  $<HTMLButtonElement>("agentnew").disabled = agentBusy(project.path);
}

function add(path: string, row: HTMLElement) {
  chatOf(path).rows.push(row);
  if (project?.path !== path) return;
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 40; // a reader who scrolled up stays there
  log.append(row);
  if (atEnd) log.scrollTop = log.scrollHeight;
}

function paintChoice() {
  const a = sel.value as AgentId;
  model.value = localStorage.getItem(`agentmodel:${a}`) ?? "";
  model.placeholder = a === "opencode" ? "provider/model" : "Model (its default)";
  $("agenthint").textContent = !a
    ? "No agent is installed. Install Claude Code, Codex, Antigravity (agy) or OpenCode, sign in to it once in a terminal, then open this pane again."
    : a === "opencode"
      ? "OpenCode works with an API key of any provider: add it once with “opencode auth login” in a terminal."
      : "";
}

$("agentbtn").onclick = async () => {
  const pane = $("agentpane");
  pane.hidden = !pane.hidden;
  $("agentbtn").setAttribute("aria-pressed", String(!pane.hidden));
  editSplit.restore();
  refitPdfs();
  if (pane.hidden) return;
  try {
    const found = await invoke<AgentId[]>("agent_list");
    sel.replaceChildren(...found.map((a) => new Option(NAMES[a], a)));
    const last = localStorage.getItem("agent") as AgentId;
    if (found.includes(last)) sel.value = last;
    paintChoice();
    paintAgent();
    editSplit.reveal(pane);
    msg.focus();
  } catch (e) {
    fail(e);
  }
};
sel.onchange = () => (localStorage.setItem("agent", sel.value), paintChoice());
model.onchange = () => localStorage.setItem(`agentmodel:${sel.value}`, model.value.trim());
$("agentnew").onclick = () => {
  if (project) chats.delete(project.path);
  paintAgent();
  msg.focus();
};
$("agentstop").onclick = () => invoke("agent_stop").catch(fail);
msg.onkeydown = (e) => {
  if (e.key !== "Enter" || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  if (!running) $<HTMLFormElement>("agentform").requestSubmit();
};
$("agentform").onsubmit = (e) => {
  e.preventDefault();
  if (project && msg.value.trim() && sel.value) ask(project, sel.value as AgentId, msg.value.trim()).catch(fail);
};

/** Where the user is, so that "this paragraph" means something. */
function place() {
  if (!file) return "";
  const { from, to } = view.state.selection.main;
  const [a, b] = [view.state.doc.lineAt(from).number, view.state.doc.lineAt(to).number];
  return `\n\n(In the editor: ${file}, ${from === to ? `cursor on line ${a}` : `selected: line ${a} to ${b}`}.)`;
}

// ---- the agent's edits, marked in the PDF ----
const known = new Set<string>(); // the edits marked before: a new one is scrolled to while the agent works
let at = -1; // the edit gone to last
const says = (c: Change) => `${c.newFile ?? c.oldFile}\n${c.runs.map((r) => `${textOf(c.a, r.a0, r.a1)}→${textOf(c.b, r.b0, r.b1)}`).join("\n")}`;
/** The edits that have a mark in the PDF on screen, in reading order. */
const marked = () => [...new Set([...$("pdf").querySelectorAll<HTMLElement>("[data-c]")].map((m) => Number(m.dataset.c)))].sort((a, b) => a - b);

/** What differs from the text as it was before the agent, in reading order. */
async function edits(p: Project): Promise<Change[]> {
  const base = localStorage.getItem(unreviewedKey(p.path)) ?? "1";
  if (base === "1") return [];
  const [files, outline] = await Promise.all([
    invoke<FileDiff[]>("diff_tex", { path: p.path, a: base, b: "work" }),
    invoke<Heading[]>("outline", { path: p.path, rev: "work", main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]),
  ]);
  return changesOf(files.filter((f) => f.lines.length), outline).changes;
}

/** The last page of `pdf`, the build before, that has an edit; 0 if none is found. All the edits, not only the newest:
 * the pages after it are not drawn again, and would lose their marks. */
export async function lastEdited(p: Project, pdf: string) {
  const { spans } = await placesIn({ path: p.path, changes: await edits(p) }, 1, pdf);
  return Math.max(0, ...spans.map((s) => s.page));
}

/** What `compile` draws on the fresh `pdf`: the words that differ from the text as it was before the agent. `shown`
 * is for when it is on screen. */
// shortcut: what the user types after the agent started is marked too; diff against a snapshot per run if that confuses
export async function agentMarks(p: Project, pdf: string): Promise<{ deco?: Deco; shown: () => void }> {
  const none = { shown: () => void ($("agentmarks").hidden = true) };
  try {
    const changes = await edits(p);
    if (!changes.length) return none;
    const deco = await marksIn({ path: p.path, changes, cards: [], cur: -1 }, 1, pdf);
    return {
      deco,
      shown: () => {
        const on = marked();
        $("agentmarks").hidden = !on.length;
        $("agentnext").textContent = `Agent's edits ${on.length}`;
        const fresh = on.find((n) => !known.has(says(changes[n])));
        changes.forEach((c) => known.add(says(c)));
        at = -1;
        if (fresh !== undefined && agentBusy(p.path)) reveal($("pdf"), (at = fresh));
      },
    };
  } catch {
    return none; // the snapshot is gone, or no SyncTeX data: the PDF is shown without marks
  }
}
$("agentnext").onclick = () => {
  const on = marked();
  $("pdf").querySelectorAll(".marks .on").forEach((m) => m.classList.remove("on"));
  if (on.length) reveal($("pdf"), (at = on.find((n) => n > at) ?? on[0]));
};
$("agentseen").onclick = () => {
  if (project) localStorage.setItem(unreviewedKey(project.path), "1");
  $("pdf").querySelectorAll(".marks").forEach((m) => m.remove());
  $("agentmarks").hidden = true;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** While the agent works in `p`: shows the open file as it is edited and, if the user wants that, builds the PDF again. */
async function follow(p: Project, base: string) {
  const now = () => invoke<FileDiff[]>("diff_tex", { path: p.path, a: base, b: "work" }).then((d) => JSON.stringify(d), () => "");
  for (let last = await now(); agentBusy(p.path); await wait(1500)) {
    const text = await now();
    if (text === last || !agentBusy(p.path) || !isOpen(p)) continue;
    await fromDisk();
    // not over a build that runs or a Compare being read; the change is still there the next time
    if (!build.checked || !$("cmp").hidden || $<HTMLButtonElement>("compile").disabled) continue;
    last = text;
    if (!(await compileEdited(p).catch(() => false))) await compile(false, "The agent is working");
  }
}

// said each time: the mode can change in the middle of a conversation
const PLAN = "[Plan mode: you can read this project but not change it. Say what you would change, where and why, as a short numbered plan, and what you need to know first.]\n\n";
const BUILD = "[Build mode: edit the files as asked.]\n\n";
const BACKLOG = "[If .overtree/backlog.md exists, read it before anything else in the project: it says what the project is, how things stand and what not to try. Never do what stands under \"Dropped\", and take nothing under \"Outdated\" for true.";
const KEEP = " Before you finish, bring it up to date with what you did or learned, by the rules at its top. Do not create it, and leave the other files in .overtree alone.";

async function ask(p: Project, agent: AgentId, text: string) {
  if (running) return;
  if (syncing) return status("A sync is running: ask in a moment", true);
  running = p.path; // before the first wait: from here on no sync starts
  const { path } = p;
  const plan = mode.value === "plan";
  const chat = chatOf(path);
  const key = unreviewedKey(path);
  const had = localStorage.getItem(key);
  let failed = false;
  let part: { id: string; row: HTMLElement } | null = null;
  const draw = (e: AgentEvent) => {
    if (e.kind === "session") return void (chat.sessions[agent] = e.id);
    if (e.kind === "text" && e.part && part?.id === e.part) return part.row.append(e.text);
    const row = el("div", e.kind, e.text);
    part = e.kind === "text" && e.part ? { id: e.part, row } : null;
    failed ||= e.kind === "error";
    add(path, row);
  };
  try {
    paintAgent();
    await save(); // the agent reads the disk
    const prompt = (plan ? PLAN : BUILD) + BACKLOG + (plan ? "" : KEEP) + "]\n\n" + text + place();
    add(path, el("div", "you", text));
    msg.value = "";
    // an earlier turn's snapshot stays: all its edits are marked until a sync or until the user hides them
    const base = plan ? "1" : had && had !== "1" ? had : await invoke<string>("agent_snapshot", { path }).catch(() => "1");
    if (!plan) localStorage.setItem(key, base); // before it starts: should the app die meanwhile, half an edit is not published
    if (base !== "1") follow(p, base).catch(() => {});
    await noteBacklogChange(p, "file"); // what was changed by hand before is not the agent's
    const onLine = new Channel<string>();
    onLine.onmessage = (l) => readLine(agent, l, path).forEach(draw);
    const r = await invoke<{ changed: boolean; error: string | null }>("agent_run", { path, agent, plan, model: model.value.trim() || null, session: chat.sessions[agent] ?? null, prompt, onLine }).catch((e) => ({ changed: false, error: String(e) }));
    await noteBacklogChange(p, "agent");
    if (r.error && !failed) draw({ kind: "error", text: r.error });
    if (!r.changed && !plan) had === null ? localStorage.removeItem(key) : localStorage.setItem(key, had);
    if (plan && !r.error) {
      const row = el("div");
      const go = () => {
        mode.value = "build";
        localStorage.setItem("agentmode", "build");
        row.remove(); // once
        chat.rows = chat.rows.filter((x) => x !== row);
        ask(p, agent, "Carry out the plan.").catch(fail);
      };
      row.append(Object.assign(el("button", "primary", "Carry out the plan"), { onclick: () => !running && go(), title: "Switches to Build: the agent then edits the files" }));
      add(path, row);
    } else if (r.changed) {
      const row = el("div");
      row.append(Object.assign(el("button", "", "Review changes"), { onclick: () => void enterCompare(), title: "Everything not committed yet, against the last commit. A file can be put back from there." }));
      add(path, row);
    }
    running = null;
    if (plan || !r.changed || !isOpen(p)) return;
    const note = await afterGit(p);
    refreshGit();
    const said = `The agent changed files${note ? `. ${note}` : ""}`;
    if (build.checked) compile(false, said).catch(() => {});
    else status(`${said}. Compile shows them in the PDF`);
  } finally {
    running = null;
    paintAgent();
    armAuto(); // the badge says that it waits
  }
}
