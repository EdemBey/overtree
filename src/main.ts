import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import cytoscape from "cytoscape";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { StreamLanguage } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { open } from "@tauri-apps/plugin-dialog";

type Project = { name: string; url: string; path: string; tags: string[] };
type TexError = { file: string; line: number; message: string };
type Commit = { sha: string; summary: string; author: string; time: number };
type DiffLine = [string, number | null, number | null, string];
type FileDiff = { old_path: string | null; new_path: string | null; lines: DiffLine[] };
type Rect = { page: number; x: number; y: number; w: number; h: number };
type Build = { pdf: string | null; errors: TexError[]; cached: boolean; log: string };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let parent: string | null = null;

function say(text: string, error = false) {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
}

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
  refresh().catch((e) => say(String(e), true));
}

async function refresh() {
  const [projects, authors] = await Promise.all([
    invoke<Project[]>("list_projects"),
    invoke<Record<string, string[]>>("all_authors"),
  ]);
  const has = (p: Project, t: string) => [...(authors[p.path] ?? []), ...p.tags].some((x) => x.toLowerCase() === t.toLowerCase());
  $("filter").hidden = !tagFilter;
  $("ftag").textContent = tagFilter ?? "";
  $("list").replaceChildren(
    ...projects
      .filter((p) => !tagFilter || has(p, tagFilter))
      .map((p) => {
        const li = document.createElement("li");
        li.innerHTML = `<b></b> <span class="muted"></span> <button>Open</button> <button>Forget</button><div class="tags"></div>`;
        li.querySelector("b")!.textContent = p.name;
        li.querySelector("span")!.textContent = p.path;
        const [openBtn, forget] = li.querySelectorAll("button");
        openBtn.onclick = () => openProject(p).catch((e) => say(String(e), true));
        forget.onclick = async () => {
          await invoke("remove_project", { path: p.path });
          refresh();
        };
        const setTags = (tags: string[]) =>
          invoke("set_tags", { path: p.path, tags }).then(refresh).catch((e) => say(String(e), true));
        const tags = li.querySelector<HTMLElement>(".tags")!;
        for (const a of authors[p.path] ?? []) tags.append(chip(a, "auto", () => setFilter(a)));
        for (const t of p.tags) {
          const c = chip(t, "", () => setFilter(t));
          const x = chip("×", "x", () => setTags(p.tags.filter((y) => y !== t)));
          x.setAttribute("aria-label", `Remove tag ${t}`);
          tags.append(c, x);
        }
        const input = Object.assign(document.createElement("input"), { placeholder: "+ tag", className: "addtag" });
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
  graph?.destroy();
  graph = cytoscape({
    container: $("graph"),
    elements: [...projects.map((p) => ({ data: { id: p.path, label: p.name } })), ...edges],
    layout: { name: "cose", animate: false, nodeRepulsion: () => 8000 },
    style: [
      { selector: "node", style: { label: "data(label)", "background-color": "#7a5cff", color: "#888", "font-size": 12, "text-valign": "bottom", "text-margin-y": 4 } },
      { selector: "edge", style: { width: "mapData(w, 1, 5, 1, 6)", "line-color": "#8888", label: "data(label)", "font-size": 9, color: "#888", "text-rotation": "autorotate" } },
    ],
  });
  graph.on("tap", "node", (e) => {
    const p = projects.find((x) => x.path === e.target.id());
    if (p) openProject(p).catch((err) => say(String(err), true));
  });
}

$("fclear").onclick = () => setFilter(null);
$("graphbtn").onclick = () => {
  $("graph").hidden = !$("graph").hidden;
  $("graphbtn").textContent = $("graph").hidden ? "Graph" : "List only";
  if ($("graph").hidden) {
    graph?.destroy();
    graph = null;
  } else refresh().catch((e) => say(String(e), true));
};

async function clone() {
  if (!parent) return say("Choose a folder first", true);
  say("Cloning…");
  try {
    const p = await invoke<Project>("add_project", { url: $<HTMLInputElement>("url").value, parent });
    say(`Cloned ${p.name}`);
    $<HTMLInputElement>("url").value = "";
    refresh();
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      $("host").textContent = err.slice("AUTH_REQUIRED:".length);
      $("token").hidden = false;
      $("tok").focus();
      say("Repository needs a token (stored in macOS Keychain)", true);
    } else say(err, true);
  }
}

$("pick").onclick = async () => {
  const dir = await open({ directory: true });
  if (typeof dir === "string") {
    parent = dir;
    $("parent").textContent = dir;
  }
};
$("add").onsubmit = (e) => (e.preventDefault(), clone());
$("token").onsubmit = async (e) => {
  e.preventDefault();
  await invoke("set_token", { host: $("host").textContent, token: $<HTMLInputElement>("tok").value });
  $<HTMLInputElement>("tok").value = "";
  $("token").hidden = true;
  clone();
};
// ---- editor + compile ----
let project: Project | null = null;
let file = "";
let dirty = false;
let errors: TexError[] = [];
const view = new EditorView({ parent: $("editor") });
const fileSel = $<HTMLSelectElement>("file");
const engineSel = $<HTMLSelectElement>("engine");
const mainKey = () => `main:${project!.path}`;
const engineKey = () => `engine:${project!.path}`;

function status(text: string) {
  $("status").textContent = text;
}

async function save() {
  if (!project || !file || !dirty) return;
  await invoke("write_file", { path: project.path, rel: file, content: view.state.doc.toString() });
  dirty = false;
}

function showDiagnostics() {
  const doc = view.state.doc;
  const diags: Diagnostic[] = errors
    .filter((e) => e.file === file && e.line >= 1 && e.line <= doc.lines)
    .map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, severity: "error", message: e.message }));
  view.dispatch(setDiagnostics(view.state, diags));
}

async function openFile(rel: string, line?: number) {
  if (rel !== file) {
    await save();
    const text = await invoke<string>("read_file", { path: project!.path, rel });
    file = rel;
    fileSel.value = rel;
    view.setState(
      EditorState.create({
        doc: text,
        extensions: [
          basicSetup,
          StreamLanguage.define(stex),
          lintGutter(),
          EditorView.lineWrapping,
          keymap.of([
            { key: "Mod-s", run: () => (save().catch((e) => status(String(e))), true) },
            { key: "Mod-Enter", run: () => (compile(), true) },
          ]),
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
  for (const id of ["diff", "pa", "pb"]) $(id).replaceChildren();
  errors = [];
  $("pname").textContent = p.name;
  $<HTMLIFrameElement>("pdf").removeAttribute("src");
  $("errors").replaceChildren();
  const { files, main } = await invoke<{ files: string[]; main: string | null }>("list_tex", { path: p.path });
  if (!files.length) return say("No .tex files in this project", true);
  fileSel.replaceChildren(...files.map((f) => new Option(f, f)));
  engineSel.value = localStorage.getItem(engineKey()) ?? "pdflatex";
  const m = localStorage.getItem(mainKey());
  const root = m && files.includes(m) ? m : (main ?? files[0]);
  localStorage.setItem(mainKey(), root);
  status(`main: ${root}`);
  $("app").hidden = true;
  $("work").hidden = false;
  await openFile(root);
}

async function compile() {
  if (!project) return;
  const main = localStorage.getItem(mainKey())!;
  $<HTMLButtonElement>("compile").disabled = true;
  status(`Compiling ${main}…`);
  const t = performance.now();
  try {
    await save();
    const b = await invoke<Build>("compile", { path: project.path, main, engine: engineSel.value });
    errors = b.errors;
    $("errors").replaceChildren(
      ...errors.map((e) => {
        const li = document.createElement("li");
        li.textContent = `${e.file}:${e.line}: ${e.message}`;
        li.onclick = () => openFile(e.file, e.line).catch((x) => status(String(x)));
        return li;
      }),
    );
    if (b.log) {
      const li = document.createElement("li");
      li.append(Object.assign(document.createElement("pre"), { textContent: b.log }));
      $("errors").append(li);
    }
    showDiagnostics();
    if (b.pdf) $<HTMLIFrameElement>("pdf").src = `${convertFileSrc(b.pdf)}?t=${Date.now()}`;
    const secs = ((performance.now() - t) / 1000).toFixed(1);
    status(
      b.cached ? "From cache (this commit)" : `${errors.length ? `${errors.length} error(s)` : b.pdf ? "OK" : "Failed"} · ${secs}s`,
    );
  } catch (e) {
    status(String(e));
  } finally {
    $<HTMLButtonElement>("compile").disabled = false;
  }
}

fileSel.onchange = () => openFile(fileSel.value).catch((e) => status(String(e)));
engineSel.onchange = () => localStorage.setItem(engineKey(), engineSel.value);
$("setmain").onclick = () => {
  localStorage.setItem(mainKey(), file);
  status(`main: ${file}`);
};
$("compile").onclick = compile;
$("back").onclick = async () => {
  await save().catch((e) => status(String(e)));
  showCompare(false);
  $("work").hidden = true;
  $("app").hidden = false;
  project = null;
};

// ---- compare ----
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
const va = $<HTMLSelectElement>("va");
const vb = $<HTMLSelectElement>("vb");
let cmpRun = 0; // ignore results of a comparison the user already replaced

function showCompare(on: boolean) {
  $("cmpbar").hidden = $("cmp").hidden = !on;
  $("edit").hidden = $("errors").hidden = on;
  $("cmpbtn").textContent = on ? "Editor" : "Compare…";
}

$("cmpbtn").onclick = async () => {
  if (!$("cmp").hidden) return showCompare(false);
  try {
    await save();
    const commits = await invoke<Commit[]>("list_commits", { path: project!.path });
    if (commits.length < 2) return status("Need at least two commits to compare");
    const opts = () =>
      commits.map((c) => {
        const d = new Date(c.time * 1000).toLocaleString();
        return new Option(`${c.sha.slice(0, 7)} ${c.summary} — ${c.author}, ${d}`, c.sha);
      });
    va.replaceChildren(...opts());
    vb.replaceChildren(...opts());
    va.selectedIndex = 1;
    vb.selectedIndex = 0;
    showCompare(true);
  } catch (e) {
    status(String(e));
  }
};

function renderDiff(files: FileDiff[]) {
  const out: HTMLElement[] = [];
  if (!files.length) out.push(Object.assign(document.createElement("h4"), { textContent: "No .tex changes" }));
  for (const f of files) {
    const name = f.old_path === f.new_path ? f.new_path : `${f.old_path ?? "∅"} → ${f.new_path ?? "∅"}`;
    out.push(Object.assign(document.createElement("h4"), { textContent: name }));
    for (const [o, , , text] of f.lines) {
      const cls = { "+": "add", "-": "del", "@": "hunk" }[o] ?? "";
      out.push(Object.assign(document.createElement("div"), { className: cls, textContent: `${o === "@" ? "" : o} ${text}` }));
    }
  }
  $("diff").replaceChildren(...out);
}

/** Draws every page of `pdf` into `col` and lays the SyncTeX boxes over it. */
async function renderPdf(run: number, col: HTMLElement, pdf: string, rects: Rect[], cls: string) {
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
    div.style.width = `${vp.width}px`;
    div.append(canvas);
    for (const r of rects.filter((r) => r.page === i)) {
      const m = document.createElement("div");
      m.className = `mark ${cls}`;
      Object.assign(m.style, { left: `${r.x * scale}px`, top: `${r.y * scale}px`, width: `${r.w * scale}px`, height: `${r.h * scale}px` });
      div.append(m);
    }
    pages.push(div);
  }
  await task.destroy(); // frees the worker side; pages stay drawn on the canvases
  if (run === cmpRun) col.replaceChildren(...pages);
}

/** Builds (or takes from cache) one version, finds its changed lines in the PDF, shows it. */
async function showVersion(run: number, col: HTMLElement, sha: string, files: FileDiff[], side: "-" | "+") {
  const note = (t: string) => col.replaceChildren(Object.assign(document.createElement("div"), { className: "note", textContent: t }));
  note(`Building ${sha.slice(0, 7)}…`);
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
    if (file && lines.length) rects.push(...(await invoke<Rect[]>("synctex_boxes", { path, pdf: b.pdf, file, lines })));
  }
  if (run !== cmpRun) return;
  await renderPdf(run, col, b.pdf, rects, side === "-" ? "del" : "add");
}

$("runcmp").onclick = async () => {
  const [a, b] = [va.value, vb.value];
  if (a === b) return ($("cmpstatus").textContent = "Pick two different commits");
  const run = ++cmpRun;
  const btn = $<HTMLButtonElement>("runcmp");
  btn.disabled = true; // two builds of one sha would share .cache/wt/<sha>
  try {
    const files = await invoke<FileDiff[]>("diff_tex", { path: project!.path, a, b });
    renderDiff(files);
    $("cmpstatus").textContent = "Building PDFs…";
    const res = await Promise.allSettled([showVersion(run, $("pa"), a, files, "-"), showVersion(run, $("pb"), b, files, "+")]);
    if (run !== cmpRun) return;
    const bad = res.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    $("cmpstatus").textContent = bad ? String(bad.reason) : "";
  } catch (e) {
    $("cmpstatus").textContent = String(e);
  } finally {
    btn.disabled = false;
  }
};

refresh().catch((e) => say(String(e), true));
