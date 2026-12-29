// Word count: words per section of the open project. This is the smallest useful plugin, and the template to copy.
//
// A plugin is a page of its own: this script runs in a sandboxed frame, with no network and no access to overtree's
// own page. Everything it can do to your project goes through the global `overtree`, and plugin.json lists what it
// asks for ("project:read" here: it can list and read the project's files, nothing more).

const LEVELS = ["part", "chapter", "section", "subsection", "subsubsection"]; // a heading holds the ones after it
const HEADING = /\\(part|chapter|section|subsection|subsubsection)\*?\s*(?:\[[^\]]*\])?\s*\{((?:[^{}]|\{[^{}]*\})*)\}/;
const INCLUDE = /\\(?:input|include)\{([^}]+)\}/;
const WORD = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu;

/** The words of one line of TeX: commands and braces are not words. */
const words = (line) => (line.replace(HEADING, "").replace(/\\[a-zA-Z]+\*?/g, " ").replace(/[{}[\]$&~^_\\]/g, " ").match(WORD) || []).length;

/** A heading as it is read: ``quotes'', ~ and commands are TeX's. */
const plain = (title) => title.replace(/``/g, "“").replace(/''/g, "”").replace(/~/g, " ").replace(/\\[a-zA-Z]+\*?\s*/g, "").replace(/[{}\\]/g, "").trim();

/** Reads the main file and the files it \input's, in order, and cuts the text at each heading. */
async function sections(main) {
  const rows = [{ title: "Before the first heading", level: LEVELS.length, words: 0, file: main, line: 1 }];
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
      if (counting && head) rows.push({ title: plain(head[2]), level: LEVELS.indexOf(head[1]), words: 0, file: rel, line: i + 1 });
      if (counting) rows[rows.length - 1].words += words(line);
      const inc = INCLUDE.exec(line);
      if (inc) await walk(/\.tex$/.test(inc[1]) ? inc[1] : `${inc[1]}.tex`);
    }
  }
  await walk(main);
  return rows.filter((r, i) => i > 0 || r.words > 0);
}

/** Puts each heading under the one that holds it. `total` counts the words of a heading and of all that it holds. */
function nest(rows) {
  const top = [];
  const above = []; // the headings open at this point, the outermost first
  for (const r of rows) {
    const node = { ...r, total: 0, inner: [] };
    while (above.length && above[above.length - 1].level >= r.level) above.pop();
    (above.length ? above[above.length - 1].inner : top).push(node);
    above.push(node);
    for (const a of above) a.total += r.words;
  }
  return top;
}

const page = document.body;
page.innerHTML = '<h1>Words per section</h1><p id="msg"></p><div id="list"></div><p><button>Count again</button></p>';
const [msg, list] = ["#msg", "#list"].map((s) => page.querySelector(s));
const make = (tag, cls, ...inside) => {
  const e = document.createElement(tag);
  e.className = cls;
  e.append(...inside);
  return e;
};
const folded = new Set(); // the headings the user closed, which stay closed when the words are counted again

/** One heading with its words, and under it, set in and foldable, the headings it holds. */
function draw(node) {
  const title = make("button", "title", node.title || "(no title)");
  title.title = "Go to this heading";
  title.onclick = (e) => {
    e.preventDefault(); // the arrow folds, the title goes there
    overtree.editor.open(node.file, node.line);
  };
  const n = make("span", "n", String(node.total));
  if (!node.inner.length) return make("div", "row", title, n);
  n.title = `${node.words} before the first heading inside it`;
  const box = make("details", "", make("summary", "row", title, n), ...node.inner.map(draw));
  const key = `${node.file}|${node.title}`;
  box.open = !folded.has(key);
  box.ontoggle = () => (box.open ? folded.delete(key) : folded.add(key));
  return box;
}

let last = ""; // the project and main file that were counted
async function count() {
  const project = await overtree.project(); // null on the home screen
  last = project ? `${project.name}|${project.main}` : "";
  list.replaceChildren();
  if (!project || !project.main) return void (msg.textContent = "Open a project to count its words.");
  msg.textContent = "Counting…";
  const rows = await sections(project.main);
  msg.textContent = "";
  const all = rows.reduce((n, r) => n + r.words, 0);
  list.append(...nest(rows).map(draw), make("div", "row total", "Total", make("span", "n", String(all))));
}

page.querySelector("p button").onclick = () => count().catch((e) => (msg.textContent = String(e.message || e)));
// Count again when another project, or another main file, is opened. (The cursor moving also fires this event.)
overtree.on("project", (p) => {
  if ((p ? `${p.name}|${p.main}` : "") !== last) page.querySelector("p button").click();
});
page.querySelector("p button").click();
