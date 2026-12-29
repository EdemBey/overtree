// Compare: two versions side by side with their changes. The diff itself is in compare.ts.
import { invoke } from "@tauri-apps/api/core";
import { barsOf, changesOf, pageWords, textOf, versionName, wordMarks, wordsIn, type Box, type Change, type FileDiff, type Heading, type Span, type Tok } from "./compare";
import type { Build, Commit, GitState } from "./types";
import { $, el, fail, status } from "./util";
import { buildWork, engineAsked, engineSel, openFile, PICK_ENGINE, plural, project, save, view } from "./editor";
import { type Deco, at, glyph, refitPdfs, renderPdf } from "./pdf";
import { restoreVersion } from "./sync";
import { cmpSplit } from "./layout";

type OlVersion = { v: number; time: number; authors: string[] };
let olVersions = new Map<string, OlVersion>();

/** A Compare choice as a commit: Overleaf versions ("ol:<v>") are downloaded and committed
 * locally on first use (cached), git commits pass through. */
export async function toCommit(value: string) {
  const v = olVersions.get(value);
  if (!v) return value;
  status(`Downloading Overleaf version ${v.v}…`);
  return invoke<string>("overleaf_version_commit", { path: project!.path, url: project!.url, v: v.v, time: v.time, authors: v.authors });
}

// ---- compare ----
const va = $<HTMLSelectElement>("va");
const vb = $<HTMLSelectElement>("vb");
export let cmpRun = 0; // ignore results of a comparison the user already replaced
export const setCmpRun = (v: typeof cmpRun) => (cmpRun = v);
let headSha = ""; // the checked-out commit, as of entering Compare
let kept = new Set<string>(); // the autosaves in the menus
let discards = new Set<string>(); // of them, the files before a discard
export const isDiscard = (sha: string) => discards.has(sha);

/** The comparison on screen: the changes in reading order, each with its card in the list; `cur`
 * is the change being read (-1: none yet), `built` says which PDFs (old, new) are shown. */
type Shown = { run: number; path: string; a: string; oldName: string; b: string; changes: Change[]; cards: HTMLElement[]; cur: number; built: [boolean, boolean] };
/** What drawing the marks needs of it. */
type Marked = Pick<Shown, "path" | "changes" | "cards" | "cur">;
export let shown: Shown | null = null;
export const setShown = (v: typeof shown) => (shown = v);

export function showCompare(on: boolean) {
  $("work").classList.toggle("comparing", on); // styles.css swaps the toolbar's controls on this class
  $("cmp").hidden = !on;
  $("edit").hidden = on;
  $("cmpbtn").textContent = on ? "Done" : "Compare";
  status(""); // the other mode's last message would read as this one's
  if (!on) view.focus();
}

$("cmpbtn").onclick = () => ($("cmp").hidden ? enterCompare() : showCompare(false));

let enterRun = 0; // the latest enterCompare: an older one's Overleaf list is dropped
export async function enterCompare(a?: string, b?: string) {
  if (engineAsked()) return status(PICK_ENGINE); // its builds need the answer, and it would hide the question
  try {
    await save();
    const p = project!;
    const entry = ++enterRun;
    // Overleaf's own history: the git bridge exports a project's past as one commit, so for most
    // Overleaf projects these versions are the only history there is. Up to 5 slow requests: not waited for
    // when git alone has two versions; they join the menus when they arrive
    const fetching = invoke<OlVersion[]>("overleaf_versions", { url: p.url }).catch(() => [] as OlVersion[]);
    const [commits, autosaves, git] = await Promise.all([invoke<Commit[]>("list_commits", { path: p.path }), invoke<Commit[]>("list_autosaves", { path: p.path }), invoke<GitState>("git_state", { path: p.path })]);
    headSha = git.head;
    kept = new Set(autosaves.map((c) => c.sha));
    discards = new Set(autosaves.filter((c) => c.author === "overtree" && c.summary.startsWith("Before discarding")).map((c) => c.sha));
    // what is not committed yet is a version too, the newest one
    const dirty = git.changed > 0 && /^[0-9a-f]{40}$/.test(git.head);
    const late = commits.length + Number(dirty) >= 2;
    const versions = late ? [] : await fetching;
    olVersions = new Map(versions.map((v) => [`ol:${v.v}`, v]));
    if (commits.length + autosaves.length + versions.length + Number(dirty) < 2) return (status("Need at least two versions to compare", true), false);
    const when = (t: number) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    // one timeline: git commits and Overleaf versions interleaved, newest first, so days that
    // only exist in Overleaf's history (edited on the site, pulled later) sit where they belong
    const olEntry = (v: OlVersion) => ({ time: v.time, label: `${when(v.time)} · ${v.authors.join(", ") || "?"} · Overleaf v${v.v}`, value: `ol:${v.v}` });
    const timeline = [
      ...commits.map((c) => {
        const s = c.summary.length > 60 ? `${c.summary.slice(0, 60)}…` : c.summary; // keeps the menu a sane width
        return { time: c.time, label: `${when(c.time)} · ${c.author} · ${s} (${c.sha.slice(0, 7)})`, value: c.sha };
      }),
      // an autosave, the files before a discard, or a commit that a discard took off the branch
      ...autosaves.map((c) => ({ time: c.time, label: `${when(c.time)} · ${c.author === "overtree" ? c.summary : `${c.author} · ${c.summary} (discarded)`}`, value: c.sha })),
      ...versions.map(olEntry),
    ].sort((x, y) => y.time - x.time);
    const menus = (timeline: { time: number; label: string; value: string }[]) => {
      const opts = () => timeline.map((t) => Object.assign(new Option(t.label, t.value), { title: String(t.time) })); // the time, for "Restore this version"
      va.replaceChildren(...opts());
      vb.replaceChildren(...(dirty ? [new Option(`Working tree · ${git.changed} file${git.changed > 1 ? "s" : ""} not committed`, "work")] : []), ...opts());
    };
    menus(timeline);
    // default: what is not committed yet against the last commit; with nothing uncommitted, the
    // two newest versions of whichever history has more than one
    const pool = commits.length >= 2 ? commits.map((c) => c.sha) : versions.length ? versions.map((v) => `ol:${v.v}`) : [...commits, ...autosaves].map((c) => c.sha);
    if (dirty && !a && !b) [a, b] = [git.head, "work"];
    else [vb.value, va.value] = [pool[0], pool[1] ?? pool[0]];
    // a commit older than the list's window still has to be selectable
    const pick = (sel: HTMLSelectElement, sha?: string) => {
      if (!sha) return;
      if (![...sel.options].some((o) => o.value === sha)) sel.add(new Option(sha.slice(0, 7), sha));
      sel.value = sha;
    };
    pick(va, a);
    pick(vb, b);
    showCompare(true);
    autoCompare();
    if (late)
      fetching.then((vs) => {
        if (!vs.length || entry !== enterRun || p !== project) return; // another Compare or project came meanwhile
        olVersions = new Map(vs.map((v) => [`ol:${v.v}`, v]));
        const [x, y] = [va.value, vb.value]; // what is picked stays picked
        const extra = vs.map(olEntry);
        menus([...timeline, ...extra].sort((m, n) => n.time - m.time));
        pick(va, x);
        pick(vb, y);
      });
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

let busy = false; // a build is running: it cannot be stopped, and two builds of one version would share a folder
let again = false; // other versions were picked meanwhile

/** Runs one comparison job at a time; versions picked meanwhile are compared when it ends. */
async function alone(job: () => Promise<void>) {
  if (busy) return void ((again = true), status("The running build has to finish first; then this choice is compared"));
  busy = true;
  const btn = $<HTMLButtonElement>("runcmp");
  btn.disabled = true;
  try {
    await job();
  } catch (e) {
    fail(e);
  } finally {
    btn.disabled = false;
    busy = false;
    if (again) ((again = false), autoCompare());
  }
}

/** Compares as soon as two versions are picked, unless that would download an Overleaf version
 * (the site allows 30 downloads an hour): those wait for the Compare button. */
function autoCompare() {
  if ($("cmp").hidden) return;
  if (olVersions.has(va.value) || olVersions.has(vb.value)) return status("Press Compare to fetch the Overleaf version and compare");
  compare();
}
va.onchange = vb.onchange = autoCompare;
$("runcmp").onclick = () => compare();

const secs = (t: number) => `${((performance.now() - t) / 1000).toFixed(1)}s`;

/** Lists what changed between the picked versions at once, then builds the new version (and
 * the old one, if its PDF is switched on) and marks the changes in it. */
const compare = () =>
  alone(async () => {
    if (va.value === vb.value) return status("Pick two different versions", true);
    const run = ++cmpRun;
    const p = project!;
    const t0 = performance.now();
    $("la").textContent = va.selectedOptions[0].text;
    $("lb").textContent = vb.selectedOptions[0].text;
    const picked = [va.value, vb.value];
    const [a, b] = await Promise.all(picked.map(toCommit));
    const fetched = picked.some((v) => olVersions.has(v)) ? `Overleaf download ${secs(t0)} · ` : "";
    if (run !== cmpRun) return;
    const [files, outline, who] = await Promise.all([
      invoke<FileDiff[]>("diff_tex", { path: p.path, a, b }),
      invoke<Heading[]>("outline", { path: p.path, rev: b, main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]), // without it the changes are still listed, by file
      whoBetween(p.path, picked, a, b).catch(() => ""),
    ]);
    if (run !== cmpRun) return;
    const { changes, reflowed } = changesOf(files.filter((f) => f.lines.length), outline);
    // the same two versions again: stay at the change being read
    const cur = shown && shown.path === p.path && shown.a === a && shown.b === b ? Math.min(shown.cur, changes.length - 1) : -1;
    const s: Shown = (shown = { run, path: p.path, a, oldName: oldName(), b, changes, cards: [], cur, built: [false, false] });
    listChanges(s, files.filter((f) => !f.lines.length), reflowed, who);
    if (!oldOn) $("pa").replaceChildren(); // the old PDF of the comparison before this one
    status(`${changes.length} change${changes.length === 1 ? "" : "s"} · building…`);
    const res = await Promise.allSettled([showSide(s, 1), ...(oldOn ? [showSide(s, 0)] : [])]);
    if (run !== cmpRun) return;
    const bad = res.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) return fail(bad.reason);
    const [n, o] = res.map((r) => (r.status === "fulfilled" ? r.value : ""));
    status(`${fetched}${o ? `Old: ${o} — ` : ""}New: ${n} — total ${secs(t0)}`);
  });

/** Who worked between the two versions, in a line: the authors of the commits (or Overleaf
 * versions) the new one has and the old one lacks. */
async function whoBetween(path: string, picked: string[], a: string, b: string) {
  const [x, y] = picked.map((v) => olVersions.get(v));
  const names = (all: string[]) => [...new Set(all.filter(Boolean))].join(", ") || "?";
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  if (x && y) {
    const vs = [...olVersions.values()].filter((v) => v.v > x.v && v.v <= y.v);
    return vs.length ? `${count(vs.length, "Overleaf version")} by ${names(vs.flatMap((v) => v.authors))}` : "";
  }
  if (x || y || kept.has(a) || kept.has(b)) return ""; // a commit against an Overleaf version or an autosave: they share no history to walk
  const cs = await invoke<Commit[]>("commits_between", { path, a, b: b === "work" ? headSha : b });
  return [cs.length ? `${count(cs.length, "commit")} by ${names(cs.map((c) => c.author))}` : "", b === "work" ? "edits not committed yet" : ""].filter(Boolean).join(" + ");
}

/** How many words a change adds and removes. */
const counts = (c: Change) => c.runs.reduce(([add, del], r) => [add + wordsIn(c.b, r.b0, r.b1), del + wordsIn(c.a, r.a0, r.a1)], [0, 0]);
function plusMinus(add: number, del: number) {
  const s = el("span", "cnt");
  if (add) s.append(el("b", "plus", `+${add}`));
  if (del) s.append(el("b", "minus", `−${del}`));
  return s;
}
/** Source text short enough for a tooltip. */
const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 150)} … ${s.slice(-40)}` : s);

/** A change as the list shows it: the new text with the removed words struck through and the
 * added ones marked, kept words only as far as they give the place. */
function changeCard(c: Change, n: number) {
  const card = el("div", `chg${c.runs.every((r) => r.a1 === r.a0) ? " add" : c.runs.every((r) => r.b1 === r.b0) ? " del" : ""}`);
  card.dataset.c = String(n);
  const meta = el("div", "meta");
  if (c.newFile) {
    const src = el("button", "quiet src", `line ${c.at[1]}`);
    src.title = "Open this place in the editor (the line is the new version's)";
    src.onclick = (e) => {
      e.stopPropagation();
      showCompare(false);
      openFile(c.newFile!, c.at[1]).catch(fail);
    };
    meta.append(src);
  }
  meta.append(plusMinus(...(counts(c) as [number, number])), el("span", "out", "not in the PDF"));
  const text = el("p");
  const put = (kind: "" | "del" | "ins", toks: Tok[], from: number, to: number, head: number, tail: number) => {
    if (to <= from) return;
    const s = to - from <= head + tail + 4 ? textOf(toks, from, to) : [head && textOf(toks, from, from + head), "…", tail && textOf(toks, to - tail, to)].filter(Boolean).join(" ");
    text.append(toks[from].sp && text.hasChildNodes() ? " " : "", kind ? el(kind, "", s) : s);
  };
  let j = 0;
  c.runs.forEach((r, k) => {
    put("", c.b, j, r.b0, k ? 8 : 0, 8);
    put("del", c.a, r.a0, r.a1, 45, 12);
    put("ins", c.b, r.b0, r.b1, 45, 12);
    j = r.b1;
  });
  put("", c.b, j, c.b.length, 8, 0);
  card.append(meta, text);
  card.onclick = () => select(n, $("diff"));
  return card;
}

/** The old version as the commit messages name it: "version of Dec 3, 2026 (ab12cd3)" or "(Overleaf v5)". */
function oldName() {
  const ol = olVersions.get(va.value);
  const time = Number(va.selectedOptions[0]?.title); // the menu keeps each version's time there
  return versionName(time ? new Date(time * 1000).toLocaleDateString(undefined, { dateStyle: "medium" }) : "", ol ? `Overleaf v${ol.v}` : va.value.slice(0, 7));
}

const restoreBtn = (s: Shown, file: string) => {
  const b = el("button", "quiet restore", "Restore this file");
  b.title = `Make ${file} as it was in the old version. Only this file changes, in your working copy; Sync publishes it.`;
  b.onclick = () => restoreVersion(s.a, s.oldName, file);
  return b;
};

$("restorebtn").onclick = () => va.value && restoreVersion(va.value, oldName());

/** Fills the Changes pane: who worked between the versions, what each part of the document
 * gained and lost, then every change under its heading. */
function listChanges(s: Shown, others: FileDiff[], reflowed: number, who: string) {
  const out: HTMLElement[] = [];
  const parts = new Map<string, { add: number; del: number; first: number }>();
  let [adds, dels, group] = [0, 0, ""];
  const restorable = new Set<string>(); // the files that got their button: the first heading of each
  s.changes.forEach((c, n) => {
    const [add, del] = counts(c);
    [adds, dels] = [adds + add, dels + del];
    const file = c.newFile ?? c.oldFile!;
    const part = c.section[0] ?? file;
    const g = parts.get(part) ?? parts.set(part, { add: 0, del: 0, first: n }).get(part)!;
    [g.add, g.del] = [g.add + add, g.del + del];
    const where = !c.oldFile ? `${file} · new file` : !c.newFile ? `${file} · removed` : c.oldFile === c.newFile ? file : `${c.oldFile} → ${c.newFile}`;
    const key = `${c.section.join(" › ")}\n${where}`;
    if (key !== group) {
      group = key;
      const h = el("h4", "", c.section.join(" › "));
      h.append(el("span", "", where));
      if (c.oldFile && !restorable.has(c.oldFile)) (restorable.add(c.oldFile), h.append(restoreBtn(s, c.oldFile)));
      out.push(h);
    }
    out.push((s.cards[n] = changeCard(c, n)));
  });
  const top: HTMLElement[] = [];
  if (who) top.push(el("p", "who", `Between these versions: ${who}`));
  if (parts.size > 1) {
    const sum = el("div", "sum");
    for (const [name, g] of parts) {
      const row = el("button", "quiet srow");
      row.append(el("span", "", name), plusMinus(g.add, g.del));
      row.title = "Go to the first change here";
      row.onclick = () => select(g.first);
      sum.append(row);
    }
    top.push(sum);
  }
  if (reflowed) top.push(el("p", "who", `${reflowed} more stretch${reflowed === 1 ? "" : "es"} of lines only wrapped differently: no word changed`));
  if (!s.changes.length) top.push(el("p", "who", others.length || reflowed ? "No words changed in the text." : "The text of these two versions is the same."));
  if (others.length) out.push(el("h4", "", "Other files"));
  // shortcut: the first 200 other files; a list that long is a moved folder, not something to read
  for (const f of others.slice(0, 200)) {
    const row = el("p", "other", !f.old_path ? `${f.new_path} · new` : !f.new_path ? `${f.old_path} · removed` : f.old_path === f.new_path ? `${f.new_path} · changed` : `${f.old_path} → ${f.new_path}`);
    if (f.old_path) row.append(restoreBtn(s, f.old_path));
    out.push(row);
  }
  $("diff").replaceChildren(...top, ...out);
  $("diff").scrollTop = 0;
  $("dstat").replaceChildren(`${s.changes.length} · `, plusMinus(adds, dels));
  $("cpos").textContent = s.changes.length ? `${s.cur < 0 ? "–" : s.cur + 1} / ${s.changes.length}` : "";
  s.cards[s.cur]?.classList.add("on");
  s.cards[s.cur]?.scrollIntoView({ block: "nearest" });
}

/** Lights change `n`'s marks in a PDF column and, with `scroll`, shows the first of them. */
export function reveal(col: HTMLElement, n: number, scroll = true) {
  const marks = col.querySelectorAll<HTMLElement>(`[data-c="${n}"]`);
  marks.forEach((m) => {
    m.classList.remove("flash");
    void m.offsetWidth; // restart the animation
    m.classList.add("on", "flash");
  });
  const m = marks[0];
  if (!scroll || !m) return;
  // a mark taller than the view is shown from its top; a far one at once, since every page
  // scrolled past would be drawn on the way
  const far = Math.abs(m.getBoundingClientRect().top - col.getBoundingClientRect().top) > col.clientHeight * 3;
  m.scrollIntoView({ block: m.offsetHeight > col.clientHeight * 0.7 ? "start" : "center", behavior: far ? "auto" : "smooth" });
}

/** Makes change `n` the one being read: lights its card and its marks, and scrolls every view
 * to it except `from`, where the user picked it. */
function select(n: number, from?: HTMLElement) {
  const s = shown;
  if (!s?.changes.length) return;
  s.cur = n = Math.max(0, Math.min(s.changes.length - 1, n));
  $("cpos").textContent = `${n + 1} / ${s.changes.length}`;
  $("cmp").querySelectorAll(".on").forEach((e) => e.classList.remove("on"));
  s.cards[n].classList.add("on");
  if (from !== $("diff")) s.cards[n].scrollIntoView({ block: "nearest" });
  for (const col of [$("pb"), $("pa")]) reveal(col, n, from !== col);
}
$("cprev").onclick = () => shown && select(shown.cur - 1);
$("cnext").onclick = () => shown && select(shown.cur + 1);
for (const col of [$("pa"), $("pb")])
  col.addEventListener("click", (e) => {
    const m = (e.target as HTMLElement).closest<HTMLElement>("[data-c]");
    if (m) select(Number(m.dataset.c), col);
  });
// J and K (or N and P) step through the changes; by key position, so any keyboard layout works
window.addEventListener("keydown", (e) => {
  if ($("work").hidden || $("cmp").hidden || !shown || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.target as HTMLElement).closest?.("input, select, textarea")) return;
  const step = ({ KeyJ: 1, KeyN: 1, KeyK: -1, KeyP: -1 } as Record<string, number>)[e.code];
  if (!step) return;
  e.preventDefault();
  select(shown.cur + step);
});

// the old version's PDF is built and shown only on request: building it is half of the waiting
let oldOn = false;
try {
  oldOn = localStorage.getItem("cmp:old") === "1";
} catch {
  // storage off: the new version alone
}
function showOld(on: boolean) {
  oldOn = on;
  $("oldbtn").setAttribute("aria-pressed", String(on));
  $("oldpane").hidden = !on;
}
showOld(oldOn);
$("oldbtn").onclick = () => {
  showOld(!oldOn);
  try {
    localStorage.setItem("cmp:old", oldOn ? "1" : "0");
  } catch {
    // not remembered
  }
  cmpSplit.restore(); // the widths kept for this number of panes
  refitPdfs();
  const s = shown;
  if (oldOn && s && !s.built[0]) alone(async () => status(`Old: ${await showSide(s, 0)}`));
};
/** What `renderPdf` draws on a version's pages (`side` 0: old, 1: new): a bar beside every
 * changed stretch at once, and, when a page comes on screen and its text is read, a tint on the
 * changed words and a caret where the other version has words this one lacks. `owner` says which
 * changes a looked-up line belongs to. */
function marker(s: Marked, side: 0 | 1, spans: Span[], owner: Map<string, number[]>): Deco {
  const pages = new Map<number, Map<number, Span[]>>(); // page → change → where it is printed
  const real = new Set<number>(); // changes with a line that prints something
  const first = new Map<number, Span>();
  for (const sp of spans)
    for (const n of owner.get(`${sp.file}:${sp.line}`) ?? []) {
      const page = pages.get(sp.page) ?? pages.set(sp.page, new Map()).get(sp.page)!;
      (page.get(n) ?? page.set(n, []).get(n)!).push(sp);
      if (!sp.near) real.add(n);
      if (!first.has(n)) first.set(n, sp);
    }
  if (side) s.cards.forEach((card, n) => card.classList.toggle("nopdf", !first.has(n)));
  const brief = (c: Change) => {
    const del = clip(c.runs.map((r) => textOf(c.a, r.a0, r.a1)).filter(Boolean).join(" … "));
    const ins = clip(c.runs.map((r) => textOf(c.b, r.b0, r.b1)).filter(Boolean).join(" … "));
    return [del && `− ${del}`, ins && `+ ${ins}`].filter(Boolean).join("\n");
  };
  return (i, div) => {
    const here = pages.get(i);
    if (!here) return;
    const layer = el("div", `marks ${side ? "add" : "del"}`);
    div.append(layer);
    const mark = (cls: string, n: number, b: Box, title: string) => {
      const m = el("div", n === s.cur ? `${cls} on` : cls);
      m.dataset.c = String(n);
      m.title = title;
      Object.assign(m.style, at(b));
      layer.append(m);
    };
    const texts: [number, Span[]][] = [];
    for (const [n, sp] of here) {
      const c = s.changes[n];
      if (!(side ? c.add : c.del).length) {
        // this version has nothing of the change: a pointer at where the other one has it
        if (first.get(n) === sp[0]) mark("gone", n, { x: sp[0].bx - 11, y: sp[0].y, w: 0, h: sp[0].h }, brief(c));
        continue;
      }
      // a change that prints nothing itself (a label, a comment) is shown next to where it is
      const printed = real.has(n) ? sp.filter((x) => !x.near) : sp;
      for (const b of barsOf(printed)) mark(real.has(n) ? "cbar" : "cbar near", n, { x: b.x - 7, y: b.y, w: 2.5, h: b.h }, brief(c));
      const words = printed.filter((x) => !x.near && !x.solid);
      if (words.length) texts.push([n, words]);
    }
    if (!texts.length) return;
    return async (page) => {
      const tc = await page.getTextContent();
      const vp = page.getViewport({ scale: 1 });
      const words = pageWords(tc.items, (f) => tc.styles[f]?.fontFamily ?? "serif", (x, y) => vp.convertToViewportPoint(x, y), glyph);
      for (const [n, sp] of texts) {
        const c = s.changes[n];
        const toks = side ? c.b : c.a;
        // shortcut: a run of more than 80 words keeps the bar and gets no tint (a painted page
        // says less than the bar), and a change with more than 20 gaps no carets; raise if
        // long rewrites need them
        const big = c.runs.map((r) => wordsIn(toks, side ? r.b0 : r.a0, side ? r.b1 : r.a1) > 80);
        const gaps = c.runs.filter((r) => (side ? r.b1 === r.b0 : r.a1 === r.a0)).length <= 20;
        if (big.every(Boolean) && !gaps) continue;
        const m = wordMarks(words, sp, toks, c.runs, side);
        // what the other version has in this place
        const there = (run: number) => clip(side ? textOf(c.a, c.runs[run].a0, c.runs[run].a1) : textOf(c.b, c.runs[run].b0, c.runs[run].b1));
        for (const t of m.tints) if (!big[t.run]) mark("tint", n, t.box, there(t.run) ? `${side ? "was" : "now"}: ${there(t.run)}` : side ? "added" : "removed");
        if (gaps) for (const g of m.gaps) mark("gap", n, { x: g.x, y: g.y, w: 0, h: g.h }, `${side ? "removed" : "added"}: ${there(g.run)}`);
      }
    };
  };
}
/** Finds the changes in `pdf`, a build of the old (`side` 0) or the new version, for `renderPdf` to mark. */
export async function marksIn(s: Marked, side: 0 | 1, pdf: string): Promise<Deco> {
  const { spans, owner } = await placesIn(s, side, pdf);
  return marker(s, side, spans, owner);
}
/** Where the changes are printed in `pdf`, and which changes each place belongs to. */
export async function placesIn(s: Pick<Marked, "path" | "changes">, side: 0 | 1, pdf: string) {
  // the lines to find: those the change has in this version, or the line next to it when it
  // has none here; and which changes each line is looked up for
  const want: [string, number[]][] = [];
  const owner = new Map<string, number[]>();
  s.changes.forEach((c, n) => {
    const file = side ? c.newFile : c.oldFile;
    if (!file) return;
    let f = want.findIndex((w) => w[0] === file);
    if (f < 0) f = want.push([file, []]) - 1;
    const lines = side ? c.add : c.del;
    for (const l of lines.length ? lines : [c.at[side]]) {
      const k = `${f}:${l}`;
      if (!owner.has(k)) (owner.set(k, []), want[f][1].push(l));
      owner.get(k)!.push(n);
    }
  });
  return { spans: await invoke<Span[]>("synctex_spans", { path: s.path, pdf, want }), owner };
}

/** Builds one version (or takes its PDF from the cache), finds the changes in it and shows it;
 * returns how long each step took, for the status line. */
async function showSide(s: Shown, side: 0 | 1): Promise<string> {
  const col = side ? $("pb") : $("pa");
  const rev = side ? s.b : s.a;
  const name = rev === "work" ? "the working tree" : rev.slice(0, 7);
  const note = (t: string, busy = false) => col.replaceChildren(el("div", busy ? "note busy" : "note", t));
  let t = performance.now();
  note(`Building ${name}…`, true);
  const args = { path: s.path, main: localStorage.getItem(`main:${s.path}`), engine: engineSel.value };
  // the working tree is built where the editor builds it, a commit in a folder of its own
  const b = rev === "work" ? await buildWork({ ...args, fast: false }) : await invoke<Build>("build_version", { ...args, sha: rev });
  // a past version may have had errors of its own: shown anyway, as Overleaf would
  const built = `${b.cached ? "cached" : "build"} ${secs(t)}${b.errors.length ? ` (${plural(b.errors.length)} in that version)` : ""}`;
  if (s.run !== cmpRun) return "";
  if (!b.pdf) {
    note(`${name} did not build:\n${b.errors.map((e) => `${e.file}:${e.line}: ${e.message}`).join("\n") || b.log}`);
    return `${built}, failed`;
  }
  note(`${b.cached ? "Cached PDF" : "Built"} · finding the changes in it…`, true);
  t = performance.now();
  let deco: Deco;
  let found = "";
  try {
    deco = await marksIn(s, side, b.pdf);
    found = `marks ${secs(t)}`;
  } catch (e) {
    deco = marker(s, side, [], new Map());
    found = `no marks (${e})`; // the PDF is still worth showing
  }
  if (s.run !== cmpRun) return "";
  t = performance.now();
  await renderPdf(() => s.run === cmpRun, col, b.pdf, deco);
  if (s.run !== cmpRun) return "";
  s.built[side] = true;
  if (s.cur < 0) select(0);
  else reveal(col, s.cur);
  return `${built} · ${found} · show ${secs(t)}`;
}
