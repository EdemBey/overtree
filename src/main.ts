import { invoke } from "@tauri-apps/api/core";
import cytoscape from "cytoscape";
import { basicSetup } from "codemirror";
import { EditorView } from "@codemirror/view";
import { Compartment, EditorState } from "@codemirror/state";
import { StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { confirm, open } from "@tauri-apps/plugin-dialog";

type Project = { name: string; url: string; path: string; tags: string[]; seen?: string };
type Overview = { authors: string[]; last: number; tip: string | null; new: Commit[] };
type TexError = { file: string; line: number; message: string };
type Commit = { sha: string; summary: string; author: string; time: number };
type DiffLine = [string, number | null, number | null, string];
type FileDiff = { old_path: string | null; new_path: string | null; lines: DiffLine[] };
type Rect = { line: number; page: number; x: number; y: number; w: number; h: number; key?: string };
type Note = {
  id: string;
  page: number;
  x: number;
  y: number;
  text: string;
  file?: string;
  line?: number;
  /** which of the source line's boxes the note sat on, and how far below that box's top */
  k?: number;
  dy?: number;
  created: number;
};
type GitState = { branch: string; upstream: boolean; ahead: number; behind: number; changed: number };
type Build = { pdf: string | null; errors: TexError[]; cached: boolean; log: string };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dark = matchMedia("(prefers-color-scheme: dark)");
let parent = localStorage.getItem("parent"); // the folder the last clone went into
if (parent) $("parent").textContent = parent;

function say(text: string, error = false) {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
}
const oops = (e: unknown) => say(String(e), true);

let tagFilter: string | null = null;
let graph: cytoscape.Core | null = null;

function chip(text: string, cls: string, onclick: () => void) {
  const b = document.createElement("button");
  b.className = `chip ${cls}`;
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

function setFilter(tag: string | null) {
  tagFilter = tag;
  refresh().catch(oops);
}

async function refresh() {
  const [projects, ov] = await Promise.all([
    invoke<Project[]>("list_projects"),
    invoke<Record<string, Overview>>("overview", { fetch: false }),
  ]);
  const authors = Object.fromEntries(Object.entries(ov).map(([k, o]) => [k, o.authors]));
  projects.sort((a, b) => (ov[b.path]?.last ?? 0) - (ov[a.path]?.last ?? 0)); // most recently active first
  const has = (p: Project, t: string) => [...(authors[p.path] ?? []), ...p.tags].some((x) => x.toLowerCase() === t.toLowerCase());
  const shown = projects.filter((p) => !tagFilter || has(p, tagFilter));
  $("filter").hidden = !tagFilter;
  $("ftag").textContent = tagFilter ?? "";
  $("empty").hidden = shown.length > 0;
  $("empty").textContent = tagFilter ? "No project has this tag." : "No projects yet. Paste a git URL above to clone your first one.";
  // a chip filters the list; pressing the active one clears the filter
  const filterChip = (t: string, cls: string) => {
    const on = tagFilter?.toLowerCase() === t.toLowerCase();
    const c = chip(t, cls, () => setFilter(on ? null : t));
    c.setAttribute("aria-pressed", String(on));
    return c;
  };
  $("list").replaceChildren(
    ...shown.map((p) => {
      const li = document.createElement("li");
      li.className = "card project";
      li.innerHTML = `<span class="title"><b class="name"></b><button class="quiet rename" title="Rename (only here, not on the server)" aria-label="Rename project">✎</button></span><span class="path"></span><span class="meta"></span><span class="actions"><button class="quiet" title="Remove from this list. The files stay on disk.">Forget</button><button class="primary">Open</button></span><div class="tags"></div>`;
      li.querySelector(".name")!.textContent = p.name;
      li.querySelector(".path")!.textContent = p.path;
      const o = ov[p.path];
      const meta = li.querySelector<HTMLElement>(".meta")!;
      if (o?.last) meta.append(`updated ${ago(o.last)}`);
      if (o?.new.length) {
        const who = [...new Set(o.new.map((c) => c.author))].join(", ");
        const b = chip(`${o.new.length} new · ${who}`, "new", () => whatsNew(p, o).catch(oops));
        b.title = "Compare what you last saw with the newest version";
        meta.append(" ", b);
      }
      li.querySelector<HTMLButtonElement>(".rename")!.onclick = () => rename(li, p);
      const [forget, openBtn] = li.querySelectorAll<HTMLButtonElement>(".actions button");
      openBtn.onclick = () => openProject(p).catch(oops);
      forget.onclick = async () => {
        try {
          const sure = await confirm("The files stay on disk. Only its entry here and its tags are removed.", {
            title: `Forget ${p.name}?`,
            okLabel: "Forget",
            kind: "warning",
          });
          if (!sure) return;
          await invoke("remove_project", { path: p.path });
          await refresh();
        } catch (e) {
          oops(e);
        }
      };
      const setTags = (tags: string[]) => invoke("set_tags", { path: p.path, tags }).then(refresh).catch(oops);
      const tags = li.querySelector<HTMLElement>(".tags")!;
      for (const a of authors[p.path] ?? []) tags.append(Object.assign(filterChip(a, "auto"), { title: "Author, from the git history" }));
      for (const t of p.tags) {
        const x = chip("×", "x", () => setTags(p.tags.filter((y) => y !== t)));
        x.setAttribute("aria-label", `Remove tag ${t}`);
        const pill = document.createElement("span");
        pill.className = "pill";
        pill.append(filterChip(t, ""), x);
        tags.append(pill);
      }
      const input = Object.assign(document.createElement("input"), { placeholder: "+ tag", className: "addtag", spellcheck: false });
      input.setAttribute("aria-label", `Add tag to ${p.name}`);
      input.onkeydown = (e) => {
        if (e.key === "Enter" && input.value.trim()) setTags([...p.tags, input.value.trim()]);
      };
      tags.append(input);
      return li;
    }),
  );
  if (!$("graph").hidden) drawGraph(projects, authors);
}

function ago(t: number) {
  const d = (Date.now() / 1000 - t) / 86400;
  if (d < 1 / 24) return "just now";
  if (d < 1) return `${Math.round(d * 24)} h ago`;
  if (d < 2) return "yesterday";
  if (d < 45) return `${Math.round(d)} days ago`;
  return new Date(t * 1000).toLocaleDateString(undefined, { dateStyle: "medium" });
}

function rename(li: HTMLElement, p: Project) {
  const name = li.querySelector<HTMLElement>(".name")!;
  const input = Object.assign(document.createElement("input"), { value: p.name, className: "renamebox" });
  input.setAttribute("aria-label", "Project name");
  let finished = false;
  const done = async (ok: boolean) => {
    if (finished) return; // Enter, then the blur it causes
    finished = true;
    if (ok && input.value.trim() && input.value.trim() !== p.name) await invoke("set_name", { path: p.path, name: input.value }).catch(oops);
    await refresh().catch(oops);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  };
  input.onblur = () => done(true);
  name.replaceWith(input);
  input.select();
}

/** Opens the project in Compare: what the user last saw → the newest pushed version. */
async function whatsNew(p: Project, o: Overview) {
  if (!o.tip || !p.seen) return;
  await openProject(p);
  if (!(await enterCompare(p.seen, o.tip))) return;
  $("runcmp").click();
  await invoke("set_seen", { path: p.path, sha: o.tip });
}

/** Projects as nodes; an edge wherever two projects share an author (case-insensitive). */
function drawGraph(projects: Project[], authors: Record<string, string[]>) {
  const edges: cytoscape.ElementDefinition[] = [];
  projects.forEach((p, i) =>
    projects.slice(i + 1).forEach((q) => {
      const theirs = new Set((authors[q.path] ?? []).map((a) => a.toLowerCase()));
      const shared = (authors[p.path] ?? []).filter((a) => theirs.has(a.toLowerCase()));
      if (shared.length)
        edges.push({ data: { id: `${p.path}|${q.path}`, source: p.path, target: q.path, label: shared.join(", "), w: shared.length } });
    }),
  );
  // the graph is a canvas, so it gets the current theme's colours from the CSS tokens
  const css = getComputedStyle(document.documentElement);
  const token = (name: string) => css.getPropertyValue(name).trim();
  const font = { "font-family": "-apple-system, system-ui, sans-serif" };
  graph?.destroy();
  graph = cytoscape({
    container: $("graph"),
    elements: [...projects.map((p) => ({ data: { id: p.path, label: p.name } })), ...edges],
    layout: { name: "cose", animate: false, nodeRepulsion: () => 8000, fit: false },
    maxZoom: 1, // a few projects keep their natural size instead of being blown up to fill the box
    style: [
      { selector: "node", style: { ...font, label: "data(label)", width: 18, height: 18, "background-color": token("--accent"), color: token("--fg"), "font-size": 12, "text-valign": "bottom", "text-margin-y": 5 } },
      {
        selector: "edge",
        style: { ...font, width: "mapData(w, 1, 5, 1, 6)", "line-color": token("--muted"), "line-opacity": 0.45, label: "data(label)", "font-size": 9, color: token("--muted"), "text-rotation": "autorotate", "text-background-color": token("--surface"), "text-background-opacity": 1, "text-background-padding": "2px" },
      },
    ],
  });
  // cose packs the nodes tighter than their labels are wide: spread them out, then show them all
  graph.nodes().positions((n) => ({ x: n.position("x") * 2.2, y: n.position("y") * 2.2 }));
  graph.fit(undefined, 40);
  graph.on("tap", "node", (e) => {
    const p = projects.find((x) => x.path === e.target.id());
    if (p) openProject(p).catch(oops);
  });
}

$("fclear").onclick = () => setFilter(null);
// a plain scroll over the graph has to scroll the page, not zoom it; ctrl + scroll still zooms
$("graph").addEventListener("wheel", (e) => e.ctrlKey || e.stopImmediatePropagation(), true);
$("graphbtn").onclick = () => {
  $("graph").hidden = !$("graph").hidden;
  $("graphbtn").setAttribute("aria-pressed", String(!$("graph").hidden));
  if ($("graph").hidden) {
    graph?.destroy();
    graph = null;
  } else refresh().catch(oops);
};

async function pickFolder() {
  const dir = await open({ directory: true, defaultPath: parent ?? undefined });
  if (typeof dir === "string") {
    parent = dir;
    localStorage.setItem("parent", dir);
    $("parent").textContent = dir;
  }
}

async function clone() {
  if (!parent) await pickFolder();
  if (!parent) return say("Choose a folder to clone into", true);
  const btn = $<HTMLButtonElement>("clonebtn");
  btn.disabled = true;
  $("token").hidden = true;
  say("Cloning…");
  try {
    const p = await invoke<Project>("add_project", { url: $<HTMLInputElement>("url").value, parent });
    say(`Cloned ${p.name}`);
    $<HTMLInputElement>("url").value = "";
    refresh().catch(oops);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
      $("host").textContent = host;
      $("token").hidden = false;
      $("tok").focus();
      say(why === "rejected" ? "Server rejected the saved token — paste a new one" : "Repository needs a token (saved locally)", true);
    } else say(`Could not clone: ${err}`, true);
  } finally {
    btn.disabled = false;
  }
}

$("pick").onclick = () => pickFolder().catch(oops);
$("add").onsubmit = (e) => (e.preventDefault(), clone().catch(oops));
$("tokcancel").onclick = () => {
  $("token").hidden = true;
  say("");
};
$("token").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("host").textContent, token: $<HTMLInputElement>("tok").value });
  } catch (err) {
    return oops(err);
  }
  $<HTMLInputElement>("tok").value = "";
  clone().catch(oops);
};
// ---- editor + compile ----
let project: Project | null = null;
let file = "";
let dirty = false;
let errors: TexError[] = [];
let pdfRun = 0; // ignore a preview render that a newer compile replaced
const view = new EditorView({ parent: $("editor") });
const darkSlot = new Compartment(); // which of CodeMirror's built-in light/dark styles is on
const engineSel = $<HTMLSelectElement>("engine");
const mainKey = () => `main:${project!.path}`;
const engineKey = () => `engine:${project!.path}`;
const plural = (n: number) => `${n} error${n === 1 ? "" : "s"}`;

function status(text: string, error = false) {
  const el = $("status");
  el.textContent = el.title = text; // the title shows a message too long for the bar
  el.className = error ? "error" : "";
}
const fail = (e: unknown) => status(String(e), true);

function setMain(rel: string) {
  localStorage.setItem(mainKey(), rel);
  $("mainname").textContent = `Main file: ${rel}`;
  markActive();
}

type Dir = { dirs: Map<string, Dir>; files: string[] };

/** Folder tree on the left: folders collapse, the open file is highlighted, ★ marks main. */
function buildTree(files: string[]) {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const f of files) {
    let d = root;
    for (const part of f.split("/").slice(0, -1)) {
      if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
      d = d.dirs.get(part)!;
    }
    d.files.push(f);
  }
  const render = (d: Dir): HTMLElement[] => [
    ...[...d.dirs].sort(([a], [b]) => a.localeCompare(b)).map(([name, sub]) => {
      const det = document.createElement("details");
      det.append(Object.assign(document.createElement("summary"), { textContent: name }), ...render(sub));
      return det;
    }),
    ...d.files.map((f) => {
      const b = Object.assign(document.createElement("button"), { className: "tfile", textContent: f.split("/").pop()!, title: f });
      b.dataset.file = f;
      b.onclick = () => openFile(f).catch(fail);
      return b;
    }),
  ];
  $("tree").replaceChildren(...render(root));
}

function markActive() {
  const main = project ? localStorage.getItem(mainKey()) : null;
  for (const b of $("tree").querySelectorAll<HTMLElement>(".tfile")) {
    const on = b.dataset.file === file;
    b.classList.toggle("active", on);
    b.classList.toggle("main", b.dataset.file === main);
    if (on) {
      b.setAttribute("aria-current", "true");
      for (let d = b.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
    } else b.removeAttribute("aria-current");
  }
}

async function save() {
  if (!project || !file || !dirty) return;
  dirty = false; // cleared first: typing during the write sets it again
  try {
    await invoke("write_file", { path: project.path, rel: file, content: view.state.doc.toString() });
  } catch (e) {
    dirty = true;
    throw e;
  }
}

function showDiagnostics() {
  const doc = view.state.doc;
  const diags: Diagnostic[] = errors
    .filter((e) => e.file === file && e.line >= 1 && e.line <= doc.lines)
    .map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, severity: "error", message: e.message }));
  view.dispatch(setDiagnostics(view.state, diags));
}

/** Fills the panel under the editor; `log` is the tail of latexmk's output when no error could be parsed. */
function showErrors(log = "") {
  $("errors").hidden = !errors.length && !log;
  $("errcount").textContent = errors.length ? plural(errors.length) : "Build failed";
  const rows: HTMLElement[] = errors.map((e) => {
    const b = document.createElement("button");
    b.append(Object.assign(document.createElement("span"), { textContent: `${e.file}:${e.line}` }), e.message);
    b.onclick = () => openFile(e.file, e.line).catch(fail);
    return b;
  });
  if (log) rows.push(Object.assign(document.createElement("pre"), { textContent: log }));
  $("errlist").replaceChildren(
    ...rows.map((r) => {
      const li = document.createElement("li");
      li.append(r);
      return li;
    }),
  );
}

async function openFile(rel: string, line?: number) {
  if (rel !== file) {
    await save();
    const text = await invoke<string>("read_file", { path: project!.path, rel });
    file = rel;
    markActive();
    view.setState(
      EditorState.create({
        doc: text,
        extensions: [
          basicSetup,
          StreamLanguage.define(stex),
          syntaxHighlighting(classHighlighter), // tok-* classes, coloured in styles.css
          darkSlot.of(EditorView.darkTheme.of(dark.matches)),
          lintGutter(),
          EditorView.lineWrapping,
          EditorView.updateListener.of((u) => u.docChanged && (dirty = true)),
        ],
      }),
    );
  }
  showDiagnostics();
  if (line && line <= view.state.doc.lines) {
    const pos = view.state.doc.line(line).from;
    view.dispatch({ selection: { anchor: pos }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
  }
  view.focus();
}

async function openProject(p: Project) {
  project = p;
  file = "";
  cmpRun++;
  for (const id of ["diff", "pa", "pb", "la", "lb", "dstat"]) $(id).replaceChildren();
  errors = [];
  showErrors();
  $("pname").textContent = p.name;
  pdfRun++;
  $("pdf").replaceChildren();
  previewPdf = null;
  notesBroken = false;
  notes = await invoke<Note[]>("load_notes", { path: p.path }).catch((e) => {
    notesBroken = true; // never save over a file we couldn't read
    say(String(e), true);
    return [];
  });
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
  refreshGit(true);
  const { files, main } = await invoke<{ files: string[]; main: string | null }>("list_tex", { path: p.path });
  if (!files.length) return say("No .tex files in this project", true);
  buildTree(files);
  engineSel.value = localStorage.getItem(engineKey()) ?? "pdflatex";
  const m = localStorage.getItem(mainKey());
  const root = m && files.includes(m) ? m : (main ?? files.find((f) => f.endsWith(".tex")) ?? files[0]);
  setMain(root);
  status("");
  $("app").hidden = true;
  $("work").hidden = false;
  await openFile(root);
}

async function compile() {
  const p = project;
  if (!p) return;
  const main = localStorage.getItem(mainKey())!;
  $<HTMLButtonElement>("compile").disabled = true;
  status(`Compiling ${main}…`);
  const t = performance.now();
  try {
    await save();
    const b = await invoke<Build>("compile", { path: p.path, main, engine: engineSel.value });
    if (p !== project) return; // the user left for another project during the build
    errors = b.errors;
    showErrors(b.log);
    showDiagnostics();
    // WebKit won't draw a PDF inside a frame, so the preview uses pdf.js like Compare
    const r = ++pdfRun;
    if (b.pdf) {
      await renderPdf(() => r === pdfRun, $("pdf"), b.pdf, [], "");
      if (r === pdfRun) {
        previewPdf = b.pdf;
        await reanchorNotes(b.pdf).catch(() => {}); // keep notes where they were if SyncTeX fails
        drawNotes();
      }
    }
    const secs = ((performance.now() - t) / 1000).toFixed(1);
    const failed = errors.length > 0 || !b.pdf || !!b.log; // a failed build can still leave an older PDF behind
    const what = errors.length ? plural(errors.length) : failed ? "Build failed" : "Compiled";
    status(b.cached ? "Showing the cached PDF of this commit" : `${what} · ${secs}s`, failed);
  } catch (e) {
    const err = String(e);
    status(err.startsWith("cannot run latexmk") ? `${err} — is TeX (MacTeX) installed?` : err, true);
  } finally {
    $<HTMLButtonElement>("compile").disabled = false;
  }
}

engineSel.onchange = () => localStorage.setItem(engineKey(), engineSel.value);
$("setmain").onclick = () => {
  setMain(file);
  status(`${file} is now the main file`);
};
$("compile").onclick = compile;
$("back").onclick = async () => {
  await save().catch((e) => say(`Could not save ${file}: ${e}`, true)); // on the home screen, where it is still visible
  showCompare(false);
  $("work").hidden = true;
  $("app").hidden = false;
  project = null;
};
// ⌘↵ runs the screen's main action and ⌘S saves, wherever the focus is. Capturing keeps the key
// from CodeMirror, whose own ⌘↵ inserts a blank line.
window.addEventListener(
  "keydown",
  (e) => {
    const key = e.code === "KeyS" ? "s" : e.key; // .code, because a non-Latin layout reports another .key for S
    if ($("work").hidden || !(e.metaKey || e.ctrlKey) || (key !== "Enter" && key !== "s")) return;
    if (key === "Enter" && (e.target as HTMLElement).closest?.(".notepop, #commitform")) return; // ⌘↵ there means "done"
    e.preventDefault();
    e.stopPropagation();
    if (key === "s") save().then(() => status(`Saved ${file}`), fail);
    else $($("cmp").hidden ? "compile" : "runcmp").click();
  },
  true,
);
// CSS follows the system theme by itself; CodeMirror's built-in styles and the graph's canvas don't
dark.addEventListener("change", () => {
  view.dispatch({ effects: darkSlot.reconfigure(EditorView.darkTheme.of(dark.matches)) });
  if (!$("graph").hidden) refresh().catch(oops);
});

// ---- compare ----
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
const va = $<HTMLSelectElement>("va");
const vb = $<HTMLSelectElement>("vb");
let cmpRun = 0; // ignore results of a comparison the user already replaced

function showCompare(on: boolean) {
  $("work").classList.toggle("comparing", on); // styles.css swaps the toolbar's controls on this class
  $("cmp").hidden = !on;
  $("edit").hidden = on;
  $("cmpbtn").textContent = on ? "Done" : "Compare…";
  status(""); // the other mode's last message would read as this one's
  if (!on) view.focus();
}

$("cmpbtn").onclick = () => ($("cmp").hidden ? enterCompare() : showCompare(false));

async function enterCompare(a?: string, b?: string) {
  try {
    await save();
    const commits = await invoke<Commit[]>("list_commits", { path: project!.path });
    if (commits.length < 2) return (status("Need at least two commits to compare", true), false);
    const opts = () =>
      commits.map((c) => {
        const d = new Date(c.time * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
        const s = c.summary.length > 60 ? `${c.summary.slice(0, 60)}…` : c.summary; // keeps the menu a sane width
        return new Option(`${d} · ${c.author} · ${s} (${c.sha.slice(0, 7)})`, c.sha);
      });
    va.replaceChildren(...opts());
    vb.replaceChildren(...opts());
    va.selectedIndex = 1;
    vb.selectedIndex = 0;
    // a commit older than the list's window still has to be selectable
    for (const [sel, sha] of [[va, a], [vb, b]] as const) {
      if (!sha) continue;
      if (![...sel.options].some((o) => o.value === sha)) sel.add(new Option(sha.slice(0, 7), sha));
      sel.value = sha;
    }
    showCompare(true);
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

function renderDiff(files: FileDiff[]) {
  lineWords.del.clear();
  lineWords.add.clear();
  const out: HTMLElement[] = [];
  if (!files.length) out.push(Object.assign(document.createElement("h4"), { textContent: "No .tex changes" }));
  for (const f of files) {
    const name = f.old_path === f.new_path ? f.new_path : `${f.old_path ?? "∅"} → ${f.new_path ?? "∅"}`;
    out.push(Object.assign(document.createElement("h4"), { textContent: name }));
    // split into hunks; inside each, a run of - lines followed by a run of + lines is one change
    let hunk: { del: string[]; add: string[] } = { del: [], add: [] };
    let dels: Line[] = [];
    let adds: Line[] = [];
    const pair = () => {
      for (let i = 0; i < Math.min(dels.length, adds.length); i++) wordDiff(dels[i], adds[i]);
      dels = [];
      adds = [];
    };
    for (const [o, ol, nl, text] of f.lines) {
      if (o === "@") (pair(), (hunk = { del: [], add: [] }));
      else if (o !== "-" && o !== "+") pair();
      else if (o === "-" && adds.length) pair();
      const cls = { "+": "add", "-": "del", "@": "hunk" }[o] ?? "";
      const div = Object.assign(document.createElement("div"), { className: cls, textContent: `${o === "@" ? "" : o} ${text}` });
      if (o === "-") (dels.push({ div, text, key: `${f.old_path}:${ol}` }), hunk.del.push(`${f.old_path}:${ol}`));
      if (o === "+") (adds.push({ div, text, key: `${f.new_path}:${nl}` }), hunk.add.push(`${f.new_path}:${nl}`));
      const h = hunk;
      div.onclick = () => jumpTo(h);
      div.title = "Show this change in both PDFs";
      out.push(div);
    }
    pair();
  }
  $("diff").replaceChildren(...out);
  const count = (o: string) => files.reduce((n, f) => n + f.lines.filter((l) => l[0] === o).length, 0);
  $("dstat").textContent = `+${count("+")} −${count("-")}`;
}

/** Marks the words that differ between a removed line and the added line that replaced it. */
type Line = { div: HTMLElement; text: string; key: string };
type Tokens = [string, boolean][];
/** Word-level diff of each paired line, by its SyncTeX key, for marking the words in the PDFs. */
const lineWords = { del: new Map<string, Tokens>(), add: new Map<string, Tokens>() };

function wordDiff(a: Line, b: Line) {
  const x = a.text.split(/(\s+)/);
  const y = b.text.split(/(\s+)/);
  if (x.length * y.length > 4e6) return; // huge paragraphs: keep the whole-line colour
  // LCS table over tokens, filled from the end so the walk below goes forwards
  const w = y.length + 1;
  const t = new Uint16Array((x.length + 1) * w);
  for (let i = x.length - 1; i >= 0; i--)
    for (let j = y.length - 1; j >= 0; j--)
      t[i * w + j] = x[i] === y[j] ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const ka: [string, boolean][] = [];
  const kb: [string, boolean][] = [];
  let i = 0;
  let j = 0;
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) (ka.push([x[i++], false]), kb.push([y[j++], false]));
    else if (j < y.length && (i === x.length || t[i * w + j + 1] >= t[(i + 1) * w + j])) kb.push([y[j++], true]);
    else ka.push([x[i++], true]);
  }
  const fill = (div: HTMLElement, sign: string, parts: [string, boolean][]) =>
    div.replaceChildren(`${sign} `, ...parts.map(([s, changed]) => (changed && s.trim() ? Object.assign(document.createElement("mark"), { textContent: s }) : s)));
  fill(a.div, "-", ka);
  fill(b.div, "+", kb);
  lineWords.del.set(a.key, ka);
  lineWords.add.set(b.key, kb);
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

/** The words of source tokens as they would print: LaTeX commands and braces dropped. */
function sourceWords(tokens: Tokens) {
  const out: { norm: string; changed: boolean }[] = [];
  for (const [t, changed] of tokens)
    for (const w of t.replace(/\\[a-zA-Z]+\*?/g, " ").replace(/[{}[\]$~^_&]/g, " ").split(/\s+/)) {
      const n = norm(w);
      if (n) out.push({ norm: n, changed });
    }
  return out;
}

type Box = { x: number; y: number; w: number; h: number };
type TextContent = Awaited<ReturnType<pdfjs.PDFPageProxy["getTextContent"]>>;

/** Printed words inside `boxes` (PDF points, top-left origin), in reading order, each with one
 * rectangle per printed line. A word hyphenated across lines is joined back together. */
function pdfWordsIn(tc: TextContent, vp1: pdfjs.PageViewport, boxes: Box[]) {
  type Ch = { c: string; x: number; y: number; w: number; h: number; base: number };
  const chars: Ch[] = [];
  const space = () => chars.length && chars[chars.length - 1].c !== " " && chars.push({ c: " ", x: 0, y: 0, w: 0, h: 0, base: 0 });
  let prev: { end: number; base: number } | null = null;
  for (const it of tc.items) {
    if (!("str" in it) || !it.str) continue;
    const [, , c, d, e, f] = it.transform;
    const fs = Math.hypot(c, d) || it.height;
    const [x0, base] = vp1.convertToViewportPoint(e, f);
    const top = base - fs * 0.8;
    const inside = boxes.some((b) => base >= b.y - 1 && base <= b.y + b.h + 1 && x0 <= b.x + b.w + 1 && x0 + it.width >= b.x - 1);
    if (!inside) {
      space();
      prev = null;
      continue;
    }
    if (prev) {
      const newLine = Math.abs(base - prev.base) > fs * 0.3;
      const last = chars[chars.length - 1]?.c;
      if (newLine ? last !== "-" : x0 - prev.end > fs * 0.15) space(); // "detec-" + "tor" stays one word
    }
    const cs = [...it.str];
    const per = it.width / cs.length; // shortcut: equal character widths; exact enough for highlighting
    cs.forEach((ch, k) => chars.push({ c: /\s/.test(ch) ? " " : ch, x: x0 + k * per, y: top, w: per, h: fs, base }));
    prev = { end: x0 + it.width, base };
  }
  const words: { norm: string; rects: Box[] }[] = [];
  let cur: Ch[] = [];
  const flush = () => {
    const n = norm(cur.map((c) => c.c).join(""));
    if (n) {
      const rects: Box[] = [];
      for (const ch of cur) {
        const r = rects[rects.length - 1];
        if (r && Math.abs(r.y - ch.y) < 1) r.w = ch.x + ch.w - r.x;
        else rects.push({ x: ch.x, y: ch.y, w: ch.w, h: ch.h });
      }
      words.push({ norm: n, rects });
    }
    cur = [];
  };
  for (const ch of chars) ch.c === " " ? flush() : cur.push(ch);
  flush();
  return words;
}

/** Rectangles of the printed words that the word diff marks as changed: printed words are lined up
 * with the source words (LCS); a printed word with no partner, e.g. in a footnote, counts if
 * the changed source words contain it. */
function changedWordRects(tc: TextContent, vp1: pdfjs.PageViewport, boxes: Box[], tokens: Tokens) {
  const p = pdfWordsIn(tc, vp1, boxes);
  const s = sourceWords(tokens);
  if (p.length * s.length > 4e6) return [];
  const w = s.length + 1;
  const t = new Uint16Array((p.length + 1) * w);
  for (let i = p.length - 1; i >= 0; i--)
    for (let j = s.length - 1; j >= 0; j--)
      t[i * w + j] = p[i].norm === s[j].norm ? t[(i + 1) * w + j + 1] + 1 : Math.max(t[(i + 1) * w + j], t[i * w + j + 1]);
  const changedSet = new Set(s.filter((x) => x.changed).map((x) => x.norm));
  const out: Box[] = [];
  let i = 0;
  let j = 0;
  while (i < p.length) {
    if (j < s.length && p[i].norm === s[j].norm) {
      if (s[j].changed) out.push(...p[i].rects);
      i++, j++;
    } else if (j < s.length && t[i * w + j + 1] >= t[(i + 1) * w + j]) j++;
    else {
      if (changedSet.has(p[i].norm)) out.push(...p[i].rects);
      i++;
    }
  }
  return out;
}

/** Scrolls each PDF to the first highlighted box of this change and flashes it. */
function jumpTo(h: { del: string[]; add: string[] }) {
  for (const [col, keys] of [[$("pa"), h.del], [$("pb"), h.add]] as const) {
    for (const k of keys) {
      const sel = `.mark[data-key="${CSS.escape(k)}"]`;
      const m = col.querySelector<HTMLElement>(sel);
      if (!m) continue;
      m.scrollIntoView({ block: "center", behavior: "smooth" });
      col.querySelectorAll<HTMLElement>(sel).forEach((e) => {
        e.classList.remove("flash");
        void e.offsetWidth; // restart the animation
        e.classList.add("flash");
      });
      break;
    }
  }
}

/** Draws every page of `pdf` into `col` and lays the SyncTeX boxes over it. */
async function renderPdf(current: () => boolean, col: HTMLElement, pdf: string, rects: Rect[], cls: string, words?: Map<string, Tokens>) {
  const data = await invoke<ArrayBuffer>("read_pdf", { path: project!.path, pdf });
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  const doc = await task.promise;
  const pages: HTMLElement[] = [];
  const dpr = window.devicePixelRatio || 1;
  // shortcut: renders all pages up front; switch to lazy rendering if long theses feel slow
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const scale = (col.clientWidth - 16) / page.getViewport({ scale: 1 }).width;
    const vp = page.getViewport({ scale });
    const canvas = document.createElement("canvas");
    canvas.width = vp.width * dpr;
    canvas.height = vp.height * dpr;
    canvas.style.width = `${vp.width}px`;
    canvas.style.height = `${vp.height}px`;
    await page.render({ canvas, viewport: page.getViewport({ scale: scale * dpr }) }).promise;
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.page = String(i);
    div.dataset.scale = String(scale);
    div.style.width = `${vp.width}px`;
    div.append(canvas);
    const here = rects.filter((r) => r.page === i);
    const place = (m: HTMLElement, r: Box) =>
      Object.assign(m.style, { left: `${r.x * scale}px`, top: `${r.y * scale}px`, width: `${r.w * scale}px`, height: `${r.h * scale}px` });
    for (const r of here) {
      const m = document.createElement("div");
      m.className = `mark ${cls}`;
      if (r.key) m.dataset.key = r.key;
      place(m, r);
      div.append(m);
    }
    const keyed = [...new Set(here.map((r) => r.key).filter((k): k is string => !!k && !!words?.has(k)))];
    if (keyed.length) {
      try {
        const tc = await page.getTextContent();
        const vp1 = page.getViewport({ scale: 1 });
        for (const k of keyed) {
          const found = changedWordRects(tc, vp1, here.filter((r) => r.key === k), words!.get(k)!);
          for (const b of found) {
            const m = document.createElement("div");
            m.className = `wmark ${cls}`;
            place(m, b);
            div.append(m);
          }
          // the line's box fades only when its changed words were found and marked
          if (found.length) div.querySelectorAll(`.mark[data-key="${CSS.escape(k)}"]`).forEach((e) => e.classList.add("soft"));
        }
      } catch {
        // no text layer for this page: the whole-line boxes still show the change
      }
    }
    pages.push(div);
  }
  await task.destroy(); // frees the worker side; pages stay drawn on the canvases
  if (!current()) return;
  const top = col.scrollTop; // keep the reader's place across recompiles
  col.replaceChildren(...pages);
  col.scrollTop = top;
}

/** Builds (or takes from cache) one version, finds its changed lines in the PDF, shows it. */
async function showVersion(run: number, col: HTMLElement, sha: string, files: FileDiff[], side: "-" | "+") {
  const note = (t: string, busy = false) =>
    col.replaceChildren(Object.assign(document.createElement("div"), { className: busy ? "note busy" : "note", textContent: t }));
  note(`Building ${sha.slice(0, 7)}…`, true);
  const path = project!.path;
  const b = await invoke<Build>("build_version", {
    path,
    sha,
    main: localStorage.getItem(mainKey()),
    engine: engineSel.value,
  });
  if (run !== cmpRun) return;
  if (!b.pdf) return note(`${sha.slice(0, 7)} did not build:\n${b.errors.map((e) => `${e.file}:${e.line}: ${e.message}`).join("\n") || b.log}`);
  const rects: Rect[] = [];
  for (const f of files) {
    const file = side === "-" ? f.old_path : f.new_path;
    const lines = f.lines.filter((l) => l[0] === side).map((l) => (side === "-" ? l[1] : l[2])!);
    if (file && lines.length)
      for (const r of await invoke<Rect[]>("synctex_boxes", { path, pdf: b.pdf, file, lines })) rects.push({ ...r, key: `${file}:${r.line}` });
  }
  if (run !== cmpRun) return;
  await renderPdf(() => run === cmpRun, col, b.pdf, rects, side === "-" ? "del" : "add", side === "-" ? lineWords.del : lineWords.add);
}

$("runcmp").onclick = async () => {
  const [a, b] = [va.value, vb.value];
  if (a === b) return status("Pick two different versions", true);
  const run = ++cmpRun;
  const btn = $<HTMLButtonElement>("runcmp");
  btn.disabled = true; // two builds of one sha would share .cache/wt/<sha>
  $("la").textContent = va.selectedOptions[0].text;
  $("lb").textContent = vb.selectedOptions[0].text;
  try {
    const files = await invoke<FileDiff[]>("diff_tex", { path: project!.path, a, b });
    renderDiff(files);
    status("Building both versions…");
    const res = await Promise.allSettled([showVersion(run, $("pa"), a, files, "-"), showVersion(run, $("pb"), b, files, "+")]);
    if (run !== cmpRun) return;
    const bad = res.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) fail(bad.reason);
    else status("");
  } catch (e) {
    fail(e);
  } finally {
    btn.disabled = false;
  }
};

refresh()
  .then(async () => {
    say("Checking for co-authors' changes…");
    await invoke("overview", { fetch: true }); // fetches every project in parallel
    say("");
    await refresh();
  })
  .catch(oops);

// ---- personal notes on the PDF preview (saved in <project>/.overtree/notes.json) ----
let notes: Note[] = [];
let previewPdf: string | null = null;

let notesBroken = false;

async function saveNotes() {
  if (notesBroken) throw new Error("notes.json could not be read, so new notes are not saved");
  await invoke("save_notes", { path: project!.path, notes });
}

function drawNotes() {
  document.querySelector(".notepop")?.remove();
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    page.querySelectorAll(".pin").forEach((e) => e.remove());
    const i = Number(page.dataset.page);
    const sc = Number(page.dataset.scale);
    for (const n of notes.filter((n) => n.page === i)) {
      const b = document.createElement("button");
      b.className = "pin";
      b.style.left = `${n.x * sc}px`;
      b.style.top = `${n.y * sc}px`;
      b.title = n.text;
      b.setAttribute("aria-label", `Note: ${n.text || "empty"}`);
      b.onclick = (e) => (e.stopPropagation(), openNote(n, page));
      page.append(b);
    }
  }
}

/** Popover editor for one note, inside its page. Empty text on Done deletes the note. */
function openNote(n: Note, page: HTMLElement) {
  document.querySelector(".notepop")?.remove();
  const sc = Number(page.dataset.scale);
  const pop = document.createElement("div");
  pop.className = "notepop";
  pop.style.left = `${Math.min(n.x * sc, page.clientWidth - 260)}px`;
  pop.style.top = `${n.y * sc + 18}px`;
  pop.innerHTML = `<textarea rows="4" aria-label="Note text" placeholder="Your note (only on this computer)"></textarea>
    <div class="row"><button class="src quiet"></button><span class="sp"></span><button class="del quiet">Delete</button><button class="ok primary">Done</button></div>`;
  const ta = pop.querySelector("textarea")!;
  ta.value = n.text;
  const src = pop.querySelector<HTMLButtonElement>(".src")!;
  src.hidden = !n.file;
  src.textContent = n.file ? `${n.file}:${n.line}` : "";
  src.title = "Show this place in the source";
  src.onclick = () => openFile(n.file!, n.line).catch(fail);
  const close = async (keep: boolean) => {
    n.text = ta.value.trim();
    if (!keep || !n.text) notes = notes.filter((x) => x !== n);
    drawNotes();
    await saveNotes().catch(fail);
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(true);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(false);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) (e.preventDefault(), e.stopPropagation(), close(true));
  };
  pop.onclick = pop.ondblclick = (e) => e.stopPropagation();
  page.append(pop);
  ta.focus();
}

$("pdf").addEventListener("dblclick", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || !previewPdf || !project) return;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const n: Note = { id: crypto.randomUUID(), page: Number(page.dataset.page), x: (e.clientX - r.left) / sc, y: (e.clientY - r.top) / sc, text: "", created: Date.now() };
  notes.push(n);
  drawNotes();
  openNote(n, page);
  // which source line is under the note, so the note can jump there later
  invoke<[string, number] | null>("synctex_edit", { path: project.path, pdf: previewPdf, page: n.page, x: n.x, y: n.y })
    .then(async (hit) => {
      if (!hit) return;
      [n.file, n.line] = hit;
      // remember which box of that line the note sits on, so it can follow the text later
      const boxes = await lineBoxes(previewPdf!, n.file, n.line);
      const near = nearest(boxes, n);
      if (near) [n.k, n.dy] = [boxes.indexOf(near), n.y - near.y];
      const src = document.querySelector<HTMLButtonElement>(".notepop .src");
      if (src) (src.hidden = false), (src.textContent = `${n.file}:${n.line}`);
      if (n.text) saveNotes().catch(fail);
    })
    .catch(() => {});
});

async function lineBoxes(pdf: string, file: string, line: number) {
  const r = await invoke<Rect[]>("synctex_boxes", { path: project!.path, pdf, file, lines: [line] });
  return r.sort((a, b) => a.page - b.page || a.y - b.y);
}

function nearest(boxes: Rect[], n: Note) {
  const same = boxes.filter((b) => b.page === n.page);
  return same.sort((a, b) => Math.abs(a.y + a.h / 2 - n.y) - Math.abs(b.y + b.h / 2 - n.y))[0];
}

/** After a rebuild, moves each note to where its source line landed now (text above it may
 * have grown or shrunk). Notes without a source line, e.g. on a figure, stay put. */
async function reanchorNotes(pdf: string) {
  let moved = false;
  for (const n of notes) {
    if (!n.file || !n.line || n.k === undefined) continue;
    const boxes = await lineBoxes(pdf, n.file, n.line);
    const b = boxes[Math.min(n.k, boxes.length - 1)];
    if (!b) continue;
    const y = b.y + (n.dy ?? 0);
    if (b.page !== n.page || Math.abs(y - n.y) > 0.5) {
      n.page = b.page;
      n.y = y;
      moved = true;
    }
  }
  if (moved) await saveNotes();
}

// ---- git: fetch / pull / commit / push ----
const gitButtons = ["gfetch", "gpull", "gcommit", "gpush"].map((id) => $<HTMLButtonElement>(id));

async function refreshGit(fetchFirst = false) {
  const p = project;
  if (!p) return;
  try {
    if (fetchFirst) {
      $("gitstate").textContent = "fetching…";
      await invoke("git_run", { path: p.path, action: "fetch" }).catch(() => {}); // offline is fine
    }
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (p !== project) return;
    const sync = s.upstream ? `↑${s.ahead} ↓${s.behind}` : "no upstream";
    $("gitstate").textContent = `${s.branch} · ${sync}${s.changed ? ` · ${s.changed} changed` : ""}`;
    $("gpull").classList.toggle("primary", s.behind > 0);
    $("gpush").classList.toggle("primary", s.ahead > 0);
  } catch (e) {
    $("gitstate").textContent = "not a git repo?";
    $("gitstate").title = String(e);
  }
}

async function gitDo(action: "fetch" | "pull" | "commit" | "push", message?: string) {
  const p = project;
  if (!p) return;
  gitButtons.forEach((b) => (b.disabled = true));
  status(`git ${action}…`);
  let ran = false; // the pull reached git, so files on disk may have changed
  try {
    await save();
    ran = true;
    const out = await invoke<string>("git_run", { path: p.path, action, message });
    status(out.split("\n").filter(Boolean).slice(-1)[0] || `${action}: done`);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
      $("gtokhost").textContent = host;
      retryAction = [action, message];
      $("gitgroup").hidden = true;
      $("gtokform").hidden = false;
      $("gtok").focus();
      status(why === "rejected" ? `${action}: the server rejected the saved token` : `${action}: the server wants a token`, true);
    } else status(`${action} failed: ${err.split("\n").filter(Boolean).slice(-2).join(" ")}`, true);
  } finally {
    if (!ran) {
      // save failed before git ran: nothing on disk changed
    } else if (action === "pull" && p === project && file && dirty) {
      status("Pulled, but you typed meanwhile: the open file was not reloaded. Save, then pull again to see their version.", true);
    } else if (action === "pull" && p === project && file) {
      // pull rewrote files on disk (maybe with conflict markers): show what is there now
      const cur = file;
      file = "";
      dirty = false;
      await openFile(cur).catch(fail);
    }
    gitButtons.forEach((b) => (b.disabled = false));
    refreshGit();
  }
}

let retryAction: [Parameters<typeof gitDo>[0], string | undefined] | null = null;
const closeTok = () => {
  $("gtokform").hidden = true;
  $("gitgroup").hidden = false;
  $<HTMLInputElement>("gtok").value = "";
};
$("gtokcancel").onclick = closeTok;
$("gtokform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("gtokhost").textContent, token: $<HTMLInputElement>("gtok").value });
  } catch (err) {
    return fail(err); // e.g. a broken tokens.toml: retrying would only hide this message
  }
  closeTok();
  if (retryAction) await gitDo(...retryAction);
};
$("gfetch").onclick = () => gitDo("fetch");
$("gpull").onclick = () => gitDo("pull");
$("gpush").onclick = () => gitDo("push");
$("gcommit").onclick = () => {
  $("gitgroup").hidden = true;
  $("commitform").hidden = false;
  $("cmsg").focus();
};
const closeCommit = () => {
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
};
$("ccancel").onclick = closeCommit;
$("commitform").onsubmit = async (e) => {
  e.preventDefault();
  const m = $<HTMLInputElement>("cmsg");
  closeCommit();
  await gitDo("commit", m.value);
  m.value = "";
};
window.addEventListener("focus", () => project && refreshGit());
