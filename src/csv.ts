// A .csv or .tsv file as rows of cells, for the viewer. Pure text in, rows out, so that node can test it.

/** The sign between the cells: the one that stands most often in the first line, outside quotes. */
function separator(text: string) {
  const line = text.split(/\r?\n/, 1)[0].replace(/"[^"]*"/g, "");
  const count = (c: string) => line.split(c).length;
  return [",", ";", "\t", "|"].reduce((a, b) => (count(b) > count(a) ? b : a));
}

/** At most `max` rows; `more` when the file has others. Quotes as in RFC 4180: "a ""b"", c" is one cell. */
export function parseCsv(text: string, max = 2000, sep = ""): { rows: string[][]; more: boolean } {
  const t = text.replace(/^﻿/, "");
  sep ||= separator(t);
  const rows: string[][] = [];
  let [row, cell, quoted]: [string[], string, boolean] = [[], "", false];
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (t[i + 1] === '"') (cell += c), i++;
      else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === sep) (row.push(cell), (cell = ""));
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      if (rows.length === max) return { rows, more: true };
      (rows.push([...row, cell]), (row = []), (cell = ""));
    } else cell += c;
  }
  if (cell || row.length) {
    if (rows.length === max) return { rows, more: true };
    rows.push([...row, cell]);
  }
  return { rows, more: false };
}

const NUMBER = /^[+-]?((\d+([.,]\d*)?|[.,]\d+)([eE][+-]?\d+)?|[1-9]\d{0,2}(,\d{3})+(\.\d*)?)$/;
/** Whether a column holds numbers, as overtree-data.sty counts them: every cell that is not empty is one. */
export function isNumbers(rows: string[][], col: number) {
  const cells = rows.slice(1).map((r) => (r[col] ?? "").trim()).filter((c) => !/^(NA|N\/A|nan|NaN|null|-)?$/.test(c));
  return cells.length > 0 && cells.every((c) => NUMBER.test(c));
}

export const KINDS = { table: "Table", line: "Line", scatter: "Points", bar: "Bars", hbar: "Bars, lying", stacked: "Bars, stacked", area: "Areas", step: "Steps", hist: "Histogram", box: "Box plot", heatmap: "Heat map" };
export type Wish = { kind: keyof typeof KINDS; x?: number; y?: number[]; group?: number; caption?: string };
/** What TeX reads as something else in a file's name; Rust's `plain_name` has the same list. */
export const unreadable = (file: string) => /[%#$&^~\\{}"]/.test(file);
/** Column `i` as overtree-data.sty finds it: by its name, or by its number where the name has a sign that the options read
 * otherwise, or stands twice. */
export function columnName(names: string[], i: number) {
  const name = names[i].trim();
  if (/^[\p{L}\p{N} _.()/:%#&$-]+$/u.test(name) && !/\s\s/.test(name) && names.findIndex((n) => n.trim() === name) === i) return name.replace(/[%#&$]/g, "\\$&");
  let n = String(i + 1);
  while (names.some((x) => x.trim() === n)) n = `0${n}`; // a column may be called 2, and names go first
  return n;
}
/** The command of overtree-data.sty that draws `file` so; columns by their place, from 0. An option is written only where it says something. */
export function dataCode(file: string, names: string[], w: Wish) {
  const name = (i: number) => columnName(names, i);
  const list = (cols: number[]) => (cols.length > 1 ? `{${cols.map(name).join(", ")}}` : name(cols[0]));
  const o: string[] = [];
  if (w.kind !== "table") o.push(`type=${w.kind}`);
  if (w.x !== undefined) o.push(`x=${name(w.x)}`);
  if (w.y?.length) o.push(`${w.kind === "table" ? "columns" : "y"}=${list(w.y)}`);
  if (w.group !== undefined) o.push(`group=${name(w.group)}`);
  const caption = w.caption?.trim().replace(/[{}\\]/g, "").replace(/[%#&_$]/g, "\\$&").replace(/\^/g, "\\textasciicircum{}").replace(/~/g, "\\textasciitilde{}");
  if (caption) {
    const stem = file.slice(file.lastIndexOf("/") + 1).replace(/\.\w+$/, "").replace(/[^\p{L}\p{N}]+/gu, "-");
    o.push(`caption={${caption}}`, `label=${w.kind === "table" ? "tab" : "fig"}:${stem}`);
  }
  const code = `\\${w.kind === "table" ? "datatable" : "plot"}${o.length ? `[${o.join(", ")}]` : ""}{${file}}`;
  // with a caption it is a figure of its own; without one it would stand in the line of text
  return caption ? code : `\\begin{center}\n  ${code}\n\\end{center}`;
}

/** What puts `file`, named as TeX does, into the text; "" for a file LaTeX has no command for. */
export function fileCode(file: string) {
  if (/\.(png|jpe?g|pdf)$/i.test(file)) return `\\includegraphics[width=\\linewidth]{${file}}`;
  if (/\.[ct]sv$/i.test(file)) return `\\begin{center}\n  \\plot{${file}}\n\\end{center}`;
  return /\.tex$/i.test(file) ? `\\input{${file.slice(0, -4)}}` : "";
}

/** Names `file` as TeX does, which runs in the main file's folder; both are from the project's. */
export function besideMain(file: string, main: string) {
  const [f, m] = [file.split("/"), main.split("/").slice(0, -1)];
  let same = 0;
  while (same < m.length && same < f.length - 1 && f[same] === m[same]) same++;
  return "../".repeat(m.length - same) + f.slice(same).join("/");
}
