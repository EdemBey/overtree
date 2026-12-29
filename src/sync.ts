// Git: Sync, the conflict screens' glue, restoring an old version, and Auto-sync.
import { invoke } from "@tauri-apps/api/core";
import { EditorState } from "@codemirror/state";
import { confirm, save as saveAs } from "@tauri-apps/plugin-dialog";
import { autoResolve, findConflicts } from "./conflicts";
import { autosaveDue, autoSyncDue, backoff, pausedReason, pollDue, type AutoState } from "./autosync";
import { commitMessage, type FileDiff, type Heading } from "./compare";
import type { Discard, GitState, Incoming, Project } from "./types";
import { $, el, errorSeen, fail, FORBIDDEN, say, setErrorSeen, status } from "./util";
import { HALF_HOUR, checkAll, checkedAt, popup } from "./home";
import { buildTree, compile, engineSel, file, fromDisk, isOpen, jump, lockSlot, mainKey, mainSel, markActive, openFile, project, readOthers, save, setDirty, setIndex, setLocked, setMyName, setTexFiles, show, showDiagnostics, texFiles, view } from "./editor";
import { enterCompare, isDiscard, showCompare, toCommit } from "./compareView";
import { agentBusy, unreviewedKey } from "./edits";
import { confirmDiscard, confirmOverwrite, createOnGithub, explainNoGit, noGitHidden, type Overwrite } from "./move";

// ---- git: one Sync commits what changed, merges the co-authors' commits and pushes ----
const gitChip = $<HTMLButtonElement>("gitstate");
const syncBtn = $<HTMLButtonElement>("gsync");
const SYNC_TITLE = syncBtn.title;
const fetchBtn = $<HTMLButtonElement>("gfetch");
const seeNew = $<HTMLButtonElement>("seenew");
export let git: GitState | null = null; // as last read; null until then, and where the folder is no repository
export const setGit = (v: typeof git) => (git = v);
export let syncing = false;
let fetching: Promise<unknown> = Promise.resolve(); // the fetch in the background; a sync waits for it, two would fight over the same refs
let fetchingIn = ""; // the project it is for
let fetchedAt = 0;
/** Asks the server of `p` what is new, after the fetch that is under way there. The files stay as they are. */
function fetchFrom(p: Project) {
  const run = (fetchingIn === p.path ? fetching : Promise.resolve()).then(() => invoke("git_run", { path: p.path, action: "fetch" }));
  fetchingIn = p.path;
  fetching = run.catch(() => {});
  return run;
}
const FETCH_EVERY = 5 * 60_000; // back in the window after this long, the server is asked again: there is no Fetch button

/** The chip beside Sync: the branch, then what a sync would do. Nothing to do is not spelled out in zeros. */
function paintGit(s: GitState) {
  if (!s.merging && !syncing) conflictFiles.clear(); // the merge is over, wherever its conflicts were settled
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
  fetchBtn.hidden = s.local;
  seeNew.hidden = !s.behind || s.merging;
  seeNew.textContent = `See ${s.behind} new`;
  syncBtn.textContent = s.local ? "Publish…" : "Sync";
  syncBtn.title = s.local ? "This project is on this computer only. Give it a repository on GitHub, GitLab or another server, to have a copy there and to write with others." : SYNC_TITLE;
  gitChip.title = s.merging
    ? "The merge with your co-authors' commits stopped at a conflict. In each conflict choose Keep mine, Keep theirs or Keep both (or edit the text and delete its <<<<<<<, ======= and >>>>>>> lines), then Sync. Click here to undo the merge instead."
    : s.changed
      ? "Read or edit the message your changes are committed with. Sync writes one by itself."
      : "Branch · ↑ your commits the server lacks · ↓ co-authors' commits you lack, as of the last check";
}

let gitRun = 0;
export async function refreshGit(fetchFirst = false) {
  const p = project;
  if (!p) return;
  let run = 0;
  try {
    if (fetchFirst && !syncing) {
      fetchedAt = Date.now();
      if (!git) gitChip.textContent = "checking…";
      await fetchFrom(p).catch(() => {}); // offline is fine
    }
    if (!isOpen(p)) return; // left during the fetch: its number would drop the open project's answer
    run = ++gitRun;
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (isOpen(p) && run === gitRun) paintGit(s); // answers may come out of order: only the last one asked for counts
  } catch (e) {
    if (!isOpen(p) || run !== gitRun) return;
    git = null;
    gitChip.textContent = "not a git repo?";
    gitChip.title = String(e);
    gitChip.disabled = syncBtn.disabled = true;
  }
}

/** Fetch: gets the co-authors' commits and says what came. An error is shown here, where the fetches in the background are silent. */
async function fetchNow() {
  const p = project;
  if (!p || fetchBtn.disabled) return;
  if (syncing) return status("Wait until this is done: it asks the server too", true);
  fetchBtn.disabled = true;
  status("Asking the server…");
  try {
    await fetchFrom(p);
    fetchedAt = Date.now();
    const news = await invoke<Incoming | null>("incoming", { path: p.path });
    if (!isOpen(p)) return;
    await refreshGit();
    if (!isOpen(p)) return;
    const n = news?.commits.length ?? 0;
    const who = [...new Set(news?.commits.map((c) => c.author))].join(", ");
    status(!news ? "This branch is not on the server" : n ? `${n} new commit${n === 1 ? "" : "s"} on the server, by ${who}. Sync merges ${n === 1 ? "it" : "them"} into your text` : "Nothing new on the server");
  } catch (e) {
    const err = String(e);
    if (!isOpen(p)) return;
    if (err.startsWith("AUTH_REQUIRED:")) askGitToken(err, "Not fetched", fetchNow);
    else {
      status(`Not fetched: ${why(err)}`, true);
      offerNoGit(err);
    }
  } finally {
    fetchBtn.disabled = false;
  }
}
fetchBtn.onclick = fetchNow;
/** Git's complaint without its own words before the reason. */
const why = (err: string) => err.trim().split("\n").find((l) => /^(fatal|error): /.test(l))?.replace(/^\w+: (unable to access '[^']*': )?/, "") ?? err;

/** Compare, with what the co-authors did since the last common version: the user's own work is on neither side. */
async function seeTheirs(p: Project) {
  const news = await invoke<Incoming | null>("incoming", { path: p.path });
  if (news && isOpen(p)) await enterCompare(news.base, news.to);
}
seeNew.onclick = () => project && seeTheirs(project).catch(fail);

/** A sync or an agent can delete the open file. Left in the editor, the next keystroke would save it back: show the main file instead (or nothing).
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
  return `${gone} was deleted${next !== null ? `; showing ${main}` : ""}`;
}

/** After git or an agent rewrote files (a merge, an undone one): the open file as it is on disk now, the files it brought or
 * took away, and what happens to an open file that is gone. If the user typed meanwhile, the next save asks which
 * version of the open file to keep. Says what it did to the open file, or nothing. */
export async function afterGit(p: Project) {
  await fromDisk();
  setIndex(null); // their labels and keys
  const now = await invoke<{ files: string[] }>("list_tex", { path: p.path }).catch(() => null);
  if (!now || !isOpen(p)) return "";
  if (String(now.files) !== String(texFiles)) (setTexFiles(now.files), buildTree(now.files), markActive());
  else readOthers();
  return closeIfGone(now.files);
}

let restored: { path: string; message: string } | null = null; // set by a restore, until the next sync has committed it

/** The message a commit gets when the user wrote none: made from what changed since the commit `head`. */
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

/** While files are rewritten: what is typed then would be saved over them. */
const hold = (on: boolean) => view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of(setLocked(on) || !file)) });

/** Sync: saves, commits what changed (with `message`, or one made from the changes), merges what the co-authors
 * pushed, pushes. The backend does it in three steps: the editor is held only for the middle one, which rewrites
 * files; the wait for the server, before and after it, leaves it free. */
// shortcut: the autosave is not held back while git merges. A save that lands before the merge makes git refuse
// it ("Sync again"), one that lands after it meets the disk guard; hold saves for the merge itself if the gap
// between that guard's check and its write ever bites
async function sync(message?: string, settled = "") { // `settled`: the words of conflicting paragraphs were merged just now, and this is the sync that finishes the merge
  const p = project;
  if (!p || syncing) return;
  if (agentBusy(p.path)) return status("The agent is still working: sync when it is done, or stop it", true);
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  status("Syncing…");
  const step = (action: string, done: string) => invoke<string>("git_run", { path: p.path, action, message, done });
  let said = ""; // what the sync did, shown again when the build after it has nothing to say
  let committed = true;
  let resume = ""; // set when a stopped merge was settled by merging words: sync again, which finishes it
  try {
    await committing;
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (!message?.trim() && s.changed && !s.merging) message = await autoMessage(p, s.head);
    let done = await step("sync-fetch", "");
    // the merge rewrites files, and typing then would be saved over their merged text: held until they are read back
    hold(true);
    if (localStorage.getItem(unreviewedKey(p.path)) !== null) localStorage.setItem(unreviewedKey(p.path), "1"); // the merge brings co-authors' text, which must not be marked as the agent's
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
    localStorage.removeItem(unreviewedKey(p.path)); // the user published the agent's edits themselves
    [syncFails, retryAt] = [0, 0]; // a sync that went through, by hand too, ends auto-sync's waiting after a failure
    if (note) said += `. ${note}`;
    if (settled) said = `${settled}. ${said}`;
    status(said, !!note);
    paintAuto(); // no longer waiting for this sync
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      askGitToken(err, "Not synced", () => sync()); // what there was to commit is committed by now: this fetches, merges and pushes
    } else if (err === NO_IDENTITY) {
      committed = false;
      if (isOpen(p)) askIdentity("Not synced", () => sync(message));
    } else if (err.startsWith("CONFLICT:")) {
      if (isOpen(p)) {
        // the blocks whose words merge cleanly are settled here; only the rest is left to the user. Once, not again after the sync it starts
        const words = settled ? null : await mergeWords(p, err.slice("CONFLICT:".length)).catch(() => null);
        if (words?.note && !words.report.trim()) resume = words.note;
        else await showConflict(words?.note ? words.report : err.slice("CONFLICT:".length), words?.note).catch(fail);
      }
    } else {
      status(err, true);
      if (isOpen(p)) offerNoGit(err);
    }
  } finally {
    syncing = false;
    if (committed) restored = null; // its commit was made by the first step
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
 * on disk meanwhile, stays as git left it. The editor is held while the files are rewritten.
 * Gives what the status line says of it (empty if no block merged) and the report of what is left to settle. */
async function mergeWords(p: Project, report: string) {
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

// git signs every commit with a name and an email; who never set git up is asked for them once per project
const NO_IDENTITY = "IDENTITY_NEEDED";
let afterIdentity: () => unknown = () => {};
function askIdentity(what: string, then: () => unknown) {
  afterIdentity = then;
  $<HTMLInputElement>("idname").value = localStorage.getItem("git-name") ?? ""; // as given for another project
  $<HTMLInputElement>("idmail").value = localStorage.getItem("git-email") ?? "";
  $("gitgroup").hidden = true;
  $("idform").hidden = false;
  $("idname").focus();
  status(`${what}: git needs your name and email to sign your changes. Co-authors see them`, true);
}
const closeIdentity = () => {
  $("idform").hidden = true;
  $("gitgroup").hidden = false;
};
$("idcancel").onclick = closeIdentity;
$("idform").onsubmit = async (e) => {
  e.preventDefault();
  const p = project!;
  const [name, email] = ["idname", "idmail"].map((id) => $<HTMLInputElement>(id).value.trim());
  try {
    await invoke("set_identity", { path: p.path, name, email });
  } catch (err) {
    return fail(err);
  }
  localStorage.setItem("git-name", name);
  localStorage.setItem("git-email", email);
  if (!isOpen(p)) return; // the user opened another project meanwhile
  setMyName(name);
  closeIdentity();
  await afterIdentity();
};

/** Overleaf has no git for the project: the window about the way without it, unless the user put it away or Auto-sync asked. */
const offerNoGit = (err: string) => void (err.includes("no git access") && !autoRunning && !noGitHidden() && explainNoGit());

let afterTok: () => unknown = () => {};
/** The token form, for an `AUTH_REQUIRED:<host>:<why>` error; `then` is tried again with the token. */
function askGitToken(err: string, what: string, then: () => unknown) {
  const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
  afterTok = then;
  // the field names its host itself: a label beside it left the field 70 px wide in a 1000 pt window
  Object.assign($<HTMLInputElement>("gtok"), { placeholder: `Token for ${host}`, title: `Token for ${host}` }).dataset.host = host;
  $("gitgroup").hidden = true;
  $("gtokform").hidden = false;
  $("gnogit").hidden = host !== "git.overleaf.com";
  $("gtok").focus();
  status(`${what}: ${why === "rejected" ? "the server rejected the saved token" : why === "forbidden" ? FORBIDDEN : "the server wants a token"}`, true);
}
const closeTok = () => {
  $("gtokform").hidden = true;
  $("gitgroup").hidden = false;
  $<HTMLInputElement>("gtok").value = "";
};
$("gnogit").onclick = () => (closeTok(), explainNoGit());
$("gtokcancel").onclick = closeTok;
$("gtokhelp").onclick = () => invoke("open_token_page", { host: $("gtok").dataset.host }).catch(fail);
$("gtokform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("gtok").dataset.host, token: $<HTMLInputElement>("gtok").value });
  } catch (err) {
    return fail(err); // e.g. a broken tokens.toml: retrying would only hide this message
  }
  closeTok();
  await afterTok();
};
syncBtn.onclick = () => (git?.local ? askServer() : sync());

// ---- a server for a project that has none, or another one ----
const srvUrl = $<HTMLInputElement>("srvurl");
export function askServer() {
  if (!project || !$("cmp").hidden || $("gitgroup").hidden) return; // another form is open there
  $("gitgroup").hidden = true;
  $("srvform").hidden = false;
  srvUrl.focus();
  status(git?.local ? "Have a link? Paste it and press Publish. No link yet? creates a new repository or project" : "The project moves to another repository with its history. The old one stays as it is, and Sync no longer goes there");
}
const closeServer = () => {
  $("srvform").hidden = true;
  $("gitgroup").hidden = false;
};
$("srvcancel").onclick = () => (closeServer(), status(""));
srvUrl.onkeydown = (e) => {
  if (e.key === "Escape") $("srvcancel").click();
};
$("srvnew").onclick = () => {
  const r = $("srvnew").getBoundingClientRect();
  const page = (gitlab: boolean) => () => invoke("open_new_repo", { gitlab }).catch(fail);
  popup(r.left, r.bottom, [{ label: "New GitHub repository…", run: () => (closeServer(), void createOnGithub()) }, { label: "New on GitHub, by hand", run: page(false) }, { label: "New on GitLab, by hand", run: page(true) }, "-", { label: "New Overleaf project (paid plan)…", run: () => void toOverleaf() }]);
};
$("srvform").onsubmit = (e) => (e.preventDefault(), closeServer(), void publish(srvUrl.value.trim()));

/** A new project on Overleaf made of this one. The browser sends it; the form then waits for the link to connect the two. */
async function toOverleaf() {
  const p = project;
  if (!p || syncing) return;
  if (agentBusy(p.path)) return status("The agent is still working: publish when it is done, or stop it", true);
  const sure = await confirm(
    `Your browser opens, and all files of ${p.name} go to overleaf.com. Overleaf makes a new project of them in the account you are signed in to there.\n\nThen paste the new project's link here, and Sync goes there. That takes Overleaf's git, which only a paid plan has. Without one, choose GitHub or GitLab instead.`,
    { title: "Send this project to Overleaf?", okLabel: "Send to Overleaf" },
  ).catch(() => false);
  if (!sure || !isOpen(p) || syncing) return;
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  try {
    await committing;
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    const args = { path: p.path, message: s.changed ? await autoMessage(p, s.head) : "", main: mainSel.value, engine: engineSel.value };
    const large = await invoke("send_to_overleaf", args).then(() => false, (e) => { if (e !== "TOO_LARGE") throw e; return true; });
    if (large) {
      const to = await saveAs({ title: "Too large to send by itself: save it as a zip, then upload that on Overleaf", defaultPath: `${p.name.replace(/[\\/:*?"<>|]/g, " ")}.zip` });
      if (!to) return status("Not sent");
      await invoke("send_to_overleaf", { ...args, save: to });
    }
    if (!isOpen(p)) return;
    srvUrl.value = "";
    if ($("srvform").hidden) askServer();
    status(`${large ? "On Overleaf choose New project → Upload project, and give it the zip. Then" : "When Overleaf shows the new project,"} paste its link here to sync with it`);
  } catch (e) {
    if (!isOpen(p)) return;
    if (e === NO_IDENTITY) (closeServer(), askIdentity("Not sent", toOverleaf));
    else status(String(e), true);
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
}

/** `agreed`: what the user said may be replaced on Overleaf (`Overwrite.key`). `gh`: the program gh made the repository, so its sign-in fills it. */
export async function publish(url: string, agreed?: string, gh = false): Promise<void> {
  const p = project;
  if (!p) return;
  srvUrl.value = url; // kept for another try
  if (syncing || agentBusy(p.path)) {
    askServer();
    return status(syncing ? "A sync is running: press Publish when it is done" : "The agent is still working: publish when it is done, or stop it", true);
  }
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  status("Publishing…");
  let lost: Overwrite | undefined;
  try {
    await committing;
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    const [said, at] = await invoke<[string, string]>("publish_project", { path: p.path, url, message: s.changed ? await autoMessage(p, s.head) : "", agreed, gh });
    p.url = at;
    if (!isOpen(p)) return; // the forms and the status line are another project's now
    srvUrl.value = "";
    closeServer();
    status(said);
  } catch (e) {
    const err = String(e);
    if (!isOpen(p)) return;
    if (err.startsWith("AUTH_REQUIRED:")) {
      askGitToken(err, "Not published", () => publish(url, agreed, gh));
      if (err.startsWith("AUTH_REQUIRED:git.overleaf.com:")) status("Not connected: Overleaf's git wants a token, and gives one only with a paid plan. Without one, press Cancel and publish to GitHub or GitLab instead", true);
    }
    else if (err === NO_IDENTITY) askIdentity("Not published", () => publish(url, agreed, gh));
    else if (err.startsWith("OVERWRITE:")) lost = JSON.parse(err.slice("OVERWRITE:".length));
    else (askServer(), status(err, true), offerNoGit(err)); // the form again, with the address still in it
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
  if (!lost) return;
  status("Nothing is changed yet, here or on Overleaf");
  const yes = await confirmOverwrite(lost, p.name);
  if (!isOpen(p)) return;
  if (yes) return publish(url, lost.key); // asked again if something changed there meanwhile
  askServer();
  status("Not connected. Nothing was changed, here or on Overleaf");
}

// ---- commits that stay on this computer (⌘S), and autosaves when typing pauses ----
let committing: Promise<unknown> = Promise.resolve(); // a sync and a restore wait for it
let byHand = false; // a commit is running
let autosaving = false;
let savedAt = 0; // the last keystroke that an autosave has
let told = ""; // why the last autosave failed: said once, not at every pause
/** What the user chose in Settings: autosaves on or off and after how many seconds, and Auto-sync's minutes. */
export const habits = {
  get autosave() { return localStorage.getItem("autosave") !== "0"; },
  set autosave(on) { localStorage.setItem("autosave", on ? "1" : "0"); },
  get seconds() { return Number(localStorage.getItem("autosave-s")) || 30; },
  set seconds(n) { localStorage.setItem("autosave-s", String(n)); },
  get minutes() { return Number(localStorage.getItem("autosync-min")) || 1; },
  set minutes(n) { localStorage.setItem("autosync-min", String(n)); },
};

/** ⌘S: saves, and commits what changed since the last commit, with `message` or one made from the changes. */
export function commitNow(message = "") {
  const p = project;
  if (!p || byHand) return; // the menu and the page may both hear one ⌘S
  if (syncing) return void save().catch(fail); // the sync commits it
  if (!git) return void save().then(() => status(`Saved ${file}`), fail); // no repository
  if (agentBusy(p.path)) return void save().then(() => status(`Saved ${file}. It is not committed while the agent works`), fail);
  if (git.merging || conflictFiles.size) return void save().then(() => status(`Saved ${file}. Settle the conflicts, then Sync finishes the merge`), fail);
  byHand = true;
  committing = committing.then(async () => {
    try {
      await save();
      const s = await invoke<GitState>("git_state", { path: p.path });
      const said = await invoke<string>("git_run", { path: p.path, action: "commit", message: message.trim() || (await autoMessage(p, s.head)) });
      if (restored?.path === p.path) restored = null; // this commit has it
      if (isOpen(p)) status(said.startsWith("Committed") && s.upstream ? `${said} · Sync sends it` : said);
    } catch (e) {
      if (String(e) !== NO_IDENTITY) fail(e);
      else if (isOpen(p)) askIdentity("Not committed", () => commitNow(message));
    } finally {
      byHand = false;
      refreshGit();
    }
  });
}

async function autosaveTick() {
  const p = project;
  const busy = !p || !git || git.merging || syncing || byHand || autosaving || agentBusy(p.path); // halfway through one of these is no state to come back to
  if (!autosaveDue({ on: habits.autosave, now: Date.now(), typedAt, savedAt, idle: habits.seconds * 1000, busy })) return;
  savedAt = typedAt;
  autosaving = true;
  try {
    await save();
    if (isOpen(p!)) await invoke("git_run", { path: p!.path, action: "autosave" });
    told = "";
  } catch (e) {
    if (isOpen(p!) && told !== String(e)) status(`No autosave: ${(told = String(e))}`, true);
  } finally {
    autosaving = false;
  }
}
let autosaved: Promise<unknown> = Promise.resolve(); // the autosave under way
setInterval(() => !autosaving && (autosaved = autosaveTick()), 5000);

/** The form for a message of the user's own. `local`: ↵ commits, and does not sync. */
export async function commitForm(local = false) {
  enterCommits = local;
  showCompare(false);
  await gitChip.onclick?.(new PointerEvent("click"));
}
let enterCommits = false;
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
  enterCommits = false;
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
  refreshGit();
};
$("ccancel").onclick = closeCommit;
cmsg.onkeydown = (e) => {
  if (e.key === "Escape") closeCommit(); // a block, not an expression: a handler that returns false swallows the key
};
const written = () => cmsg.value.trim() && `${cmsg.value.trim()}${autoBody}`;
$("cdiscard").onclick = () => (closeCommit(), void discardChanges());
$("conly").onclick = () => (closeCommit(), commitNow(written()));
$("csync").onclick = () => (closeCommit(), void sync(written()));
$("commitform").onsubmit = (e) => (e.preventDefault(), $(enterCommits ? "conly" : "csync").click());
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
  idle: habits.minutes * 60_000,
  unsynced: !!git && (git.changed > 0 || git.ahead > 0),
  behind: git?.behind ?? 0,
  upstream: !!git?.upstream,
  busy: syncing || (!!project && agentBusy(project.path)) || $<HTMLButtonElement>("compile").disabled || $<HTMLButtonElement>("runcmp").disabled,
  merging: !!git?.merging || conflictFiles.size > 0,
  unreviewed: !!project && localStorage.getItem(unreviewedKey(project.path)) !== null,
  hidden: document.hidden,
  offline: !navigator.onLine,
  prompt: !$("gtokform").hidden || !$("srvform").hidden || !$("commitform").hidden || !$("idform").hidden,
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
    if (touched && Date.now() - typedAt >= habits.minutes * 60_000) {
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

/** Compare's way back: the project (or just `file`) becomes what version `value` (a commit, or "ol:<v>") had, in the
 * working copy only: no history is rewritten and nothing is pushed; the next Sync commits and publishes it. What is
 * there now is first committed locally by the backend, so a restore can itself be restored. */
export async function restoreVersion(value: string, name: string, file?: string) {
  const p = project;
  if (!p || syncing) return;
  if (agentBusy(p.path)) return status("The agent is still working: restore when it is done, or stop it", true);
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  const ok = await confirm(
    `${file ? `${file} becomes as it was in the ${name}; your other files stay.` : `Your files become the ${name}.`} Your current text is kept in history (commit "Before restoring…").${!file && isDiscard(value) ? " Your files go back to before the discard, so your co-authors' work that came with it goes out of them, and the next Sync would publish that. To take back only a file of yours, use Restore beside it in the list." : ""} Nothing is published until you Sync.${autoBox.checked ? " Auto-sync is on, so it is published when you next pause." : ""}`,
    { title: "Restore", kind: "warning", okLabel: "Restore", cancelLabel: "Cancel" },
  ).catch(() => false);
  // the dialog took time: a sync (auto-sync too) or a merge may have started meanwhile
  if (!ok || !isOpen(p) || syncing || agentBusy(p.path)) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  syncing = true; // no sync, and no auto-sync, while the files are being replaced
  syncBtn.disabled = gitChip.disabled = true;
  try {
    await committing;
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
    if (String(e) !== NO_IDENTITY) fail(e);
    else if (isOpen(p)) {
      showCompare(false); // the form is in the editor's toolbar
      askIdentity("Nothing was restored", () => status("Saved. Now restore the version again"));
    }
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
}

/** Discard my changes: the files and the branch become what the server has, or the last commit where there is no server.
 * The backend keeps what was here first (Compare lists it), and does nothing if anything is not as the user saw it. */
export async function discardChanges() {
  const p = project;
  if (!p) return;
  const busy = () =>
    agentBusy(p.path) ? "The agent is still working: discard when it is done, or stop it"
      : git?.merging || conflictFiles.size ? "Finish or undo the unfinished merge first"
        : "";
  if (syncing) return status("Wait until this is done, then discard", true);
  if (busy()) return status(busy(), true);
  syncing = true; // no sync, commit, autosave or auto-sync from here to the end, the question too
  syncBtn.disabled = gitChip.disabled = true;
  status("Asking the server…");
  let see = false;
  let said = "";
  try {
    await committing;
    await autosaved;
    await save();
    let note = "";
    const late = () => new Promise((_, no) => setTimeout(no, 30_000, "it did not answer in 30 seconds"));
    if (!git?.local) await Promise.race([fetchFrom(p), late()]).catch((e) => {
      const err = String(e);
      note = `The server could not be asked (${err.startsWith("AUTH_REQUIRED:") ? "it wants a token" : why(err)}). This goes back to what was last fetched from it; there may be newer work.`;
    });
    for (;;) {
      if (!isOpen(p)) return;
      const d = await invoke<Discard>("discard_look", { path: p.path });
      if (!isOpen(p)) return;
      if (!d.files.length && !d.commits.length) return status("There is nothing of yours to discard");
      status("Nothing is changed yet");
      const choice = await confirmDiscard(d, note);
      if (!isOpen(p)) return;
      if (choice === "see") return void (see = true);
      if (!choice) return status("Nothing was discarded");
      if (busy()) return status(busy(), true);
      hold(true);
      try {
        await save(); // the last second of typing: with it the files are not those of the list, and the question comes again
        const left = await invoke<string[]>("discard_changes", { path: p.path, key: d.key });
        if (restored?.path === p.path) restored = null;
        localStorage.removeItem(unreviewedKey(p.path)); // the agent's edits went with the rest
        const still = left.length ? `Not as on the server, and the next Sync would send them: ${left.join(", ")}. Auto-sync is off until you switch it on again` : "";
        if (left.length) localStorage.setItem(`autosync:${p.path}`, "0"); // it would send them before the user can do that
        if (!isOpen(p)) return void (still && (project ? status : say)(`${p.name}: ${still}`, true));
        if (left.length && autoBox.checked) autoBox.click();
        showCompare(false);
        const gone = await afterGit(p);
        const n = d.server?.commits.length ?? 0;
        said = `Discarded: the project is ${d.server ? `as on the server${n ? `, with ${n} new commit${n === 1 ? "" : "s"}` : ""}` : "as in your last commit"}. What you had is in Compare, as “Before discarding my changes”${gone ? `. ${gone}` : ""}${still ? `. ${still}` : ""}`;
        return status(said, !!left.length);
      } catch (e) {
        if (String(e) !== "CHANGED") throw e;
        note = "Something changed while you were reading. This is how it is now.";
      } finally {
        hold(false);
      }
    }
  } catch (e) {
    const half = String(e).startsWith("The discard stopped half-way");
    if (half) localStorage.setItem(`autosync:${p.path}`, "0"); // it would send what is damaged
    if (isOpen(p)) {
      if (half && autoBox.checked) autoBox.click();
      await afterGit(p); // what was written is on the disk
      fail(e);
    } else (project ? status : say)(`${p.name}: ${e}`, true);
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
    if (said && isOpen(p)) compile(false, said).catch(() => {});
    if (see) seeTheirs(p).catch(fail);
  }
}
