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
