// Zotero: a project is linked to one collection, whose papers go into its .bib (see bib.ts). The link and what is
// known of each paper live in .overtree/sources.json, on this computer only: every co-author links their own Zotero,
// and a coding agent can read there which papers the keys stand for and where their PDFs are.
import { invoke } from "@tauri-apps/api/core";
import { mergeBib, type Item, type Known } from "./bib";
import { citeInsert, creatorsText, cslType, FIELDS, fromCsl, parseCreators, toDoi, TYPES, type Csl, type Data } from "./item";
import { buildTree, file, fromDisk, isOpen, locked, markActive, project, save, setAsset, setIndex, setTexFiles, texFiles, view } from "./editor";
import { popup } from "./home";
import { editSplit } from "./layout";
import { conflictFiles, git, refreshGit } from "./sync";
import type { Project } from "./types";
import { $, el, fail, status } from "./util";

type Source = Known & { title: string; authors: string[]; date: string; doi: string; url: string; abstract: string; pdf: string | null };
type Link = { from: string; name: string; bib: string; sources: Source[] }; // `from`: the API path of the collection
type ZItem = { key: string; version: number; bibtex: string; file?: string; data: Data & { [k in "title" | "date" | "DOI" | "url" | "abstractNote" | "contentType" | "parentItem"]?: string } };
type Collection = { key: string; data: { name: string; parentCollection: string | false } };

const SOURCES = ".overtree/sources.json";
const btn = $<HTMLButtonElement>("zotero");
const get = <T>(path: string, query?: Record<string, string>) => invoke<T>("zotero_get", { path, query });
const names = (d: Data) => (d.creators ?? []).map((a) => a.name ?? [a.firstName, a.lastName].filter(Boolean).join(" "));
const menu = (items: Parameters<typeof popup>[2]) => {
  const r = btn.getBoundingClientRect();
  popup(r.left, r.top, items); // moved up until it fits
};

const readLink = (p: Project) =>
  invoke<string>("read_file", { path: p.path, rel: SOURCES })
    .then((s) => JSON.parse(s) as Link)
    .catch(() => null); // none yet, or broken: the next update writes it anew and finds the papers by DOI and title

/** Runs `job` with the button busy; a refused key brings the form back. */
async function busy(job: () => Promise<unknown>) {
  btn.disabled = true;
  try {
    await job();
  } catch (e) {
    fail(String(e).replace(/^ZOTERO_KEY: /, ""));
    if (String(e).startsWith("ZOTERO_KEY")) askKey(true);
  } finally {
    btn.disabled = false;
  }
}

function askKey(on: boolean) {
  $("ztokform").hidden = !on;
  $("gitgroup").hidden = on;
  $<HTMLInputElement>("ztok").value = "";
  if (on) $("ztok").focus();
}
$("ztokcancel").onclick = () => askKey(false);
$("ztokhelp").onclick = () => invoke("open_token_page", { host: "zotero" }).catch(fail);
$("ztokform").onsubmit = (e) => {
  e.preventDefault();
  const token = $<HTMLInputElement>("ztok").value;
  askKey(false);
  busy(async () => {
    await invoke("set_token", { host: "zotero", token });
    await choose();
  });
};

/** Offers every collection the key can read: the user's own library first, then their groups. */
async function choose() {
  const p = project!;
  status("Reading your Zotero collections…");
  const { userID } = await get<{ userID: number }>("keys/current");
  const groups = await get<{ id: number; data: { name: string } }[]>(`users/${userID}/groups`);
  const libs = [{ at: `users/${userID}`, name: "My library" }, ...groups.map((g) => ({ at: `groups/${g.id}`, name: g.data.name }))];
  // a group the key may not read is left out; without one's own library the key is no good
  const lists = await Promise.all(libs.map((l, i) => get<Collection[]>(`${l.at}/collections`).catch((e) => (i ? null : Promise.reject(e)))));
  if (!isOpen(p)) return;
  status("");
  const items = libs.flatMap((lib, i) => {
    const own = lists[i];
    if (!own) return [];
    const byKey = new Map(own.map((c) => [c.key, c]));
    const full = (c: Collection): string => {
      const up = c.data.parentCollection && byKey.get(c.data.parentCollection);
      return `${up ? full(up) : lib.name} / ${c.data.name}`;
    };
    const all = own.map((c) => ({ name: full(c), from: `${lib.at}/collections/${c.key}/items` })).sort((a, b) => a.name.localeCompare(b.name));
    return [{ name: `${lib.name} (everything)`, from: `${lib.at}/items` }, ...all];
  });
  menu(items.map((c) => ({ label: c.name, run: () => chooseBib(p, c) })));
}

/** The .bib that Zotero fills was renamed: the next update goes on in it, under its new name. */
export async function renameBib(p: Project, moved: (f: string) => string) {
  const link = await readLink(p);
  const bib = link && moved(link.bib);
  if (!link || !bib || bib === link.bib) return;
  await invoke("write_file", { path: p.path, rel: SOURCES, content: JSON.stringify({ ...link, bib }, null, 2) });
  if (shown?.p.path === p.path) shown.link.bib = bib;
}

function chooseBib(p: Project, c: { name: string; from: string }) {
  const bibs = texFiles.filter((f) => f.endsWith(".bib"));
  const link = (bib: string) => busy(async () => update(p, { ...c, bib, sources: (await readLink(p))?.sources ?? [] }));
  if (bibs.length > 1) menu(bibs.map((f) => ({ label: `Into ${f}`, run: () => link(f) })));
  else link(bibs[0] ?? "references.bib");
}

/** Brings the .bib up to date with the collection, in the working copy only: the next Sync publishes it. */
async function update(p: Project, link: Link) {
  status(`Reading “${link.name}” from Zotero…`);
  const all = await get<ZItem[]>(link.from);
  if (!isOpen(p)) return;
  if (locked || git?.merging || conflictFiles.size) return status(`${link.bib} is not updated yet: finish or undo the merge, then choose Update in the Zotero menu`, true);
  const lib = link.from.split("/").slice(0, 2).join("/");
  const id = (i: ZItem) => `${lib}/items/${i.key}`;
  await save();
  const isNew = !texFiles.includes(link.bib);
  const base = isNew ? "" : await invoke<string>("read_file", { path: p.path, rel: link.bib });
  const crlf = base.includes("\r\n") && !/(^|[^\r])\n/.test(base); // as the editor has it: a file with both kinds is merged as it is
  let r: ReturnType<typeof mergeBib>;
  try {
    r = mergeBib(crlf ? base.replace(/\r\n/g, "\n") : base, all.map((i): Item => ({ id: id(i), bibtex: i.bibtex })), link.sources);
  } catch (e) {
    return status(`${link.bib} was not changed: ${(e as Error).message}`, true);
  }
  // `base` guards a new file too: one that appeared meanwhile is not written over
  if (r.added || r.updated) await invoke("write_file", { path: p.path, rel: link.bib, content: crlf ? r.bib.replace(/\n/g, "\r\n") : r.bib, base });
  const pdfs = new Map(all.filter((i) => i.file && i.data.contentType === "application/pdf").map((i) => [i.data.parentItem, i.file!]));
  const byId = new Map(all.map((i) => [id(i), i]));
  const sources = r.cites.map((c): Source => {
    const { key, data: d } = byId.get(c.id)!;
    return { ...c, title: d.title ?? "", authors: names(d), date: d.date ?? "", doi: d.DOI ?? "", url: d.url ?? "", abstract: d.abstractNote ?? "", pdf: pdfs.get(key) ?? null };
  });
  await invoke("write_file", { path: p.path, rel: SOURCES, content: JSON.stringify({ ...link, sources }, null, 2) });
  if (!isOpen(p)) return;
  if (shown?.p.path === p.path) {
    shown = { p, link: { ...link, sources } };
    if (zform.hidden) list(); // a form being filled in stays
  }
  setIndex(null); // \cite offers the new keys
  if (isNew && r.added) {
    const { files } = await invoke<{ files: string[] }>("list_tex", { path: p.path });
    if (!isOpen(p)) return;
    (setTexFiles(files), buildTree(files), markActive());
  } else if (file === link.bib) await fromDisk();
  refreshGit();
  const did = r.added || r.updated ? `${link.bib}: ${r.added} added, ${r.updated} updated. Sync publishes it` : `${link.bib} is up to date with “${link.name}” (${sources.length} papers)`;
  if (r.skipped) return status(`${did}. ${r.skipped} left out: a field in Zotero has an unmatched brace`, true);
  status(isNew && r.added ? `${did}. Name it in \\bibliography{…} or \\addbibresource{…}` : did);
}

btn.onclick = async () => {
  const p = project;
  if (!p) return;
  if (!(await invoke<boolean>("zotero_connected").catch(() => false))) return askKey(true);
  const link = await readLink(p);
  if (!isOpen(p)) return;
  menu([
    ...(link ? [{ label: "Find, cite or add a source…", run: () => openPanel(p, link) }] : []),
    ...(link ? [{ label: `Update ${link.bib} from “${link.name}”`, run: () => void busy(() => update(p, link)) }] : []),
    { label: link ? "Choose another collection…" : "Choose a collection…", run: () => void busy(choose) },
    "-",
    { label: "Disconnect Zotero", run: () => void invoke("zotero_disconnect").then(() => status("Zotero is disconnected. The .bib stays as it is."), fail) },
  ]);
};

// ---- the Sources panel: find, cite, add, edit. What it changes, it changes in Zotero, then updates the .bib ----
const zq = $<HTMLInputElement>("zq");
const zform = $<HTMLFormElement>("zform");
let shown: { p: Project; link: Link } | null = null; // what the panel lists
let run = 0; // a search that a newer one replaced is dropped
let timer = 0;

const libOf = (link: Link) => link.from.split("/").slice(0, 2).join("/");
/** The collection new sources go into; none when the whole library is linked. */
const collectionOf = (link: Link) => /\/collections\/(\w+)\//.exec(link.from)?.[1];

function openPanel(p: Project, link: Link) {
  editSplit.reveal($("editpane"));
  shown = { p, link };
  $("zpanel").hidden = false;
  zform.hidden = true;
  zq.value = "";
  list();
  zq.focus();
}
function closePanel() {
  clearTimeout(timer);
  run++;
  $("zpanel").hidden = true;
  view.focus();
}
$("zx").onclick = closePanel;
zq.onkeydown = (e) => {
  if (e.key === "Escape") closePanel();
  else if (e.key === "Enter") $("zl").querySelector<HTMLElement>(".src")?.click();
};
zq.oninput = () => {
  if (!zform.hidden) return; // a form being filled in is not thrown away
  list();
  timer = window.setTimeout(() => searchLibrary().catch(fail), 400);
};

function row(where: string, what: string, title: string, act: () => void, edit?: () => void) {
  const li = el("li");
  const b = el("button", "src");
  b.title = title;
  b.append(el("span", "where", where), el("span", "", what));
  b.onclick = act;
  li.append(b);
  if (edit) li.append(Object.assign(el("button", "quiet", "Edit"), { onclick: edit }));
  return li;
}
const describe = (authors: string[], date: string, title: string) =>
  `${authors[0] ?? ""}${authors.length > 1 ? " et al." : ""}${date ? ` (${/\d{4}/.exec(date)?.[0] ?? date})` : ""} ${title}`.trim();

/** The linked sources that hold every word typed; a DOI none of them has can be added. */
function list() {
  if (!shown) return;
  const { link } = shown;
  clearTimeout(timer);
  run++; // the library's answer to an older text is dropped
  const doi = toDoi(zq.value);
  const words = (doi || zq.value).toLowerCase().split(/\s+/).filter(Boolean);
  const found = link.sources.filter((s) => {
    const all = [s.cite, s.title, s.date, s.doi, ...s.authors].join(" ").toLowerCase();
    return words.every((w) => all.includes(w));
  });
  const rows = found.slice(0, 100).map((s) => row(s.cite, describe(s.authors, s.date, s.title), `Cite ${s.cite} at the cursor`, () => cite(s.cite), () => void busy(() => editItem(s))));
  if (found.length > 100) rows.push(el("li", "none", `${found.length - 100} more: type to narrow them down`));
  if (doi && !found.length) rows.push(row("Add", doi, "Read its details from doi.org and add it to Zotero", () => void busy(() => addByDoi(doi))));
  else if (!found.length) rows.push(el("li", "none", link.sources.length ? "Not in this collection" : "This collection has no sources yet"));
  $("zl").replaceChildren(...rows);
}

/** Below the project's own sources: what the rest of the library has, to put into the collection. */
async function searchLibrary() {
  if (!shown || zq.value.trim().length < 3 || toDoi(zq.value)) return;
  const { p, link } = shown;
  const coll = collectionOf(link);
  if (!coll) return; // the whole library is linked: it is all listed
  const mine = ++run;
  const lib = libOf(link);
  const hits = await get<ZItem[]>(`${lib}/items/top`, { q: zq.value.trim(), limit: "25" });
  if (mine !== run || !isOpen(p)) return;
  const have = new Set(link.sources.map((s) => s.id));
  const rest = hits.filter((i) => !have.has(`${lib}/items/${i.key}`) && !["attachment", "note"].includes(i.data.itemType));
  if (!rest.length) return;
  $("zl").append(
    el("li", "none", `Elsewhere in this Zotero library: a click adds it to “${link.name}”`),
    ...rest.map((i) => row("Add", describe(names(i.data), i.data.date ?? "", i.data.title ?? ""), "Add it to the linked collection and the .bib", () => void busy(() => addExisting(link, i)))),
  );
}

/** Puts an item of the library into the linked collection. */
async function addExisting(link: Link, i: ZItem) {
  const [coll, now] = [collectionOf(link), i.data.collections ?? []];
  if (coll && !now.includes(coll)) await invoke("zotero_write", { path: `${libOf(link)}/items/${i.key}`, version: i.version, body: { collections: [...now, coll] } });
  await afterChange(i.data.title ?? "");
}

/** Zotero has the change: the form goes (saving it again would make a second item), the .bib is updated, and the
 * panel lists the sources `find` names. */
async function afterChange(find: string) {
  zform.hidden = true;
  zq.value = find;
  list();
  if (shown) await update(shown.p, shown.link);
}

function cite(key: string) {
  if (!file.endsWith(".tex")) return status("Open the .tex file to cite in, and put the cursor there", true);
  if (view.state.readOnly) return status("A sync is merging this file: cite in a moment", true);
  setAsset(null); // a picture may stand before the text
  const head = view.state.selection.main.head;
  const from = Math.max(0, head - 2000); // a \cite may run over several lines
  const { at, insert } = citeInsert(view.state.sliceDoc(from, head + 2000), head - from, key);
  view.dispatch({ changes: { from: from + at, insert }, selection: { anchor: from + at + insert.length }, scrollIntoView: true, userEvent: "input" });
  view.focus();
}

const template = (itemType: string) => get<Data>("items/new", { itemType });

async function editItem(s: Source) {
  const { version, data } = await get<{ version: number; data: Data }>(s.id);
  fillForm(data, async (changed) => {
    await invoke("zotero_write", { path: s.id, version, body: changed });
    await afterChange(s.cite);
  });
}

async function addByDoi(doi: string) {
  if (!shown) return;
  const { link } = shown;
  status(`Reading ${doi} from doi.org…`);
  const csl = await invoke<Csl>("doi_lookup", { doi });
  const data = fromCsl(csl, await template(cslType(csl)));
  // Zotero does not search by DOI: by title, then. One that is in the library already is not made twice
  const hits = data.title ? await get<ZItem[]>(`${libOf(link)}/items/top`, { q: String(data.title), limit: "25" }) : [];
  const have = hits.find((i) => toDoi(i.data.DOI ?? "").toLowerCase() === doi.toLowerCase());
  if (have) return addExisting(link, have);
  newItem(data);
  status("Check the details, then add it");
}
$("znew").onclick = () => void busy(async () => newItem({ ...(await template("journalArticle")), creators: [] }));

/** `token` names this one addition to Zotero: sent again after a lost answer, it does not make a second item. */
function newItem(data: Data, token = crypto.randomUUID().replace(/-/g, "")) {
  if (!shown) return;
  const { link } = shown;
  const coll = collectionOf(link);
  fillForm(
    data,
    async (changed) => {
      const body = [{ ...data, ...changed, collections: coll ? [coll] : [] }];
      const r = await invoke<{ failed?: Record<string, { message: string }> }>("zotero_write", { path: `${libOf(link)}/items`, body, token });
      const no = Object.values(r?.failed ?? {})[0];
      if (no) {
        token = crypto.randomUUID().replace(/-/g, ""); // that one is spent, and nothing was made
        throw `Zotero did not take it: ${no.message}`;
      }
      await afterChange(String(changed.title ?? data.title));
    },
    (next) => newItem(next, token),
  );
}

/** Shows `data` in the form; `done` gets only the fields that were changed there. A new source can
 * change its type: `retype` then shows it anew. */
function fillForm(data: Data, done: (changed: Partial<Data>) => Promise<void>, retype?: (next: Data) => void) {
  if (!shown || !isOpen(shown.p)) return;
  const inputs: { k: string; i: HTMLInputElement | HTMLTextAreaElement; was: string }[] = [];
  const rows: HTMLElement[] = [];
  const add = (label: string, input: HTMLElement) => {
    input.id = `zf${rows.length}`;
    rows.push(Object.assign(el("label", "", label), { htmlFor: input.id }), input);
  };
  const changed = () =>
    Object.fromEntries(inputs.filter(({ i, was }) => i.value !== was).map(({ k, i }) => [k, k === "creators" ? parseCreators(i.value, data.creators) : i.value.trim()])) as Partial<Data>;
  if (retype) {
    const type = el("select");
    type.append(...TYPES.map(([v, name]) => new Option(name, v)));
    type.value = data.itemType;
    // the new type's fields, with what was filled in so far where it has a place there
    type.onchange = () =>
      void busy(async () => {
        const next = await template(type.value);
        const now: Data = { ...data, ...changed() };
        for (const k of Object.keys(next)) if (k !== "itemType" && now[k]) next[k] = now[k];
        retype(next);
      });
    add("Type", type);
  }
  for (const [k, label] of FIELDS) {
    if (!(k in data)) continue;
    const i = k === "creators" || k === "abstractNote" ? Object.assign(el("textarea"), { rows: 3 }) : el("input");
    i.value = k === "creators" ? creatorsText(data.creators ?? []) : String(data[k] ?? "");
    if (k === "creators") i.placeholder = "One per line: Last, First";
    if (k === "title") i.required = true;
    inputs.push({ k, i, was: i.value }); // as the field took it: a one-line field drops line breaks
    add(label, i);
  }
  const bar = el("div", "row");
  const ok = el("button", "primary", retype ? "Add to Zotero" : "Save to Zotero");
  const close = () => {
    zform.hidden = true;
    list();
  };
  bar.append(ok, Object.assign(el("button", "quiet", "Cancel"), { type: "button", onclick: close }));
  zform.replaceChildren(...rows, bar);
  zform.onsubmit = (e) => {
    e.preventDefault();
    const now = changed();
    if (!retype && !Object.keys(now).length) return close();
    ok.disabled = true;
    void busy(() => done(now)).finally(() => (ok.disabled = false));
  };
  clearTimeout(timer);
  run++;
  $("zl").replaceChildren();
  zform.hidden = false;
  inputs[0]?.i.focus();
}
