import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { EditorState } from "@codemirror/state";
import { confirm } from "@tauri-apps/plugin-dialog";
import { autoResolve, findConflicts } from "./conflicts";
import { autoSyncDue, backoff, pausedReason, pollDue, type AutoState } from "./autosync";
import { commitMessage, type FileDiff, type Heading } from "./compare";
import type { GitState, Project } from "./types";
import { $, el, errorSeen, fail, oops, say, setErrorSeen, status } from "./util";
import { HALF_HOUR, checkAll, checkedAt, popup, refresh, typingInList } from "./home";
import { buildTree, compile, file, fromDisk, isOpen, jump, lockSlot, mainKey, markActive, openFile, project, save, setDirty, setIndex, setLocked, setTexFiles, show, showDiagnostics, texFiles, view } from "./editor";
import { showCompare, toCommit } from "./compareView";
import { refitPdfs } from "./pdf";
import "./graph";
import "./preview";

/** Compare's way back: the project (or just `file`) becomes what version `value` (a commit, or "ol:<v>") had, in the
 * working copy only: no history is rewritten and nothing is pushed; the next Sync commits and publishes it. What is
 * there now is first committed locally by the backend, so a restore can itself be restored. */
export async function restoreVersion(value: string, name: string, file?: string) {
  const p = project;
  if (!p || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  const ok = await confirm(
    `${file ? `${file} becomes as it was in the ${name}; your other files stay.` : `Your files become the ${name}.`} Your current text is kept in history (commit "Before restoring…"). Nothing is published until you Sync.${autoBox.checked ? " Auto-sync is on, so it is published when you next pause." : ""}`,
    { title: "Restore", kind: "warning", okLabel: "Restore", cancelLabel: "Cancel" },
  ).catch(() => false);
  // the dialog took time: a sync (auto-sync too) or a merge may have started meanwhile
  if (!ok || !isOpen(p) || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  syncing = true; // no sync, and no auto-sync, while the files are being replaced
  syncBtn.disabled = gitChip.disabled = true;
  try {
    await save();
    const rev = await toCommit(value);
    const of = file ? `${file} from ${name}` : name;
    await invoke("restore_version", { path: p.path, rev, file: file ?? null, before: `Before restoring ${of}` });
    restored = { path: p.path, message: `Restore ${of}` };
    if (!isOpen(p)) return;
    showCompare(false);
    const note = await afterGit(p);
    const said = `Restored ${file ?? "all files"} to the ${name}. Sync publishes it${note ? `. ${note}` : ""}`;
    status(said, !!note);
    compile(false, said).catch(() => {});
  } catch (e) {
    fail(e);
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
}
refresh().then(checkAll).catch(oops);
// ---- git: one Sync commits what changed, merges the co-authors' commits and pushes ----
const gitChip = $<HTMLButtonElement>("gitstate");
const syncBtn = $<HTMLButtonElement>("gsync");
export let git: GitState | null = null; // as last read; null until then, and where the folder is no repository
export const setGit = (v: typeof git) => (git = v);
let syncing = false;
let fetching: Promise<unknown> = Promise.resolve(); // the fetch in the background; a sync waits for it, two would fight over the same refs
let fetchedAt = 0;
const FETCH_EVERY = 5 * 60_000; // back in the window after this long, the server is asked again: there is no Fetch button

/** The chip beside Sync: the branch, then what a sync would do. Nothing to do is not spelled out in zeros. */
function paintGit(s: GitState) {
  git = s;
  const arrows = el("span");
  if (s.ahead) arrows.append(`↑${s.ahead}`);
  if (s.behind) arrows.append(s.ahead ? " " : "", el("span", "theirs", `↓${s.behind}`)); // the one part that is news
  const bits = s.merging
    ? [el("span", "error", "unfinished merge")]
    : [s.upstream ? "" : "local only", arrows.textContent ? arrows : "", s.changed ? `${s.changed} changed` : ""].filter(Boolean);
  gitChip.replaceChildren(s.branch, ...(bits.length ? bits : ["up to date"]).flatMap((b) => [" · ", b]));
  gitChip.disabled = syncing || (!s.merging && !s.changed); // the commit message, or during a merge the way to undo it
  syncBtn.disabled = syncing;
  gitChip.title = s.merging
    ? "The merge with your co-authors' commits stopped at a conflict. In each conflict choose Keep mine, Keep theirs or Keep both (or edit the text and delete its <<<<<<<, ======= and >>>>>>> lines), then Sync. Click here to undo the merge instead."
    : s.changed
      ? "Read or edit the message your changes are committed with. Sync writes one by itself."
      : "Branch · ↑ your commits the server lacks · ↓ co-authors' commits you lack, as of the last check";
}

export async function refreshGit(fetchFirst = false) {
  const p = project;
  if (!p) return;
  try {
    if (fetchFirst && !syncing) {
      fetchedAt = Date.now();
      if (!git) gitChip.textContent = "checking…";
      await (fetching = invoke("git_run", { path: p.path, action: "fetch" }).catch(() => {})); // offline is fine
    }
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (isOpen(p)) paintGit(s);
  } catch (e) {
    if (!isOpen(p)) return;
    git = null;
    gitChip.textContent = "not a git repo?";
    gitChip.title = String(e);
    gitChip.disabled = syncBtn.disabled = true;
  }
}

/** A sync can delete the open file. Left in the editor, the next keystroke would save it back: show the main file instead (or nothing).
 * Says what it did, or nothing. */
async function closeIfGone(files: string[]) {
  const gone = file;
  if (!gone || files.includes(gone) || (await invoke("read_file", { path: project!.path, rel: gone }).then(() => true, () => false))) return "";
  const main = localStorage.getItem(mainKey());
  const next = main && files.includes(main) ? await invoke<string>("read_file", { path: project!.path, rel: main }).catch(() => null) : null;
  if (file !== gone) return ""; // the user opened something else meanwhile
  setDirty(false); // what was typed into a deleted file is not saved back
  if (next !== null) show(main!, next);
  else show("", "");
  showDiagnostics();
  return `The sync deleted ${gone}${next !== null ? `; showing ${main}` : ""}`;
}

/** After git rewrote files (a merge, an undone one): the open file as it is on disk now, the files it brought or
 * took away, and what happens to an open file that is gone. If the user typed meanwhile, the next save asks which
 * version of the open file to keep. Says what it did to the open file, or nothing. */
async function afterGit(p: Project) {
  await fromDisk();
  setIndex(null); // their labels and keys
  const now = await invoke<{ files: string[] }>("list_tex", { path: p.path }).catch(() => null);
  if (!now || !isOpen(p)) return "";
  if (String(now.files) !== String(texFiles)) (setTexFiles(now.files), buildTree(now.files), markActive());
  return closeIfGone(now.files);
}

let restored: { path: string; message: string } | null = null; // set by a restore, until the next sync has committed it

/** The message a sync commits with when the user wrote none: made from what changed since the commit `head`. */
async function autoMessage(p: Project, head: string) {
  if (restored?.path === p.path) return restored.message; // the sync that commits a restore says so
  try {
    const [files, outline] = await Promise.all([
      invoke<FileDiff[]>("diff_tex", { path: p.path, a: head, b: "work" }),
      invoke<Heading[]>("outline", { path: p.path, rev: "work", main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]), // without it the message goes by file
    ]);
    return commitMessage(files, outline);
  } catch {
    return "Update"; // a project without a first commit, say: the sync matters more than its message
  }
}

/** Sync: saves, commits what changed (with `message`, or one made from the changes), merges what the co-authors
 * pushed, pushes. The backend does it in three steps: the editor is held only for the middle one, which rewrites
 * files; the wait for the server, before and after it, leaves it free. */
// shortcut: the autosave is not held back while git merges. A save that lands before the merge makes git refuse
// it ("Sync again"), one that lands after it meets the disk guard; hold saves for the merge itself if the gap
// between that guard's check and its write ever bites
async function sync(message?: string, settled = "") { // `settled`: the words of conflicting paragraphs were merged just now, and this is the sync that finishes the merge
  const p = project;
  if (!p || syncing) return;
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  status("Syncing…");
  const hold = (on: boolean) => view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of(setLocked(on))) });
  const step = (action: string, done: string) => invoke<string>("git_run", { path: p.path, action, message, done });
  let said = ""; // what the sync did, shown again when the build after it has nothing to say
  let resume = ""; // set when a stopped merge was settled by merging words: sync again, which finishes it
  try {
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (!message?.trim() && s.changed && !s.merging) message = await autoMessage(p, s.head);
    let done = await step("sync-fetch", "");
    // the merge rewrites files, and typing then would be saved over their merged text: held until they are read back
    hold(true);
    const merged = await save()
      .then(() => step("sync-merge", done)) // commits first what was typed while the server answered
      .then((d) => ({ d }), (e) => ({ e }));
    let note = "";
    try {
      if (isOpen(p)) note = await afterGit(p);
    } finally {
      hold(false);
    }
    if ("e" in merged) throw merged.e;
    done = merged.d;
    said = await step("sync-push", done);
    [syncFails, retryAt] = [0, 0]; // a sync that went through, by hand too, ends auto-sync's waiting after a failure
    if (note) said += `. ${note}`;
    if (settled) said = `${settled}. ${said}`;
    status(said, !!note);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
      // the field names its host itself: a label beside it left the field 70 px wide in a 1000 pt window
      Object.assign($<HTMLInputElement>("gtok"), { placeholder: `Token for ${host}`, title: `Token for ${host}` }).dataset.host = host;
      $("gitgroup").hidden = true;
      $("gtokform").hidden = false;
      $("gtok").focus();
      status(
        why === "rejected"
          ? "Not synced: the server rejected the saved token"
          : why === "forbidden"
            ? "Not synced: the server refused access (403). The project may be read-only for you, or the token may not be allowed to write"
            : "Not synced: the server wants a token",
        true,
      );
    } else if (err.startsWith("CONFLICT:")) {
      if (isOpen(p)) {
        // the blocks whose words merge cleanly are settled here; only the rest is left to the user. Once, not again after the sync it starts
        const words = settled ? null : await mergeWords(p, err.slice("CONFLICT:".length), hold).catch(() => null);
        if (words?.note && !words.report.trim()) resume = words.note;
        else await showConflict(words?.note ? words.report : err.slice("CONFLICT:".length), words?.note).catch(fail);
      }
    } else status(err, true);
  } finally {
    syncing = false;
    restored = null; // its commit was made by the first step
    syncBtn.disabled = false;
    refreshGit();
    // what the sync brought in is in the PDF at once; when nothing came, the build cache answers without TeX
    if (said && isOpen(p)) compile(false, said).catch(() => {}); // a sync that failed keeps its message on screen; a conflict is not built
    if (resume && isOpen(p)) await sync(message, resume); // not if the user opened another project meanwhile
  }
}

/** A merge stopped at `report` (see `showConflict`). git merges lines, and a paragraph is one line: two authors who
 * changed different words of it collide. Each file with marks is read, every block whose words merge cleanly
 * (`autoResolve`) is settled, the others lose their base section and stay for Keep mine / theirs / both, and the file
 * is written back (the disk guard and the line ends as in `save`). A file that cannot be read as text, or changed
 * on disk meanwhile, stays as git left it. The editor is held (`hold`) while the files are rewritten.
 * Gives what the status line says of it (empty if no block merged) and the report of what is left to settle. */
async function mergeWords(p: Project, report: string, hold: (on: boolean) => void) {
  const [marked, plain] = report.split("\n\n");
  const [merged, left] = [[] as string[], [] as string[]];
  let wrote = false;
  hold(true);
  try {
    await save();
    for (const rel of marked.split("\n").filter(Boolean)) {
      try {
        const text = await invoke<string>("read_file", { path: p.path, rel });
        const r = autoResolve(text);
        if (r.text !== text) (await invoke("write_file", { path: p.path, rel, content: r.text, base: text }), (wrote = true));
        if (r.merged) merged.push(rel);
        if (!r.clean) left.push(rel);
      } catch {
        left.push(rel);
      }
    }
    if (wrote && isOpen(p)) await afterGit(p); // the open file as it is now
  } finally {
    hold(false);
  }
  const note = merged.length ? `Merged your and your co-authors' edits in the same paragraph (${merged.join(", ")})` : "";
  return { note, report: `${left.join("\n")}${plain ? `\n\n${plain}` : ""}` };
}

/** A merge stopped. `report` lists the files that hold git's marks, one per line, and after an empty line those
 * that hold none (a picture both sides changed, a file one side deleted). Says what to do, in the order that
 * survives a short status line: nothing is pushed, the instruction, then the files. Puts the cursor on the first
 * mark in the first file the editor can open. */
async function showConflict(report: string, merged = "") {
  const [marked, plain = []] = report.split("\n\n").map((l) => l.split("\n").filter(Boolean));
  const parts = [...(merged ? [`${merged}.`] : []), "Conflict, nothing was pushed."];
  conflictFiles = new Set(marked);
  if (marked.length) parts.push(`Choose Keep mine, Keep theirs or Keep both above each conflict (or edit the text and delete the <<<<<<<, ======= and >>>>>>> lines), then Sync: ${marked.join(", ")}.`);
  if (plain.length) parts.push(`Both sides changed ${plain.join(", ")}: Sync ${marked.length ? "" : "again "}keeps what is on your disk now.`);
  status(parts.join(" "), true);
  const rel = marked.find((f) => texFiles.includes(f)) ?? marked[0]; // a .gitignore or a .txt is no tree file, and opens all the same
  if (!rel) return;
  await openFile(rel);
  const doc = view.state.doc;
  const first = findConflicts(doc.toString())[0];
  if (first) return jump(doc.lineAt(first.from).number);
  for (let n = 1; n <= doc.lines; n++) if (/^(<{7}|={7}$|>{7})/.test(doc.line(n).text)) return jump(n); // a mark left alone, ======= too
}

export let conflictFiles = new Set<string>(); // the files a stopped merge left with marks, as far as the user has not settled them
export const setConflictFiles = (v: typeof conflictFiles) => (conflictFiles = v);
/** The open file holds no conflict block any more. */
export function settled() {
  if (!conflictFiles.delete(file) && !git?.merging) return;
  status(conflictFiles.size ? `Conflict settled in ${file}. Still to settle: ${[...conflictFiles].join(", ")}` : `Conflict settled in ${file}: you can Sync now`);
}

const closeTok = () => {
  $("gtokform").hidden = true;
  $("gitgroup").hidden = false;
  $<HTMLInputElement>("gtok").value = "";
};
$("gtokcancel").onclick = closeTok;
$("gtokform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("gtok").dataset.host, token: $<HTMLInputElement>("gtok").value });
  } catch (err) {
    return fail(err); // e.g. a broken tokens.toml: retrying would only hide this message
  }
  closeTok();
  await sync(); // what there was to commit is committed by now: this fetches, merges and pushes
};
syncBtn.onclick = () => sync();
// the chip opens the message the changes would be committed with, to read or to rewrite; Sync alone never asks
let autoBody = ""; // the lines under the subject: one per file, kept whatever the subject becomes
const cmsg = $<HTMLInputElement>("cmsg");
gitChip.onclick = async () => {
  const [p, s] = [project, git]; // as they are now: leaving the project meanwhile clears `git`
  if (!p || !s) return;
  if (s.merging) {
    // the way out of a merge the user does not want to settle: back to their own last commit
    const undo = await confirm("Undo the unfinished merge? Your files go back to how they were before the sync; the co-authors' changes stay on the server for the next sync.", { title: "Unfinished merge", kind: "warning", okLabel: "Undo merge", cancelLabel: "Keep resolving" }).catch(() => false);
    if (!undo || !isOpen(p)) return;
    const undone = await invoke<string>("git_run", { path: p.path, action: "abort" }).then((m) => (status(m), true), (e) => (fail(e), false));
    if (undone) conflictFiles.clear();
    const note = await afterGit(p).catch(() => ""); // the files the merge had brought are gone again, and the open one may be
    if (undone && note) status(note, true);
    return refreshGit();
  }
  gitChip.disabled = true; // until the next state is painted
  await save().catch(fail);
  const [subject, ...rest] = (await autoMessage(p, s.head)).split("\n");
  if (!isOpen(p)) return;
  autoBody = rest.length ? `\n${rest.join("\n")}` : "";
  cmsg.value = subject;
  $("gitgroup").hidden = true;
  $("commitform").hidden = false;
  cmsg.focus();
  cmsg.select(); // typing replaces it, Enter takes it as it is
};
const closeCommit = () => {
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
  refreshGit();
};
$("ccancel").onclick = closeCommit;
cmsg.onkeydown = (e) => {
  if (e.key === "Escape") closeCommit(); // a block, not an expression: a handler that returns false swallows the key
};
$("commitform").onsubmit = async (e) => {
  e.preventDefault();
  closeCommit();
  await sync(cmsg.value.trim() && `${cmsg.value.trim()}${autoBody}`);
};
// coming back to the window: a project shows its git state and the open file as they are now, and asks the
// server again if the last time is a while ago; the list is checked again if its last round is old
window.addEventListener("focus", () => (project ? (refreshGit(Date.now() - fetchedAt > FETCH_EVERY), fromDisk()) : checkedAt && Date.now() - checkedAt > HALF_HOUR && checkAll()));
window.addEventListener("blur", () => save().catch(fail)); // leaving the window saves at once

// ---- Auto-sync: a sync by itself when typing pauses and when co-authors push (off until switched on, per project) ----
// One timer looks every 10 s (autoSyncDue says whether now is the time); it also asks the server every POLL_MS.
// The sync is the manual one, as it is: its failures show in the status line, never in a dialog.
export const autoBox = $<HTMLInputElement>("autosync");
const autoBadge = $("autobadge");
export const autoKey = () => `autosync:${project!.path}`;
export let typedAt = 0; // the last keystroke
export const setTypedAt = (v: typeof typedAt) => (typedAt = v);
export let touched = false; // typed since git was last read: what git says about the changes is stale
export const setTouched = (v: typeof touched) => (touched = v);
export let syncFails = 0; // auto-syncs that failed in a row
export const setSyncFails = (v: typeof syncFails) => (syncFails = v);
export let retryAt = 0;
export const setRetryAt = (v: typeof retryAt) => (retryAt = v);
let autoTimer = 0;
let autoRunning = false;

const autoState = (): AutoState => ({
  on: autoBox.checked,
  now: Date.now(),
  typedAt,
  unsynced: !!git && (git.changed > 0 || git.ahead > 0),
  behind: git?.behind ?? 0,
  upstream: !!git?.upstream,
  busy: syncing || $<HTMLButtonElement>("compile").disabled || $<HTMLButtonElement>("runcmp").disabled,
  merging: !!git?.merging || conflictFiles.size > 0,
  hidden: document.hidden,
  offline: !navigator.onLine,
  prompt: !$("gtokform").hidden || !$("commitform").hidden,
  failures: syncFails,
  retryAt,
});

function paintAuto() {
  const on = autoBox.checked && !!project;
  const why = on ? pausedReason(autoState()) : "";
  autoBadge.hidden = !on;
  autoBadge.textContent = why ? "auto · paused" : "auto";
  autoBadge.classList.toggle("paused", !!why);
  autoBadge.title = why ? `Auto-sync paused: ${why}` : "Auto-sync is on: Sync runs by itself when you pause typing and when co-authors push";
}

export function armAuto() {
  clearInterval(autoTimer);
  autoTimer = project && autoBox.checked ? window.setInterval(() => autoTick().catch(() => {}), 10_000) : 0;
  paintAuto();
}

async function autoTick() {
  const p = project;
  if (!p || autoRunning || !autoBox.checked) return;
  autoRunning = true;
  try {
    if (autoState().busy) return;
    if (touched && Date.now() - typedAt >= 60_000) {
      touched = false; // git is read again once, after the pause: it knows what was typed and saved by now
      await save();
      await refreshGit();
    }
    if (pollDue(autoState(), fetchedAt)) await refreshGit(true); // a fetch that finds nothing new changes nothing
    if (!isOpen(p) || !autoSyncDue(autoState())) return;
    setErrorSeen("");
    await sync();
    if (!isOpen(p)) return;
    // a conflict or a token prompt has its own place on screen, and stops Auto-sync by itself; any other error is a failure to retry later
    if (errorSeen && !conflictFiles.size) retryAt = Date.now() + backoff(++syncFails);
    else [syncFails, retryAt] = [0, 0];
  } finally {
    autoRunning = false;
    paintAuto();
  }
}

autoBox.onchange = () => {
  if (!project) return;
  localStorage.setItem(autoKey(), autoBox.checked ? "1" : "0");
  [syncFails, retryAt] = [0, 0];
  armAuto();
  status(autoBox.checked ? "Auto-sync is on" : "Auto-sync is off");
};
// back in view or online again: catch up without waiting for the next look
document.addEventListener("visibilitychange", () => !document.hidden && autoTick().catch(() => {}));
window.addEventListener("online", () => autoTick().catch(() => {}));


/** Splits `container` into resizable panes (drag the gutters; widths are remembered) that fold into a thin strip
 * (the − in a header, or a click on the strip) so the others take the room. At least one stays open. Returns
 * `restore`, which lays the panes out again after one was shown or hidden, `toggle` (the nth shown pane) and
 * `reveal` (opens a pane if it is folded). */
function splitters(container: HTMLElement) {
  const all = () => [...container.children].filter((c) => !c.classList.contains("gutter")) as HTMLElement[];
  const panes = () => all().filter((p) => !p.hidden);
  const folded = (p: HTMLElement) => p.classList.contains("folded");
  all().slice(1).forEach((p) => {
    const g = document.createElement("div");
    g.className = "gutter";
    g.setAttribute("role", "separator");
    g.setAttribute("aria-orientation", "vertical");
    g.title = "Drag to resize";
    p.before(g);
  });
  // one layout per number of panes shown (Compare's old PDF comes and goes); widths also per set of folded panes
  const layout = () => `${container.id}${panes().length === all().length ? "" : `:${panes().length}`}`;
  const key = () => `split:${layout()}${panes().some(folded) ? `:f${panes().map((p) => +folded(p)).join("")}` : ""}`;
  const apply = (ws: number[]) => panes().forEach((p, i) => (p.style.flex = folded(p) ? "" : `${ws[i]} 1 0px`));
  const stored = (k: string): unknown => {
    try {
      return JSON.parse(localStorage.getItem(k) ?? "null");
    } catch {
      return null; // no saved layout: CSS defaults
    }
  };
  const store = (k: string, v: unknown) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      // storage off: the layout just isn't remembered
    }
  };
  const widths = () => {
    const saved = stored(key());
    if (Array.isArray(saved) && saved.length === panes().length) apply(saved);
  };

  // the scroll places inside a pane are lost when it is hidden: kept while it is folded
  const places = new WeakMap<HTMLElement, [HTMLElement, number, number][]>();
  const setFolded = (p: HTMLElement, on: boolean) => {
    if (folded(p) === on) return;
    if (on) places.set(p, [...p.querySelectorAll<HTMLElement>(".pdfcol, .cm-scroller, #tree, #diff, #psl, #hllist, #errlist")].map((e) => [e, e.scrollTop, e.scrollLeft]));
    p.classList.toggle("folded", on);
    if (!on) for (const [e, top, left] of places.get(p) ?? []) [e.scrollTop, e.scrollLeft] = [top, left];
  };
  const buttons = new Map<HTMLElement, HTMLButtonElement>();
  const sync = () => {
    const open = panes().filter((p) => !folded(p));
    for (const [p, b] of buttons) {
      const [on, title] = [folded(p), p.dataset.name ?? p.querySelector(".ptitle")?.textContent ?? "pane"]; // the editor's title is its file
      const last = !on && open.length === 1 && open[0] === p;
      b.textContent = on ? "+" : "−";
      b.disabled = last;
      b.title = last ? "The last open pane stays open" : `${on ? "Expand" : "Collapse"} ${title}`;
      b.setAttribute("aria-label", b.title);
      b.setAttribute("aria-expanded", String(!on));
    }
  };
  const toggle = (p: HTMLElement, on = !folded(p)) => {
    if (on && !panes().some((q) => q !== p && !folded(q))) return status("One pane always stays open"); // not the last one
    setFolded(p, on);
    store(`fold:${layout()}`, panes().map(folded));
    widths();
    sync();
    refitPdfs(); // the PDFs fit their new widths in place
  };
  for (const p of all()) {
    const head = p.querySelector<HTMLElement>(":scope > .panehead");
    if (!head) continue;
    const b = Object.assign(document.createElement("button"), { className: "quiet fold", type: "button", onclick: () => toggle(p) });
    head.append(b); // at the right end, where a window's own controls for this would be
    buttons.set(p, b);
  }
  container.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const p = all().find((q) => q.contains(t));
    if (p && folded(p) && t.closest(".panehead") && !t.closest(".fold")) toggle(p, false); // the strip opens the pane
  });

  const restore = () => {
    const list = panes();
    list.forEach((p) => (p.style.flex = ""));
    const saved = stored(`fold:${layout()}`);
    const want = Array.isArray(saved) && saved.length === list.length ? saved.map(Boolean) : list.map(() => false);
    if (want.every(Boolean)) want[0] = false;
    all().filter((p) => p.hidden).forEach((p) => setFolded(p, false));
    list.forEach((p, i) => setFolded(p, want[i]));
    widths();
    sync();
  };
  restore();
  container.addEventListener("pointerdown", (e) => {
    const g = e.target as HTMLElement;
    if (!g.classList.contains("gutter")) return;
    e.preventDefault();
    const items = panes();
    const ws = items.map((p) => p.getBoundingClientRect().width);
    const i = items.indexOf(g.nextElementSibling as HTMLElement) - 1; // the pane before it in the markup may be hidden
    if (i < 0) return;
    const [a, b, x0] = [ws[i], ws[i + 1], e.clientX];
    g.setPointerCapture(e.pointerId);
    g.classList.add("drag");
    const move = (m: PointerEvent) => {
      const d = Math.max(120 - a, Math.min(b - 120, m.clientX - x0)); // no pane narrower than 120px
      [ws[i], ws[i + 1]] = [a + d, b - d];
      apply(ws);
    };
    const up = () => {
      g.removeEventListener("pointermove", move);
      g.removeEventListener("pointerup", up);
      g.classList.remove("drag");
      store(key(), ws);
      refitPdfs();
    };
    g.addEventListener("pointermove", move);
    g.addEventListener("pointerup", up);
  });
  return { restore, toggle: (n: number) => panes()[n] && toggle(panes()[n]), reveal: (p: HTMLElement) => folded(p) && toggle(p, false) };
}
export const editSplit = splitters($("edit"));
export const cmpSplit = splitters($("cmp"));
// ⌥⌘1, ⌥⌘2, ⌥⌘3 fold or open the first, second, third pane of the layout on screen
window.addEventListener(
  "keydown",
  (e) => {
    const n = /^Digit([1-9])$/.exec(e.code)?.[1];
    if (!n || !e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey || $("work").hidden) return;
    e.preventDefault();
    e.stopPropagation();
    ($("cmp").hidden ? editSplit : cmpSplit).toggle(Number(n) - 1);
  },
  true,
);

// ---- people from Overleaf's own history (the git bridge books group edits on one person) ----
export async function readOverleafHistory(loud: boolean) {
  try {
    if (loud) say("Reading Overleaf history…");
    const n = await invoke<number>("overleaf_people", { force: loud }); // in the background, only the projects that changed
    if (loud) say(`Overleaf history: ${n} people across your projects`);
    olConnected(true);
    if (loud || !typingInList()) await refresh();
  } catch (e) {
    const err = String(e);
    if (err === "NO_SESSION") return olConnected(false);
    if (err.includes("OVERLEAF_LOGIN")) {
      olConnected(false);
      say("Overleaf signed you out — press Connect Overleaf to sign in again", true);
    } else if (loud) say(err, true);
  }
}
let olOn = false;
/** The button says whether Overleaf is linked; once it is, a click re-reads the history. */
function olConnected(on: boolean) {
  olOn = on;
  const b = $("olbtn");
  b.textContent = on ? "✓ Overleaf connected" : "Connect Overleaf";
  b.classList.toggle("ok", on);
  b.title = on
    ? "Signed in to Overleaf: authors include everyone in each project's Overleaf history. Click to read it again."
    : "Sign in to Overleaf once so overtree can read who edited each project from Overleaf's own history (the git bridge books group edits on one person)";
}
$("olbtn").onclick = () => (olOn ? readOverleafHistory(true) : invoke("overleaf_connect").catch(oops));
listen("overleaf-connected", () => readOverleafHistory(true));

// ---- the ⋯ menu: updates, and signing out of Overleaf and git ----
let releaseUrl = "";
const MS_DAY = 86_400_000;
/** Asks GitHub for the newest release. `loud` (the menu item) says what it found; the daily check says something only when there is news. */
async function checkUpdate(loud: boolean) {
  try {
    if (loud) say("Checking for updates…");
    const u = await invoke<{ current: string; latest: string; newer: boolean; url: string }>("check_update");
    try {
      localStorage.setItem("update-checked", String(Date.now()));
    } catch {
      // not remembered: it asks again next start
    }
    if (u.newer) {
      releaseUrl = u.url;
      $("updtext").textContent = `overtree ${u.latest} is available (this is ${u.current}).`;
      $("upd").hidden = false;
      if (loud) say("");
    } else if (loud) say(`You're up to date (overtree ${u.current}).`);
  } catch {
    if (loud) say("Couldn't reach GitHub to check for updates. Are you offline?");
  }
}
$("updopen").onclick = () => invoke("open_release", { url: releaseUrl }).catch(oops);
$("updx").onclick = () => ($("upd").hidden = true);
try {
  if (Date.now() - Number(localStorage.getItem("update-checked") ?? 0) > MS_DAY) checkUpdate(false);
} catch {
  // storage off: no daily check, the menu still works
}

$("acctbtn").onclick = async () => {
  const r = $("acctbtn").getBoundingClientRect();
  const hosts = await invoke<string[]>("git_token_hosts").catch(() => [] as string[]);
  const forget = (host: string | null) => async () => {
    const what = host ?? "every host";
    const sure = await confirm(
      `The saved token for ${what} is removed from this computer. The next Sync or Fetch to ${host ?? "any of them"} asks for a token again. The token itself stays valid on the server until you revoke it there.`,
      { title: host ? `Forget the token for ${host}?` : "Forget all git tokens?", kind: "warning", okLabel: "Forget", cancelLabel: "Keep" },
    ).catch(() => false);
    if (!sure) return;
    const n = await invoke<number>("forget_git_tokens", { host }).catch(oops);
    if (n !== undefined) say(n ? `Forgot ${n === 1 ? "1 git token" : `${n} git tokens`}. The next Sync or Fetch asks again.` : "No such token was saved.");
  };
  popup(r.right - 190, r.bottom + 4, [
    { label: "Check for updates", run: () => checkUpdate(true) },
    "-",
    {
      label: "Sign out of Overleaf…",
      disabled: !olOn,
      run: async () => {
        const sure = await confirm(
          "overtree forgets your Overleaf sign-in, including the cookies of its sign-in window. Authors and versions from Overleaf's history stop updating until you press Connect Overleaf and sign in again. Git tokens are kept.",
          { title: "Sign out of Overleaf?", kind: "warning", okLabel: "Sign out", cancelLabel: "Stay signed in" },
        ).catch(() => false);
        if (!sure) return;
        try {
          const warn = await invoke<string>("overleaf_signout");
          olConnected(false);
          say(warn || "Signed out of Overleaf.", !!warn);
        } catch (e) {
          oops(e);
        }
      },
    },
    "-",
    ...(hosts.length ? hosts.map((h) => ({ label: `Forget git token: ${h}…`, run: forget(h) })) : [{ label: "No saved git tokens", disabled: true }]),
    ...(hosts.length > 1 ? [{ label: "Forget all git tokens…", run: forget(null) }] : []),
  ]);
};
