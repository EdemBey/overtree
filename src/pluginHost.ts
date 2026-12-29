// Runs the plugins that are switched on. A plugin's code never runs in this page, whose invoke() reaches the whole
// backend: each plugin gets a frame of its own, sandboxed (no allow-same-origin: it has no origin and cannot see this
// page) and with a strict policy (src/pluginFrame.ts). The only way out of the frame is a MessageChannel that this
// file makes for it, and every call that comes in is checked here against what the user allowed, and once more in the
// backend (src-tauri/src/plugins.rs) before it touches a file or starts a program.
import { Channel, invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import { $, dark, el, oops } from "./util";
import { noteBacklogChange, startBacklog } from "./backlog";
import { enterCompare } from "./compareView";
import { editRun } from "./edits";
import { editSplit } from "./layout";
import { refitPdfs } from "./pdf";
import { asset, dirty, file, openFile, project, save, view } from "./editor";
import { openAsset, SHOWN } from "./viewer";
import { afterGit, refreshGit } from "./sync";
import { frameDoc, themeCss } from "./pluginFrame";
import { allow, API } from "./pluginRpc";

export type Manifest = { id: string; name: string; version: string; api: number; description: string; author: string; homepage?: string; main: string; style?: string; place?: string; permissions: string[]; env: string[] };
export type Installed = { id: string; manifest: Manifest | null; enabled: boolean; granted: string[]; dev: boolean; path: string | null; error: string | null };
type Source = { manifest: Manifest; main: string; style: string | null };
/** One running plugin. */
type Live = { id: string; name: string; version: string; granted: string[]; frame: HTMLIFrameElement; bar: boolean; doc?: unknown; port?: MessagePort; calls: number; storing: Promise<unknown> };

const live = new Map<string, Live>();
let installed: Installed[] = [];
let active: string | null = null; // the plugin whose frame the pane shows

/** What the plugin can see of the editor. The project's folder only if it may start programs: those know it anyway. */
function snapshot(granted: string[]) {
  const sel = project && file ? view.state.selection.main : null;
  return project
    ? { name: project.name, folder: granted.some((c) => c.startsWith("run:")) ? project.path : null, main: $<HTMLSelectElement>("mainsel").value || null, file: file || null, fromLine: sel ? view.state.doc.lineAt(sel.from).number : null, toLine: sel ? view.state.doc.lineAt(sel.to).number : null }
    : null;
}

/** The app's colours and fonts, by their CSS names, so that a plugin can look like the app, light or dark. */
const VARS = ["--bg", "--surface", "--well", "--border", "--fg", "--muted", "--tint", "--accent", "--accent-fg", "--accent-soft", "--danger", "--ok", "--add", "--del", "--font", "--mono", "--radius", "--radius-lg", "--control", "--s1", "--s2", "--s3", "--s4"];
function theme(): Record<string, string> {
  const css = getComputedStyle(document.documentElement);
  return { "color-scheme": dark.matches ? "dark" : "light", ...Object.fromEntries(VARS.map((v) => [v, css.getPropertyValue(v).trim()])) };
}

const need = <T,>(v: T | null | undefined): T => v ?? (() => { throw new Error("No project is open"); })();
/** The plugin reads and writes what is on disk: what the user typed and not yet saved goes there first. */
const flush = () => (dirty ? save() : Promise.resolve());

async function dispatch(L: Live, rid: number, m: string, a: any[]): Promise<unknown> {
  const { id } = L;
  switch (m) {
    case "project":
      return snapshot(L.granted);
    case "programs":
      return invoke("plugin_programs", { id });
    case "install": {
      const yes = await confirm(`${L.name} asks to install ${a[0]}.\n\nOverTree downloads its newest release from GitHub (about 130 MB), checks it, and puts it in the .opencode folder of your home folder.`, { title: `Install ${a[0]}?`, kind: "info", okLabel: "Install", cancelLabel: "Cancel" });
      return yes ? invoke("plugin_install_program", { id, program: a[0] }) : null;
    }
    case "backlog":
      return (await invoke<{ text: string }>("backlog_read", { path: need(project).path })).text;
    case "compare":
      need(project);
      return enterCompare().then(() => null);
    case "files.list":
      await flush();
      return invoke("plugin_files", { id, path: need(project).path });
    case "files.read":
      await flush();
      return invoke("plugin_read", { id, path: need(project).path, rel: a[0] });
    case "files.picture":
      return invoke("plugin_picture", { id, path: need(project).path, rel: a[0] });
    case "link": {
      // what a project's text talked an agent into may be in the address: nothing opens before the user has seen it
      const url = new URL(a[0]).href; // as it is opened: letters that only look like others show for what they are
      const yes = await confirm(`${L.name} asks to open this page in your browser:\n\n${url}`, { title: "Open the link?", kind: "info", okLabel: "Open", cancelLabel: "Cancel" });
      if (yes) await invoke("open_link", { url });
      return null;
    }
    case "files.write": {
      const p = need(project);
      await flush();
      await invoke("plugin_write", { id, path: p.path, rel: a[0], text: a[1] });
      await changed(p.path);
      return null;
    }
    case "run": {
      const p = need(project);
      await flush();
      const onLine = new Channel<string>();
      onLine.onmessage = (line) => L.port?.postMessage({ ev: "line", id: rid, line });
      const [args, opts] = [a[1] ?? [], a[2] ?? {}];
      const go = async () => {
        const r = await invoke<{ changed: boolean }>("plugin_run", { id, path: p.path, program: a[0], args, stdin: opts.stdin ?? "", env: opts.env ?? {}, edits: !!opts.edits, onLine });
        await new Promise((done) => setTimeout(done, 50)); // shortcut: a Channel's last lines can come after the command's answer; give them a moment, since the plugin ends its run with the answer
        return r;
      };
      if (opts.backlog) await startBacklog(p);
      if (opts.edits) return editRun(p, opts.rebuild !== false, go);
      if (opts.backlog) await noteBacklogChange(p, "file"); // what was changed by hand before is not the program's
      const r = await go();
      if (opts.backlog) await noteBacklogChange(p, "agent");
      await changed(p.path);
      return r;
    }
    case "stop":
      return invoke("plugin_stop", { id });
    case "editor.open":
      need(project);
      return (SHOWN.test(a[0]) ? openAsset(a[0]) : openFile(a[0], a[1])).then(() => null);
    case "editor.get": {
      if (!project || !file || asset) return null;
      L.doc = view.state.doc;
      const { from, to } = view.state.selection.main;
      return { file, text: view.state.doc.toString(), from, to };
    }
    case "editor.replace": {
      const [from, to, insert, select] = a as [number, number, string, [number, number]?];
      if (!project || !file || asset) throw new Error("No text is open");
      if (view.state.readOnly) throw new Error("A sync is merging this file: try again in a moment");
      if (L.doc !== view.state.doc) throw new Error("The text has changed since editor.get: get it again"); // the places are of that text
      if (to > view.state.doc.length) throw new Error("That place is after the end of the text");
      const text = view.state.toText(insert);
      const end = view.state.doc.length - (to - from) + text.length;
      const [anchor, head] = (select ?? [from + text.length, from + text.length]).map((n) => Math.min(n, end));
      view.dispatch({ changes: { from, to, insert: text }, selection: { anchor, head }, scrollIntoView: true, userEvent: "input" });
      L.doc = view.state.doc;
      view.focus(); // the typing goes on there
      return null;
    }
    case "status": {
      const s = $("status"); // not util's status(): an error there would count as a failed sync for Auto-sync
      s.textContent = s.title = `${L.name}: ${a[0]}`;
      s.className = a[1] ? "error" : "";
      return null;
    }
    case "storage.get":
      return (await stored(id))[a[0]] ?? null;
    case "storage.set": {
      const next = L.storing.then(async () => {
        const all = await stored(id);
        if (a[1] === undefined) delete all[a[0]];
        else all[a[0]] = JSON.parse(JSON.stringify(a[1])); // what the plugin gave must be JSON
        await invoke("plugin_storage_set", { id, json: JSON.stringify(all) });
      });
      L.storing = next.catch(() => {}); // the next write goes after this one, whether it worked or not
      await next;
      return null;
    }
    case "pane.close":
      closePane();
      return null;
    default:
      throw new Error("no such call");
  }
}
const stored = async (id: string): Promise<Record<string, unknown>> => JSON.parse(await invoke<string>("plugin_storage_get", { id }));

/** Files were changed by a plugin (written, or by a program it ran) in the project at `path`: the editor shows them. */
async function changed(path: string) {
  if (project?.path !== path) return;
  await afterGit(project);
  refreshGit();
}

async function serve(L: Live, d: unknown) {
  const { id, m, a } = (d ?? {}) as { id: number; m: string; a: unknown[] };
  if (!Number.isInteger(id) || typeof m !== "string" || !Array.isArray(a)) return;
  const reply = (r: object) => L.port?.postMessage({ id, ...r });
  if (L.calls >= 64) return reply({ err: "too many calls at once" });
  L.calls++;
  try {
    allow(L.granted, m, a);
    reply({ v: await dispatch(L, id, m, a) ?? null });
  } catch (e) {
    reply({ err: e instanceof Error ? e.message : String(e) });
  } finally {
    L.calls--;
  }
}

// The handshake: a frame says it is ready, and gets one end of a new channel. Who says it is told by the frame's
// window (`source`), which the page cannot fake: a frame cannot speak for another.
window.addEventListener("message", (e) => {
  const L = [...live.values()].find((l) => l.frame.contentWindow === e.source);
  const d = e.data as { ot?: string; code?: string } | null;
  // the app's three shortcuts pressed in the pane, and no other key: a plugin could send these as well
  if (L && d?.ot === "key" && ["KeyB", "KeyX", "Comma"].includes(d.code!)) window.dispatchEvent(new KeyboardEvent("keydown", { code: d.code, key: d.code === "Comma" ? "," : "", ctrlKey: true, shiftKey: d.code !== "Comma" }));
  if (!L || L.port || d?.ot !== "ready") return;
  const ch = new MessageChannel();
  L.port = ch.port1;
  ch.port1.onmessage = (m) => void serve(L, m.data);
  const vars = theme();
  (e.source as Window).postMessage({ api: API, css: themeCss(vars), project: snapshot(L.granted) }, "*", [ch.port2]); // "*": a sandboxed frame has no origin to name
});

// What the plugins are told when it changes. shortcut: looked at every 400 ms while one is running, because the editor
// has no event for the cursor; make it an event there if the cost shows.
let seen = "";
setInterval(() => {
  if (!live.size) return;
  const now = JSON.stringify([snapshot([]), project?.path]);
  if (now === seen) return;
  seen = now;
  for (const L of live.values()) L.port?.postMessage({ ev: "project", v: snapshot(L.granted) });
}, 400);
dark.addEventListener("change", () => setTimeout(tellTheme, 50)); // after the page has taken the new colours
function tellTheme() {
  for (const L of live.values()) L.port?.postMessage({ ev: "theme", v: theme(), css: themeCss(theme()) });
}

// ---- starting and ending a plugin ----

async function start(p: Installed): Promise<Live> {
  const have = live.get(p.id);
  if (have) return have;
  const src = await invoke<Source>("plugin_source", { id: p.id }); // read from disk now: a developer's plugin is as they last saved it
  const frame = el("iframe");
  frame.title = src.manifest.name;
  frame.setAttribute("sandbox", "allow-scripts"); // not allow-same-origin: that would give the plugin this page's powers
  frame.setAttribute("referrerpolicy", "no-referrer");
  frame.srcdoc = await frameDoc(src.main, src.style, theme(), (text) => invoke<string>("sha256_hex", { text }));
  const other = live.get(p.id);
  if (other) return other; // started meanwhile
  const L: Live = { id: p.id, name: src.manifest.name, version: src.manifest.version, granted: p.granted, frame, bar: p.manifest?.place === "bar", calls: 0, storing: Promise.resolve() };
  live.set(p.id, L);
  $(L.bar ? "pluginbar" : "pluginframes").append(frame);
  return L;
}

function stop(id: string) {
  const L = live.get(id);
  if (!L) return;
  invoke("plugin_stop", { id }).catch(() => {}); // a program it started goes with it
  L.port?.close();
  L.frame.remove();
  live.delete(id);
  if (active === id) closePane();
}

// ---- the pane and its buttons ----

function paint() {
  const [pane, shown] = [$("pluginpane"), active !== null];
  for (const [id, L] of live) L.frame.hidden = !L.bar && id !== active;
  $("plugintitle").textContent = (active && live.get(active)?.name) || "Plugin";
  for (const b of $("pluginbtns").querySelectorAll("button")) b.setAttribute("aria-pressed", String(b.dataset.id === active));
  if (pane.hidden === shown) {
    pane.hidden = !shown;
    editSplit.restore();
    refitPdfs();
  }
}

export function closePane() {
  active = null;
  paint();
}

/** The toolbar button of a plugin: opens its pane, or closes it. */
async function toggle(p: Installed) {
  if (p.manifest?.place === "bar") {
    const shown = live.has(p.id);
    localStorage.setItem(barKey(p.id), shown ? "off" : "on");
    return shown ? stop(p.id) : showBar(p);
  }
  if (active === p.id) return closePane();
  try {
    await start(p);
    active = p.id;
    paint();
    editSplit.reveal($("pluginpane"));
    live.get(p.id)?.frame.focus(); // typing goes to the plugin
  } catch (e) {
    const s = $("status");
    s.textContent = s.title = `${p.manifest?.name ?? p.id}: ${e}`;
    s.className = "error";
  }
}

const barKey = (id: string) => `plugin-bar:${id}`;
/** A plugin whose place is the bar over the editor: it is there until it is closed in the Tools menu. */
const showBar = (p: Installed) => start(p).then(() => {}, (e) => oops(`${p.manifest?.name ?? p.id}: ${e}`));

/** Starts the plugin again from its files. */
export async function reload(id: string) {
  const p = installed.find((x) => x.id === id);
  const was = active === id;
  const bar = live.get(id)?.bar;
  stop(id);
  if (p && bar) return showBar(p);
  if (p && was) await toggle(p);
}

/** Reads what is installed and switched on, and makes the toolbar fit it: a plugin that was removed, switched off or
 * updated since it started stops here. */
export async function sync(): Promise<Installed[]> {
  installed = await invoke<Installed[]>("plugins_installed").catch(() => installed);
  const on = installed.filter((p) => p.enabled && p.manifest);
  for (const [id, L] of live) {
    const p = on.find((x) => x.id === id);
    if (!p || p.manifest!.version !== L.version || String(p.granted) !== String(L.granted)) stop(id);
  }
  $("pluginbtns").replaceChildren(
    ...on.filter((p) => p.id === BUTTON).map((p) => {
      const b = Object.assign(el("button", "", p.manifest!.name), { type: "button", title: `${p.manifest!.description} (a plugin by ${p.manifest!.author}${p.dev ? ", not reviewed" : ""})`, onclick: () => void toggle(p) });
      b.dataset.id = p.id;
      return b;
    }),
  );
  for (const p of on) if (p.manifest!.place === "bar" && localStorage.getItem(barKey(p.id)) !== "off") await showBar(p);
  paint();
  toolsMenu();
  return installed;
}

const BUTTON = "assistant"; // has a button in the toolbar; the others are opened from the menu bar's Tools
/** Puts the plugins into the Tools menu, and makes what needs a project grey while none is on screen. */
export function toolsMenu() {
  const plugins = installed.filter((p) => p.enabled && p.manifest && p.id !== BUTTON).map((p) => [p.id, p.manifest!.name]);
  invoke("menu_project", { open: !$("work").hidden, plugins }).catch(oops);
}
/** Opens a plugin's pane, or closes it. */
export function openPlugin(id: string) {
  const p = installed.find((x) => x.id === id && x.enabled && x.manifest);
  if (p && !$("work").hidden) void toggle(p);
}

$("pluginreload").onclick = () => active && void reload(active);
sync();
