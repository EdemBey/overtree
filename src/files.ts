// The files tree's own work: making, renaming and deleting files and folders, by right click and by keys.
// A folder is named here with "/" at its end, "" being the project itself.
import { invoke } from "@tauri-apps/api/core";
import { confirm } from "@tauri-apps/plugin-dialog";
import type { Project } from "./types";
import { $, el, fail, status } from "./util";
import { keys, mac } from "./keys";
import { movedBy } from "./source";
import { popup } from "./home";
import { editSplit } from "./layout";
import { agentBusy } from "./edits";
import { afterGit, git, refreshGit, syncing } from "./sync";
import { openAsset, SHOWN } from "./viewer";
import { asset, file, follow, inTurn, isOpen, isPart, listed, locked, mainKey, openFile, part, project, readOthers, rootOf, save, setMain, showOnly, texFiles, view, vimOn } from "./editor";

const TEX = /\.(tex|bib|sty|cls)$/;
const TRASH = /Win/.test(navigator.platform) ? "Recycle Bin" : "Trash";
const NEW = { file: keys("⌘N"), folder: keys("⇧⌘N"), rename: "F2", remove: keys("⇧⌘") + (mac ? "⌫" : "Backspace") };
const bare = (rel: string) => rel.replace(/\/$/, "");
const folderOf = (rel: string) => rel.slice(0, rel.lastIndexOf("/") + 1);
const nameOf = (rel: string) => bare(rel).slice(folderOf(bare(rel)).length);

const rowOf = (rel: string) => [...$("tree").querySelectorAll<HTMLElement>(".tfile, summary")].find((r) => entryOf(r) === rel);
/** The file or folder whose row `t` is or lies in. */
const entryOf = (t: HTMLElement) => t.closest<HTMLElement>(".tfile")?.dataset.file ?? t.closest("summary")?.parentElement!.dataset.dir ?? "";

/** Runs `job`, which changes files on disk, with what was typed saved first; then the app shows what is there. `moved`
 * gives the name a file goes by afterwards: its own, a new one, or none. */
async function change(p: Project, job: () => Promise<unknown>, moved = (f: string) => f) {
  await save();
  await inTurn(async () => {
    // a sync and an agent's run save first too, so neither can start before this is over
    if (!isOpen(p)) throw "Nothing was changed: another project was opened";
    if (syncing || locked || agentBusy(p.path)) throw `Nothing was changed: ${agentBusy(p.path) ? "the agent" : "a sync"} is still working in the project`;
    if (git?.merging) throw "Nothing was changed: finish or undo the merge first";
    await job();
    await follow(p, moved);
  });
  await afterGit(p);
  await readOthers();
  refreshGit();
  if (!isOpen(p) || texFiles.includes(localStorage.getItem(mainKey())!)) return;
  const root = rootOf(await invoke("list_tex", { path: p.path }));
  if (isOpen(p)) setMain(root);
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
    if (name.includes("/")) return fail("A name has no / in it: make the folder first");
    then(name).catch(fail);
  };
  const cancel = () => done(false);
  stop = cancel;
  box.onkeydown = (e) => {
    if (e.key === "Enter") done(true);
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
  const row = folder && rowOf(folder);
  const put = (box: HTMLElement) => {
    if (!row) return $("tree").prepend(box);
    (row.parentElement as HTMLDetailsElement).open = true;
    row.after(box);
  };
  ask(isFolder ? "New folder's name" : "New file's name", isFolder ? "" : ".tex", put, async (name) => {
    const rel = folder + name;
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
  const old = bare(rel);
  const folder = row.closest("details");
  const at = row.matches("summary") && !folder!.open ? folder! : row; // inside a closed folder the box would not be seen
  const put = (box: HTMLElement) => ((at.hidden = true), at.before(box));
  ask(`New name of ${old}`, nameOf(rel), put, async (name) => {
    const to = folderOf(old) + name;
    const moved = movedBy(old, to);
    if (!texFiles.some((f) => TEX.test(moved(f)))) throw "A project needs at least one TeX file";
    const seen = asset;
    await change(p, () => invoke("rename_entry", { path: p.path, from: old, to }), moved);
    if (!isOpen(p)) return;
    // a table's form holds the name it was opened by
    if (seen && asset === moved(seen) && asset !== seen) await (SHOWN.test(asset) ? openAsset(asset) : openFile(asset));
    if ((asset ?? file) === moved(rel)) view.focus();
    else rowOf(moved(rel))?.focus();
    status(`Renamed ${old} to ${to}. Lines that name it, such as \\input or \\includegraphics, still say the old name`);
  }, () => (at.hidden = false));
}

async function remove(rel: string) {
  const p = project!;
  const old = bare(rel);
  const moved = movedBy(old, "");
  if (!texFiles.some(moved)) throw "These are the project's last TeX files: it needs at least one";
  const n = listed().filter((f) => !moved(f) && !f.endsWith("/")).length;
  const what = rel === old ? "It goes" : n ? `The folder goes with everything in it (${n} file${n === 1 ? "" : "s"})` : "The folder goes";
  const sure = await confirm(`${what} to the ${TRASH}, where you can get it back.`, { title: `Delete ${old}?`, okLabel: "Delete", kind: "warning" });
  if (!sure || !isOpen(p)) return;
  const main = localStorage.getItem(mainKey())!;
  await change(p, () => invoke("delete_entry", { path: p.path, rel: old }), moved);
  if (!isOpen(p)) return;
  const now = localStorage.getItem(mainKey())!;
  if (!file) await openFile(now); // the one that was open is gone
  status(`${old} is in the ${TRASH}${now === main ? "" : `. ${now} is now the main file`}`);
}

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
            ? { label: "Show only this file in the PDF", disabled: rel === part, run: () => showOnly(rel) }
            : { label: "Show the whole document in the PDF", disabled: !part, run: () => showOnly(null) },
          "-",
        ] as const)),
    { label: "New file…", kbd: NEW.file, run: () => create(folderOf(rel), false) },
    { label: "New folder…", kbd: NEW.folder, run: () => create(folderOf(rel), true) },
    ...(!rel
      ? []
      : ([
          "-",
          { label: "Rename…", kbd: NEW.rename, run: () => rename(rel) },
          { label: "Delete…", kbd: NEW.remove, run: () => void remove(rel).catch(fail) },
        ] as const)),
  ]);
});
// WebKit gives a clicked folder no focus, and the keys go by it
$("tree").addEventListener("click", (e) => (e.target as HTMLElement).closest("summary")?.focus());

// The same by keys: for the row of the tree that has the focus, else for the file on screen
window.addEventListener(
  "keydown",
  (e) => {
    const t = e.target as HTMLElement;
    if ($("work").hidden || !$("cmp").hidden || e.altKey || t.closest?.("input, textarea, select") || document.querySelector("dialog[open], #backlog-overlay:not([hidden])")) return;
    const cmd = mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
    const inTree = $("tree").contains(t);
    const rel = (inTree && entryOf(t)) || asset || file;
    let run: () => unknown;
    if (e.code === "KeyN" && cmd) {
      if (!mac && vimOn && !e.shiftKey && view.hasFocus) return; // Vim's own Ctrl+N
      run = () => create(folderOf(rel), e.shiftKey);
    } else if (e.key === "F2" && !cmd && !e.shiftKey) run = () => rel && rename(rel);
    else if ((e.key === "Backspace" && cmd && (e.shiftKey || inTree)) || (e.key === "Delete" && inTree && !cmd && !e.shiftKey)) run = () => rel && remove(rel).catch(fail);
    else return;
    e.preventDefault();
    e.stopPropagation();
    if (!e.repeat) run();
  },
  true,
);
