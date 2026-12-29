// Text format: a bar over the editor with what a word processor has there: headings, sizes, bold, lists and so on.
//
// The first half is plain functions on { text, from, to } (the open file and the selection in it). Each returns the one
// change to make, { from, to, insert, select: [a, b] }, or a sentence that says why there is none. The second half draws
// the bar and hands the change to the editor.

const HEADINGS = ["part", "chapter", "section", "subsection", "subsubsection", "paragraph", "subparagraph"];
const SIZES = ["tiny", "scriptsize", "footnotesize", "small", "normalsize", "large", "Large", "LARGE", "huge", "Huge"];
const NAMES = /ref|cite|label|input|include|begin|end|usepackage|documentclass|bibliography|url|href/i; // what is in their braces is a name, not text

/** The place of the brace that closes the one at `open`, or -1. */
function closing(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth === 0) return i;
  }
  return -1;
}

/** Whether a sign is written with a backslash: \{ is no brace. */
const escaped = (text, i) => /(?:^|[^\\])(?:\\\\)*\\$/.test(text.slice(Math.max(0, i - 20), i));

/** The groups {…} round the selection, the innermost first, with the command before each: \textbf{…} has "textbf". The
 * selection may also be such a group itself. */
function groups({ text, from, to }) {
  const found = [];
  const add = (open, close) => {
    const cmd = /\\([a-zA-Z]+)\*?$/.exec(text.slice(Math.max(0, open - 40), open));
    found.push({ start: cmd ? open - cmd[0].length : open, open, close, cmd: cmd ? cmd[1] : "" });
  };
  const own = /^(?:\\[a-zA-Z]+\*?)?\{/.exec(text.slice(from, to));
  if (own && closing(text, from + own[0].length - 1) === to - 1) add(from + own[0].length - 1, to - 1);
  let depth = 0;
  for (let i = from - 1; i >= Math.max(0, from - 20000); i--) {
    if ((text[i] !== "{" && text[i] !== "}") || escaped(text, i)) continue;
    if (text[i] === "}") depth++;
    else if (depth) depth--;
    else {
      const close = closing(text, i);
      if (close >= to) add(i, close);
    }
  }
  return found;
}

/** Where a comment begins in `line`, or its end: a brace after the % would be part of it. */
function comment(line) {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === "%") return i;
  }
  return line.length;
}

/** The selection without the spaces at its ends; without a selection, the word at the cursor. A sentence if it is no
 * text that can be put into braces. */
function chosen(s) {
  const { text } = s;
  let { from, to } = s;
  while (from < to && /\s/.test(text[from])) from++;
  while (from < to && /\s/.test(text[to - 1])) to--;
  if (from === to) {
    from = to = s.from;
    while (/[\p{L}\p{N}]/u.test(text[from - 1] || "")) from--;
    while (/[\p{L}\p{N}]/u.test(text[to] || "")) to++;
  }
  if (/\\[a-zA-Z]*$/.test(text.slice(Math.max(0, from - 40), from))) return "Put the cursor in the text, not in a command";
  const inside = groups({ text, from, to })[0];
  if (inside && NAMES.test(inside.cmd) && inside.start < from) return `This is a name in \\${inside.cmd}, not text`;
  const line = text.lastIndexOf("\n", from - 1) + 1;
  if (text.slice(line, to).split("\n").some((l) => comment(l) < l.length)) return "There is a comment (%) in the selection or before it: select the text without it";
  let depth = 0;
  for (let i = from; i < to; i++) {
    if (text[i] === "\\") i++;
    else if (text[i] === "{") depth++;
    else if (text[i] === "}" && --depth < 0) break;
  }
  return depth ? "The selection ends inside a command: select all of it" : { from, to };
}

/** \cmd{…} round the selection, or off again if it is there. A command ends with its paragraph: each gets its own. */
function toggle(s, cmd) {
  const on = groups(s).find((g) => g.cmd === cmd);
  if (on) {
    const shift = on.open + 1 - on.start;
    const [a, b] = [s.from, s.to].map((p) => Math.min(Math.max(p, on.open + 1), on.close) - shift);
    return { from: on.start, to: on.close + 1, insert: s.text.slice(on.open + 1, on.close), select: [a, b] };
  }
  const c = chosen(s);
  if (typeof c === "string") return c;
  const { from, to } = c;
  const start = `\\${cmd}{`;
  if (from === to) return { from, to, insert: `${start}}`, select: [from + start.length, from + start.length] };
  const insert = s.text
    .slice(from, to)
    .split(/(\n[ \t]*\n\s*|\s*\\item\b\s*)/)
    .map((part, i) => (i % 2 || !part ? part : `${start}${part}}`))
    .join("");
  const one = insert.startsWith(start) && closing(insert, start.length - 1) === insert.length - 1;
  return { from, to, insert, select: one ? [from + start.length, from + insert.length - 1] : [from, from + insert.length] };
}

/** {\large …} round the selection; another size in its place, and for the normal one none. */
function resize(s, size) {
  const has = (g) => !g.cmd && new RegExp(`^\\\\(?:${SIZES.join("|")})(?![a-zA-Z])\\s*`).exec(s.text.slice(g.open + 1, g.close));
  const g = groups(s).find(has);
  if (g) {
    const inner = s.text.slice(g.open + 1 + has(g)[0].length, g.close);
    const start = size === "normalsize" ? "" : `{\\${size} `;
    return { from: g.start, to: g.close + 1, insert: start + inner + (start && "}"), select: [g.start + start.length, g.start + start.length + inner.length] };
  }
  const c = chosen(s);
  if (typeof c === "string") return c;
  if (size === "normalsize") return "This text has its normal size already";
  if (c.from === c.to) return "Select the text to change its size";
  const start = `{\\${size} `;
  return { from: c.from, to: c.to, insert: `${start}${s.text.slice(c.from, c.to)}}`, select: [c.from + start.length, c.to + start.length] };
}

/** The lines the selection touches. */
function lines({ text, from, to }) {
  const start = text.lastIndexOf("\n", from - 1) + 1;
  const last = to > from && text[to - 1] === "\n" ? to - 1 : to; // selected to the start of the next line
  const end = text.indexOf("\n", last);
  return { start, end: end < 0 ? text.length : end };
}

/** The heading on the line of the cursor: { level, open, close, start }, or null. */
function headingAt(s) {
  const { start, end } = lines({ ...s, to: s.from });
  const m = new RegExp(`^(\\s*)\\\\(${HEADINGS.join("|")})(\\*?)\\s*(\\[[^\\]]*\\]\\s*)?\\{`).exec(s.text.slice(start, end));
  if (!m) return null;
  const open = start + m[0].length - 1;
  const close = closing(s.text, open);
  return close < 0 ? null : { level: m[2], star: m[3] + (m[4] || ""), start: start + m[1].length, open, close };
}

/** Makes the line a heading of that level, or by "" plain text again. */
function heading(s, level) {
  const h = headingAt(s);
  if (h) {
    const title = s.text.slice(h.open + 1, h.close);
    const start = level ? `\\${level}${h.star}{` : "";
    return { from: h.start, to: h.close + 1, insert: start + title + (level && "}"), select: [h.start + start.length + title.length, h.start + start.length + title.length] };
  }
  if (!level) return "This line is plain text already";
  const { start, end } = lines(s);
  const line = s.text.slice(start, end);
  if (line.includes("\n")) return "A heading is one line: put the cursor in it";
  if (/^\s*\\(begin|end|item|label|input|include|documentclass|usepackage)\b/.test(line)) return "This line is a command, not a title";
  if (!comment(line.trimStart()) && line.trim()) return "This line is a comment";
  const title = line.slice(0, comment(line)).trim();
  const from = start + line.length - line.trimStart().length;
  const head = `\\${level}{`;
  return { from, to: from + title.length, insert: `${head}${title}}`, select: [from + head.length + title.length, from + head.length + title.length] };
}

/** Puts the lines into an environment; in a list each line is an item. */
function environment(s, name) {
  const { start, end } = lines(s);
  const body = s.text.slice(start, end);
  const indent = /^[ \t]*/.exec(body)[0];
  const list = name === "itemize" || name === "enumerate";
  const rows = body.split("\n").filter((l) => !list || l.trim());
  const inner = rows.map((l) => (list ? `${indent}  \\item ${l.trim().replace(/^(?:\\item\b|[-*•]|\d+[.)])\s*/, "")}` : l.trim() ? `  ${l}` : l)).join("\n") || `${indent}  ${list ? "\\item " : ""}`;
  const head = `${indent}\\begin{${name}}\n`;
  const at = start + head.length + inner.length;
  return { from: start, to: end, insert: `${head}${inner}\n${indent}\\end{${name}}`, select: [at, at] };
}

/** `before`, the selection, `after`; the cursor goes after what was selected. */
function around(s, before, after) {
  const c = chosen(s.from === s.to ? { ...s } : s);
  if (typeof c === "string") return c;
  const { from, to } = s.from === s.to ? { from: s.from, to: s.from } : c;
  const at = from + before.length + (to - from);
  return { from, to, insert: before + s.text.slice(from, to) + after, select: [at, at] };
}

/** A new block on lines of its own, after the line of the cursor. `|` is where the cursor goes. */
function block(s, text) {
  const { start, end } = lines({ ...s, from: s.to });
  const empty = !s.text.slice(start, end).trim();
  const lead = empty ? "" : "\n";
  const at = (empty ? start : end) + lead.length + text.indexOf("|");
  return { from: empty ? start : end, to: end, insert: lead + text.replace("|", ""), select: [at, at] };
}

const TABLE = "\\begin{table}[ht]\n  \\centering\n  \\begin{tabular}{lll}\n    \\hline\n    | & & \\\\\n    \\hline\n    & & \\\\\n    & & \\\\\n    \\hline\n  \\end{tabular}\n  \\caption{}\n\\end{table}";

/** What the lists and buttons of the bar do: a change, for the text and the selection they are given. */
const DO = {
  heading,
  size: resize,
  mark: toggle,
  insert: (s, what) =>
    ({
      itemize: () => environment(s, "itemize"),
      enumerate: () => environment(s, "enumerate"),
      quote: () => environment(s, "quote"),
      center: () => environment(s, "center"),
      footnote: () => {
        const c = chosen({ ...s, from: s.to });
        const at = typeof c === "string" ? c : s.from === s.to ? c.to : s.to;
        return typeof at === "string" ? at : { from: at, to: at, insert: "\\footnote{}", select: [at + 10, at + 10] };
      },
      math: () => around(s, "$", "$"),
      equation: () => block(s, "\\begin{equation}\n  |\n\\end{equation}"),
      table: () => block(s, TABLE),
    })[what](),
};

// ---- the bar ----

const LABELS = {
  heading: [["", "Text"], ["section", "Section"], ["subsection", "Subsection"], ["subsubsection", "Subsubsection"], ["paragraph", "Paragraph title"], ["chapter", "Chapter"], ["part", "Part"]],
  size: [["tiny", "Tiny"], ["scriptsize", "Very small"], ["footnotesize", "Footnote size"], ["small", "Small"], ["normalsize", "Normal"], ["large", "Large"], ["Large", "Larger"], ["LARGE", "Very large"], ["huge", "Huge"], ["Huge", "Largest"]],
  insert: [["itemize", "Bullet list"], ["enumerate", "Numbered list"], ["quote", "Quote"], ["center", "Centred"], ["footnote", "Footnote"], ["math", "Formula in the line"], ["equation", "Formula on its own line"], ["table", "Table"]],
  mark: [["textbf", "B", "Bold (⌘B, Ctrl+B)"], ["textit", "I", "Italic (⌘I, Ctrl+I)"], ["underline", "U", "Underlined"], ["texttt", "T", "Typewriter"], ["textsc", "Aa", "Small capitals"]],
};

async function run(kind, what) {
  try {
    const s = await overtree.editor.get();
    if (!s) return overtree.status("Open a text file first", true);
    if (!/\.(tex|sty|cls)$/.test(s.file)) return overtree.status(`${s.file} is no LaTeX text`, true);
    const change = DO[kind](s, what);
    if (typeof change === "string") return overtree.status(change);
    await overtree.editor.replace(change.from, change.to, change.insert, change.select);
    if (kind === "heading") style.value = what;
  } catch (e) {
    overtree.status(String(e.message || e), true);
  }
}

let style; // the list of headings, which shows the one the cursor is in
if (typeof document !== "undefined") {
  const list = (kind, title, first) => {
    const e = document.createElement("select");
    e.title = title;
    e.setAttribute("aria-label", title);
    if (first) e.append(Object.assign(new Option(first, "-"), { hidden: true }));
    e.append(...LABELS[kind].map(([value, text]) => new Option(text, value)));
    e.onchange = () => {
      const what = e.value;
      if (first) e.value = "-"; // a list of things to do, not a state
      void run(kind, what);
    };
    return e;
  };
  style = list("heading", "What the line is: text or a heading");
  const marks = LABELS.mark.map(([cmd, text, title]) => {
    const b = Object.assign(document.createElement("button"), { textContent: text, title, className: cmd });
    b.setAttribute("aria-label", title);
    b.onclick = () => void run("mark", cmd);
    return b;
  });
  document.body.append(style, list("size", "Size of the selected text", "Size"), ...marks, list("insert", "Put something in", "Insert"));
  const show = async () => {
    const s = await overtree.editor.get().catch(() => null);
    const level = (s && headingAt(s)?.level) || "";
    style.value = LABELS.heading.some(([v]) => v === level) ? level : "";
  };
  overtree.on("project", show);
  document.documentElement.onpointerenter = show; // an undo changes the line and moves no cursor
  void show();
}
