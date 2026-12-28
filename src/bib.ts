// Merging one author's Zotero items into a .bib file that co-authors write to as well.

export type Entry = { from: number; to: number; key: string; doi: string; title: string; year: string; url: string; author: string };
/** An item as Zotero has it now; `id` names it in every library. */
export type Item = { id: string; bibtex: string };
/** An item as an earlier merge left it: its key in the .bib and what Zotero said of it then. */
export type Known = { id: string; cite: string; bibtex: string };

const plain = (s: string) =>
  s
    .replace(/\\[a-zA-Z]+/g, "")
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");

/** The value of `name` in an entry's text, without its outer braces or quotes. */
function field(text: string, name: string) {
  const inside = /^@\w+\s*\{/.test(text) ? 1 : 0; // how deep in braces an entry's own fields stand: "year = 1999" in an abstract is none
  for (const m of text.matchAll(new RegExp(`[,\\s]${name}\\s*=\\s*`, "gi"))) {
    let depth = 0;
    for (const c of text.slice(0, m.index)) depth += c === "{" ? 1 : c === "}" ? -1 : 0;
    if (depth !== inside) continue;
    const start = m.index + m[0].length;
    if (text[start] !== "{" && text[start] !== '"') return /^[^,})\s]*/.exec(text.slice(start))![0];
    depth = 0;
    for (let i = start; i < text.length; i++) {
      if (text[i] === "{") depth++;
      else if (text[i] === "}") depth--;
      if (depth === 0 && i > start && text[i] === (text[start] === "{" ? "}" : '"')) return text.slice(start + 1, i);
    }
  }
  return "";
}

/** The first author's family name, from "Curie, Marie and …" or "Marie Curie and …". */
function firstAuthor(names: string) {
  const first = names.split(/\s+and\s+/)[0].trim();
  return plain(first.includes(",") ? first.split(",")[0] : first.startsWith("{") ? first : (first.split(/\s+/).pop() ?? ""));
}

/** The entries of a .bib. Throws at one that never closes: nothing after it can be told apart safely. */
export function parseBib(bib: string): Entry[] {
  const out: Entry[] = [];
  const at = /@(\w+)\s*([{(])/g;
  for (let m; (m = at.exec(bib)); ) {
    let [i, depth, closed] = [at.lastIndex, 0, false];
    for (; i < bib.length && !closed; i++) {
      if (depth === 0 && bib[i] === (m[2] === "{" ? "}" : ")")) closed = true;
      else depth += bib[i] === "{" ? 1 : bib[i] === "}" ? -1 : 0; // BibTeX counts \{ too
    }
    if (!closed) throw new Error(`the entry on line ${bib.slice(0, m.index).split("\n").length} has an unclosed brace`);
    const [from, text] = [m.index, bib.slice(m.index, i)];
    at.lastIndex = i;
    const key = /^@(?!comment|string|preamble)\w+\s*[{(]\s*([^\s,{}]+)\s*,/i.exec(text)?.[1];
    if (!key) continue;
    out.push({
      from,
      to: i,
      key,
      doi: field(text, "doi").toLowerCase().replace(/[\\{}]/g, "").replace(/^https?:\/\/(dx\.)?doi\.org\//, "").trim(),
      title: plain(field(text, "title")),
      year: /\d{4}/.exec(field(text, "year") || field(text, "date"))?.[0] ?? "",
      url: field(text, "url").replace(/[\\{}]/g, ""),
      author: firstAuthor(field(text, "author")),
    });
  }
  return out;
}

/** By DOI; else by title, year and first author, and by address where there is no year. Entries without a title have
 * only their key to go by. */
function samePaper(a: Entry, b: Entry) {
  if (a.doi && b.doi) return a.doi === b.doi;
  if (!a.title || !b.title) return a.title === b.title && a.key === b.key;
  if (a.author && b.author && !a.author.endsWith(b.author) && !b.author.endsWith(a.author)) return false; // "van der Berg", "Berg"
  return a.title === b.title && a.year === b.year && (!!a.year || a.url === b.url);
}

/** Puts `items` into `bib`. A paper that is there already keeps its key, so no \cite breaks, and its text, until what
 * Zotero says of it changes after the first merge: authors with their own copy of a paper would otherwise rewrite
 * each other's entry on every update. Entries that are not among the items are never touched or removed. */
export function mergeBib(bib: string, items: Item[], known: Known[]) {
  const entries = parseBib(bib);
  const before = new Map(known.map((k) => [k.id, k]));
  const taken = new Set(entries.map((e) => e.key.toLowerCase())); // BibTeX ignores case in keys
  const edits: { from: number; to: number; text: string }[] = [];
  const added: { key: string; text: string }[] = [];
  const cites: Known[] = [];
  let [updated, skipped] = [0, 0];
  const read = (bibtex: string) => {
    try {
      return parseBib(bibtex)[0];
    } catch {
      return null; // a stray brace in one of its fields would break the whole .bib
    }
  };
  for (const { id, bibtex } of items) {
    const mine = read(bibtex);
    if (mine === null) skipped++;
    if (!mine) continue; // a note or an attachment has no entry
    const under = (key: string, s = bibtex) => s.trim().replace(/^(@\w+\s*\{)[^,]*/, (_, head) => head + key);
    const prev = before.get(id);
    const was = prev && read(prev.bibtex);
    // the key alone does not make it this paper: a co-author may have another one under it by now
    const own = prev && entries.find((e) => e.key === prev.cite && (samePaper(e, mine) || (!!was && samePaper(e, { ...was, key: prev.cite }))));
    const there = own ?? entries.find((e) => samePaper(e, mine));
    if (there) {
      // one added in this run (from < 0) is a second copy of the same paper in Zotero
      if (own && own.from >= 0 && under("", prev!.bibtex) !== under("") && !edits.some((e) => e.from === own.from)) {
        const text = under(own.key);
        if (bib.slice(own.from, own.to) !== text) updated = edits.push({ from: own.from, to: own.to, text });
      }
      cites.push({ id, cite: there.key, bibtex });
      continue;
    }
    const wish = prev?.cite ?? mine.key;
    let cite = wish;
    for (let n = 1; taken.has(cite.toLowerCase()); n++) cite = `${wish}-${n}`;
    taken.add(cite.toLowerCase());
    added.push({ key: cite.toLowerCase(), text: under(cite) });
    entries.push({ ...mine, from: -1, to: -1, key: cite });
    cites.push({ id, cite, bibtex });
  }
  // a new entry goes after the one that precedes it by key, not to the end: two authors who both add papers would
  // meet there in a conflict every time. Without one before it, the end it is.
  const end = bib.trimEnd().length;
  const places = new Map<number, string[]>();
  added.sort((a, b) => (a.key < b.key ? -1 : 1));
  for (const a of added) {
    let prev: Entry | undefined;
    for (const e of entries) if (e.from >= 0 && e.key.toLowerCase() < a.key && (!prev || e.key.toLowerCase() >= prev.key.toLowerCase())) prev = e;
    let at = end;
    if (prev) {
      const rest = /^[^\r\n]*/.exec(bib.slice(prev.to))![0]; // a comment behind the entry stays with it
      at = Math.min(end, prev.to + (rest.includes("@") ? 0 : rest.length));
    }
    places.set(at, [...(places.get(at) ?? []), a.text]);
  }
  for (const [at, texts] of places) edits.push({ from: at, to: at, text: `${at ? "\n\n" : ""}${texts.join("\n\n")}${at === end && !/\s/.test(bib[end] ?? "") ? "\n" : ""}` });
  let out = bib;
  for (const e of edits.sort((a, b) => b.from - a.from)) out = out.slice(0, e.from) + e.text + out.slice(e.to);
  return { bib: out, cites, added: added.length, updated, skipped };
}
