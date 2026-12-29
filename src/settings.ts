// The Settings window: every account and token overtree uses, what is connected, and what the AI assistant has used.
// Tokens never come here from the backend, only the names of what has one.
import "./settings.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { forgetToken, overleafOn, overleafSignOut } from "./account";
import { money, short, since, tally, until, type Row, type Used } from "./usage";
import type { Project } from "./types";
import { el } from "./util";
import { project } from "./editor";
import { explainNoGit } from "./move";
import { armAuto, autoBox, habits } from "./sync";

type Limits = { name: string; windows: { label: string; percent: number; resets: string | number | null }[]; note: string };
type Agent = { name: string; path: string | null; signed_in: boolean | null; detail: string };
const AGENTS: Record<string, [string, string]> = { claude: ["Claude Code", "claude auth login"], codex: ["Codex", "codex login"], agy: ["Antigravity", "agy login"], opencode: ["OpenCode", "opencode auth login"] };

let dlg: HTMLDialogElement | null = null;
let round = 0; // an answer to an older look is dropped
let days = 30;

const button = (label: string, onclick: () => void, title = "") => Object.assign(el("button", "", label), { type: "button", title, onclick });
const say = (text: string, bad = false) => {
  const note = dlg!.querySelector<HTMLElement>(".pl-note")!;
  note.textContent = text;
  note.className = `pl-note ${bad ? "error" : "muted"}`;
};
/** Does `job`, says what it says, and looks at everything again. If it failed all stays, a pasted token too. */
const act = (job: () => Promise<string>) => async () => {
  try {
    say(await job());
  } catch (e) {
    return say(String(e), true);
  }
  await accounts();
};
/** Runs `paint`, which makes rows anew, and puts the focus back in its row if that took it away. */
function keepFocus(paint: () => void) {
  const at = document.activeElement;
  const name = at?.closest<HTMLElement>(".settings .pl-row")?.dataset.name;
  paint();
  if (name && document.activeElement !== at) [...dlg!.querySelectorAll<HTMLElement>(".pl-row")].find((r) => r.dataset.name === name)?.querySelector("button")?.focus();
}

let tab: (at: number) => void;
/** `at`: the tab to open it at, else the one it was left at. */
export async function openSettings(at?: number) {
  if (!dlg) build();
  if (at !== undefined) tab(at);
  say("");
  commits();
  dlg!.showModal();
  await Promise.all([accounts(), usage(), dlg!.querySelector<HTMLElement>(".st-usage")!.hidden ? null : limits()]);
}

function build() {
  dlg = el("dialog", "plugins settings");
  dlg.setAttribute("aria-label", "Settings");
  const head = el("div", "pl-head");
  const tabs = ["Accounts", "AI usage", "Commit and sync"].map((name, i) => button(name, () => tab(i)));
  head.append(el("h2", "", "Settings"), ...tabs, el("span", "sp"), Object.assign(button("Close", () => dlg!.close()), { className: "quiet" }));
  const body = el("div", "pl-body");
  const parts = [el("div", "st-accounts"), el("div", "st-usage"), el("div", "st-commits")];
  parts[1].append(el("div", "st-spent"), el("div", "st-limits"), el("div", "st-counted"));
  body.append(...parts);
  tab = (at: number) => {
    parts.forEach((p, i) => (p.hidden = i !== at));
    tabs.forEach((b, i) => b.setAttribute("aria-pressed", String(i === at)));
    say("");
    if (at === 1) void limits();
  };
  dlg.append(head, Object.assign(el("p", "pl-note muted"), { role: "status" }), body);
  dlg.addEventListener("click", (e) => e.target === dlg && dlg!.close()); // a click on the backdrop
  document.body.append(dlg);
  tab(0);
  listen("overleaf-connected", () => dlg!.open && !dlg!.querySelector("form") && accounts()).catch(() => {}); // not while a token is being pasted
}

// ---- commit and sync by itself ----

/** A box to switch something on with, the time after which it happens, and what it does. */
function habit(name: string, on: boolean, off: string, turn: (on: boolean) => void, times: [number, string][], now: number, choose: (n: number) => void, about: string) {
  const row = el("div", "card pl-row");
  const [top, label] = [el("div", "pl-top"), el("label", "pl-on")];
  const box = Object.assign(el("input"), { type: "checkbox", checked: on, disabled: !!off, onchange: () => (turn(box.checked), commits()) });
  const time = Object.assign(el("select"), { onchange: () => choose(Number(time.value)) });
  time.setAttribute("aria-label", `${name}: after how long`);
  time.append(...times.map(([n, text]) => new Option(text, String(n))));
  time.value = String(now);
  label.append(box, ` ${name}`);
  top.append(label, el("span", "sp"), el("span", "muted", "after"), time, el("span", "muted", "without typing"));
  row.append(top, el("span", "muted pl-desc", off || about));
  return row;
}

function commits() {
  dlg!.querySelector(".st-commits")!.replaceChildren(
    habit("Autosave to history", habits.autosave, "", (on) => (habits.autosave = on), [[10, "10 seconds"], [30, "30 seconds"], [60, "1 minute"], [120, "2 minutes"], [300, "5 minutes"]], habits.seconds, (n) => (habits.seconds = n),
      "Keeps your files as they are at that moment, in every project, on this computer only. Compare lists the autosaves, to look at or to restore. They are no commits of your branch, and nothing sends them."),
    habit("Auto-sync this project", autoBox.checked && !!project, project ? "" : "Open a project first: Auto-sync is switched on for each project.", (on) => on !== autoBox.checked && autoBox.click(), [[1, "1 minute"], [2, "2 minutes"], [5, "5 minutes"], [10, "10 minutes"], [30, "30 minutes"]], habits.minutes, (n) => ((habits.minutes = n), armAuto()),
      "Commits, gets your co-authors' work and sends yours, as the Sync button does. Your unfinished text is sent too. The time counts for every project."),
  );
}

// ---- accounts ----

/** One account: its name, whether it is connected (null: not known), more about it, and what can be done. */
function account(name: string, on: boolean | null, state: string, about: string, ...acts: HTMLElement[]) {
  const row = el("div", "card pl-row");
  row.dataset.name = name;
  const top = el("div", "pl-top");
  top.append(el("b", "", name), el("span", on ? "st-on" : "muted", `${on ? "✓ " : ""}${state}`), el("span", "sp"), ...acts);
  row.append(top);
  if (about) row.append(el("span", "muted pl-desc", about));
  return row;
}

/** Puts a field for a token under `row`; `save` gets what was pasted. */
function askToken(row: HTMLElement, host: string, save: (token: string) => Promise<string>) {
  if (row.querySelector("form")) return;
  const form = el("form", "row");
  const field = Object.assign(el("input"), { type: "password", required: true, placeholder: "Paste the token", autocomplete: "off" });
  field.setAttribute("aria-label", `Token for ${host}`);
  form.append(field, Object.assign(el("button", "primary", "Save"), { type: "submit" }), button("Get a token", () => void invoke("open_token_page", { host }).catch((e) => say(String(e), true)), "Opens the page where it is made"));
  form.onsubmit = (e) => {
    e.preventDefault();
    void act(() => save(field.value))();
  };
  row.append(form);
  field.focus();
}

const hostOf = (url: string) => {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.hostname : ""; // ssh has its own keys
  } catch {
    return "";
  }
};

async function accounts() {
  const mine = ++round;
  const box = dlg!.querySelector(".st-accounts")!;
  const [saved, projects, zotero, signedIn] = await Promise.all([
    invoke<string[]>("git_token_hosts").catch(() => [] as string[]),
    invoke<Project[]>("list_projects").catch(() => [] as Project[]),
    invoke<boolean>("zotero_connected").catch(() => null), // null: this build has no Zotero
    invoke<boolean>("overleaf_saved").catch(() => false),
  ]);
  if (mine !== round) return;
  const connect = (label: string) => button(label, act(async () => (await invoke("overleaf_connect"), "")));
  const signOut = button("Sign out…", act(overleafSignOut));
  const noGit = () => button("No paid plan?", () => (dlg!.close(), explainNoGit()), "What works without Overleaf's git access, and how to move to GitHub");
  const overleaf = overleafOn()
    ? account("Overleaf", true, "Connected", "Reads who edited each project, and Overleaf's own versions for Compare.", noGit(), signOut)
    : signedIn
      ? account("Overleaf", null, "Sign-in saved", "Overleaf has not confirmed it since OverTree started.", connect("Sign in again"), noGit(), signOut)
      : account("Overleaf", false, "Not connected", "Optional: shows who edited each project, and Overleaf's own versions in Compare.", connect("Connect"), noGit());

  const hosts = [...new Set([...saved, ...projects.map((p) => hostOf(p.url)).filter(Boolean)])].sort();
  const git = hosts.map((h) => {
    const has = saved.includes(h);
    const n = projects.filter((p) => hostOf(p.url) === h).length;
    const row: HTMLElement = account(
      h, has, has ? "Token saved" : "No token here",
      `${n === 1 ? "1 project" : `${n} projects`}.${has ? "" : " Git's own sign-in is used, if there is one; else a token is asked for when you sync."}`,
      button(has ? "Replace…" : "Add a token…", () => askToken(row, h, async (token) => (await invoke("set_token", { host: h, token }), `Saved. The next Sync with ${h} uses it.`))),
      ...(has ? [button("Forget…", act(() => forgetToken(h)))] : []),
    );
    return row;
  });

  const zot: HTMLElement[] = [];
  if (zotero !== null) {
    const row: HTMLElement = account("Zotero", zotero, zotero ? "Key saved" : "Not connected", "Keeps a project's .bib up to date from a collection.", ...(zotero
      ? [button("Disconnect", act(async () => (await invoke("zotero_disconnect"), "Zotero is disconnected. The .bib files stay as they are.")))]
      : [button("Connect…", () => askToken(row, "zotero", async (token) => {
          await invoke("set_token", { host: "zotero", token });
          await invoke("zotero_get", { path: "keys/current" }).catch(async (e) => {
            await invoke("zotero_disconnect"); // a key that does not work is not kept
            throw String(e).replace(/^ZOTERO_KEY: /, "");
          });
          return "Zotero is connected. Choose a collection with the Zotero button in a project.";
        }))]));
    zot.push(row);
  }

  const ai = el("div", "pl-body st-ai");
  const old = [...(box.querySelector(".st-ai")?.childNodes ?? [])]; // until they have answered again
  keepFocus(() => {
    ai.append(...(old.length ? old : [el("p", "muted", "Asking the agents…")]));
    box.replaceChildren(el("h3", "", "Overleaf and sources"), overleaf, ...zot, el("h3", "", "Git tokens"), ...(git.length ? git : [el("p", "muted", "No project here has an https address yet.")]), el("h3", "", "AI agents"), ai);
  });

  const found = await invoke<Agent[]>("agent_accounts").catch((e) => String(e));
  if (mine !== round) return;
  if (typeof found === "string") return ai.replaceChildren(el("p", "error", found));
  const here = found.filter((a) => a.path);
  keepFocus(() => ai.replaceChildren(
    ...here.map((a) => {
      const [name, command] = AGENTS[a.name];
      const login = a.name === "opencode" && /[\\/]\.opencode[\\/]/.test(a.path!) ? `${a.path} auth login` : command; // that one is not on the terminal's PATH
      const state = a.signed_in === null ? "Installed" : a.signed_in ? "Signed in" : "Not signed in";
      const about = [a.detail, a.signed_in === null ? "It does not say whether it is signed in." : "", a.signed_in ? "" : `To sign in, run in a terminal: ${login}`].filter(Boolean).join(" ");
      return account(name, a.signed_in, state, about, ...(a.signed_in ? [] : [button("Copy command", act(() => navigator.clipboard.writeText(login).then(() => "Copied. Paste it into a terminal.")))]));
    }),
    ...(here.length < found.length ? [el("p", "muted", `Not installed: ${found.filter((a) => !a.path).map((a) => AGENTS[a.name][0]).join(", ")}.`)] : []),
    el("p", "muted", "Each agent keeps its own sign-in, for every program on this computer. OverTree does not see its key."),
  ));
}

// ---- what the assistant used ----

let asking = false;
/** How much of each agent's plan is used, asked of the agents: what other programs used is in it too. */
async function limits() {
  if (asking) return;
  asking = true;
  const box = dlg!.querySelector(".st-limits")!;
  const title = el("h3", "", "Plan limits");
  if (!box.childNodes.length) box.replaceChildren(title, el("p", "muted", "Asking the agents…")); // else the last answer stays until the new one
  const found = await invoke<Limits[]>("agent_limits").catch((e) => String(e));
  asking = false;
  if (typeof found === "string") return box.replaceChildren(title, el("p", "error", found));
  const card = (a: Limits) => {
    const row = el("div", "card pl-row");
    row.append(el("b", "", AGENTS[a.name][0]));
    if (a.note) row.append(el("span", "muted pl-desc", a.note));
    for (const w of a.windows) {
      const left = w.resets === null ? "" : until(w.resets);
      const line = el("div", "st-limit");
      const bar = Object.assign(el("progress"), { max: 100, value: w.percent, className: w.percent >= 90 ? "full" : "" });
      bar.setAttribute("aria-label", `${AGENTS[a.name][0]}, ${w.label}: used`);
      line.append(el("span", "", w.label), bar, el("span", "", `${Math.round(w.percent)}% used`), el("span", "muted", left && `resets in ${left}`));
      row.append(line);
    }
    return row;
  };
  box.replaceChildren(title, ...(found.length ? found.map(card) : [el("p", "muted", "No agent is installed.")]), el("p", "muted", "From the agents themselves, for the whole account: what you used outside OverTree counts too."));
}

/** A table of what was used, one row for each of `rows`. */
function table(title: string, rows: [string, Used][]) {
  const t = el("table");
  const line = (tag: "th" | "td", cells: string[], hint = "") => {
    const tr = Object.assign(el("tr"), { title: hint });
    tr.append(...cells.map((c) => el(tag, "", c)));
    return tr;
  };
  t.append(
    line("th", [title, "Runs", "Tokens read", "Written", "API price"]),
    ...rows.map(([name, u]) => line("td", [name, String(u.runs), short(u.in + u.cached), short(u.out), money(u.usd)], `Read: ${u.in.toLocaleString()} new, ${u.cached.toLocaleString()} from the provider's cache (cheaper)`)),
  );
  return t;
}

const SPANS: [string, number][] = [["Today", 1], ["Last 7 days", 7], ["Last 30 days", 30], ["Last year", 365]];
/** What overtree itself used: the sums first, and below the plan limits, on what. */
async function usage() {
  const rows: Row[] = await invoke<string>("plugin_storage_get", { id: "assistant" }).then((s) => JSON.parse(s).usage ?? [], () => []);
  const sums = el("div", "st-tables");
  sums.append(table("Period", SPANS.map(([name, n]) => [name, tally(rows, since(n), () => "").all])));
  dlg!.querySelector(".st-spent")!.replaceChildren(
    el("h3", "", "Spent by OverTree"),
    sums,
    el("p", "muted", "Only what you asked in OverTree, counted from the first message with this version. The API price is what these tokens would cost without a subscription, by the agent's own figure; with one you do not pay it. “—”: the agent names no price, and sums leave it out. A run you stopped can be missing or too low."),
  );

  const span = Object.assign(el("select"), { onchange: () => ((days = Number(span.value)), paint()) });
  span.setAttribute("aria-label", "Which days");
  span.append(...SPANS.map(([name, n]) => new Option(name, String(n))));
  span.value = String(days);
  const head = el("div", "row");
  head.append(el("h3", "", "What OverTree spent it on"), el("span", "sp"), span);
  const out = el("div", "st-tables");
  dlg!.querySelector(".st-counted")!.replaceChildren(head, out);

  function paint() {
    const by = (title: string, key: (r: Row) => string) => table(title, tally(rows, since(days), key).by);
    if (!tally(rows, since(days), () => "").all.runs) return out.replaceChildren(el("p", "muted", "Nothing in these days."));
    out.replaceChildren(
      by("Model", (r) => `${r.model === "default" ? "Default model" : r.model} · ${AGENTS[r.agent]?.[0] ?? r.agent}`),
      by("Task", (r) => r.task),
      by("Project", (r) => r.project),
    );
  }
  paint();
}
