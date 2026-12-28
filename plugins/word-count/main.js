// Word count: words per section of the open project. This is the smallest useful plugin, and the template to copy.
//
// A plugin is a page of its own: this script runs in a sandboxed frame, with no network and no access to overtree's
// own page. Everything it can do to your project goes through the global `overtree`, and plugin.json lists what it
// asks for ("project:read" here: it can list and read the project's files, nothing more).

const HEADING = /\\(?:chapter|section|subsection)\*?\{([^}]*)\}/;
const INCLUDE = /\\(?:input|include)\{([^}]+)\}/;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

/** The words of one line of TeX: commands and braces are not words. */
const words = (line) => (line.replace(HEADING, "").replace(/\\[a-zA-Z]+\*?/g, " ").replace(/[{}[\]$&~^_\\]/g, " ").match(WORD) || []).length;

/** Reads the main file and the files it \input's, in order, and cuts the text at each heading. */
async function sections(main) {
  const rows = [{ title: "Before the first heading", words: 0, file: main, line: 1 }];
  const seen = new Set();
  let counting = false;
  async function walk(rel) {
    if (seen.has(rel)) return;
    seen.add(rel);
    let text;
    try {
      text = await overtree.files.read(rel); // asks the host; refused without "project:read"
    } catch {
      return; // a file that is not there, or an \input of a package: skipped
    }
    if (rel === main) counting = !text.includes("\\begin{document}"); // the preamble is not text
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].replace(/(^|[^\\])%.*/, "$1"); // a % starts a comment
      if (line.includes("\\begin{document}")) counting = true;
      if (line.includes("\\end{document}")) counting = false;
      const head = HEADING.exec(line);
      if (counting && head) rows.push({ title: head[1], words: 0, file: rel, line: i + 1 });
      if (counting) rows[rows.length - 1].words += words(line);
      const inc = INCLUDE.exec(line);
      if (inc) await walk(/\.tex$/.test(inc[1]) ? inc[1] : `${inc[1]}.tex`);
    }
  }
  await walk(main);
  return rows.filter((r, i) => i > 0 || r.words > 0);
}

const page = document.body;
page.innerHTML = '<h1>Words per section</h1><p id="msg"></p><table><tbody></tbody><tfoot></tfoot></table><p><button>Count again</button></p>';
const [msg, body, foot] = ["#msg", "tbody", "tfoot"].map((s) => page.querySelector(s));
const cell = (text, cls) => Object.assign(document.createElement("td"), { textContent: text, className: cls || "" });

let last = ""; // the project and main file that were counted
async function count() {
  const project = await overtree.project(); // null on the home screen
  last = project ? `${project.name}|${project.main}` : "";
  body.replaceChildren();
  foot.replaceChildren();
  if (!project || !project.main) return void (msg.textContent = "Open a project to count its words.");
  msg.textContent = "Counting…";
  const rows = await sections(project.main);
  msg.textContent = "";
  for (const r of rows) {
    const tr = document.createElement("tr");
    tr.className = "go";
    tr.append(cell(r.title), cell(r.words, "n"));
    tr.onclick = () => overtree.editor.open(r.file, r.line); // moves the editor to that heading
    body.append(tr);
  }
  const total = document.createElement("tr");
  total.append(cell("Total"), cell(rows.reduce((n, r) => n + r.words, 0), "n"));
  foot.append(total);
}

page.querySelector("button").onclick = () => count().catch((e) => (msg.textContent = String(e.message || e)));
// Count again when another project, or another main file, is opened. (The cursor moving also fires this event.)
overtree.on("project", (p) => {
  if ((p ? `${p.name}|${p.main}` : "") !== last) page.querySelector("button").click();
});
page.querySelector("button").click();
