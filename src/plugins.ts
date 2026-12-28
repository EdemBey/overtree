// The Plugins window: what is installed, what the registry (the plugins/ folder of the overtree repository, read from
// GitHub) offers, and the buttons to install, update, remove, switch on and off, and load one from a folder of your own.
// Running them is src/pluginHost.ts.
import "./plugins.css";
import { invoke } from "@tauri-apps/api/core";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { $, el, say } from "./util";
import { sync, reload, type Installed, type Manifest } from "./pluginHost";
import { capabilitiesOf, compareVersions, describe, ordered } from "./pluginRpc";

type Entry = Manifest & { files: { path: string; size: number; sha256: string }[] };
let list: Installed[] = [];
let offered: Entry[] | null = null; // null: the registry could not be read
let offline = "";
let busy = "";
let dlg: HTMLDialogElement | null = null;

const wants = (m: Manifest) => ordered(capabilitiesOf(m));
/** What the user is shown a plugin can do, one line each. */
const bullets = (caps: string[]) => (caps.length ? caps.map((c) => `• ${describe(c)}`).join("\n") : "• Nothing from your projects or computer");
const ALSO = "Besides that it can draw in its own pane, write in the status bar, and keep up to 1 MB of its own settings.";
/** Whether the registry has a newer version than the installed one (a plugin the list does not know has none). */
const newer = (e: Entry | undefined, p: Installed | undefined) => !!e && !!p?.manifest && !p.dev && compareVersions(e.version, p.manifest.version) > 0;

// ---- the daily check: it only tells ----
const DAY = 86_400_000;
function badge(n: number) {
  const b = $("plugbtn");
  b.textContent = n ? `Plugins · ${n}` : "Plugins";
  b.title = n ? `${n === 1 ? "A plugin has" : `${n} plugins have`} an update. Open Plugins to see it.` : "Install, update and remove plugins";
}
async function dailyCheck() {
  try {
    if (Date.now() - Number(localStorage.getItem("plugins-checked") ?? 0) < DAY) return;
    const [have, entries] = await Promise.all([sync(), invoke<Entry[]>("plugins_registry")]);
    localStorage.setItem("plugins-checked", String(Date.now()));
    const n = have.filter((p) => newer(entries.find((e) => e.id === p.id), p)).length;
    badge(n);
    if (n) say(`${n === 1 ? "A plugin has" : `${n} plugins have`} an update: open Plugins to install it.`);
  } catch {
    // offline, or storage off: it asks again next start
  }
}

// ---- the window ----
export async function openPlugins() {
  if (!dlg) build();
  dlg!.showModal();
  await load();
}

async function load() {
  busy = "Reading the list…";
  paint();
  [list, offered, offline] = [await sync(), null, ""];
  try {
    offered = await invoke<Entry[]>("plugins_registry");
    localStorage.setItem("plugins-checked", String(Date.now()));
  } catch (e) {
    offline = String(e);
  }
  busy = "";
  badge(offered ? list.filter((p) => newer(offered!.find((e) => e.id === p.id), p)).length : 0);
  paint();
}

function build() {
  dlg = el("dialog", "plugins");
  dlg.setAttribute("aria-label", "Plugins");
  dlg.append(el("div", "pl-head"), el("p", "pl-note"), el("div", "pl-body"));
  dlg.addEventListener("click", (e) => e.target === dlg && dlg!.close()); // a click on the backdrop
  document.body.append(dlg);
}

/** Runs `job` with every button of the window off, and shows what it says it is doing. */
async function work(what: string, job: () => Promise<unknown>) {
  busy = what;
  paint();
  try {
    await job();
    list = await sync();
  } catch (e) {
    await confirm(String(e), { title: "Plugins", kind: "error", okLabel: "OK" }).catch(() => {});
  } finally {
    busy = "";
    paint();
  }
}

/** Asks about `m`'s permissions; the install goes on only with a yes. */
const consent = (title: string, m: Manifest, intro: string, caps = wants(m), ok = "Install") =>
  confirm(`${m.name} ${m.version}, by ${m.author}\n\n${m.description}\n\n${intro}\n${bullets(caps)}\n\n${ALSO}`, { title, kind: "info", okLabel: ok, cancelLabel: "Cancel" }).catch(() => false);

/** Installs or updates from the registry. The backend says if the plugin asks for more than the user allowed before. */
async function install(e: Entry, fresh: boolean) {
  let accept: string[] = [];
  if (fresh) {
    if (!(await consent(`Install ${e.name}?`, e, "It will be able to:"))) return;
    accept = wants(e);
  }
  await work(`${fresh ? "Installing" : "Updating"} ${e.name}…`, async () => {
    for (let round = 0; ; round++) {
      try {
        return void (await invoke("plugin_install", { id: e.id, accept }));
      } catch (err) {
        const more = /^CONSENT: (.*)$/.exec(String(err))?.[1];
        if (!more || round) throw err;
        busy = "";
        paint();
        if (!(await consent(`${e.name} asks for more`, e, "This version also wants to:", more.split(", "), "Allow and update"))) return;
        accept = more.split(", ");
      }
    }
  });
}

async function updateAll() {
  const todo = (offered ?? []).filter((e) => newer(e, list.find((p) => p.id === e.id)));
  let asked = 0;
  await work("Updating…", async () => {
    for (const e of todo) {
      busy = `Updating ${e.name}…`;
      paint();
      await invoke("plugin_install", { id: e.id, accept: [] }).catch((err) => {
        if (!String(err).startsWith("CONSENT")) throw err;
        asked++; // it wants more than before: that is for the user to answer, on its own row
      });
    }
  });
  if (asked) say(`${asked === 1 ? "One plugin asks" : `${asked} plugins ask`} for more than before: press Update on ${asked === 1 ? "it" : "each"} to see what.`);
}

const remove = async (p: Installed) => {
  const name = p.manifest?.name ?? p.id;
  const sure = await confirm(p.dev ? `${name} is no longer loaded. Its folder stays where it is.` : `${name} and the settings it saved are removed from this computer. Your projects are not touched.`, { title: `Remove ${name}?`, kind: "warning", okLabel: "Remove", cancelLabel: "Keep" }).catch(() => false);
  if (sure) await work(`Removing ${name}…`, () => invoke("plugin_remove", { id: p.id }));
};

/** A plugin of your own, from a folder. Nobody has looked at it, and it says so wherever it shows. */
async function fromFolder() {
  const dir = await open({ directory: true, title: "Choose the plugin's folder (the one with plugin.json in it)" }).catch(() => null);
  if (typeof dir !== "string") return;
  await work("Reading the folder…", async () => {
    const m = await invoke<Manifest>("plugin_peek", { path: dir });
    const yes = await consent(`Load ${m.name} from this folder?`, m, `Nobody has reviewed this plugin: it is read from ${dir}, and again each time you press Reload. It will be able to:`, wants(m), "Load it");
    if (!yes) return;
    await invoke("plugin_load_dev", { path: dir, accept: wants(m) });
  });
}

/** Reads a developer's folder again. A manifest that now wants more is asked about. */
async function reloadDev(p: Installed) {
  await work(`Reloading ${p.manifest?.name ?? p.id}…`, async () => {
    const m = await invoke<Manifest>("plugin_peek", { path: p.path });
    const more = wants(m).filter((c) => !p.granted.includes(c));
    if (more.length && !(await consent(`${m.name} asks for more`, m, "This version also wants to:", more, "Allow and reload"))) return;
    await invoke("plugin_load_dev", { path: p.path, accept: more });
    await sync();
    await reload(p.id);
  });
}

// ---- drawing ----
function row(id: string): HTMLElement {
  const [p, e] = [list.find((x) => x.id === id), offered?.find((x) => x.id === id)];
  const m = p?.manifest ?? e!;
  const card = el("div", "pl-row card");
  const top = el("div", "pl-top");
  const upd = newer(e, p) ? e : undefined;
  top.append(el("b", "", m.name), el("span", "muted", p?.manifest ? `v${p.manifest.version}${upd ? ` → v${upd.version}` : ""}` : `v${m.version}`), el("span", "muted", `by ${m.author}`));
  if (p?.dev) top.append(Object.assign(el("span", "pl-tag", "not reviewed"), { title: `Loaded from ${p.path}. Nobody has looked at this plugin.` }));
  top.append(el("span", "sp"));
  if (p && !p.error) {
    const on = Object.assign(el("input"), { type: "checkbox", checked: p.enabled, disabled: !!busy, title: "Switched off, a plugin does not run and has no button in the project" });
    on.onchange = () => void work(`${on.checked ? "Switching on" : "Switching off"} ${m.name}…`, () => invoke("plugin_set_enabled", { id, enabled: on.checked }));
    const sw = el("label", "pl-on");
    sw.append(on, " On");
    top.append(sw);
  }
  card.append(top, el("div", "pl-desc", m.description));
  const caps = wants(m);
  card.append(el("div", "pl-caps muted", caps.length ? `Can: ${caps.map((c) => describe(c).replace(/^./, (x) => x.toLowerCase())).join(" · ")}` : "Asks for no permissions"));
  if (p?.error) card.append(el("div", "error", p.error));
  if (m.homepage) card.append(Object.assign(el("div", "pl-caps muted"), { title: m.homepage, textContent: m.homepage }));
  const acts = el("div", "pl-acts");
  const button = (label: string, run: () => void, cls = "") => acts.append(Object.assign(el("button", cls, label), { type: "button", disabled: !!busy, onclick: run }));
  if (!p && e) button("Install", () => void install(e, true), "primary");
  if (upd) button(`Update to v${upd.version}`, () => void install(upd, false), "primary");
  if (p?.dev) button("Reload", () => void reloadDev(p));
  if (p) button("Remove", () => void remove(p));
  if (p && !p.dev && offered && !e) acts.append(el("span", "muted", "No longer in the list"));
  card.append(acts);
  return card;
}

function paint() {
  const d = dlg!;
  const head = d.querySelector<HTMLElement>(".pl-head")!;
  const body = d.querySelector<HTMLElement>(".pl-body")!;
  const note = d.querySelector<HTMLElement>(".pl-note")!;
  const button = (label: string, run: () => void, title: string, cls = "") => Object.assign(el("button", cls, label), { type: "button", disabled: !!busy, onclick: run, title });
  const updates = (offered ?? []).filter((e) => newer(e, list.find((p) => p.id === e.id))).length;
  head.replaceChildren(
    el("h2", "", "Plugins"),
    el("span", "sp"),
    ...(updates ? [button(`Update all (${updates})`, () => void updateAll(), "Install the newer version of every plugin that has one. One that asks for more than before waits for your answer.", "primary")] : []),
    button("Refresh list", () => void load(), "Read the list of plugins again"),
    button("Load from a folder…", () => void fromFolder(), "Run a plugin you are writing, from its own folder. It is read again when you press Reload."),
    Object.assign(el("button", "quiet", "Close"), { type: "button", onclick: () => d.close() }),
  );
  note.className = `pl-note ${offline ? "error" : "muted"}`;
  note.textContent = busy || (offline ? "The plugin list can't be read (are you offline?). These are the plugins on this computer." : "");
  note.title = offline;
  const mine = list.map((p) => p.id);
  const more = (offered ?? []).map((e) => e.id).filter((id) => !mine.includes(id));
  const section = (title: string, rows: string[], empty: string) => [el("h3", "", title), ...(rows.length ? rows.map(row) : [el("p", "muted", empty)])];
  body.replaceChildren(
    ...section("Installed", mine, "None yet."),
    ...(offered ? section("Available", more, "Everything in the list is installed.") : []),
  );
}

$("plugbtn").onclick = $("plugbtn2").onclick = () => void openPlugins();
dailyCheck();
