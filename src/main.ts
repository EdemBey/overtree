import { invoke, convertFileSrc } from "@tauri-apps/api/core";
import { basicSetup } from "codemirror";
import { EditorView, keymap } from "@codemirror/view";
import { EditorState } from "@codemirror/state";
import { StreamLanguage } from "@codemirror/language";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { open } from "@tauri-apps/plugin-dialog";

type Project = { name: string; url: string; path: string; tags: string[] };
type TexError = { file: string; line: number; message: string };
type Build = { pdf: string | null; errors: TexError[]; cached: boolean; log: string };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
let parent: string | null = null;

function say(text: string, error = false) {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
}

async function refresh() {
  const projects = await invoke<Project[]>("list_projects");
  $("list").replaceChildren(
    ...projects.map((p) => {
      const li = document.createElement("li");
      li.innerHTML = `<b></b> <span class="muted"></span> <button>Open</button> <button>Forget</button>`;
      li.querySelector("b")!.textContent = p.name;
      li.querySelector("span")!.textContent = p.path;
      const [openBtn, forget] = li.querySelectorAll("button");
      openBtn.onclick = () => openProject(p).catch((e) => say(String(e), true));
      forget.onclick = async () => {
        await invoke("remove_project", { path: p.path });
        refresh();
      };
      return li;
    }),
  );
}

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
  $("work").hidden = true;
  $("app").hidden = false;
  project = null;
};

refresh().catch((e) => say(String(e), true));
