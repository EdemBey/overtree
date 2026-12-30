// The files tree's own work: making, renaming and deleting files and folders, by right click and by keys.
// A folder is named here with "/" at its end, "" being the project itself.
import { invoke } from "@tauri-apps/api/core";
import { listen, TauriEvent } from "@tauri-apps/api/event";
import { EditorState } from "@codemirror/state";
import { confirm } from "@tauri-apps/plugin-dialog";
import type { Project } from "./types";
import { $, el, fail, status } from "./util";
import { keys, mac } from "./keys";
import { movedBy } from "./source";
import { popup } from "./home";
import { type By, putBeside } from "./order";
import { editSplit } from "./layout";
import { agentBusy } from "./edits";
import { afterGit, git, refreshGit, syncing } from "./sync";
import { openAsset, SHOWN } from "./viewer";
import { aim, asset, file, filesBy, follow, insertFiles, inTurn, isOpen, isPart, listed, locked, lockSlot, mainKey, myOrder, openFile, orderFiles, part, project, readOthers, rootOf, save, setMain, setPart, showOnly, showUses, texFiles, textAt, view, vimOn, whyNotAt } from "./editor";

const TRASH = /Win/.test(navigator.platform) ? "Recycle Bin" : "Trash";
const MANAGER = mac ? "Finder" : /Win/.test(navigator.platform) ? "Explorer" : "the File Manager";
const NEW = { file: keys("⌘N"), folder: keys("⇧⌘N"), rename: mac ? "↵" : "F2", remove: mac ? "⌘⌫" : "Delete" }; // in the list, as in Finder, Explorer and VS Code
const bare = (rel: string) => rel.replace(/\/$/, "");
const folderOf = (rel: string) => rel.slice(0, rel.lastIndexOf("/") + 1);
const nameOf = (rel: string) => bare(rel).slice(folderOf(bare(rel)).length);

const rowOf = (rel: string) => [...$("tree").querySelectorAll<HTMLElement>(".tfile, summary")].find((r) => entryOf(r) === rel);
/** The file or folder whose row `t` is or lies in. */
const entryOf = (t: HTMLElement) => t.closest<HTMLElement>(".tfile")?.dataset.file ?? t.closest("summary")?.parentElement!.dataset.dir ?? "";

/** Goes to a file in the list, without opening it. */
export function showInFiles(rel: string) {
  const row = rowOf(rel);
  if (!row) return;
  editSplit.reveal($("treepane"));
  for (let d = row.closest("details"); d; d = d.parentElement!.closest("details")) d.open = true;
  row.scrollIntoView({ block: "center" });
  row.focus();
}

/** Shows a file or folder of the project in the system's file manager: without one, the file on screen. */
export const showOnDisk = (rel = asset ?? file) => invoke("show_entry", { path: project!.path, rel: bare(rel) }).catch(fail);

/** Whether a document is left once files go by the names `moved` gives: a project without one cannot be opened. */
function leavesTex(moved: (f: string) => string) {
  const kind = texFiles.some((f) => f.endsWith(".tex")) ? /\.tex$/ : /\.(bib|sty|cls)$/;
  if (!texFiles.some((f) => kind.test(moved(f)))) throw "Nothing was changed: a project needs at least one .tex file";
}

/** Throws if the project's files are being worked on. `names`: a build and Zotero's update, which hold on to the names
 * they began with, count too. */
function free(p: Project, names: boolean) {
  const who = agentBusy(p.path) ? "the agent" : syncing || locked ? "a sync" : names && $<HTMLButtonElement>("compile").disabled ? "a build" : names && $<HTMLButtonElement>("zotero").disabled ? "Zotero" : "";
  if (who) throw `Nothing was changed: ${who} is still at work in the project. Try again in a moment`;
  if (git?.merging) throw "Nothing was changed: finish or undo the merge first";
}

/** Runs `job`, which changes files on disk, with what was typed saved first; then the app shows what is there. `moved`
 * gives the name a file goes by afterwards: its own, a new one, or none. */
async function change(p: Project, job: () => Promise<unknown>, moved?: (f: string) => string) {
  await save();
  await inTurn(async () => {
    // a sync and an agent's run save first too, so neither can start before this is over
    if (!isOpen(p)) throw "Nothing was changed: another project was opened";
    free(p, !!moved);
    const hold = (on: boolean) => view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of(on)) });
    hold(true); // what is typed into a file on its way to the Trash would be in neither
    try {
      await job();
      if (moved) await follow(p, moved);
    } finally {
      hold(locked || !file);
    }
  });
  await afterGit(p);
  await readOthers();
  refreshGit();
  if (!isOpen(p) || texFiles.includes(localStorage.getItem(mainKey())!)) return;
  const root = rootOf(await invoke("list_tex", { path: p.path }));
  if (!isOpen(p)) return;
  setMain(root);
  if (part === root) setPart(null);
}

let stop: (() => void) | null = null;
/** Takes the box for a name away, the name not used: the tree is about to be drawn anew. */
export const stopNaming = () => stop?.();
/** A box for a name in the tree, put there by `put`. Enter or a click elsewhere takes the name, Escape does not. */
function ask(label: string, value: string, put: (box: HTMLElement) => void, then: (name: string) => Promise<unknown>, back = () => {}) {
  stopNaming();
  editSplit.reveal($("treepane"));
  const box = Object.assign(el("input", "renamebox"), { value, spellcheck: false, autocomplete: "off" });
  box.setAttribute("aria-label", label);
  const done = (ok: boolean) => {
    if (stop !== cancel) return; // Enter, then the blur it causes
    stop = null;
    const name = box.value.trim();
    box.remove();
    back();
    if (!ok || !name || name === value) return;
    if (/[/\\]/.test(name)) return fail("A name has no / or \\ in it: make the folder first");
    then(name).catch(fail);
  };
  const cancel = () => done(false);
  stop = cancel;
  box.onkeydown = (e) => {
    if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229) done(true); // 229: the Enter that ends a Japanese word, in WebKit
    if (e.key === "Escape") done(false);
  };
  box.onblur = () => document.hasFocus() && done(true); // not when the whole window loses it
  put(box);
  box.focus();
  const dot = value.lastIndexOf(".");
  box.setSelectionRange(0, dot < 0 ? value.length : dot); // the name without its ending
}

function create(folder: string, isFolder: boolean) {
  const p = project!;
  free(p, false);
  const row = folder && rowOf(folder);
  const put = (box: HTMLElement) => {
    if (!row) return $("tree").prepend(box);
    (row.parentElement as HTMLDetailsElement).open = true;
    row.after(box);
  };
  ask(isFolder ? "New folder's name" : "New file's name", isFolder ? "" : ".tex", put, async (name) => {
    const rel = folder + (isFolder ? name : name.replace(/(\.(?:tex|bib|sty|cls|csv|tsv|txt|md))\.tex$/i, "$1")); // a whole name typed before the .tex that was there
    await change(p, () => invoke("create_entry", { path: p.path, rel, folder: isFolder }));
    if (!isOpen(p)) return;
    if (isFolder) rowOf(`${rel}/`)?.focus();
    else await (SHOWN.test(rel) ? openAsset(rel) : openFile(rel));
    status(`Created ${rel}${isFolder && git ? ". Git keeps no empty folders: Sync sends it once a file is in it" : ""}`);
  });
}

function rename(rel: string) {
  const p = project!;
  const row = rowOf(rel);
  if (!row) return;
  free(p, true);
  const old = bare(rel);
  const folder = row.closest("details");
  const at = row.matches("summary") && !folder!.open ? folder! : row; // inside a closed folder the box would not be seen
  const put = (box: HTMLElement) => ((at.hidden = true), at.before(box));
  ask(`New name of ${old}`, nameOf(rel), put, (name) => moveTo(p, rel, folderOf(old) + name), () => (at.hidden = false));
}

/** The file or folder `rel` becomes `to`: another name, another folder, or both. */
async function moveTo(p: Project, rel: string, to: string) {
  const old = bare(rel);
  const moved = movedBy(old, to);
  leavesTex(moved);
  const seen = asset;
  await change(p, () => invoke("rename_entry", { path: p.path, from: old, to }), moved);
  if (!isOpen(p)) return;
  // a table's form holds the name it was opened by
  if (seen && asset === moved(seen) && asset !== seen) await (SHOWN.test(asset) ? openAsset(asset) : openFile(asset));
  if ((asset ?? file) === moved(rel)) view.focus();
  else showInFiles(moved(rel));
  land(moved(rel));
  status(`${folderOf(old) === folderOf(to) ? "Renamed" : "Moved"} ${old} to ${to}. Lines that name it, such as \\input or \\includegraphics, still say the old ${folderOf(old) === folderOf(to) ? "name" : "place"}`);
}

/** Whether `rel` can go into `folder`: it is not there already, and a folder does not go into itself. */
const fits = (rel: string, folder: string) => folderOf(bare(rel)) !== folder && !(rel.endsWith("/") && folder.startsWith(rel));
function moveInto(rel: string, folder: string) {
  const p = project!;
  free(p, true);
  return moveTo(p, rel, folder + nameOf(rel));
}
/** Every folder of the project that `rel` can go into, "" (the project itself) first. */
const placesFor = (rel: string) => ["", ...new Set(listed().flatMap((f) => [...f.matchAll(/\//g)].map((m) => f.slice(0, m.index + 1))))].sort().filter((d) => fits(rel, d));

/** Lights up the row of a file that has just come to its place. */
function land(rel: string) {
  const row = rowOf(rel);
  if (!row) return;
  for (let d = row.closest("details"); d; d = d.parentElement!.closest("details")) if (row !== d.firstElementChild) d.open = true;
  row.scrollIntoView({ block: "nearest" });
  row.classList.add("landed");
  row.addEventListener("animationend", () => row.classList.remove("landed"), { once: true });
}

/** Where a drop at a point of the window goes: a folder's element, the whole tree, or a place in the text. */
const goalAt = (x: number, y: number): HTMLElement | number | null => {
  const at = document.elementFromPoint(x, y);
  return at?.closest<HTMLElement>("#tree details") ?? at?.closest<HTMLElement>("#tree") ?? textAt(x, y);
};
type Beside = { row: HTMLElement; at: string; level: string[]; after: boolean }; // read at once: a sync may draw the list anew
/** In one's own order: the row a drop at this point puts something before or after. None over the middle of a folder,
 * which takes it in. */
function besideAt(x: number, y: number): Beside | null {
  const row = filesBy() === "mine" ? document.elementFromPoint(x, y)?.closest<HTMLElement>("#tree .tfile, #tree summary") : null;
  if (!row) return null;
  const r = row.getBoundingClientRect();
  const at = (y - r.top) / r.height;
  const beside = (after: boolean) => ({ row, at: entryOf(row), level: levelOf(row), after });
  if (!row.matches("summary")) return beside(at > 0.5);
  const open = (row.parentElement as HTMLDetailsElement).open; // under an open folder's name comes what is in it
  return at < 0.3 ? beside(false) : at > 0.7 && !open ? beside(true) : null;
}
/** The entries that stand in one folder with `row`, in the order of the list. */
const levelOf = (row: HTMLElement) => {
  const own = row.closest(".tfile, details")!;
  return [...own.parentElement!.children].flatMap((e) => (e as HTMLElement).dataset.file ?? (e as HTMLElement).dataset.dir ?? []);
};

let lit: HTMLElement | null = null;
/** Marks the folder, the gap or the line a drop would go to; by null, none. */
function mark(to: HTMLElement | number | null, beside: Beside | null = null) {
  lit?.classList.remove("drop", "above", "below");
  if (beside) (lit = beside.row).classList.add(beside.after ? "below" : "above");
  else (lit = to instanceof HTMLElement ? to : null)?.classList.add("drop");
  aim(typeof to === "number" ? to : null);
}
// what is dragged goes with the pointer, and says where it would go
const tip = el("div", "dragtip");
tip.setAttribute("aria-hidden", "true");
function carry(x: number, y: number, name: string, to: HTMLElement | number | null, beside: Beside | null) {
  tip.replaceChildren(el("b", "", name), beside ? ` → ${beside.after ? "after" : "before"} ${nameOf(beside.at)}` : to === null ? "" : typeof to === "number" ? " → into the text" : ` → ${to.dataset.dir || "out of all folders"}`);
  tip.classList.toggle("no", to === null && !beside);
  if (!tip.isConnected) document.body.append(tip);
  tip.style.translate = `${Math.min(x + 14, innerWidth - tip.offsetWidth - 8)}px ${Math.min(y + 16, innerHeight - tip.offsetHeight - 8)}px`;
}

// Dragging a row onto a folder moves it there; onto a file, into that file's folder; onto the free space, out of all
// folders; onto the text, it writes the command that shows the file. In one's own order it goes between two rows. Pointer events, as in the project list: the web view
// does not deliver HTML5's drag and drop here
$("tree").addEventListener("pointerdown", (e) => {
  const row = (e.target as HTMLElement).closest<HTMLElement>(".tfile, summary");
  if (!row || e.button !== 0 || e.ctrlKey) return;
  const [p, rel] = [project, entryOf(row)];
  let moving = false;
  let over: HTMLElement | number | null = null;
  let beside: Beside | null = null;
  const move = (m: PointerEvent) => {
    if (!moving && Math.hypot(m.clientX - e.clientX, m.clientY - e.clientY) < 5) return; // a click, not a drag
    moving = true;
    document.body.classList.add("noselect");
    row.classList.add("dragging");
    const to = goalAt(m.clientX, m.clientY);
    over = to === null || (typeof to === "number" ? whyNotAt([rel], to) : !fits(rel, to.dataset.dir ?? "")) ? null : to;
    beside = besideAt(m.clientX, m.clientY);
    if (beside) {
      const { at } = beside;
      over = null;
      if (at === rel || (rel.endsWith("/") && at.startsWith(rel))) beside = null; // beside itself, or in itself
    }
    mark(over, beside);
    carry(m.clientX, m.clientY, nameOf(rel), over, beside);
  };
  const end = (drop: boolean) => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", cancel);
    window.removeEventListener("keydown", key, true);
    document.body.classList.remove("noselect");
    row.classList.remove("dragging");
    tip.remove();
    mark(null);
    const to = over;
    if (!drop || p !== project) return;
    if (beside) {
      const { at, level, after } = beside;
      return attempt(() => putAt(rel, at, level, after));
    }
    if (to === null) return;
    attempt(() => (typeof to === "number" ? insertFiles([rel], to).then((todo) => todo && status(todo)) : moveInto(rel, to.dataset.dir ?? "")));
  };
  const up = () => end(true);
  const cancel = () => end(false);
  const key = (k: KeyboardEvent) => k.key === "Escape" && moving && (k.preventDefault(), k.stopPropagation(), cancel());
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", cancel);
  window.addEventListener("keydown", key, true);
});

/** One's own order: `rel` goes before or after `at`, among the entries `level`, and into their folder if it is in another. */
async function putAt(rel: string, at: string, level: string[], after: boolean) {
  const p = project!;
  const folder = folderOf(bare(at));
  const to = folder + nameOf(rel) + (rel.endsWith("/") ? "/" : "");
  if (to !== rel) await moveInto(rel, folder);
  if (!isOpen(p)) return;
  orderFiles("mine", putBeside(myOrder(), level, to, at, after));
  land(to);
}
$("filesort").onclick = () => {
  const r = $("filesort").getBoundingClientRect();
  const item = (label: string, by: By) => ({ label, checked: filesBy() === by, run: () => orderFiles(by) });
  popup(r.left, r.bottom, [item("By name", "name"), item("Last changed first", "time"), item("My order: drag the files", "mine")]);
};

/** Files dropped from another program are copied into the project: into the folder they fall on or, over the text, beside
 * the main file, with the command that shows them. */
async function bring(paths: string[], to: HTMLElement | number) {
  const p = project!;
  free(p, false);
  const folder = typeof to === "number" ? folderOf(localStorage.getItem(mainKey()) ?? "") : (to.dataset.dir ?? "");
  // a Mac may hand over й as и and a mark, which another system takes for another name
  const names = paths.map((f) => folder + f.slice(Math.max(f.lastIndexOf("/"), f.lastIndexOf("\\")) + 1).normalize("NFC"));
  const no = typeof to === "number" && whyNotAt(names, to);
  if (no) throw no;
  const [had, got, bad]: string[][] = [listed(), [], []];
  await change(p, async () => {
    for (const [i, from] of paths.entries()) await invoke<string>("add_dropped", { path: p.path, from, to: names[i] }).then((rel) => got.push(rel), (e) => bad.push(String(e)));
  });
  if (!isOpen(p)) return;
  const added = got.filter((f) => !had.includes(f));
  const todo = got.length && typeof to === "number" ? await insertFiles(got, to) : "";
  got.forEach(land);
  if (bad.length) throw bad.join(". ");
  if (added.length) status(`Added ${added.join(", ")}${todo && `. ${todo}`}`);
  else if (todo) status(todo);
  else if (typeof to !== "number") status(`${got.join(", ")}: in the project already. Drag it in this list to move it`);
}
const winPixels = /Win/.test(navigator.platform); // only there the point comes in the screen's own pixels
type Dropped = { paths?: string[]; position: { x: number; y: number } };
const goalOf = ({ position: { x, y } }: Dropped) => (project && !$("work").hidden ? goalAt(x / (winPixels ? devicePixelRatio : 1), y / (winPixels ? devicePixelRatio : 1)) : null);
for (const e of [TauriEvent.DRAG_ENTER, TauriEvent.DRAG_OVER]) listen<Dropped>(e, (m) => mark(goalOf(m.payload)));
listen(TauriEvent.DRAG_LEAVE, () => mark(null));
listen<Dropped>(TauriEvent.DRAG_DROP, ({ payload }) => {
  const to = goalOf(payload);
  mark(null);
  if (to !== null && payload.paths?.length) attempt(() => bring(payload.paths!, to));
});

async function remove(rel: string) {
  const p = project!;
  const old = bare(rel);
  const moved = movedBy(old, "");
  free(p, true);
  leavesTex(moved);
  const n = listed().filter((f) => !moved(f) && !f.endsWith("/")).length;
  const what = rel === old ? "It goes" : n ? `The folder goes with everything in it (${n} file${n === 1 ? "" : "s"})` : "The folder goes";
  const sure = await confirm(`${what} to the ${TRASH}, where you can get it back.`, { title: `Delete ${old}?`, okLabel: "Delete", kind: "warning" });
  if (!sure || !isOpen(p)) return;
  const main = localStorage.getItem(mainKey())!;
  const rows = [...$("tree").querySelectorAll<HTMLElement>(".tfile, summary")].map(entryOf);
  const next = rows.slice(rows.indexOf(rel)).find(moved) ?? rows.filter(moved).pop();
  await change(p, () => invoke("delete_entry", { path: p.path, rel: old }), moved);
  if (!isOpen(p)) return;
  const now = localStorage.getItem(mainKey())!;
  if (!file) await openFile(now); // the one that was open is gone
  else if (next) rowOf(next)?.focus();
  status(`${old} is in the ${TRASH}${now === main ? "" : `. ${now} is now the main file`}`);
}

const attempt = (what: () => unknown) => void (async () => what())().catch(fail);

$("tree").addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement;
  if (t.closest("input")) return; // the system's own menu, with Paste
  e.preventDefault();
  const rel = entryOf(t);
  popup(e.clientX, e.clientY, [
    ...(!rel.endsWith(".tex")
      ? []
      : ([
          isPart(rel)
            ? { label: "Show only this file in the PDF", disabled: rel === part, run: () => showOnly(rel).catch(fail) }
            : { label: "Show the whole document in the PDF", disabled: !part, run: () => showOnly(null).catch(fail) },
          "-",
        ] as const)),
    ...(rel && !rel.endsWith("/") ? ([{ label: "Show where it is used", run: () => attempt(() => showUses(rel)) }, "-"] as const) : []),
    { label: `Show in ${MANAGER}`, run: () => showOnDisk(rel) },
    "-",
    { label: "New file…", kbd: NEW.file, run: () => attempt(() => create(folderOf(rel), false)) },
    { label: "New folder…", kbd: NEW.folder, run: () => attempt(() => create(folderOf(rel), true)) },
    ...(!rel
      ? []
      : ([
          "-",
          { label: "Rename…", kbd: NEW.rename, run: () => attempt(() => rename(rel)) },
          { label: "Move to…", disabled: !placesFor(rel).length, run: () => popup(e.clientX, e.clientY, placesFor(rel).map((d) => ({ label: d || "Out of all folders", run: () => attempt(() => moveInto(rel, d)) }))) },
          { label: "Delete…", kbd: NEW.remove, run: () => attempt(() => remove(rel)) },
        ] as const)),
  ]);
});
// WebKit gives a clicked folder no focus, and the keys go by it; a file's row takes it in editor.ts
$("tree").addEventListener("click", (e) => (e.target as HTMLElement).closest("summary")?.focus());

// The same by keys: for the row of the tree that has the focus, else for the file on screen
window.addEventListener(
  "keydown",
  (e) => {
    const t = e.target as HTMLElement;
    if ($("work").hidden || !$("cmp").hidden || e.altKey || t.closest?.("input, textarea, select") || document.querySelector("dialog[open], #backlog-overlay:not([hidden])")) return;
    const cmd = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const inTree = $("tree").contains(t);
    const row = inTree && entryOf(t);
    const rel = row || asset || file;
    let run: () => unknown;
    // the key that types n; by its place where the layout has no Latin letters
    if (cmd && (e.key.toLowerCase() === "n" || (e.code === "KeyN" && !/^[ -~]$/.test(e.key)))) {
      if (!mac && vimOn && !e.shiftKey && view.hasFocus) return; // Vim's own Ctrl+N
      run = () => create(folderOf(rel), e.shiftKey);
    } else if ((e.key === "F2" || (mac && row && e.key === "Enter")) && !e.metaKey && !e.ctrlKey && !e.shiftKey) run = () => rel && rename(rel);
    else if ((e.key === "Backspace" && cmd && (e.shiftKey || row)) || (e.key === "Delete" && row && !cmd && !e.shiftKey)) run = () => rel && remove(rel);
    else return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) attempt(run);
  },
  true,
);
