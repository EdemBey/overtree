// Files of the project that are looked at, not edited: pictures, PDFs and tables of data. They open in the editor's
// place; the open .tex file waits behind them.
import { invoke } from "@tauri-apps/api/core";
import { parseCsv } from "./csv";
import { editSplit } from "./layout";
import { drawPages } from "./pdf";
import { $, el } from "./util";
import { project, save, setAsset } from "./editor";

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
    box.replaceChildren(note, table);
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
