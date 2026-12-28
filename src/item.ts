// A Zotero item as the source form shows it, what doi.org says of a paper, and where a \cite goes in a line.

export type Creator = { creatorType: string; name?: string; firstName?: string; lastName?: string };
export type Data = { itemType: string; creators?: Creator[]; collections?: string[]; [field: string]: unknown };

/** The fields the form offers, of those the item's type has. The rest stay as Zotero has them. */
export const FIELDS: [string, string][] = [
  ["title", "Title"],
  ["creators", "Authors"],
  ["publicationTitle", "Journal"],
  ["proceedingsTitle", "Proceedings"],
  ["bookTitle", "Book"],
  ["websiteTitle", "Website"],
  ["repository", "Repository"],
  ["publisher", "Publisher"],
  ["university", "University"],
  ["institution", "Institution"],
  ["date", "Date"],
  ["volume", "Volume"],
  ["issue", "Issue"],
  ["pages", "Pages"],
  ["edition", "Edition"],
  ["DOI", "DOI"],
  ["ISBN", "ISBN"],
  ["url", "URL"],
  ["abstractNote", "Abstract"],
];
export const TYPES: [string, string][] = [
  ["journalArticle", "Journal article"],
  ["conferencePaper", "Conference paper"],
  ["preprint", "Preprint"],
  ["book", "Book"],
  ["bookSection", "Book chapter"],
  ["thesis", "Thesis"],
  ["report", "Report"],
  ["webpage", "Web page"],
  ["document", "Other"],
];

/** One person a line: "Last, First", an organisation as it is, and "(editor)" after anyone who is no author. */
const creatorLine = (c: Creator) => (c.name ?? `${c.lastName}, ${c.firstName ?? ""}`.trim()) + (c.creatorType === "author" ? "" : ` (${c.creatorType})`);
export const creatorsText = (list: Creator[]) => list.map(creatorLine).join("\n");
/** Back from the form. A line that is still as one of `was` is that one: "Univ. of Oslo, Physics" may be one name. */
export const parseCreators = (text: string, was: Creator[] = []): Creator[] =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const same = was.find((c) => creatorLine(c) === l);
      if (same) return same;
      const role = /\s*\(([a-z][a-zA-Z]*)\)$/.exec(l); // "ACM (US)" is a name
      const [who, creatorType] = role ? [l.slice(0, role.index), role[1]] : [l, "author"];
      const comma = who.indexOf(",");
      return comma < 0 ? { creatorType, name: who } : { creatorType, lastName: who.slice(0, comma).trim(), firstName: who.slice(comma + 1).trim() };
    });

/** The DOI in what was typed or pasted (a DOI, its link, an arXiv number or link), or "". */
export function toDoi(text: string) {
  const doi = /10\.\d{4,9}\/[^\s"<>?#]+/
    .exec(text)?.[0]
    .replace(/[.,;]+$/, "")
    .replace(/\/(full|abstract|pdf|epdf)$/, ""); // the tail of a publisher's link
  if (doi) return doi.endsWith(")") && !doi.includes("(") ? doi.slice(0, -1) : doi;
  const arxiv = /(?:^|arxiv:\s*|arxiv\.org\/(?:abs|pdf|html)\/)(\d{4}\.\d{4,5}|[a-z-]+(?:\.[a-z]{2})?\/\d{7})(?:v\d+)?(?:\.pdf)?$/i.exec(text.trim())?.[1];
  return arxiv ? `10.48550/arXiv.${arxiv}` : "";
}

type CslName = { family?: string; given?: string; name?: string; literal?: string };
export type Csl = { [k: string]: unknown; type?: string; author?: CslName[]; editor?: CslName[]; issued?: { "date-parts"?: (number | null)[][] } };
const CSL_TYPES: Record<string, string> = {
  "journal-article": "journalArticle",
  "article-journal": "journalArticle",
  "proceedings-article": "conferencePaper",
  "paper-conference": "conferencePaper",
  "posted-content": "preprint",
  article: "preprint",
  book: "book",
  monograph: "book",
  "edited-book": "book",
  "reference-book": "book",
  "book-chapter": "bookSection",
  chapter: "bookSection",
  dissertation: "thesis",
  thesis: "thesis",
  report: "report",
};
export const cslType = (csl: Csl) => CSL_TYPES[csl.type ?? ""] ?? "document";

/** `template`, Zotero's empty item of the type, filled with what doi.org answered. */
export function fromCsl(csl: Csl, template: Data): Data {
  const text = (k: string) => {
    const v = Array.isArray(csl[k]) ? csl[k][0] : csl[k];
    return v == null ? "" : String(v).replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  };
  const people = (list: CslName[] | undefined, creatorType: string): Creator[] =>
    (list ?? [])
      .map((a) => (a.family ? { creatorType, lastName: a.family, firstName: a.given ?? "" } : { creatorType, name: a.name ?? a.literal ?? a.given ?? "" }))
      .filter((c) => c.lastName || c.name);
  const [container, publisher] = [text("container-title"), text("publisher")];
  const values: Record<string, string> = {
    title: text("title"),
    publicationTitle: container,
    proceedingsTitle: container,
    bookTitle: container,
    repository: publisher,
    publisher,
    university: publisher,
    institution: publisher,
    date: (csl.issued?.["date-parts"]?.[0] ?? []).filter((n) => n != null).map((n) => String(n).padStart(2, "0")).join("-"),
    volume: text("volume"),
    issue: text("issue"),
    pages: text("page"),
    edition: text("edition"),
    DOI: text("DOI"),
    ISBN: text("ISBN"),
    abstractNote: text("abstract").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(), // publishers send it as XML
  };
  const out: Data = { ...template, creators: [...people(csl.author, "author"), ...people(csl.editor, "editor")] };
  for (const [k, v] of Object.entries(values)) if (k in template && v) out[k] = v;
  return out;
}

/** Where in `text` the key goes with the cursor at `pos`, and what to insert: one more key in the \cite the cursor
 * is in, else a \cite of its own. */
export function citeInsert(text: string, pos: number, key: string): { at: number; insert: string } {
  const open = /\\[a-zA-Z]*cite[a-zA-Z]*\*?(?:\[[^\]]*\])*\{([^{}]*)$/.exec(text.slice(0, pos));
  if (!open) return { at: pos, insert: `\\cite{${key}}` };
  const rest = /^[^,{}\s]*/.exec(text.slice(pos))![0]; // the cursor may stand inside a key: after it, then
  const current = (open[1] + rest).split(",").pop()!.trim();
  return { at: pos + rest.length, insert: current ? `, ${key}` : key };
}
