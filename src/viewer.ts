// Files of the project that are looked at, not edited: pictures, PDFs and tables of data. They open in the editor's
// place; the open .tex file waits behind them.
import { invoke } from "@tauri-apps/api/core";
import { besideMain, dataCode, isNumbers, KINDS, parseCsv, unreadable, type Wish } from "./csv";
import { editSplit } from "./layout";
import { drawPages } from "./pdf";
import { $, el, fail } from "./util";
import { insertData, mainFile, project, save, setAsset } from "./editor";

const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
/** The files this shows; any other opens in the editor, as text. */
export const SHOWN = /\.(png|jpe?g|gif|webp|svg|pdf|csv|tsv)$/i;
let url = ""; // the picture on screen
let run = 0;

/** The file still being read is not wanted any more: another was opened. */
export const dropAsset = () => void run++;

export async function openAsset(rel: string) {
  const r = ++run;
  await save();
  const p = project;
  const data = await invoke<ArrayBuffer>("read_asset", { path: p!.path, rel });
  if (r !== run || p !== project) return;
  const box = $("viewer");
  const size = data.byteLength < 1e6 ? `${Math.ceil(data.byteLength / 1000)} KB` : `${(data.byteLength / 1e6).toFixed(1)} MB`;
  const note = el("p", "muted", size);
  URL.revokeObjectURL(url);
  editSplit.reveal($("editpane"));
  setAsset(rel);
  const ext = rel.slice(rel.lastIndexOf(".") + 1).toLowerCase();
  if (ext === "pdf") {
    box.replaceChildren(note);
    const n = await drawPages(box, data, () => r === run);
    if (r === run) note.textContent = `${n} page${n === 1 ? "" : "s"} · ${size}`;
  } else if (ext === "csv" || ext === "tsv") {
    // a table is for a look: of a huge file its beginning
    const read = parseCsv(new TextDecoder().decode(data.slice(0, 4e6)), 2000, ext === "tsv" ? "\t" : undefined);
    const rows = read.rows.slice(0, Math.max(20, Math.floor(1e5 / Math.min(200, read.rows[0]?.length || 1))));
    const more = read.more || data.byteLength > 4e6 || rows.length < read.rows.length;
    const [table, body] = [el("table"), el("tbody")];
    const line = (cells: string[], tag: "th" | "td") => {
      const tr = el("tr");
      tr.append(...cells.slice(0, 200).map((c) => el(tag, "", c.slice(0, 500))));
      return tr;
    };
    const head = el("thead");
    if (rows.length) head.append(line(rows[0], "th"));
    body.append(...rows.slice(1).map((x) => line(x, "td")));
    table.append(head, body);
    note.textContent = `${more ? `The first ${rows.length}` : rows.length} rows, ${rows[0]?.length ?? 0} columns · ${size}`;
    box.replaceChildren(...(rows.length > 1 ? [dataForm(rel, rows)] : []), note, table);
  } else {
    // in an <img> an SVG runs no scripts and loads nothing
    url = URL.createObjectURL(new Blob([data], { type: TYPES[ext] }));
    const img = Object.assign(el("img"), { src: url, alt: rel });
    img.onload = () => (note.textContent = `${img.naturalWidth} × ${img.naturalHeight} · ${size}`);
    img.onerror = () => (note.textContent = `This picture cannot be shown · ${size}`);
    box.replaceChildren(note, img);
  }
  box.scrollTop = 0;
}

/** Over a table of data: what to make of it in the paper. The command is shown as it will be written. */
function dataForm(rel: string, rows: string[][]) {
  const names = rows[0].slice(0, 200);
  const numbers = names.map((_, i) => i).filter((i) => isNumbers(rows, i));
  const form = el("form", "dataform");
  const select = (label: string, options: [string, string][]) => {
    const [l, s] = [el("label", "", label), el("select")];
    s.append(...options.map(([value, text]) => new Option(text, value)));
    l.append(s);
    form.append(l);
    return s;
  };
  const col = (i: number): [string, string] => [String(i), names[i].slice(0, 40) || `Column ${i + 1}`];
  const kind = select("Make", Object.entries(KINDS));
  const x = select("Across", [["", "First column"], ...names.map((_, i) => col(i))]);
  const y = select("Numbers", [["", "All columns of numbers"], ...numbers.map(col)]);
  const group = select("A series for each", [["", "—"], ...names.map((_, i) => col(i))]);
  const [caption, code, go] = [Object.assign(el("input"), { placeholder: "Caption (optional)" }), el("code"), el("button", "primary", "Insert")];
  caption.setAttribute("aria-label", "Caption");
  go.title = "Writes the command where the cursor stands in the .tex file. The first time it also adds overtree-data.sty to the project and its \\usepackage line to the main file.";
  form.append(caption, go, code);
  const of = (s: HTMLSelectElement) => (s.value && !s.parentElement!.hidden ? Number(s.value) : undefined);
  const now = () => {
    const k = kind.value as Wish["kind"];
    x.parentElement!.hidden = ["table", "hist", "box"].includes(k);
    y.parentElement!.hidden = k === "table";
    group.parentElement!.hidden = ["table", "heatmap"].includes(k);
    const one = of(y);
    if ((go.disabled = unreadable(rel))) return (code.textContent = `TeX does not take a file name with % # $ & ^ ~ \\ { } or a quote in it: rename ${rel}`);
    return (code.textContent = dataCode(besideMain(rel, mainFile()), names, { kind: k, x: of(x), y: one === undefined ? undefined : [one], group: of(group), caption: caption.value }));
  };
  form.oninput = now;
  form.onsubmit = (e) => (e.preventDefault(), insertData(now()).catch(fail));
  now();
  return form;
}
