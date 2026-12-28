// Around a run that edits the project (a plugin's, such as the AI assistant's): no sync meanwhile, its edits marked in the
// PDF against the text from before it, the PDF following them, and the backlog's history.
import { invoke } from "@tauri-apps/api/core";
import { changesOf, textOf, type Change, type FileDiff, type Heading } from "./compare";
import { noteBacklogChange } from "./backlog";
import type { Project } from "./types";
import { $, status } from "./util";
import { compile, compileEdited, fromDisk, isOpen, project, save } from "./editor";
import { afterGit, armAuto, refreshGit, syncing } from "./sync";
import { marksIn, placesIn, reveal } from "./compareView";
import { type Deco } from "./pdf";

let running: string | null = null; // the path of the project a run edits: one at a time

export const agentBusy = (path: string) => running === path;
/** Set while a project holds an agent's edits that no sync by the user has published: Auto-sync waits. The value is
 * the snapshot from before those edits, which the PDF's marks are made against, or "1" for no marks. */
export const unreviewedKey = (path: string) => `unreviewed:${path}`;

// ---- the agent's edits, marked in the PDF ----
const known = new Set<string>(); // the edits marked before: a new one is scrolled to while the agent works
let at = -1; // the edit gone to last
const says = (c: Change) => `${c.newFile ?? c.oldFile}\n${c.runs.map((r) => `${textOf(c.a, r.a0, r.a1)}→${textOf(c.b, r.b0, r.b1)}`).join("\n")}`;
/** The edits that have a mark in the PDF on screen, in reading order. */
const marked = () => [...new Set([...$("pdf").querySelectorAll<HTMLElement>("[data-c]")].map((m) => Number(m.dataset.c)))].sort((a, b) => a - b);

/** "Agent's edits 7", and "3 / 7" once one was gone to. */
const label = (on = marked()) => void ($("agentnext").textContent = `Agent's edits ${on.includes(at) ? `${on.indexOf(at) + 1} / ` : ""}${on.length}`);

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
        const fresh = on.find((n) => !known.has(says(changes[n])));
        changes.forEach((c) => known.add(says(c)));
        at = -1;
        if (fresh !== undefined && agentBusy(p.path)) reveal($("pdf"), (at = fresh));
        label(on);
      },
    };
  } catch {
    return none; // the snapshot is gone, or no SyncTeX data: the PDF is shown without marks
  }
}
/** Goes to the next edit or the one before; after the last comes the first. */
function step(by: 1 | -1) {
  const on = marked();
  $("pdf").querySelectorAll(".marks .on").forEach((m) => m.classList.remove("on"));
  if (!on.length) return;
  const i = on.indexOf(at);
  reveal($("pdf"), (at = on[i < 0 && by < 0 ? on.length - 1 : (i + by + on.length) % on.length]));
  label(on);
}
$("agentnext").onclick = $("agentdown").onclick = () => step(1);
$("agentup").onclick = () => step(-1);
$("agentseen").onclick = () => {
  if (project) localStorage.setItem(unreviewedKey(project.path), "1");
  $("pdf").querySelectorAll(".marks").forEach((m) => m.remove());
  $("agentmarks").hidden = true;
};

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** While the agent works in `p`: shows the open file as it is edited and, if the user wants that, builds the PDF again. */
async function follow(p: Project, base: string, rebuild: boolean) {
  const now = () => invoke<FileDiff[]>("diff_tex", { path: p.path, a: base, b: "work" }).then((d) => JSON.stringify(d), () => "");
  for (let last = await now(); agentBusy(p.path); await wait(1500)) {
    const text = await now();
    if (text === last || !agentBusy(p.path) || !isOpen(p)) continue;
    await fromDisk();
    // not over a build that runs or a Compare being read; the change is still there the next time
    if (!rebuild || !$("cmp").hidden || $<HTMLButtonElement>("compile").disabled) continue;
    last = text;
    if (!(await compileEdited(p).catch(() => false))) await compile(false, "The agent is working");
  }
}

/** Runs `job`, which edits the files of `p`, and shows what it did. `rebuild`: the PDF follows the edits; without it
 * they are marked at the next Compile. */
export async function editRun<R extends { changed: boolean }>(p: Project, rebuild: boolean, job: () => Promise<R>): Promise<R> {
  if (running) throw new Error("Another run is still editing a project");
  if (syncing) throw new Error("A sync is running: ask in a moment");
  running = p.path; // before the first wait: from here on no sync starts
  const { path } = p;
  const key = unreviewedKey(path);
  const had = localStorage.getItem(key);
  const undo = () => (had === null ? localStorage.removeItem(key) : localStorage.setItem(key, had));
  try {
    await save(); // it reads the disk
    // an earlier run's snapshot stays: all its edits are marked until a sync or until the user hides them
    const base = had && had !== "1" ? had : await invoke<string>("edit_snapshot", { path }).catch(() => "1");
    localStorage.setItem(key, base); // before it starts: should the app die meanwhile, half an edit is not published
    if (base !== "1") follow(p, base, rebuild).catch(() => {});
    await noteBacklogChange(p, "file"); // what was changed by hand before is not the agent's
    const r = await job().catch((e) => {
      undo(); // it did not start
      throw e;
    });
    await noteBacklogChange(p, "agent");
    if (!r.changed) undo();
    running = null;
    if (r.changed && isOpen(p)) {
      const note = await afterGit(p);
      refreshGit();
      const said = `The agent changed files${note ? `. ${note}` : ""}`;
      if (rebuild) compile(false, said).catch(() => {});
      else status(`${said}. Compile shows them in the PDF`);
    }
    return r;
  } finally {
    running = null;
    armAuto(); // the badge says that it waits
  }
}
