// The backlog file's pure half: parse and print strict Markdown without losing a line a person or an
// agent wrote, edit it in a few named ways, and say what changed between two versions. No DOM, no IO.
import { words } from "./find.ts";

export const SECTIONS = [
  { key: "goals", title: "Goals" },
  { key: "state", title: "State now" },
  { key: "todo", title: "To do" },
  { key: "decisions", title: "Decisions" },
  { key: "dropped", title: "Dropped - do not do" },
  { key: "outdated", title: "Outdated - not true any more" },
] as const;

export type SectionKey = (typeof SECTIONS)[number]["key"];

export type Item = {
  id: string;
  text: string;
  /** Only for To do. */
  done?: boolean;
  /** Why it was dropped, or any reason an agent gave. */
  why?: string;
  /** What replaced it. */
  now?: string;
  /** YYYY-MM-DD. */
  date?: string;
};

export type Block = { kind: "item"; item: Item } | { kind: "raw"; text: string };

export type Section = {
  /** null for a heading this app does not know (or a repeated one); its lines stay raw and untouched. */
  key: SectionKey | null;
  /** The heading line as written, starting with "## ". */
  heading: string;
  blocks: Block[];
};

export type Doc = {
  /** Everything before the first "## " heading: the title, the rules comment, and any stray text. */
  preamble: string[];
  sections: Section[];
  eol: "\n" | "\r\n";
  finalNewline: boolean;
};

export type ChangeKind = "added" | "removed" | "changed" | "moved";

/** One difference between two versions of the backlog, as History shows it. */
export type DocChange = {
  kind: ChangeKind;
  /** Where the item is now (for removed: where it was). */
  section: SectionKey;
  text: string;
  /** For moved: the section it left. */
  from?: SectionKey;
  /** For changed: the text before. */
  before?: string;
  /** For changed, if a to-do was ticked (true) or its tick taken back (false). */
  done?: boolean;
};

export const RULES =
  'Read this before the project. Correct what you changed. Tick a finished to-do (- [x]), do not delete it. Never delete an item that stopped being true: move it to "Outdated - not true any more" with "now:". Put a rejected idea in "Dropped - do not do" with "why:". Never do what stands in "Dropped - do not do". Add the date.';

const TEMPLATE = [
  "# Project notes",
  "",
  `<!-- ${RULES} -->`,
  "",
  ...SECTIONS.flatMap((s) => [`## ${s.title}`, ""]),
].join("\n"); // ends after the blank line under the last heading

const DATE = /^\d{4}-\d{2}-\d{2}$/;

let nextId = 1;
const freshId = () => `b${nextId++}`;

/** A new, valid backlog with every section and the rules comment. */
export const emptyDoc = (): Doc => parse(TEMPLATE);

export const templateText = () => TEMPLATE;

/** A new Doc with all edits made on a copy, leaving `doc` alone. */
function cloneDoc(doc: Doc): Doc {
  return {
    preamble: [...doc.preamble],
    eol: doc.eol,
    finalNewline: doc.finalNewline,
    sections: doc.sections.map((s) => ({
      ...s,
      blocks: s.blocks.map((b) => (b.kind === "raw" ? { kind: "raw", text: b.text } : { kind: "item", item: { ...b.item } })),
    })),
  };
}

function sectionKeyOfHeading(heading: string): SectionKey | null {
  if (!heading.startsWith("## ")) return null;
  const title = heading.slice(3).trim();
  const spec = SECTIONS.find((s) => s.title === title);
  return spec ? spec.key : null;
}

function splitTails(body: string): { text: string; why?: string; now?: string; date?: string } {
  const parts = body.split(" | ");
  let i = parts.length;
  const take = (prefix: string): string | undefined => {
    if (i <= 1) return undefined;
    const seg = parts[i - 1];
    if (!seg.startsWith(prefix)) return undefined;
    const value = seg.slice(prefix.length).trim();
    return value || undefined;
  };
  let date: string | undefined;
  if (i > 1 && DATE.test(parts[i - 1].trim())) date = parts[--i].trim();
  const now = take("now: ");
  if (now !== undefined) i--;
  const why = take("why: ");
  if (why !== undefined) i--;
  return { text: parts.slice(0, i).join(" | ").trim(), why, now, date };
}

function parseItemLine(line: string, key: SectionKey): Item | null {
  let rest: string;
  let done: boolean | undefined;
  if (key === "todo") {
    if (/^- \[[ xX]\]/.test(line)) {
      const box = /^- \[([ xX])\]\s+(.*)$/.exec(line);
      if (!box) return null; // "- [x]" alone or without a space stays raw, nothing is guessed away
      done = box[1].toLowerCase() === "x";
      rest = box[2];
    } else {
      const plain = /^- (.*)$/.exec(line);
      if (!plain) return null;
      done = false;
      rest = plain[1];
    }
  } else {
    const plain = /^- (.*)$/.exec(line);
    if (!plain) return null;
    rest = plain[1];
  }
  const tail = splitTails(rest);
  if (!tail.text) return null; // "- " alone stays a raw line, nothing is guessed away
  const item: Item = { id: freshId(), text: tail.text };
  if (key === "todo") item.done = done ?? false;
  if (tail.why !== undefined) item.why = tail.why;
  if (tail.now !== undefined) item.now = tail.now;
  if (tail.date !== undefined) item.date = tail.date;
  return item;
}

/**
 * Reads any text as a backlog. Known sections get items and keep every other line as raw text;
 * unknown headings and everything around the known sections are kept where they were.
 */
export function parse(text: string): Doc {
  const eol: Doc["eol"] = text.includes("\r\n") ? "\r\n" : "\n";
  if (text === "") return { preamble: [], sections: [], eol, finalNewline: false };
  const finalNewline = text.endsWith("\n");
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  if (finalNewline) lines.pop();
  const doc: Doc = { preamble: [], sections: [], eol, finalNewline };
  const seen = new Set<SectionKey>();
  let current: Section | null = null;
  for (const line of lines) {
    if (/^##(?:\s|$)/.test(line)) {
      let key = sectionKeyOfHeading(line);
      if (key && seen.has(key)) key = null; // a repeated heading stays as unknown text, never merged away
      if (key) seen.add(key);
      current = { key, heading: line, blocks: [] };
      doc.sections.push(current);
      continue;
    }
    if (!current) {
      doc.preamble.push(line);
      continue;
    }
    if (current.key) {
      const item = parseItemLine(line, current.key);
      if (item) {
        current.blocks.push({ kind: "item", item });
        continue;
      }
    }
    current.blocks.push({ kind: "raw", text: line });
  }
  return doc;
}

function lineOfItem(key: SectionKey, item: Item): string {
  let line = "- ";
  if (key === "todo") line += item.done ? "[x] " : "[ ] ";
  line += item.text;
  if (item.why) line += ` | why: ${item.why}`;
  if (item.now) line += ` | now: ${item.now}`;
  if (item.date) line += ` | ${item.date}`;
  return line;
}

const lineOfBlock = (block: Block, key: SectionKey | null) =>
  block.kind === "raw" ? block.text : key ? lineOfItem(key, block.item) : block.item.text;

/** True when every known section is there once, in the fixed order (unknown headings may sit anywhere). */
function allKnownInOrder(sections: Section[]): boolean {
  const keys = sections.filter((s) => s.key !== null).map((s) => s.key!);
  return keys.length === SECTIONS.length && keys.every((k, i) => k === SECTIONS[i].key);
}

/** Writes the Doc back as strict Markdown. Known sections missing from `doc` are added empty in order. */
export function print(doc: Doc): string {
  if (!doc.preamble.length && !doc.sections.length) return "";
  const lines: string[] = [...doc.preamble];
  if (allKnownInOrder(doc.sections)) {
    for (const sec of doc.sections) {
      lines.push(sec.heading);
      for (const b of sec.blocks) lines.push(lineOfBlock(b, sec.key));
    }
  } else {
    const emit = (heading: string, blocks: Block[], key: SectionKey | null, separate: boolean) => {
      if (separate && lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push(heading);
      for (const b of blocks) lines.push(lineOfBlock(b, key));
    };
    const known = new Map<SectionKey, Section>();
    for (const sec of doc.sections) if (sec.key && !known.has(sec.key)) known.set(sec.key, sec);
    for (const spec of SECTIONS) {
      const sec = known.get(spec.key);
      if (sec) emit(sec.heading, sec.blocks, sec.key, true);
      else emit(`## ${spec.title}`, [], spec.key, true);
    }
    for (const sec of doc.sections) if (sec.key === null) emit(sec.heading, sec.blocks, null, true);
  }
  const body = lines.join(doc.eol);
  return doc.finalNewline ? body + doc.eol : body;
}

const specOf = (key: SectionKey) => SECTIONS.find((s) => s.key === key)!;
const rankOf = (key: SectionKey) => SECTIONS.findIndex((s) => s.key === key);

function ensureSection(doc: Doc, key: SectionKey): Section {
  const found = doc.sections.find((s) => s.key === key);
  if (found) return found;
  const section: Section = { key, heading: `## ${specOf(key).title}`, blocks: [] };
  const at = doc.sections.findIndex((s) => s.key === null || rankOf(s.key) > rankOf(key));
  doc.sections.splice(at < 0 ? doc.sections.length : at, 0, section);
  return section;
}

/** The items of a section, in file order. */
export function items(doc: Doc, key: SectionKey): Item[] {
  const sec = doc.sections.find((s) => s.key === key);
  return sec ? sec.blocks.filter((b) => b.kind === "item").map((b) => b.item) : [];
}

/** Puts an item at the end of a section's text, before the blank line that separates it from the next. */
function insertBlock(section: Section, item: Item) {
  let at = section.blocks.length;
  while (at > 0) {
    const b = section.blocks[at - 1];
    if (b.kind === "raw" && b.text.trim() === "") at--;
    else break;
  }
  section.blocks.splice(at, 0, { kind: "item", item });
}

export type NewItem = { done?: boolean; why?: string; now?: string; date?: string };

const oneLine = (s: string) => s.replace(/\s*\n\s*/g, " ").trim();

export function addItem(doc: Doc, key: SectionKey, text: string, opts: NewItem = {}): Doc {
  const clean = oneLine(text);
  if (!clean) return doc;
  const next = cloneDoc(doc);
  const item: Item = { id: freshId(), text: clean };
  if (key === "todo") item.done = !!opts.done;
  const why = opts.why ? oneLine(opts.why) : "";
  const now = opts.now ? oneLine(opts.now) : "";
  if (why) item.why = why;
  if (now) item.now = now;
  if (opts.date) item.date = opts.date;
  insertBlock(ensureSection(next, key), item);
  return next;
}

export function editItem(doc: Doc, id: string, text: string): Doc {
  const clean = oneLine(text);
  if (!clean) return doc;
  const next = cloneDoc(doc);
  for (const sec of next.sections) {
    for (const b of sec.blocks) {
      if (b.kind === "item" && b.item.id === id) {
        b.item.text = clean;
        return next;
      }
    }
  }
  return doc;
}

export function toggleDone(doc: Doc, id: string): Doc {
  const next = cloneDoc(doc);
  for (const sec of next.sections) {
    if (sec.key !== "todo") continue;
    for (const b of sec.blocks) {
      if (b.kind === "item" && b.item.id === id) {
        b.item.done = !b.item.done;
        return next;
      }
    }
  }
  return doc;
}

/** Moves an item to another section. Only To do keeps a checkbox; a reason or a replacement goes along, never lost. */
function relocate(doc: Doc, id: string, to: SectionKey, change: (item: Item) => void): Doc {
  const next = cloneDoc(doc);
  let from: Section | null = null;
  let at = -1;
  for (const sec of next.sections) {
    at = sec.blocks.findIndex((b) => b.kind === "item" && b.item.id === id);
    if (at >= 0) {
      from = sec;
      break;
    }
  }
  if (!from || at < 0) return doc;
  const block = from.blocks[at];
  if (block.kind !== "item") return doc;
  const item = block.item;
  if (from.key === to) {
    change(item);
    return next;
  }
  from.blocks.splice(at, 1);
  if (to === "todo") item.done = item.done ?? false;
  else delete item.done;
  change(item);
  insertBlock(ensureSection(next, to), item);
  return next;
}

export function moveItem(doc: Doc, id: string, to: SectionKey): Doc {
  const from = doc.sections.find((s) => s.blocks.some((b) => b.kind === "item" && b.item.id === id));
  if (!from || from.key === to) return doc;
  return relocate(doc, id, to, () => {});
}

/** Moves an item to Dropped, with the reason it was rejected and the date. */
export function dropItem(doc: Doc, id: string, why: string, date?: string): Doc {
  const reason = oneLine(why);
  return relocate(doc, id, "dropped", (item) => {
    item.why = reason || undefined;
    if (!item.why) delete item.why;
    if (date) item.date = date;
  });
}

/** Moves an item to Outdated, with what replaced it and the date. */
export function outdateItem(doc: Doc, id: string, now: string, date?: string): Doc {
  const replacement = oneLine(now);
  return relocate(doc, id, "outdated", (item) => {
    item.now = replacement || undefined;
    if (!item.now) delete item.now;
    if (date) item.date = date;
  });
}

export function removeItem(doc: Doc, id: string): Doc {
  const next = cloneDoc(doc);
  for (const sec of next.sections) {
    const at = sec.blocks.findIndex((b) => b.kind === "item" && b.item.id === id);
    if (at >= 0) {
      sec.blocks.splice(at, 1);
      return next;
    }
  }
  return doc;
}

// ---- what changed between two versions ----

type Flat = { section: SectionKey; item: Item; used: boolean };

function flatten(doc: Doc): Flat[] {
  const out: Flat[] = [];
  for (const spec of SECTIONS) {
    const sec = doc.sections.find((s) => s.key === spec.key);
    if (!sec) continue;
    for (const b of sec.blocks) if (b.kind === "item") out.push({ section: spec.key, item: b.item, used: false });
  }
  return out;
}

const contentKey = (it: Item) => JSON.stringify([it.text, !!it.done, it.why ?? "", it.now ?? "", it.date ?? ""]);

const edited = (section: SectionKey, o: Item, n: Item): DocChange => ({
  kind: "changed",
  section,
  text: n.text,
  before: o.text,
  ...(!!o.done !== !!n.done && { done: !!n.done }),
});

/** How much two texts share: twice their common words over all their words (0 to 1; words as in the PDF search, so any script). */
const likeness = (a: string, b: string) => {
  const [x, y] = [new Set(words(a)), new Set(words(b))];
  return (2 * [...x].filter((w) => y.has(w)).length) / (x.size + y.size || 1);
};

/**
 * Items added, removed, edited, checked off or moved between two texts (or Docs). Items are matched by
 * content, not by id, because the file may have been edited by hand or by an agent in between.
 */
export function diff(oldDoc: Doc | string, newDoc: Doc | string): DocChange[] {
  const a = typeof oldDoc === "string" ? parse(oldDoc) : oldDoc;
  const b = typeof newDoc === "string" ? parse(newDoc) : newDoc;
  const oldRefs = flatten(a);
  const newRefs = flatten(b);
  const entries: (DocChange | null)[] = newRefs.map(() => null);

  // same content in the same section: unchanged
  for (const o of oldRefs) {
    if (o.used) continue;
    const n = newRefs.find((n) => !n.used && n.section === o.section && contentKey(n.item) === contentKey(o.item));
    if (n) {
      o.used = true;
      n.used = true;
    }
  }
  // same content in another section: moved, nothing else changed
  for (const o of oldRefs) {
    if (o.used) continue;
    const j = newRefs.findIndex((n) => !n.used && contentKey(n.item) === contentKey(o.item));
    if (j < 0) continue;
    const n = newRefs[j];
    o.used = true;
    n.used = true;
    if (n.section !== o.section) entries[j] = { kind: "moved", section: n.section, from: o.section, text: n.item.text };
  }
  // same text in another section, with its why/now/date/done changed: moved (drop, outdate)
  for (const o of oldRefs) {
    if (o.used) continue;
    const j = newRefs.findIndex((n) => !n.used && n.section !== o.section && n.item.text === o.item.text);
    if (j < 0) continue;
    const n = newRefs[j];
    o.used = true;
    n.used = true;
    entries[j] = { kind: "moved", section: n.section, from: o.section, text: n.item.text };
  }
  // within each section: same text with changed details, then remaining pairs as edits
  for (const spec of SECTIONS) {
    const key = spec.key;
    for (const o of oldRefs) {
      if (o.used || o.section !== key) continue;
      const j = newRefs.findIndex((n) => !n.used && n.section === key && n.item.text === o.item.text);
      if (j < 0) continue;
      const n = newRefs[j];
      o.used = true;
      n.used = true;
      entries[j] = edited(key, o.item, n.item);
    }
    const olds = oldRefs.filter((o) => !o.used && o.section === key);
    const news = newRefs.map((n, j) => ({ n, j })).filter((x) => !x.n.used && x.n.section === key);
    // an edit only where the two texts share words; the likeliest pairs first, the rest are removed and added
    const pairs = olds.flatMap((o) => news.map((x) => ({ o, ...x, s: likeness(o.item.text, x.n.item.text) }))).filter((p) => p.s >= 0.4);
    for (const { o, n, j } of pairs.sort((p, q) => q.s - p.s)) {
      if (o.used || n.used) continue;
      o.used = true;
      n.used = true;
      entries[j] = edited(key, o.item, n.item);
    }
  }
  for (let j = 0; j < newRefs.length; j++) {
    const n = newRefs[j];
    if (!n.used) entries[j] = { kind: "added", section: n.section, text: n.item.text };
  }
  const out: DocChange[] = [];
  for (const spec of SECTIONS) {
    for (let j = 0; j < newRefs.length; j++) {
      if (newRefs[j].section === spec.key && entries[j]) out.push(entries[j]!);
    }
    for (const o of oldRefs) {
      if (!o.used && o.section === spec.key) out.push({ kind: "removed", section: o.section, text: o.item.text });
    }
  }
  return out;
}
