import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import cytoscape from "cytoscape";
import { basicSetup } from "codemirror";
import { Decoration, type DecorationSet, EditorView, keymap } from "@codemirror/view";
import { Compartment, EditorSelection, EditorState, Prec, StateEffect, StateField } from "@codemirror/state";
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { classHighlighter } from "@lezer/highlight";
import { stex } from "@codemirror/legacy-modes/mode/stex";
import * as pdfjs from "pdfjs-dist";
import pdfWorker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { lintGutter, setDiagnostics, type Diagnostic } from "@codemirror/lint";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { foldQuery, indexPage, lines, locate, safeColor, search, words, type Hit as PdfHit, type PageText } from "./find";
import { bareWord, chooseSource, dropNotes, pickInLine, printedParts, rankSources, sourceText } from "./source";
import { conflictCount, conflictField } from "./conflictView";
import { autoResolve, findConflicts } from "./conflicts";
import { autoSyncDue, backoff, pausedReason, pollDue, type AutoState } from "./autosync";
import { parseCollapsed, sections } from "./groups";
import { barsOf, changesOf, commitMessage, pageWords, textOf, versionName, wordMarks, wordsIn, type Box, type Change, type FileDiff, type Heading, type Span, type Tok } from "./compare";

type Project = { name: string; url: string; path: string; tags: string[]; seen?: string; group?: string };
type Overview = { authors: string[]; last: number; tip: string | null; new: Commit[]; who: string[] };
type Check = { overview: Overview; error: string | null };
type TexError = { file: string; line: number; message: string };
type Commit = { sha: string; summary: string; author: string; time: number };
type Rect = { line: number; page: number; x: number; y: number; w: number; h: number };
type Note = {
  id: string;
  page: number;
  x: number;
  y: number;
  text: string;
  file?: string;
  line?: number;
  /** which of the source line's boxes the note sat on, and how far below that box's top */
  k?: number;
  dy?: number;
  /** the main file of the document it was made on; an older note has none and belongs to whichever is shown */
  main?: string;
  created: number;
};
/** Text kept marked in the PDF: where (points from the page's top-left), what it says, an optional note of the reader's.
 * Stored beside the notes in notes.json, told apart by `kind`. */
type Highlight = { kind: "highlight"; id: string; page: number; rects: Box[]; text: string; color: string; note?: string; created: number; main?: string; ctx?: [string[], string[]] };
type GitState = { branch: string; head: string; upstream: boolean; ahead: number; behind: number; changed: number; merging: boolean };
type Build = { pdf: string | null; errors: TexError[]; cached: boolean; log: string; quick: boolean };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const dark = matchMedia("(prefers-color-scheme: dark)");
/** A path as the Finder's title bar would say it: the home folder (this is a Mac app) is "~". */
const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");
let parent = localStorage.getItem("parent"); // the folder the last clone went into
/** The folder button of the clone bar names the folder itself: a long path by its last two folders, which are
 * what tells folders apart (every iCloud Drive path starts with the same 48 characters). */
function showParent() {
  const t = tilde(parent ?? "");
  $("pick").textContent = !parent ? "Choose folder…" : t.length > 34 ? `…/${t.split("/").slice(-2).join("/")}` : t;
  $("pick").title = parent ? `New clones go into ${parent}. Click to choose another folder.` : "Choose the folder new clones go into";
}
showParent();

function say(text: string, error = false) {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
}
const oops = (e: unknown) => say(String(e), true);

let tagFilter: string | null = null;
let graph: cytoscape.Core | null = null;

function chip(text: string, cls: string, onclick: () => void) {
  const b = document.createElement("button");
  b.className = `chip ${cls}`;
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

/** "Eliška Zeinerová" and "eliska zeinerova" are one person in filters and the graph. */
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

const sortSel = $<HTMLSelectElement>("sort");
try {
  sortSel.value = localStorage.getItem("sort") ?? "recent";
} catch {
  // storage off: default order
}
sortSel.onchange = () => {
  try {
    localStorage.setItem("sort", sortSel.value);
  } catch {
    // not remembered, still applied
  }
  refresh().catch(oops);
};
let listed: Project[] = []; // the order the list shows, for drag-and-drop

// drag a card anywhere but its buttons and fields: it follows the pointer, the others make room,
// and letting go saves the order and switches to "My order". Pointer events, not HTML5
// drag-and-drop, which the app's webview doesn't deliver here.
$("list").addEventListener("pointerdown", (e) => {
  const t = e.target as HTMLElement;
  const li = t.closest<HTMLElement>(".project");
  if (!li || e.button !== 0 || t.closest("button, input, select, textarea, a")) return;
  const y0 = e.clientY;
  let moving = false;
  let grab = 0; // where on the card the pointer holds it
  // the card rides on the pointer: its slot in the list moves, the card is drawn at the pointer
  const follow = (y: number) => {
    li.style.translate = "";
    const slot = li.getBoundingClientRect().top;
    li.style.translate = `0 ${y - grab - slot}px`;
  };
  const move = (m: PointerEvent) => {
    if (!moving) {
      if (Math.abs(m.clientY - y0) < 5) return; // a click, not a drag
      moving = true;
      li.setPointerCapture(e.pointerId);
      grab = y0 - li.getBoundingClientRect().top;
      li.classList.add("dragging");
      document.body.classList.add("noselect"); // no text selection trailing the drag
      window.getSelection()?.removeAllRanges();
    }
    // swap with a neighbour once the card's middle passes the neighbour's middle; the neighbour
    // slides from its old place to the new one (FLIP)
    const mid = m.clientY - grab + li.offsetHeight / 2;
    const prev = li.previousElementSibling as HTMLElement | null;
    const next = li.nextElementSibling as HTMLElement | null;
    const top = prev && !prev.previousElementSibling && prev.classList.contains("grouphead"); // the first group's header stays on top
    const passed = prev && !top && mid < prev.getBoundingClientRect().top + prev.offsetHeight / 2 ? prev : next && mid > next.getBoundingClientRect().top + next.offsetHeight / 2 ? next : null;
    if (passed) {
      const before = passed.getBoundingClientRect().top;
      if (passed === prev) prev.before(li);
      else passed.after(li);
      const shift = before - passed.getBoundingClientRect().top;
      passed.animate([{ transform: `translateY(${shift}px)` }, { transform: "translateY(0)" }], { duration: 180, easing: "ease-out" });
    }
    follow(m.clientY);
  };
  const up = async () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    if (!moving) return;
    document.body.classList.remove("noselect");
    // settle into the slot, then drop the lift
    li.classList.add("settling");
    li.style.translate = "";
    await new Promise((r) => setTimeout(r, 180));
    li.classList.remove("dragging", "settling");
    const shown = [...$("list").querySelectorAll<HTMLElement>(".project")].map((x) => x.dataset.path!);
    // projects hidden by a filter keep their order, after the shown ones
    const order = [...shown, ...listed.map((p) => p.path).filter((p) => !shown.includes(p))];
    // the group the card now sits in is the one of the header above it (cards and headers are siblings in the list)
    let head = li.previousElementSibling;
    while (head && !head.classList.contains("grouphead")) head = head.previousElementSibling;
    const was = listed.find((p) => p.path === li.dataset.path);
    const into = (head as HTMLElement | null)?.dataset.group ?? "";
    const regrouped = !!head && !!was && (was.group ?? "") !== into;
    if (regrouped) await invoke("set_group", { path: was.path, group: into || null }).catch(oops);
    // moving into another group keeps the sort; only a move inside a group (or a manual order) is an order of its own
    if (!regrouped) {
      sortSel.value = "manual";
      try {
        localStorage.setItem("sort", "manual");
      } catch {
        // not remembered
      }
    }
    if (sortSel.value === "manual") await invoke("reorder_projects", { paths: order }).catch(oops);
    await refresh().catch(oops);
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
});

function setFilter(tag: string | null) {
  tagFilter = tag;
  refresh().catch(oops);
}

let ov: Record<string, Overview> = {}; // each project's overview as last read, by path

// ---- groups: the user's own sections of the list; a project is in one at most ----
let groups: string[] = []; // as last read, in their order
let collapsed = parseCollapsed(localStorage.getItem("collapsed-groups")); // "" is the ungrouped section
const saveCollapsed = () => {
  try {
    localStorage.setItem("collapsed-groups", JSON.stringify([...collapsed]));
  } catch {
    // not remembered
  }
};

type MenuItem = { label: string; run?: () => void; checked?: boolean; disabled?: boolean } | "-";
/** A small menu at a point of the window; it closes on a pick, a click elsewhere or Escape. */
function popup(x: number, y: number, items: MenuItem[]) {
  document.querySelector(".menu")?.remove();
  const m = el("div", "menu");
  m.setAttribute("role", "menu");
  const close = () => {
    m.remove();
    window.removeEventListener("pointerdown", away, true);
    window.removeEventListener("keydown", key, true);
  };
  const away = (e: Event) => m.contains(e.target as Node) || close();
  const key = (e: KeyboardEvent) => e.key === "Escape" && close();
  for (const it of items) {
    if (it === "-") {
      m.append(el("hr"));
      continue;
    }
    const b = el("button", "quiet");
    b.append(el("span", "tick", it.checked ? "✓" : ""), it.label);
    b.setAttribute("role", "menuitem");
    b.disabled = !!it.disabled;
    b.onclick = () => {
      close();
      it.run?.();
    };
    m.append(b);
  }
  document.body.append(m);
  m.style.left = `${Math.max(4, Math.min(x, innerWidth - m.offsetWidth - 4))}px`;
  m.style.top = `${Math.max(4, Math.min(y, innerHeight - m.offsetHeight - 4))}px`;
  window.addEventListener("pointerdown", away, true);
  window.addEventListener("keydown", key, true);
  m.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
}

/** A row at the top of the list asking for a group's name; Enter makes it, Escape or leaving it empty does not. */
function askGroupName(then: (name: string) => Promise<unknown>) {
  const li = el("li", "grouphead");
  const input = Object.assign(el("input", "renamebox"), { placeholder: "Group name", spellcheck: false });
  input.setAttribute("aria-label", "New group's name");
  let finished = false;
  const done = async (ok: boolean) => {
    if (finished) return; // Enter, then the blur it causes
    finished = true;
    li.remove();
    if (!ok || !input.value.trim()) return;
    await then(input.value).catch(oops);
    await refresh().catch(oops);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  };
  input.onblur = () => done(true);
  li.append(input);
  $("list").prepend(li);
  input.focus();
}

/** The groups to move a project to, and a new one. */
function moveMenu(p: Project, x: number, y: number) {
  const put = (group: string | null) => invoke("set_group", { path: p.path, group }).then(refresh).catch(oops);
  const known = !!p.group && groups.includes(p.group);
  popup(x, y, [
    { label: "No group", checked: !known, run: () => put(null) },
    ...groups.map((g): MenuItem => ({ label: g, checked: p.group === g, run: () => put(g) })),
    "-",
    { label: "New group…", run: () => askGroupName((name) => invoke<string>("create_group", { name }).then((g) => invoke("set_group", { path: p.path, group: g }))) },
  ]);
}

/** A section's header: the name with its count and an arrow that folds it, and for a named group a ⋯ menu. The
 * ungrouped section (`name` null) can fold but not be renamed or deleted. */
function groupHead(name: string | null, count: number, closed: boolean) {
  const key = name ?? "";
  const li = el("li", "grouphead");
  li.dataset.group = key;
  const toggle = el("button", "gtoggle");
  toggle.setAttribute("aria-expanded", String(!closed));
  toggle.title = closed ? "Show the projects" : "Hide the projects";
  toggle.append(el("span", "caret", closed ? "▸" : "▾"), el("b", "", name ?? "No group"), el("span", "muted", String(count)));
  toggle.onclick = () => {
    if (closed) collapsed.delete(key);
    else collapsed.add(key);
    saveCollapsed();
    refresh().catch(oops);
  };
  li.append(toggle, el("span", "sp"));
  if (name !== null) {
    const more = Object.assign(el("button", "quiet gmore", "⋯"), { title: `Rename or delete ${name}` });
    more.setAttribute("aria-label", `Group ${name}: rename, move or delete`);
    more.onclick = () => {
      const r = more.getBoundingClientRect();
      const i = groups.indexOf(name);
      const swap = (d: number) => {
        const to = [...groups];
        [to[i], to[i + d]] = [to[i + d], to[i]];
        invoke("reorder_groups", { names: to }).then(refresh).catch(oops);
      };
      popup(r.left, r.bottom, [
        { label: "Rename", run: () => renameGroup(li, name) },
        { label: "Move up", disabled: i <= 0, run: () => swap(-1) },
        { label: "Move down", disabled: i >= groups.length - 1, run: () => swap(1) },
        "-",
        { label: "Delete group…", run: () => deleteGroup(name, count) },
      ]);
    };
    li.append(more);
  }
  return li;
}

function renameGroup(li: HTMLElement, name: string) {
  const input = Object.assign(el("input", "renamebox"), { value: name });
  input.setAttribute("aria-label", "Group name");
  let finished = false;
  const done = async (ok: boolean) => {
    if (finished) return;
    finished = true;
    const to = input.value.trim();
    if (ok && to && to !== name) {
      try {
        const now = await invoke<string>("rename_group", { from: name, to });
        if (collapsed.delete(name)) collapsed.add(now);
        saveCollapsed();
      } catch (e) {
        oops(e);
      }
    }
    await refresh().catch(oops);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  };
  input.onblur = () => done(true);
  li.querySelector(".gtoggle")!.replaceWith(input);
  input.select();
}

async function deleteGroup(name: string, count: number) {
  try {
    const sure = await confirm(count ? `Its ${count === 1 ? "project moves" : `${count} projects move`} out of the group. No project is deleted.` : "No project is in it.", {
      title: `Delete the group ${name}?`,
      okLabel: "Delete group",
      kind: "warning",
    });
    if (!sure) return;
    await invoke("delete_group", { name });
    collapsed.delete(name);
    saveCollapsed();
    await refresh();
  } catch (e) {
    oops(e);
  }
}

$("newgroup").onclick = () => askGroupName((name) => invoke("create_group", { name }));
// a right click on a card is the same menu as its Group button
$("list").addEventListener("contextmenu", (e) => {
  const t = e.target as HTMLElement;
  const p = listed.find((x) => x.path === t.closest<HTMLElement>(".project")?.dataset.path);
  if (!p || t.closest("input") || getSelection()?.toString()) return; // selected text keeps the system menu (Copy)
  e.preventDefault();
  moveMenu(p, e.clientX, e.clientY);
});

async function refresh() {
  const [projects, read, named] = await Promise.all([invoke<Project[]>("list_projects"), invoke<Record<string, Overview>>("overview"), invoke<string[]>("list_groups")]);
  ov = read;
  groups = named;
  const authors = Object.fromEntries(Object.entries(ov).map(([k, o]) => [k, o.authors]));
  // "manual" keeps the config's order, which drag-and-drop writes
  const mode = sortSel.value;
  if (mode === "recent") projects.sort((a, b) => (ov[b.path]?.last ?? 0) - (ov[a.path]?.last ?? 0));
  if (mode === "name") projects.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }));
  listed = projects;
  const has = (p: Project, t: string) => [...(authors[p.path] ?? []), ...p.tags].some((x) => fold(x) === fold(t));
  const shown = projects.filter((p) => !tagFilter || has(p, tagFilter));
  $("filter").hidden = !tagFilter;
  $("ftag").textContent = tagFilter ?? "";
  $("empty").hidden = shown.length > 0;
  $("empty").textContent = tagFilter ? "No project has this tag." : "No projects yet. Paste an Overleaf project link or a git URL above to clone your first one.";
  // a chip filters the list; pressing the active one clears the filter
  const filterChip = (t: string, cls: string) => {
    const on = tagFilter !== null && fold(tagFilter) === fold(t);
    const c = chip(t, cls, () => setFilter(on ? null : t));
    c.setAttribute("aria-pressed", String(on));
    return c;
  };
  const card = (p: Project) => {
      const li = document.createElement("li");
      li.className = "card project";
      li.dataset.path = p.path;
      // two lines: what it is and what is new in it; then who wrote it, its tags and where it is on disk.
      // The name opens it. Adding a tag, Fetch and Forget are rare: they wait for the pointer or the keyboard (styles.css)
      li.innerHTML = `<div class="line"><span class="title"><button class="name"></button><button class="quiet rename" title="Rename (only here, not on the server)" aria-label="Rename project">✎</button></span><span class="meta"></span><span class="sp"></span><span class="when"></span></div><div class="line"><div class="tags"></div><span class="sp"></span><span class="actions"><button class="quiet spin fetch" title="Check this project's server for new commits">Fetch</button><button class="quiet" title="Remove from this list. The files stay on disk.">Forget</button></span><span class="path"></span></div>`;
      const name = Object.assign(li.querySelector<HTMLButtonElement>(".name")!, { textContent: p.name, title: `Open ${p.name}` });
      name.onclick = () => openProject(p).catch(oops);
      Object.assign(li.querySelector<HTMLElement>(".path")!, { textContent: tilde(p.path), title: p.path });
      paintMeta(li, p);
      li.querySelector<HTMLButtonElement>(".rename")!.onclick = () => rename(li, p);
      const [fetchBtn, forget] = li.querySelectorAll<HTMLButtonElement>(".actions button");
      fetchBtn.onclick = () => checkOne(p).then(() => (typingInList() ? undefined : refresh())).catch(oops);
      forget.onclick = async () => {
        try {
          const sure = await confirm("The files stay on disk. Only its entry here and its tags are removed.", {
            title: `Forget ${p.name}?`,
            okLabel: "Forget",
            kind: "warning",
          });
          if (!sure) return;
          await invoke("remove_project", { path: p.path });
          await refresh();
        } catch (e) {
          oops(e);
        }
      };
      const setTags = (tags: string[]) => invoke("set_tags", { path: p.path, tags }).then(refresh).catch(oops);
      const tags = li.querySelector<HTMLElement>(".tags")!;
      for (const a of authors[p.path] ?? []) tags.append(Object.assign(filterChip(a, "auto"), { title: "Author, from the git history" }));
      for (const t of p.tags) {
        const x = chip("×", "x", () => setTags(p.tags.filter((y) => y !== t)));
        x.setAttribute("aria-label", `Remove tag ${t}`);
        const pill = document.createElement("span");
        pill.className = "pill";
        pill.append(filterChip(t, ""), x);
        tags.append(pill);
      }
      const input = Object.assign(document.createElement("input"), { placeholder: "+ tag", className: "addtag", spellcheck: false });
      input.setAttribute("aria-label", `Add tag to ${p.name}`);
      input.onkeydown = (e) => {
        if (e.key === "Enter" && input.value.trim()) setTags([...p.tags, input.value.trim()]);
      };
      li.querySelector(".actions")!.prepend(input); // with the other rare actions, so the tags never move under the pointer
      const move = Object.assign(el("button", "quiet", "Group ▾"), { title: "Move to a group" });
      move.onclick = () => {
        const r = move.getBoundingClientRect();
        moveMenu(p, r.left, r.bottom);
      };
      input.after(move);
      return li;
  };
  // headers and cards are siblings: dragging a card past a header moves it into that group
  $("list").replaceChildren(
    ...sections(shown, groups, !!tagFilter).flatMap((s) => {
      const closed = groups.length > 0 && collapsed.has(s.name ?? ""); // with no groups there is no header to unfold it
      return [...(groups.length ? [groupHead(s.name, s.items.length, closed)] : []), ...(closed ? [] : s.items.map(card))];
    }),
  );
  paintNews();
  // a fixed order: sorting or dragging the list must not count as a change and re-lay the graph
  if (!$("graph").hidden) drawGraph([...projects].sort((a, b) => a.path.localeCompare(b.path)), authors);
}

// ---- new commits: every project is fetched in the background, four at a time ----
/** How each project's check is going, by path: waiting or running (`busy`), or why the last one failed. */
const checks = new Map<string, { busy: boolean; error: string | null }>();
let checkedAt = 0; // when the last round over every project ended
const HALF_HOUR = 30 * 60_000; // a round older than this is made again when the user comes back to the list
/** A full redraw of the list would take the tag being typed, or the card being dragged, out of the user's hands. */
const typingInList = () => !!document.querySelector("#list input:focus, #list .dragging");
/** A failed fetch in a few words: the token problem, or the last line git said. */
const why = (e: string) =>
  e.startsWith("AUTH_REQUIRED:")
    ? e.endsWith(":rejected") ? "the server rejected the saved token" : "the server wants a token"
    : (e.split("\n").filter(Boolean).pop() ?? e).replace(/^(fatal|error): /, "").replace(/^unable to access '[^']*': /, "");

/** Beside a card's name: the commits the user hasn't seen with who made them, and why its last check failed, if it
 * did. At the line's end: when the project was last edited. */
function paintMeta(li: HTMLElement, p: Project) {
  const o = ov[p.path];
  const c = checks.get(p.path);
  const meta = li.querySelector<HTMLElement>(".meta")!;
  meta.replaceChildren();
  li.querySelector(".when")!.textContent = o?.last ? `updated ${ago(o.last)}` : "";
  if (o?.new.length) {
    const b = chip(`${o.new.length} new · ${o.who.join(", ")}`, "new", () => whatsNew(p, o).catch(oops));
    b.title = `Compare what you last saw with the newest version:\n${o.new.slice(0, 8).map((n) => `${n.author} · ${n.summary}`).join("\n")}${o.new.length > 8 ? "\n…" : ""}`;
    const x = chip("×", "x", () => invoke("set_seen", { path: p.path, sha: o.tip }).then(refresh).catch(oops));
    x.title = "Mark as seen";
    x.setAttribute("aria-label", `Mark the new commits in ${p.name} as seen`);
    const pill = el("span", "pill");
    pill.append(b, x);
    meta.append(pill);
  }
  if (c?.error) meta.append(Object.assign(el("span", "warn", `not checked: ${why(c.error)}`), { title: why(c.error) }));
  li.querySelector<HTMLButtonElement>(".fetch")!.disabled = !!c?.busy;
}

/** The line over the list: how the check is going, which projects have commits the user hasn't seen and who made
 * them, and how many could not be checked. */
function paintNews() {
  const waiting = listed.filter((p) => checks.get(p.path)?.busy).length;
  const changed = listed.filter((p) => ov[p.path]?.new.length);
  const failed = listed.filter((p) => checks.get(p.path)?.error);
  const out: (string | HTMLElement)[] = [];
  // an element of its own: two bare strings side by side would run together ("…commits…New since…")
  if (waiting) out.push(el("span", "", `Checking ${waiting} project${waiting > 1 ? "s" : ""} for new commits…`));
  if (changed.length) out.push("New since you last looked:");
  for (const p of changed) {
    const o = ov[p.path];
    const b = chip(`${p.name.length > 32 ? `${p.name.slice(0, 30).trimEnd()}…` : p.name} · ${o.who.join(", ")}`, "new", () => whatsNew(p, o).catch(oops));
    b.title = `${p.name}: compare what you last saw with the newest version`;
    out.push(b);
  }
  if (!waiting && !changed.length && checkedAt && listed.length) out.push(`No new commits · checked ${new Date(checkedAt).toLocaleTimeString(undefined, { timeStyle: "short" })}`);
  if (!waiting && failed.length) {
    const reason = (p: Project) => why(checks.get(p.path)!.error!);
    out.push(Object.assign(el("span", "warn", `${failed.length} not checked: ${reason(failed[0])}`), { title: failed.map((p) => `${p.name}: ${reason(p)}`).join("\n") }));
  }
  $("news").replaceChildren(...out);
}

/** Shows every card's check state and the line over the list again; the cards themselves stay. */
function paintChecks() {
  for (const li of $("list").querySelectorAll<HTMLElement>(".project")) {
    const p = listed.find((x) => x.path === li.dataset.path);
    if (p) paintMeta(li, p);
  }
  paintNews();
}

/** Fetches one project and shows what is new in it. */
async function checkOne(p: Project) {
  checks.set(p.path, { busy: true, error: null });
  paintChecks();
  let error: string | null;
  try {
    const c = await invoke<Check>("check_project", { path: p.path });
    ov[p.path] = c.overview;
    error = c.error;
  } catch (e) {
    error = String(e);
  }
  checks.set(p.path, { busy: false, error });
  paintChecks();
  if (error?.startsWith("AUTH_REQUIRED:")) askToken(error, () => (round ?? Promise.resolve()).then(checkAll)); // a round still running ends first
}

let round: Promise<void> | null = null;
/** Checks every project for new commits, four at a time, in the order of the list. Each card shows its own result
 * as it comes; the list is put in order again at the end. One round at a time. */
function checkAll(): Promise<void> {
  return (round ??= (async () => {
    const btn = $<HTMLButtonElement>("fetchall");
    btn.disabled = true;
    try {
      const queue = listed.filter((p) => !checks.get(p.path)?.busy);
      for (const p of queue) checks.set(p.path, { busy: true, error: null });
      paintChecks();
      await Promise.all(
        Array.from({ length: 4 }, async () => {
          for (let p; (p = queue.shift()); ) await checkOne(p);
        }),
      );
      checkedAt = Date.now();
      if (!typingInList()) await refresh(); // the order, the authors and the graph follow the news
      await readOverleafHistory(false);
    } catch (e) {
      oops(e);
    } finally {
      round = null;
      btn.disabled = false;
      paintNews();
    }
  })());
}
$("fetchall").onclick = () => checkAll();

/** Back on the list: what was pulled, committed or looked at in a project shows there, and a round of checks
 * older than half an hour is made again. */
async function home() {
  await refresh();
  if (Date.now() - checkedAt > HALF_HOUR) await checkAll();
}

function ago(t: number) {
  const d = (Date.now() / 1000 - t) / 86400;
  if (d < 1 / 24) return "just now";
  if (d < 1) return `${Math.round(d * 24)} h ago`;
  if (d < 2) return "yesterday";
  if (d < 45) return `${Math.round(d)} days ago`;
  return new Date(t * 1000).toLocaleDateString(undefined, { dateStyle: "medium" });
}

function rename(li: HTMLElement, p: Project) {
  const name = li.querySelector<HTMLElement>(".name")!;
  const input = Object.assign(document.createElement("input"), { value: p.name, className: "renamebox" });
  input.setAttribute("aria-label", "Project name");
  let finished = false;
  const done = async (ok: boolean) => {
    if (finished) return; // Enter, then the blur it causes
    finished = true;
    if (ok && input.value.trim() && input.value.trim() !== p.name) await invoke("set_name", { path: p.path, name: input.value }).catch(oops);
    await refresh().catch(oops);
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") done(true);
    if (e.key === "Escape") done(false);
  };
  input.onblur = () => done(true);
  name.replaceWith(input);
  input.select();
}

type OlVersion = { v: number; time: number; authors: string[] };
let olVersions = new Map<string, OlVersion>();

/** A Compare choice as a commit: Overleaf versions ("ol:<v>") are downloaded and committed
 * locally on first use (cached), git commits pass through. */
async function toCommit(value: string) {
  const v = olVersions.get(value);
  if (!v) return value;
  status(`Downloading Overleaf version ${v.v}…`);
  return invoke<string>("overleaf_version_commit", { path: project!.path, url: project!.url, v: v.v, time: v.time, authors: v.authors });
}

/** Opens the project in Compare: what the user last saw → the newest pushed version. */
async function whatsNew(p: Project, o: Overview) {
  if (!o.tip || !p.seen) return;
  await openProject(p);
  if (project !== p) return; // it did not open (no .tex file)
  if (!(await enterCompare(p.seen, o.tip))) return; // which compares them at once
  await invoke("set_seen", { path: p.path, sha: o.tip });
}

/**
 * Who wrote what with whom. Projects (squares) and their co-authors (circles) are both nodes, so a
 * person shared by several projects pulls them together, and a frequent co-author costs one node
 * rather than a line between every pair of their projects. Whoever is in more projects than anyone
 * else is taken as the user: being everywhere says nothing, so they are left out, and so are the
 * projects that then have nobody to be linked by.
 */
// where the user left the graph: node positions and the view, kept across changes and restarts
type GraphPlace = { pos: Record<string, cytoscape.Position>; zoom?: number; pan?: cytoscape.Position };
function loadPlace(): GraphPlace {
  try {
    return JSON.parse(localStorage.getItem("graph-place") ?? "null") ?? { pos: {} };
  } catch {
    return { pos: {} };
  }
}
function savePlace(cy: cytoscape.Core) {
  const pos: Record<string, cytoscape.Position> = {};
  cy.nodes().forEach((n) => void (pos[n.id()] = { ...n.position() }));
  try {
    localStorage.setItem("graph-place", JSON.stringify({ pos: { ...loadPlace().pos, ...pos }, zoom: cy.zoom(), pan: cy.pan() }));
  } catch {
    // not remembered: the next change lays the graph out again
  }
}
$("greset").onclick = () => {
  try {
    localStorage.removeItem("graph-place");
  } catch {
    // nothing kept anyway
  }
  graph?.scratch("key", null); // force a fresh layout
  refresh().catch(oops);
};

function drawGraph(projects: Project[], authors: Record<string, string[]>) {
  // one entry per person, by folded name: the spelling first seen, and the projects they are in
  const people = new Map<string, { name: string; in: Project[] }>();
  for (const p of projects)
    for (const a of authors[p.path] ?? []) {
      const who = people.get(fold(a)) ?? { name: a, in: [] };
      people.set(fold(a), who);
      if (!who.in.includes(p)) who.in.push(p);
    }
  // shortcut: "me" is a guess from the counts, and a tie leaves nobody out; match git's user.email
  // in `overview_of` instead if the guess ever picks a co-author
  const [top, next] = [...people.values()].sort((a, b) => b.in.length - a.in.length);
  const me = top && top.in.length > (next?.in.length ?? 0) ? top : null;

  const team = new Map<string, string[]>(); // project path → its co-authors
  const nodes: cytoscape.ElementDefinition[] = [];
  const edges: cytoscape.ElementDefinition[] = [];
  for (const [id, who] of people) {
    if (who === me) continue;
    const n = who.in.length;
    const hint = `${who.name} · ${n} project${n > 1 ? "s" : ""}: ${who.in.map((p) => p.name).join(" · ")}`;
    nodes.push({ classes: "person", data: { id: `@${id}`, label: who.name, n, hint } });
    for (const p of who.in) {
      edges.push({ data: { source: `@${id}`, target: p.path, n } });
      team.set(p.path, [...(team.get(p.path) ?? []), who.name]);
    }
  }
  for (const p of projects) {
    const names = team.get(p.path);
    const label = p.name.length > 44 ? `${p.name.slice(0, 42).trimEnd()}…` : p.name;
    if (names) nodes.push({ classes: "project", data: { id: p.path, label, n: names.length, hint: `${p.name} · ${names.join(", ")}` } });
  }
  const solo = projects.length - team.size;
  const out = [me && `you (${me.name})`, solo && `${solo} project${solo > 1 ? "s" : ""} with no co-authors`].filter(Boolean).join(" and ");
  const about = nodes.length
    ? `Squares are projects, circles are their co-authors: a shared person pulls projects together. ${out && `Left out: ${out}. `}Click a project to open it, a person to filter the list.`
    : "Nothing to link yet: none of your projects has a co-author.";

  /** Lights a node and what it is linked to, dims the rest and says who or what it is. */
  const light = (n: cytoscape.CollectionReturnValue) => {
    graph!.elements().removeClass("dim lit on");
    $("ghint").textContent = n.empty() ? about : n.data("hint");
    if (n.empty()) return;
    const near = n.closedNeighborhood();
    const lit = n.hasClass("project") ? near.closedNeighborhood() : near; // a project also lights the projects its people lead to
    graph!.elements().not(lit).addClass("dim");
    lit.addClass("lit");
    n.addClass("on");
  };
  // at rest, the person the list is filtered by stays lit
  const rest = () => light(graph!.getElementById(`@${fold(tagFilter ?? "")}`));

  // the same people and projects in the same theme: keep the picture (and its zoom) the user is looking at
  const key = JSON.stringify([nodes, edges, about, dark.matches]);
  if (graph?.scratch("key") !== key) {
    // the graph is a canvas, so it gets the current theme's colours from the CSS tokens
    const css = getComputedStyle(document.documentElement);
    const token = (name: string) => css.getPropertyValue(name).trim();
    graph?.destroy();
    // nodes the user has already seen keep their places; only a first draw (or Reset) lays it all out
    const place = loadPlace();
    const kept = nodes.filter((n) => place.pos[n.data.id!]);
    const fresh = kept.length === 0;
    const cy = (graph = cytoscape({
      container: $("graph"),
      // an unseen hub, tied to every project by a weak spring, stands where the user would be: unrelated
      // groups gather round it as one picture instead of being stacked in rows
      elements: [...nodes, ...edges, { data: { id: "hub" } }, ...[...team.keys()].map((target) => ({ data: { source: "hub", target } }))],
      // cose pulls an edge shorter the shorter it already is, so the repulsion has to win at every length
      // below the ideal one, or linked nodes end up on top of each other: √(2·repulsion·elasticity) ≥ ideal²/4.
      // It grows with a node's links, which keeps apart the people who share many projects.
      layout: fresh
        ? { name: "cose", animate: false, fit: false, randomize: true, idealEdgeLength: 50, edgeElasticity: (e) => (e.data("n") ? 100 : 1500), nodeRepulsion: (n) => 4000 * (n.data("n") ?? 0) ** 1.5 }
        : { name: "preset", fit: false, // the typings say an id, cytoscape passes the node (layout/preset.mjs)
            positions: ((n: cytoscape.NodeSingular) => place.pos[n.id()] ?? { x: 0, y: 0 }) as unknown as cytoscape.NodePositionFunction },
      minZoom: 0.3,
      maxZoom: 1, // a few projects keep their natural size instead of being blown up to fill the box
      style: [
        { selector: "node", style: { label: "data(label)", "font-family": token("--font"), "font-size": 12, color: token("--fg"), "text-valign": "bottom", "text-margin-y": 4, "text-wrap": "wrap", "text-max-width": "130px", "text-outline-color": token("--surface"), "text-outline-width": 2 } },
        { selector: ".project", style: { shape: "round-rectangle", width: 16, height: 16, "background-color": token("--accent"), "z-index": 1 } },
        // the more projects a person is in, the bigger their dot and their name
        { selector: ".person", style: { width: "mapData(n, 1, 8, 9, 26)", height: "mapData(n, 1, 8, 9, 26)", "background-color": token("--muted"), color: token("--muted"), "font-size": "mapData(n, 1, 8, 11, 20)" } },
        { selector: ".person[n > 1]", style: { "background-color": token("--fg"), color: token("--fg"), "font-weight": 600, "z-index": (n: cytoscape.NodeSingular) => n.data("n") } },
        { selector: "edge", style: { width: "mapData(n, 1, 8, 1, 3)", "line-color": token("--muted"), "line-opacity": 0.45 } },
        { selector: ".up", style: { "text-valign": "top", "text-margin-y": -4 } },
        { selector: ".crowded", style: { "text-opacity": 0 } },
        { selector: ".lit", style: { "text-opacity": 1 } },
        { selector: ".dim", style: { opacity: 0.12 } },
        { selector: "edge.lit", style: { "line-color": token("--accent-fg"), "line-opacity": 0.9 } },
        { selector: ".on", style: { "underlay-color": token("--accent-fg"), "underlay-opacity": 0.3, "underlay-padding": 5, "underlay-shape": "ellipse", "z-index": 999 } },
      ],
    }));
    cy.scratch("key", key);
    cy.getElementById("hub").remove();
    if (fresh) {
      // labels are wide and flat, and so is the box: a tall layout is laid on its side, then pressed down to the box's shape
      const bb = cy.elements().boundingBox();
      const tall = bb.h > bb.w;
      const k = Math.max(0.65, Math.min(1, ((tall ? bb.h / bb.w : bb.w / bb.h) * cy.height()) / cy.width() || 1));
      cy.nodes().positions((n) => {
        const { x, y } = n.position();
        return tall ? { x: y, y: x * k } : { x, y: y * k };
      });
    } else {
      // a new node goes next to the nodes it links to (a little off, so it doesn't sit on them),
      // a node with no placed neighbour to the right of everything; even if it lands badly
      const old = cy.nodes().filter((n) => !!place.pos[n.id()]);
      const right = old.boundingBox().x2 + 60;
      let free = 0;
      cy.nodes()
        .filter((n) => !place.pos[n.id()])
        .forEach((n, i) => {
          const near = n.neighborhood("node").filter((m) => !!place.pos[m.id()]);
          if (near.empty()) return void n.position({ x: right, y: old.boundingBox().y1 + 40 * free++ });
          const c = (near.toArray() as cytoscape.NodeSingular[]).reduce((s, m) => ({ x: s.x + m.position("x") / near.length, y: s.y + m.position("y") / near.length }), { x: 0, y: 0 });
          const a = (i * 2.4) % (2 * Math.PI); // spread several newcomers round the same spot
          n.position({ x: c.x + 45 * Math.cos(a), y: c.y + 45 * Math.sin(a) });
        });
    }
    // a label must not cover a node, or the label of a node that matters more (a higher z-index): it goes over
    // its node if there is no room under it, and failing that stays hidden until the node is lit. Only the
    // name of somebody who joins projects may lie on a project, or the busiest people would have no name.
    const labels: cytoscape.BoundingBox12[] = [];
    for (const n of cy.nodes().toArray().sort((a, b) => b.numericStyle("z-index") - a.numericStyle("z-index"))) {
      const taken = [...cy.nodes(n.is(".person[n > 1]") ? ".person" : "node").map((o) => o.boundingBox({ includeLabels: false })), ...labels];
      const label = () => n.boundingBox({ includeNodes: false, includeOverlays: false, includeUnderlays: false });
      // 5px of overlap is halo and line spacing, not ink
      const free = (l = label()) => !taken.some((o) => l.x1 + 5 < o.x2 && o.x1 + 5 < l.x2 && l.y1 + 5 < o.y2 && o.y1 + 5 < l.y2);
      if (!free()) n.addClass("up");
      if (free()) labels.push(label());
      else n.removeClass("up").addClass("crowded");
    }
    if (!fresh && place.zoom && place.pan) cy.viewport({ zoom: place.zoom, pan: place.pan });
    else cy.fit(undefined, 30);
    savePlace(cy);
    // remember what the user arranges: a dragged node, a zoom or a pan
    let saving = 0;
    const later = () => (clearTimeout(saving), (saving = window.setTimeout(() => savePlace(cy), 300)));
    cy.on("dragfree", "node", later);
    cy.on("viewport", later);
    cy.on("mouseover", "node", (e) => light(e.target));
    cy.on("mouseout", rest);
    cy.on("tap", "node", (e) => {
      const p = (cy.scratch("projects") as Project[]).find((x) => x.path === e.target.id());
      const name: string = e.target.data("label");
      if (p) {
        rest(); // the pointer is gone by the time the user comes back
        openProject(p).catch(oops);
      } else setFilter(tagFilter !== null && fold(tagFilter) === fold(name) ? null : name); // like the person's chip in the list
    });
  }
  graph!.scratch("projects", projects);
  rest();
}

$("fclear").onclick = () => setFilter(null);
// a plain scroll over the graph has to scroll the page, not zoom it; ctrl + scroll still zooms
$("graph").addEventListener("wheel", (e) => e.ctrlKey || e.stopImmediatePropagation(), true);
$("graphbtn").onclick = () => {
  $("graph").hidden = !$("graph").hidden;
  $("graphbtn").setAttribute("aria-pressed", String(!$("graph").hidden));
  $("greset").hidden = $("graph").hidden;
  if ($("graph").hidden) {
    graph?.destroy();
    graph = null;
  } else refresh().catch(oops);
};

async function pickFolder() {
  const dir = await open({ directory: true, defaultPath: parent ?? undefined });
  if (typeof dir === "string") {
    parent = dir;
    localStorage.setItem("parent", dir);
    showParent();
  }
}

async function clone() {
  if (!parent) await pickFolder();
  if (!parent) return say("Choose a folder to clone into", true);
  const btn = $<HTMLButtonElement>("clonebtn");
  btn.disabled = true;
  $("token").hidden = true;
  say("Cloning…");
  try {
    const p = await invoke<Project>("add_project", { url: $<HTMLInputElement>("url").value, parent });
    say(`Cloned ${p.name}`);
    $<HTMLInputElement>("url").value = "";
    refresh().catch(oops);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      askToken(err, () => clone().catch(oops));
      $("tok").focus();
    } else say(`Could not clone: ${err}`, true);
  } finally {
    btn.disabled = false;
  }
}

let afterToken: () => unknown = () => {}; // what the token form tries again once the token is saved
/** Shows the token form for the host that refused us; `err` is an `AUTH_REQUIRED:<host>:<why>` error. */
function askToken(err: string, retry: () => unknown) {
  const [host, reason] = err.slice("AUTH_REQUIRED:".length).split(":");
  afterToken = retry;
  $("host").textContent = host;
  $("token").hidden = false;
  say(reason === "rejected" ? "Server rejected the saved token — paste a new one" : "Repository needs a token (saved locally)", true);
}

$("pick").onclick = () => pickFolder().catch(oops);
$("add").onsubmit = (e) => (e.preventDefault(), clone().catch(oops));
$("tokcancel").onclick = () => {
  $("token").hidden = true;
  say("");
};
$("token").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("host").textContent, token: $<HTMLInputElement>("tok").value });
  } catch (err) {
    return oops(err);
  }
  $<HTMLInputElement>("tok").value = "";
  $("token").hidden = true;
  say("");
  afterToken();
};
// ---- editor + compile ----
let project: Project | null = null;
/** Whether `p` is the project open now. By path: leaving a project and opening it again makes another object of it. */
const isOpen = (p: Project) => p.path === project?.path;
let file = "";
let dirty = false;
let base = ""; // the open file as it is on disk: the text last read from it or written to it
let texFiles: string[] = []; // the project's .tex, .bib, .sty and .cls files
let myName = ""; // the user's name in git, which signs their comments
let errors: TexError[] = [];
let pdfRun = 0; // ignore a preview render that a newer compile replaced
const view = new EditorView({ parent: $("editor") });
const lockSlot = new Compartment(); // read-only while a sync merges: typing then would be saved over their merged text
let locked = false; // whether it is on, for a file opened meanwhile
const darkSlot = new Compartment(); // which of CodeMirror's built-in light/dark styles is on
const engineSel = $<HTMLSelectElement>("engine");
const mainSel = $<HTMLSelectElement>("mainsel");
const mainKey = () => `main:${project!.path}`;
const engineKey = () => `engine:${project!.path}`;
const plural = (n: number) => `${n} error${n === 1 ? "" : "s"}`;
const NO_PDF = $("pdf").dataset.empty!; // what the empty PDF pane says before the first build

let errorSeen = ""; // the last error shown, so that Auto-sync can tell a failed sync from a good one
function status(text: string, error = false) {
  if (error) errorSeen = text;
  const el = $("status");
  el.textContent = el.title = text; // the title shows a message too long for the bar
  el.className = error ? "error" : "";
}
const fail = (e: unknown) => status(String(e), true);

function setMain(rel: string) {
  localStorage.setItem(mainKey(), rel);
  if (![...mainSel.options].some((o) => o.value === rel)) mainSel.add(new Option(rel)); // a root that is no .tex file
  mainSel.value = rel;
  // as wide as its choice, not as its longest option: in the status bar it should read like text
  const [ctx, cs] = [document.createElement("canvas").getContext("2d")!, getComputedStyle(mainSel)];
  ctx.font = `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
  mainSel.style.width = `${Math.ceil(ctx.measureText(rel).width) + 26}px`;
  markActive();
}

type Dir = { dirs: Map<string, Dir>; files: string[] };

/** Folder tree on the left: folders collapse, the open file is highlighted, ★ marks main. */
function buildTree(files: string[]) {
  const root: Dir = { dirs: new Map(), files: [] };
  for (const f of files) {
    let d = root;
    for (const part of f.split("/").slice(0, -1)) {
      if (!d.dirs.has(part)) d.dirs.set(part, { dirs: new Map(), files: [] });
      d = d.dirs.get(part)!;
    }
    d.files.push(f);
  }
  const render = (d: Dir): HTMLElement[] => [
    ...[...d.dirs].sort(([a], [b]) => a.localeCompare(b)).map(([name, sub]) => {
      const det = document.createElement("details");
      det.append(Object.assign(document.createElement("summary"), { textContent: name }), ...render(sub));
      return det;
    }),
    ...d.files.map((f) => {
      const b = Object.assign(document.createElement("button"), { className: "tfile", textContent: f.split("/").pop()!, title: f });
      b.dataset.file = f;
      b.onclick = () => openFile(f).catch(fail);
      return b;
    }),
  ];
  $("tree").replaceChildren(...render(root));
  // the menu in the status bar offers the same files as roots; after a sync changed the list, it keeps its choice
  const main = localStorage.getItem(mainKey());
  mainSel.replaceChildren(...files.filter((f) => f.endsWith(".tex") || f === main).map((f) => new Option(f)));
  if (main) mainSel.value = main;
}

function markActive() {
  const main = project ? localStorage.getItem(mainKey()) : null;
  for (const b of $("tree").querySelectorAll<HTMLElement>(".tfile")) {
    const on = b.dataset.file === file;
    b.classList.toggle("active", on);
    b.classList.toggle("main", b.dataset.file === main);
    if (on) {
      b.setAttribute("aria-current", "true");
      for (let d = b.parentElement?.closest("details"); d; d = d.parentElement?.closest("details")) d.open = true;
    } else b.removeAttribute("aria-current");
  }
}

let saving: Promise<unknown> = Promise.resolve();
let saveTimer = 0;
/** Runs `job` once the saves and reloads before it are done: each one counts on what the last left on disk. */
function inTurn<T>(job: () => Promise<T>) {
  const run = saving.then(job);
  saving = run.catch(() => {});
  return run;
}

/** Typing is saved a second after it stops; until then the file's name in the tree carries a dot. */
// shortcut: quitting the app within that second loses it; save from the window's close request if that ever bites
function typed() {
  dirty = true;
  typedAt = Date.now();
  touched = true;
  $("tree").classList.add("dirty");
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => save().catch(fail), 1000);
}

/** Writes the open file if something typed is waiting. A file that another program changed meanwhile (a pull in
 * the terminal, another editor, a script) is not written over without asking. */
let crlf = false; // the open file's line ends, kept on save
const save = () =>
  inTurn(async () => {
    clearTimeout(saveTimer);
    if (!project || !file || !dirty) return;
    dirty = false; // cleared first: typing during the write sets it again
    const [path, rel, content] = [project.path, file, crlf ? view.state.doc.toString().replace(/\n/g, "\r\n") : view.state.doc.toString()];
    try {
      const mine = await invoke("write_file", { path, rel, content, base }).then(
        () => true,
        async (e) => {
          if (!String(e).startsWith("CHANGED_ON_DISK")) throw e;
          const keep = await confirm(`Another program changed ${rel} on disk while you were editing it. Keep your version and write over theirs, or load theirs and drop what you typed since your last save?`, {
            title: "The file changed on disk",
            okLabel: "Keep mine",
            cancelLabel: "Load theirs",
            kind: "warning",
          });
          if (keep) await invoke("write_file", { path, rel, content });
          return keep;
        },
      );
      if (mine) base = content;
      else await reload();
      index = null; // a label or a key may be new
      refreshGit(); // the chip beside Sync counts changed files
    } catch (e) {
      dirty = true;
      throw e;
    } finally {
      $("tree").classList.toggle("dirty", dirty);
    }
  });

/** Shows the open file as it is on disk now (`text`, if already read), the cursor on the line it was on. Typing
 * that was not saved is dropped. */
async function reload(text?: string) {
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  show(file, text ?? (await invoke<string>("read_file", { path: project!.path, rel: file })));
  showDiagnostics();
  jump(Math.min(line, view.state.doc.lines));
}

/** A file that changed on disk while nothing typed was waiting is shown as it is now. With unsaved typing the
 * next save asks which version to keep. */
const fromDisk = () =>
  inTurn(async () => {
    if (!project || !file || dirty) return;
    const now = await invoke<string>("read_file", { path: project.path, rel: file });
    if (now !== base && !dirty) await reload(now);
  }).catch(() => {}); // a file that is gone stays in the editor as it was

function showDiagnostics() {
  const doc = view.state.doc;
  const diags: Diagnostic[] = errors
    .filter((e) => e.file === file && e.line >= 1 && e.line <= doc.lines)
    .map((e) => ({ from: doc.line(e.line).from, to: doc.line(e.line).to, severity: "error", message: e.message }));
  view.dispatch(setDiagnostics(view.state, diags));
}

/** Fills the panel under the editor; `log` is the tail of latexmk's output when no error could be parsed. */
function showErrors(log = "") {
  $("errors").hidden = !errors.length && !log;
  $("errcount").textContent = errors.length ? plural(errors.length) : "Build failed";
  const rows: HTMLElement[] = errors.map((e) => {
    const b = document.createElement("button");
    b.append(Object.assign(document.createElement("span"), { textContent: `${e.file}:${e.line}` }), e.message);
    b.onclick = () => openFile(e.file, e.line).catch(fail);
    return b;
  });
  if (log) rows.push(Object.assign(document.createElement("pre"), { textContent: log }));
  $("errlist").replaceChildren(
    ...rows.map((r) => {
      const li = document.createElement("li");
      li.append(r);
      return li;
    }),
  );
}

/** `\\cmd{…}` round each selection, which stays selected inside it. */
const wrap = (cmd: string) => (v: EditorView) => {
  if (v.state.readOnly) return true; // a sync is merging: the editor keeps the text the merge reads
  const n = cmd.length + 2;
  v.dispatch(
    v.state.changeByRange((r) => ({
      changes: [{ from: r.from, insert: `\\${cmd}{` }, { from: r.to, insert: "}" }],
      range: EditorSelection.range(r.anchor + n, r.head + n),
    })),
    { userEvent: "input", scrollIntoView: true },
  );
  return true;
};
// before CodeMirror's own keys: its ⌘I selects the enclosing syntax node. ⌘/ (comment the lines out) is its own.
const keys = Prec.high(
  keymap.of([
    { key: "Mod-b", run: wrap("textbf") },
    { key: "Mod-i", run: wrap("textit") },
    { key: "Shift-Mod-c", run: () => addComment() },
    { key: "Alt-Mod-j", run: () => (findInPdf().catch(fail), true) },
  ]),
);

/** A comment for the co-authors: a `%` line above the cursor's line, signed and dated. Git carries it to them and
 * the PDF does not print it. `text` is the comment, when it is written already (a PDF note). False when the editor
 * is held and nothing was written. */
function addComment(text = "") {
  if (view.state.readOnly) return (status("A sync is merging this file: comment in a moment", true), false); // see `wrap`; false: a note sent from the PDF stays
  const line = view.state.doc.lineAt(view.state.selection.main.head);
  const indent = /^\s*/.exec(line.text)![0];
  const sign = [myName, new Date().toLocaleDateString("sv")].filter(Boolean).join(", "); // "sv" writes 2026-12-21
  const insert = `[${sign}] ${text}`.split("\n").map((l) => `${indent}% ${l}\n`).join("");
  view.dispatch({ changes: { from: line.from, insert }, selection: { anchor: line.from + insert.length - 1 }, scrollIntoView: true, userEvent: "input" });
  view.focus();
  return true;
}
$("addcomment").onclick = () => addComment();

// ---- \ref{…} offers the project's labels, \cite{…} the keys of its .bib files ----
let index: Promise<{ labels: Completion[]; cites: Completion[] }> | null = null; // read when first asked for, dropped by every save

// shortcut: every .tex and .bib file is read again after each save; keep an index per file once a project has hundreds
async function readIndex() {
  const path = project!.path;
  const read = async (f: string) => (f === file ? view.state.doc.toString() : await invoke<string>("read_file", { path, rel: f }).catch(() => ""));
  const texts = await Promise.all(texFiles.filter((f) => /\.(tex|bib)$/.test(f)).map(async (f) => [f, await read(f)] as const));
  const labels: Completion[] = [];
  const cites: Completion[] = [];
  for (const [f, text] of texts) {
    if (f.endsWith(".bib")) {
      // @article{key, … title = {…}: the key, with the title to tell it by
      for (const m of text.matchAll(/@(?!comment|string|preamble)\w+\s*\{\s*([^,\s{}]+)\s*,([^@]*)/gi))
        cites.push({ label: m[1], detail: /\btitle\s*=\s*[{"]+([^}"]+)/i.exec(m[2])?.[1].replace(/\s+/g, " ").slice(0, 70) ?? f });
    } else {
      for (const m of text.matchAll(/\\label\{([^{}]+)\}/g)) labels.push({ label: m[1], detail: f });
      for (const m of text.matchAll(/\\bibitem(?:\[[^\]]*\])?\{([^{}]+)\}/g)) cites.push({ label: m[1], detail: f });
    }
  }
  return { labels, cites };
}

async function complete(ctx: CompletionContext): Promise<CompletionResult | null> {
  // \ref{…}, \eqref{…}, \cref{a,b…}; \cite{…}, \citep[p. 3]{a,b…}
  const m = ctx.matchBefore(/\\(?:(?:eq|auto|page|name|[cCvV])?ref|[a-zA-Z]*cite[a-zA-Z]*)\*?(?:\[[^\]]*\])*\{[^{}]*$/);
  if (!m) return null;
  const { labels, cites } = await (index ??= readIndex());
  const key = /[^{},\s]*$/.exec(m.text)![0]; // what is typed of this key so far
  return { from: m.to - key.length, options: /^\\[a-zA-Z]*cite/.test(m.text) ? cites : labels, validFor: /^[^{},\s]*$/ };
}

// the line a double-click in the PDF lands on lights up for a moment
const flashLine = StateEffect.define<number | null>();
const flashField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(d, tr) {
    for (const e of tr.effects) if (e.is(flashLine)) d = e.value === null ? Decoration.none : Decoration.set(Decoration.line({ class: "cm-flash" }).range(e.value));
    return d.map(tr.changes);
  },
  provide: (f) => EditorView.decorations.from(f),
});
function flash(from: number) {
  view.dispatch({ effects: flashLine.of(from) });
  setTimeout(() => view.dispatch({ effects: flashLine.of(null) }), 1300);
}

/** Puts `text`, which is what the file `rel` holds on disk, in the editor. */
function show(rel: string, text: string) {
  file = rel;
  base = text;
  dirty = false;
  // the editor's header names the file: its folders quietly, its name in full weight
  const cut = rel.lastIndexOf("/") + 1;
  $("fname").replaceChildren(el("span", "dir", rel.slice(0, cut)), rel.slice(cut) || "Editor");
  $("fname").title = rel;
  $("tree").classList.remove("dirty");
  markActive();
  // a file with Windows line ends keeps them: the editor works in \n (so pasted text and line numbers stay right)
  // and the save puts \r\n back, instead of rewriting every line of the file
  crlf = text.includes("\r\n") && !/(^|[^\r])\n/.test(text);
  view.setState(
    EditorState.create({
      doc: text,
      extensions: [
        keys,
        flashField,
        basicSetup,
        StreamLanguage.define(stex),
        EditorState.languageData.of(() => [{ autocomplete: complete }]),
        syntaxHighlighting(classHighlighter), // tok-* classes, coloured in styles.css
        darkSlot.of(EditorView.darkTheme.of(dark.matches)),
        lockSlot.of(EditorState.readOnly.of(locked)),
        conflictField,
        lintGutter(),
        EditorView.lineWrapping,
        // the system's spell check underlines typos (right-click for suggestions); autocorrect stays off, it would rewrite LaTeX
        EditorView.contentAttributes.of({ spellcheck: "true", autocorrect: "off", autocapitalize: "off" }),
        EditorView.updateListener.of((u) => (u.docChanged && typed(), u.docChanged && conflictCount(u.startState) > 0 && conflictCount(u.state) === 0 && settled(), u.selectionSet && selectionMoved())),
      ],
    }),
  );
}

/** Puts the cursor on `line`, in the middle of the view; with `len`, the `len` chars from column `col` are selected. */
function jump(line?: number, col = 0, len = 0) {
  if (!line || line > view.state.doc.lines) return;
  const l = view.state.doc.line(line);
  const pos = Math.min(l.from + col, l.to);
  view.dispatch({ selection: { anchor: pos, head: Math.min(pos + len, l.to) }, effects: EditorView.scrollIntoView(pos, { y: "center" }) });
}

async function openFile(rel: string, line?: number, col?: number, len?: number, reveal = true) {
  if (reveal) editSplit.reveal($("editpane")); // a folded editor opens for the file the reader asked for
  if (rel !== file) {
    await save();
    show(rel, await invoke<string>("read_file", { path: project!.path, rel }));
  }
  showDiagnostics();
  jump(line, col, len);
  view.focus();
}

async function openProject(p: Project) {
  const { files, main } = await invoke<{ files: string[]; main: string | null }>("list_tex", { path: p.path });
  if (!files.length) return say("No .tex files in this project", true);
  project = p;
  file = "";
  cmpRun++;
  shown = null;
  for (const id of ["diff", "pa", "pb", "la", "lb", "dstat", "cpos"]) $(id).replaceChildren();
  errors = [];
  showErrors();
  $("pname").textContent = p.name;
  pdfRun++;
  $("pdf").replaceChildren();
  $("pdf").dataset.empty = NO_PDF;
  previewPdf = previewMain = null;
  notesBroken = false;
  const saved = await invoke<(Note | Highlight)[]>("load_notes", { path: p.path }).catch((e) => {
    notesBroken = true; // never save over a file we couldn't read
    say(String(e), true);
    return [];
  });
  const isHighlight = (n: Note | Highlight) => "kind" in n && n.kind === "highlight"; // an older notes.json has none
  highlights = saved.filter(isHighlight) as Highlight[];
  notes = saved.filter((n) => !isHighlight(n)) as Note[];
  closeFinds();
  renderMenu();
  $("psearch").hidden = true;
  $("psl").replaceChildren();
  psRun++;
  $("commitform").hidden = $("gtokform").hidden = true; // neither a message nor a token asked for in the last project
  $("gitgroup").hidden = false;
  git = null;
  refreshGit(true);
  autoBox.checked = localStorage.getItem(autoKey()) === "1";
  [typedAt, touched, syncFails, retryAt] = [0, false, 0, 0];
  conflictFiles = new Set(); // another project's stopped merge does not pause this one's auto-sync
  armAuto();
  texFiles = files;
  index = null;
  myName = await invoke<string>("my_name", { path: p.path }).catch(() => "");
  buildTree(files);
  engineSel.value = localStorage.getItem(engineKey()) ?? "pdflatex";
  const m = localStorage.getItem(mainKey());
  const root = m && files.includes(m) ? m : (main ?? files.find((f) => f.endsWith(".tex")) ?? files[0]);
  setMain(root);
  status("");
  $("app").hidden = true;
  $("work").hidden = false;
  await openFile(root, undefined, undefined, undefined, false); // opening a project keeps the folded panes folded
  compile().catch(() => {}); // shows the last PDF at once when nothing changed, builds otherwise
}

/** ⌘↵: one quick engine pass (refs may lag a build). Full (⇧⌘↵): latexmk's complete cycle. */
let workBuilt: Promise<unknown> = Promise.resolve();
/** Builds the working tree. One build at a time: the editor's and Compare's share a folder. */
function buildWork(args: { path: string; main: string | null; engine: string; fast: boolean }) {
  const b = workBuilt.then(() => invoke<Build>("compile", args));
  workBuilt = b.catch(() => {});
  return b;
}

/** `after` is what a sync just did: it stays in front of the build's own line, which would replace it. */
async function compile(full = false, after = "") {
  const p = project;
  if (!p) return;
  const say = (text: string, error = false) => status(after ? `${after} · ${text}` : text, error);
  const main = localStorage.getItem(mainKey())!;
  const btns = [$<HTMLButtonElement>("compile"), $<HTMLButtonElement>("fullbuild")];
  btns.forEach((x) => (x.disabled = true));
  say(full ? `Full build of ${main}…` : `Compiling ${main}…`);
  const t = performance.now();
  let texSecs = "";
  try {
    await save();
    const b = await buildWork({ path: p.path, main, engine: engineSel.value, fast: !full });
    texSecs = ((performance.now() - t) / 1000).toFixed(1);
    if (p !== project) return; // the user left for another project during the build
    errors = b.errors;
    showErrors(b.log);
    showDiagnostics();
    // an empty pane that still said "press Compile" after a build would send the user in a circle
    $("pdf").dataset.empty = b.pdf ? NO_PDF : "The build failed before it made a PDF. The errors are listed under the editor: fix the first one, then compile again.";
    // WebKit won't draw a PDF inside a frame, so the preview uses pdf.js like Compare
    const r = ++pdfRun;
    if (b.pdf) {
      await renderPdf(() => r === pdfRun, $("pdf"), b.pdf);
      if (r === pdfRun) {
        [previewPdf, previewMain] = [b.pdf, main];
        drawNotes();
        reanchor(p, r, b.pdf); // in the background: it reads the whole PDF, and the build is already done
      }
    }
    const shown = ((performance.now() - t) / 1000 - Number(texSecs)).toFixed(1);
    const failed = errors.length > 0 || !b.pdf || !!b.log; // a failed build can still leave an older PDF behind
    const what = errors.length ? plural(errors.length) : failed ? "Build failed" : b.quick ? "Quick pass (refs may lag — Full for final)" : "Compiled";
    say(b.cached ? `Nothing changed since the last build · showing it${errors.length ? ` · ${plural(errors.length)}` : ""}` : `${what} · TeX ${texSecs}s · shown ${shown}s`, failed);
  } catch (e) {
    const err = String(e);
    say(err.startsWith("cannot run") ? `${err} — is TeX (MacTeX) installed?` : err, true);
  } finally {
    btns.forEach((x) => (x.disabled = false));
  }
}

engineSel.onchange = () => localStorage.setItem(engineKey(), engineSel.value);
mainSel.onchange = () => {
  setMain(mainSel.value);
  status(`${mainSel.value} is now the main file`);
};
$("compile").onclick = () => compile();
$("fullbuild").onclick = () => compile(true);
$("back").onclick = async () => {
  // a failed save asks first: leaving drops what was typed, staying may never end (the project's drive is gone)
  const err = await save().then(() => null, (e) => String(e));
  if (err !== null) {
    const leave = await confirm(`Could not save ${file}: ${err}\n\nLeave anyway? What you typed in ${file} since the last save will be lost.`, {
      title: "Not saved",
      kind: "warning",
      okLabel: "Leave without saving",
      cancelLabel: "Stay",
    }).catch(() => false);
    if (!leave) return fail(`Could not save ${file}: ${err}`);
    dirty = false;
  }
  showCompare(false);
  cmpRun++; // a build still running has nowhere to show its result
  $("work").hidden = true;
  $("app").hidden = false;
  project = null;
  armAuto(); // no project: no timer
  home().catch(oops);
};
// ⌘↵ runs the screen's main action and ⌘S saves, wherever the focus is. Capturing keeps the key
// from CodeMirror, whose own ⌘↵ inserts a blank line.
window.addEventListener(
  "keydown",
  (e) => {
    const key = e.code === "KeyS" ? "s" : e.key; // .code, because a non-Latin layout reports another .key for S
    if ($("work").hidden || !(e.metaKey || e.ctrlKey) || (key !== "Enter" && key !== "s")) return;
    if (key === "Enter" && (e.target as HTMLElement).closest?.(".notepop, #commitform")) return; // ⌘↵ there means "done"
    e.preventDefault();
    e.stopPropagation();
    if (key === "s") save().then(() => status(`Saved ${file}`), fail);
    else $($("cmp").hidden ? (e.shiftKey ? "fullbuild" : "compile") : "runcmp").click();
  },
  true,
);
// CSS follows the system theme by itself; CodeMirror's built-in styles and the graph's canvas don't
dark.addEventListener("change", () => {
  view.dispatch({ effects: darkSlot.reconfigure(EditorView.darkTheme.of(dark.matches)) });
  if (!$("graph").hidden) refresh().catch(oops);
});

// ---- compare ----
pdfjs.GlobalWorkerOptions.workerSrc = pdfWorker;
const va = $<HTMLSelectElement>("va");
const vb = $<HTMLSelectElement>("vb");
let cmpRun = 0; // ignore results of a comparison the user already replaced
let headSha = ""; // the checked-out commit, as of entering Compare

/** The comparison on screen: the changes in reading order, each with its card in the list; `cur`
 * is the change being read (-1: none yet), `built` says which PDFs (old, new) are shown. */
type Shown = { run: number; path: string; a: string; oldName: string; b: string; changes: Change[]; cards: HTMLElement[]; cur: number; built: [boolean, boolean] };
let shown: Shown | null = null;

function showCompare(on: boolean) {
  $("work").classList.toggle("comparing", on); // styles.css swaps the toolbar's controls on this class
  $("cmp").hidden = !on;
  $("edit").hidden = on;
  $("cmpbtn").textContent = on ? "Done" : "Compare";
  status(""); // the other mode's last message would read as this one's
  if (!on) view.focus();
}

$("cmpbtn").onclick = () => ($("cmp").hidden ? enterCompare() : showCompare(false));

let enterRun = 0; // the latest enterCompare: an older one's Overleaf list is dropped
async function enterCompare(a?: string, b?: string) {
  try {
    await save();
    const p = project!;
    const entry = ++enterRun;
    // Overleaf's own history: the git bridge exports a project's past as one commit, so for most
    // Overleaf projects these versions are the only history there is. Up to 5 slow requests: not waited for
    // when git alone has two versions; they join the menus when they arrive
    const fetching = invoke<OlVersion[]>("overleaf_versions", { url: p.url }).catch(() => [] as OlVersion[]);
    const [commits, git] = await Promise.all([invoke<Commit[]>("list_commits", { path: p.path }), invoke<GitState>("git_state", { path: p.path })]);
    headSha = git.head;
    // what is not committed yet is a version too, the newest one
    const dirty = git.changed > 0 && /^[0-9a-f]{40}$/.test(git.head);
    const late = commits.length + Number(dirty) >= 2;
    const versions = late ? [] : await fetching;
    olVersions = new Map(versions.map((v) => [`ol:${v.v}`, v]));
    if (commits.length + versions.length + Number(dirty) < 2) return (status("Need at least two versions to compare", true), false);
    const when = (t: number) => new Date(t * 1000).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
    // one timeline: git commits and Overleaf versions interleaved, newest first, so days that
    // only exist in Overleaf's history (edited on the site, pulled later) sit where they belong
    const timeline = [
      ...commits.map((c) => {
        const s = c.summary.length > 60 ? `${c.summary.slice(0, 60)}…` : c.summary; // keeps the menu a sane width
        return { time: c.time, label: `${when(c.time)} · ${c.author} · ${s} (${c.sha.slice(0, 7)})`, value: c.sha };
      }),
      ...versions.map((v) => ({ time: v.time, label: `${when(v.time)} · ${v.authors.join(", ") || "?"} · Overleaf v${v.v}`, value: `ol:${v.v}` })),
    ].sort((x, y) => y.time - x.time);
    const menus = (timeline: { time: number; label: string; value: string }[]) => {
      const opts = () => timeline.map((t) => Object.assign(new Option(t.label, t.value), { title: String(t.time) })); // the time, for "Restore this version"
      va.replaceChildren(...opts());
      vb.replaceChildren(...(dirty ? [new Option(`Working tree · ${git.changed} file${git.changed > 1 ? "s" : ""} not committed`, "work")] : []), ...opts());
    };
    menus(timeline);
    // default: what is not committed yet against the last commit; with nothing uncommitted, the
    // two newest versions of whichever history has more than one
    const pool = commits.length >= 2 ? commits.map((c) => c.sha) : versions.map((v) => `ol:${v.v}`);
    if (dirty && !a && !b) [a, b] = [git.head, "work"];
    else [vb.value, va.value] = [pool[0], pool[1] ?? pool[0]];
    // a commit older than the list's window still has to be selectable
    const pick = (sel: HTMLSelectElement, sha?: string) => {
      if (!sha) return;
      if (![...sel.options].some((o) => o.value === sha)) sel.add(new Option(sha.slice(0, 7), sha));
      sel.value = sha;
    };
    pick(va, a);
    pick(vb, b);
    showCompare(true);
    autoCompare();
    if (late)
      fetching.then((vs) => {
        if (!vs.length || entry !== enterRun || p !== project) return; // another Compare or project came meanwhile
        olVersions = new Map(vs.map((v) => [`ol:${v.v}`, v]));
        const [x, y] = [va.value, vb.value]; // what is picked stays picked
        const extra = vs.map((v) => ({ time: v.time, label: `${when(v.time)} · ${v.authors.join(", ") || "?"} · Overleaf v${v.v}`, value: `ol:${v.v}` }));
        menus([...timeline, ...extra].sort((m, n) => n.time - m.time));
        pick(va, x);
        pick(vb, y);
      });
    return true;
  } catch (e) {
    fail(e);
    return false;
  }
}

let busy = false; // a build is running: it cannot be stopped, and two builds of one version would share a folder
let again = false; // other versions were picked meanwhile

/** Runs one comparison job at a time; versions picked meanwhile are compared when it ends. */
async function alone(job: () => Promise<void>) {
  if (busy) return void ((again = true), status("The running build has to finish first; then this choice is compared"));
  busy = true;
  const btn = $<HTMLButtonElement>("runcmp");
  btn.disabled = true;
  try {
    await job();
  } catch (e) {
    fail(e);
  } finally {
    btn.disabled = false;
    busy = false;
    if (again) ((again = false), autoCompare());
  }
}

/** Compares as soon as two versions are picked, unless that would download an Overleaf version
 * (the site allows 30 downloads an hour): those wait for the Compare button. */
function autoCompare() {
  if ($("cmp").hidden) return;
  if (olVersions.has(va.value) || olVersions.has(vb.value)) return status("Press Compare to fetch the Overleaf version and compare");
  compare();
}
va.onchange = vb.onchange = autoCompare;
$("runcmp").onclick = () => compare();

const secs = (t: number) => `${((performance.now() - t) / 1000).toFixed(1)}s`;
const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", textContent = "") => Object.assign(document.createElement(tag), { className, textContent });

/** Lists what changed between the picked versions at once, then builds the new version (and
 * the old one, if its PDF is switched on) and marks the changes in it. */
const compare = () =>
  alone(async () => {
    if (va.value === vb.value) return status("Pick two different versions", true);
    const run = ++cmpRun;
    const p = project!;
    const t0 = performance.now();
    $("la").textContent = va.selectedOptions[0].text;
    $("lb").textContent = vb.selectedOptions[0].text;
    const picked = [va.value, vb.value];
    const [a, b] = await Promise.all(picked.map(toCommit));
    const fetched = picked.some((v) => olVersions.has(v)) ? `Overleaf download ${secs(t0)} · ` : "";
    if (run !== cmpRun) return;
    const [files, outline, who] = await Promise.all([
      invoke<FileDiff[]>("diff_tex", { path: p.path, a, b }),
      invoke<Heading[]>("outline", { path: p.path, rev: b, main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]), // without it the changes are still listed, by file
      whoBetween(p.path, picked, a, b).catch(() => ""),
    ]);
    if (run !== cmpRun) return;
    const { changes, reflowed } = changesOf(files.filter((f) => f.lines.length), outline);
    // the same two versions again: stay at the change being read
    const cur = shown && shown.path === p.path && shown.a === a && shown.b === b ? Math.min(shown.cur, changes.length - 1) : -1;
    const s: Shown = (shown = { run, path: p.path, a, oldName: oldName(), b, changes, cards: [], cur, built: [false, false] });
    listChanges(s, files.filter((f) => !f.lines.length), reflowed, who);
    if (!oldOn) $("pa").replaceChildren(); // the old PDF of the comparison before this one
    status(`${changes.length} change${changes.length === 1 ? "" : "s"} · building…`);
    const res = await Promise.allSettled([showSide(s, 1), ...(oldOn ? [showSide(s, 0)] : [])]);
    if (run !== cmpRun) return;
    const bad = res.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    if (bad) return fail(bad.reason);
    const [n, o] = res.map((r) => (r.status === "fulfilled" ? r.value : ""));
    status(`${fetched}${o ? `Old: ${o} — ` : ""}New: ${n} — total ${secs(t0)}`);
  });

/** Who worked between the two versions, in a line: the authors of the commits (or Overleaf
 * versions) the new one has and the old one lacks. */
async function whoBetween(path: string, picked: string[], a: string, b: string) {
  const [x, y] = picked.map((v) => olVersions.get(v));
  const names = (all: string[]) => [...new Set(all.filter(Boolean))].join(", ") || "?";
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  if (x && y) {
    const vs = [...olVersions.values()].filter((v) => v.v > x.v && v.v <= y.v);
    return vs.length ? `${count(vs.length, "Overleaf version")} by ${names(vs.flatMap((v) => v.authors))}` : "";
  }
  if (x || y) return ""; // a commit against an Overleaf version: they share no history to walk
  const cs = await invoke<Commit[]>("commits_between", { path, a, b: b === "work" ? headSha : b });
  return [cs.length ? `${count(cs.length, "commit")} by ${names(cs.map((c) => c.author))}` : "", b === "work" ? "edits not committed yet" : ""].filter(Boolean).join(" + ");
}

/** How many words a change adds and removes. */
const counts = (c: Change) => c.runs.reduce(([add, del], r) => [add + wordsIn(c.b, r.b0, r.b1), del + wordsIn(c.a, r.a0, r.a1)], [0, 0]);
function plusMinus(add: number, del: number) {
  const s = el("span", "cnt");
  if (add) s.append(el("b", "plus", `+${add}`));
  if (del) s.append(el("b", "minus", `−${del}`));
  return s;
}
/** Source text short enough for a tooltip. */
const clip = (s: string) => (s.length > 200 ? `${s.slice(0, 150)} … ${s.slice(-40)}` : s);

/** A change as the list shows it: the new text with the removed words struck through and the
 * added ones marked, kept words only as far as they give the place. */
function changeCard(c: Change, n: number) {
  const card = el("div", `chg${c.runs.every((r) => r.a1 === r.a0) ? " add" : c.runs.every((r) => r.b1 === r.b0) ? " del" : ""}`);
  card.dataset.c = String(n);
  const meta = el("div", "meta");
  if (c.newFile) {
    const src = el("button", "quiet src", `line ${c.at[1]}`);
    src.title = "Open this place in the editor (the line is the new version's)";
    src.onclick = (e) => {
      e.stopPropagation();
      showCompare(false);
      openFile(c.newFile!, c.at[1]).catch(fail);
    };
    meta.append(src);
  }
  meta.append(plusMinus(...(counts(c) as [number, number])), el("span", "out", "not in the PDF"));
  const text = el("p");
  const put = (kind: "" | "del" | "ins", toks: Tok[], from: number, to: number, head: number, tail: number) => {
    if (to <= from) return;
    const s = to - from <= head + tail + 4 ? textOf(toks, from, to) : [head && textOf(toks, from, from + head), "…", tail && textOf(toks, to - tail, to)].filter(Boolean).join(" ");
    text.append(toks[from].sp && text.hasChildNodes() ? " " : "", kind ? el(kind, "", s) : s);
  };
  let j = 0;
  c.runs.forEach((r, k) => {
    put("", c.b, j, r.b0, k ? 8 : 0, 8);
    put("del", c.a, r.a0, r.a1, 45, 12);
    put("ins", c.b, r.b0, r.b1, 45, 12);
    j = r.b1;
  });
  put("", c.b, j, c.b.length, 8, 0);
  card.append(meta, text);
  card.onclick = () => select(n, $("diff"));
  return card;
}

/** The old version as the commit messages name it: "version of Dec 3, 2026 (ab12cd3)" or "(Overleaf v5)". */
function oldName() {
  const ol = olVersions.get(va.value);
  const time = Number(va.selectedOptions[0]?.title); // the menu keeps each version's time there
  return versionName(time ? new Date(time * 1000).toLocaleDateString(undefined, { dateStyle: "medium" }) : "", ol ? `Overleaf v${ol.v}` : va.value.slice(0, 7));
}

const restoreBtn = (s: Shown, file: string) => {
  const b = el("button", "quiet restore", "Restore this file");
  b.title = `Make ${file} as it was in the old version. Only this file changes, in your working copy; Sync publishes it.`;
  b.onclick = () => restoreVersion(s.a, s.oldName, file);
  return b;
};

/** Compare's way back: the project (or just `file`) becomes what version `value` (a commit, or "ol:<v>") had, in the
 * working copy only: no history is rewritten and nothing is pushed; the next Sync commits and publishes it. What is
 * there now is first committed locally by the backend, so a restore can itself be restored. */
async function restoreVersion(value: string, name: string, file?: string) {
  const p = project;
  if (!p || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  const ok = await confirm(
    `${file ? `${file} becomes as it was in the ${name}; your other files stay.` : `Your files become the ${name}.`} Your current text is kept in history (commit "Before restoring…"). Nothing is published until you Sync.${autoBox.checked ? " Auto-sync is on, so it is published when you next pause." : ""}`,
    { title: "Restore", kind: "warning", okLabel: "Restore", cancelLabel: "Cancel" },
  ).catch(() => false);
  // the dialog took time: a sync (auto-sync too) or a merge may have started meanwhile
  if (!ok || !isOpen(p) || syncing) return;
  if (git?.merging || conflictFiles.size) return status("Finish or undo the unfinished merge first", true);
  syncing = true; // no sync, and no auto-sync, while the files are being replaced
  syncBtn.disabled = gitChip.disabled = true;
  try {
    await save();
    const rev = await toCommit(value);
    const of = file ? `${file} from ${name}` : name;
    await invoke("restore_version", { path: p.path, rev, file: file ?? null, before: `Before restoring ${of}` });
    restored = { path: p.path, message: `Restore ${of}` };
    if (!isOpen(p)) return;
    showCompare(false);
    const note = await afterGit(p);
    const said = `Restored ${file ?? "all files"} to the ${name}. Sync publishes it${note ? `. ${note}` : ""}`;
    status(said, !!note);
    compile(false, said).catch(() => {});
  } catch (e) {
    fail(e);
  } finally {
    syncing = false;
    syncBtn.disabled = false;
    refreshGit();
  }
}
$("restorebtn").onclick = () => va.value && restoreVersion(va.value, oldName());

/** Fills the Changes pane: who worked between the versions, what each part of the document
 * gained and lost, then every change under its heading. */
function listChanges(s: Shown, others: FileDiff[], reflowed: number, who: string) {
  const out: HTMLElement[] = [];
  const parts = new Map<string, { add: number; del: number; first: number }>();
  let [adds, dels, group] = [0, 0, ""];
  const restorable = new Set<string>(); // the files that got their button: the first heading of each
  s.changes.forEach((c, n) => {
    const [add, del] = counts(c);
    [adds, dels] = [adds + add, dels + del];
    const file = c.newFile ?? c.oldFile!;
    const part = c.section[0] ?? file;
    const g = parts.get(part) ?? parts.set(part, { add: 0, del: 0, first: n }).get(part)!;
    [g.add, g.del] = [g.add + add, g.del + del];
    const where = !c.oldFile ? `${file} · new file` : !c.newFile ? `${file} · removed` : c.oldFile === c.newFile ? file : `${c.oldFile} → ${c.newFile}`;
    const key = `${c.section.join(" › ")}\n${where}`;
    if (key !== group) {
      group = key;
      const h = el("h4", "", c.section.join(" › "));
      h.append(el("span", "", where));
      if (c.oldFile && !restorable.has(c.oldFile)) (restorable.add(c.oldFile), h.append(restoreBtn(s, c.oldFile)));
      out.push(h);
    }
    out.push((s.cards[n] = changeCard(c, n)));
  });
  const top: HTMLElement[] = [];
  if (who) top.push(el("p", "who", `Between these versions: ${who}`));
  if (parts.size > 1) {
    const sum = el("div", "sum");
    for (const [name, g] of parts) {
      const row = el("button", "quiet srow");
      row.append(el("span", "", name), plusMinus(g.add, g.del));
      row.title = "Go to the first change here";
      row.onclick = () => select(g.first);
      sum.append(row);
    }
    top.push(sum);
  }
  if (reflowed) top.push(el("p", "who", `${reflowed} more stretch${reflowed === 1 ? "" : "es"} of lines only wrapped differently: no word changed`));
  if (!s.changes.length) top.push(el("p", "who", others.length || reflowed ? "No words changed in the text." : "The text of these two versions is the same."));
  if (others.length) out.push(el("h4", "", "Other files"));
  // shortcut: the first 200 other files; a list that long is a moved folder, not something to read
  for (const f of others.slice(0, 200)) {
    const row = el("p", "other", !f.old_path ? `${f.new_path} · new` : !f.new_path ? `${f.old_path} · removed` : f.old_path === f.new_path ? `${f.new_path} · changed` : `${f.old_path} → ${f.new_path}`);
    if (f.old_path) row.append(restoreBtn(s, f.old_path));
    out.push(row);
  }
  $("diff").replaceChildren(...top, ...out);
  $("diff").scrollTop = 0;
  $("dstat").replaceChildren(`${s.changes.length} · `, plusMinus(adds, dels));
  $("cpos").textContent = s.changes.length ? `${s.cur < 0 ? "–" : s.cur + 1} / ${s.changes.length}` : "";
  s.cards[s.cur]?.classList.add("on");
  s.cards[s.cur]?.scrollIntoView({ block: "nearest" });
}

/** Lights change `n`'s marks in a PDF column and, with `scroll`, shows the first of them. */
function reveal(col: HTMLElement, n: number, scroll = true) {
  const marks = col.querySelectorAll<HTMLElement>(`[data-c="${n}"]`);
  marks.forEach((m) => {
    m.classList.remove("flash");
    void m.offsetWidth; // restart the animation
    m.classList.add("on", "flash");
  });
  const m = marks[0];
  if (!scroll || !m) return;
  // a mark taller than the view is shown from its top; a far one at once, since every page
  // scrolled past would be drawn on the way
  const far = Math.abs(m.getBoundingClientRect().top - col.getBoundingClientRect().top) > col.clientHeight * 3;
  m.scrollIntoView({ block: m.offsetHeight > col.clientHeight * 0.7 ? "start" : "center", behavior: far ? "auto" : "smooth" });
}

/** Makes change `n` the one being read: lights its card and its marks, and scrolls every view
 * to it except `from`, where the user picked it. */
function select(n: number, from?: HTMLElement) {
  const s = shown;
  if (!s?.changes.length) return;
  s.cur = n = Math.max(0, Math.min(s.changes.length - 1, n));
  $("cpos").textContent = `${n + 1} / ${s.changes.length}`;
  $("cmp").querySelectorAll(".on").forEach((e) => e.classList.remove("on"));
  s.cards[n].classList.add("on");
  if (from !== $("diff")) s.cards[n].scrollIntoView({ block: "nearest" });
  for (const col of [$("pb"), $("pa")]) reveal(col, n, from !== col);
}
$("cprev").onclick = () => shown && select(shown.cur - 1);
$("cnext").onclick = () => shown && select(shown.cur + 1);
for (const col of [$("pa"), $("pb")])
  col.addEventListener("click", (e) => {
    const m = (e.target as HTMLElement).closest<HTMLElement>("[data-c]");
    if (m) select(Number(m.dataset.c), col);
  });
// J and K (or N and P) step through the changes; by key position, so any keyboard layout works
window.addEventListener("keydown", (e) => {
  if ($("work").hidden || $("cmp").hidden || !shown || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.target as HTMLElement).closest?.("input, select, textarea")) return;
  const step = ({ KeyJ: 1, KeyN: 1, KeyK: -1, KeyP: -1 } as Record<string, number>)[e.code];
  if (!step) return;
  e.preventDefault();
  select(shown.cur + step);
});

// the old version's PDF is built and shown only on request: building it is half of the waiting
let oldOn = false;
try {
  oldOn = localStorage.getItem("cmp:old") === "1";
} catch {
  // storage off: the new version alone
}
function showOld(on: boolean) {
  oldOn = on;
  $("oldbtn").setAttribute("aria-pressed", String(on));
  $("oldpane").hidden = !on;
}
showOld(oldOn);
$("oldbtn").onclick = () => {
  showOld(!oldOn);
  try {
    localStorage.setItem("cmp:old", oldOn ? "1" : "0");
  } catch {
    // not remembered
  }
  cmpSplit.restore(); // the widths kept for this number of panes
  refitPdfs();
  const s = shown;
  if (oldOn && s && !s.built[0]) alone(async () => status(`Old: ${await showSide(s, 0)}`));
};

const glyphs = new Map<string, number>();
const ruler = document.createElement("canvas").getContext("2d")!;
/** A character's width in the browser's stand-in for a PDF font, as a fraction of the font size. */
function glyph(family: string, ch: string) {
  const k = `${family}\n${ch}`;
  let w = glyphs.get(k);
  if (w === undefined) {
    ruler.font = `100px ${family}`;
    glyphs.set(k, (w = ruler.measureText(ch).width / 100));
  }
  return w;
}

/** What `renderPdf` draws on a version's pages (`side` 0: old, 1: new): a bar beside every
 * changed stretch at once, and, when a page comes on screen and its text is read, a tint on the
 * changed words and a caret where the other version has words this one lacks. `owner` says which
 * changes a looked-up line belongs to. */
function marker(s: Shown, side: 0 | 1, spans: Span[], owner: Map<string, number[]>): Deco {
  const pages = new Map<number, Map<number, Span[]>>(); // page → change → where it is printed
  const real = new Set<number>(); // changes with a line that prints something
  const first = new Map<number, Span>();
  for (const sp of spans)
    for (const n of owner.get(`${sp.file}:${sp.line}`) ?? []) {
      const page = pages.get(sp.page) ?? pages.set(sp.page, new Map()).get(sp.page)!;
      (page.get(n) ?? page.set(n, []).get(n)!).push(sp);
      if (!sp.near) real.add(n);
      if (!first.has(n)) first.set(n, sp);
    }
  if (side) s.cards.forEach((card, n) => card.classList.toggle("nopdf", !first.has(n)));
  const brief = (c: Change) => {
    const del = clip(c.runs.map((r) => textOf(c.a, r.a0, r.a1)).filter(Boolean).join(" … "));
    const ins = clip(c.runs.map((r) => textOf(c.b, r.b0, r.b1)).filter(Boolean).join(" … "));
    return [del && `− ${del}`, ins && `+ ${ins}`].filter(Boolean).join("\n");
  };
  return (i, div) => {
    const here = pages.get(i);
    if (!here) return;
    const layer = el("div", `marks ${side ? "add" : "del"}`);
    div.append(layer);
    const mark = (cls: string, n: number, b: Box, title: string) => {
      const m = el("div", n === s.cur ? `${cls} on` : cls);
      m.dataset.c = String(n);
      m.title = title;
      Object.assign(m.style, at(b));
      layer.append(m);
    };
    const texts: [number, Span[]][] = [];
    for (const [n, sp] of here) {
      const c = s.changes[n];
      if (!(side ? c.add : c.del).length) {
        // this version has nothing of the change: a pointer at where the other one has it
        if (first.get(n) === sp[0]) mark("gone", n, { x: sp[0].bx - 11, y: sp[0].y, w: 0, h: sp[0].h }, brief(c));
        continue;
      }
      // a change that prints nothing itself (a label, a comment) is shown next to where it is
      const printed = real.has(n) ? sp.filter((x) => !x.near) : sp;
      for (const b of barsOf(printed)) mark(real.has(n) ? "cbar" : "cbar near", n, { x: b.x - 7, y: b.y, w: 2.5, h: b.h }, brief(c));
      const words = printed.filter((x) => !x.near && !x.solid);
      if (words.length) texts.push([n, words]);
    }
    if (!texts.length) return;
    return async (page) => {
      const tc = await page.getTextContent();
      const vp = page.getViewport({ scale: 1 });
      const words = pageWords(tc.items, (f) => tc.styles[f]?.fontFamily ?? "serif", (x, y) => vp.convertToViewportPoint(x, y), glyph);
      for (const [n, sp] of texts) {
        const c = s.changes[n];
        const toks = side ? c.b : c.a;
        // shortcut: a run of more than 80 words keeps the bar and gets no tint (a painted page
        // says less than the bar), and a change with more than 20 gaps no carets; raise if
        // long rewrites need them
        const big = c.runs.map((r) => wordsIn(toks, side ? r.b0 : r.a0, side ? r.b1 : r.a1) > 80);
        const gaps = c.runs.filter((r) => (side ? r.b1 === r.b0 : r.a1 === r.a0)).length <= 20;
        if (big.every(Boolean) && !gaps) continue;
        const m = wordMarks(words, sp, toks, c.runs, side);
        // what the other version has in this place
        const there = (run: number) => clip(side ? textOf(c.a, c.runs[run].a0, c.runs[run].a1) : textOf(c.b, c.runs[run].b0, c.runs[run].b1));
        for (const t of m.tints) if (!big[t.run]) mark("tint", n, t.box, there(t.run) ? `${side ? "was" : "now"}: ${there(t.run)}` : side ? "added" : "removed");
        if (gaps) for (const g of m.gaps) mark("gap", n, { x: g.x, y: g.y, w: 0, h: g.h }, `${side ? "removed" : "added"}: ${there(g.run)}`);
      }
    };
  };
}

/** One page of a drawn PDF: `w`×`h` points at scale 1, `scale` pixels per point now, `shown` the scale its canvas was drawn at. */
type PageRec = { div: HTMLElement; page: pdfjs.PDFPageProxy; w: number; h: number; scale: number; shown: number; ver: number; task?: ReturnType<pdfjs.PDFPageProxy["render"]>; later?: ReturnType<NonNullable<Deco>>; first: boolean };
const pdfDocs = new Map<HTMLElement, { task: ReturnType<typeof pdfjs.getDocument>; doc: pdfjs.PDFDocumentProxy; io: IntersectionObserver; zoom: number; recs: PageRec[] }>();
const zooms = new Map<HTMLElement, number>(); // per PDF column, 1 = fit the column's width
/** Adds to a page (number, its element) what is known before it is drawn; may return what to add once it is
 * drawn. Positions are in points times the page's `--s` (see `at`), so a zoom moves them with no redrawing. */
type Deco = (page: number, div: HTMLElement) => ((page: pdfjs.PDFPageProxy) => Promise<void>) | undefined;

/** The style that puts an element on a page at `b`, in points from its top-left. The page's `--s` is the pixels per point. */
const at = (b: Partial<Box>) => Object.fromEntries(Object.entries({ left: b.x, top: b.y, width: b.w, height: b.h }).filter(([, v]) => v !== undefined).map(([k, v]) => [k, `calc(${v} * var(--s) * 1px)`]));

function fitPage(r: PageRec, scale: number) {
  r.scale = scale;
  r.div.dataset.scale = String(scale);
  r.div.style.setProperty("--s", String(scale));
  r.div.style.width = `${r.w * scale}px`;
  r.div.style.height = `${r.h * scale}px`;
}

/** Lays out every page of `pdf` in `col` at once as sized placeholders, with `deco`'s marks on
 * them, and draws a page only when it scrolls near the view: a 175-page thesis shows up as fast
 * as a 2-page note. */
async function renderPdf(current: () => boolean, col: HTMLElement, pdf: string, deco?: Deco) {
  const data = await invoke<ArrayBuffer>("read_pdf", { path: project!.path, pdf });
  const task = pdfjs.getDocument({ data: new Uint8Array(data) });
  const doc = await task.promise;
  const recs: PageRec[] = [];
  const zoom = zooms.get(col) ?? 1;
  const width = Math.max(col.clientWidth - 16, 300) * zoom; // a hidden column has no width yet
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const vp = page.getViewport({ scale: 1 });
    const div = document.createElement("div");
    div.className = "page";
    div.dataset.page = String(i);
    const r: PageRec = { div, page, w: vp.width, h: vp.height, scale: 0, shown: 0, ver: 0, first: true };
    fitPage(r, width / vp.width);
    r.later = deco?.(i, div);
    recs.push(r);
  }
  if (!current()) return void (zoomAnchor.delete(col), task.destroy()); // the place kept for this drawing is not the next one's
  const old = pdfDocs.get(col);
  const [top, left] = [col.scrollTop, col.scrollLeft];
  const wrap = document.createElement("div");
  wrap.className = "pages"; // one box to scale during a zoom gesture
  wrap.append(...recs.map((r) => r.div));
  col.replaceChildren(wrap);
  // keep the reader's place: where the anchor says, after a recompile the same scroll offset
  if (!keepAnchor(col)) [col.scrollTop, col.scrollLeft] = [top, left];
  if (old) (old.io.disconnect(), old.task.destroy()); // its drawn canvases are gone with the old pages
  const byDiv = new Map(recs.map((r) => [r.div as Element, r]));
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const r = byDiv.get(e.target);
        if (!r) continue;
        if (e.isIntersecting) {
          if (r.shown !== r.scale) drawPage(r).catch(() => {}); // a page that fails to draw stays blank, the rest still work
        } else releasePage(r);
      }
    },
    { root: col, rootMargin: "1500px 0px" },
  );
  recs.forEach((r) => io.observe(r.div));
  pdfDocs.set(col, { task, doc, io, zoom, recs });
  findRefresh(col);
}

/** Draws a page at its current scale. The canvas is made off the page and swapped in when it is done, so what was
 * there (stretched, if the scale changed) is never blank in between. The text layer and `later` come once. */
async function drawPage(r: PageRec) {
  const [scale, ver] = [r.scale, ++r.ver];
  const dpr = window.devicePixelRatio || 1;
  const canvas = document.createElement("canvas");
  canvas.width = r.w * scale * dpr;
  canvas.height = r.h * scale * dpr;
  r.task?.cancel(); // an older drawing of this page that nobody waits for
  const t = r.page.render({ canvas, viewport: r.page.getViewport({ scale: scale * dpr }) });
  r.task = t;
  await t.promise.catch(() => {}); // cancelled by a newer drawing
  if (r.ver !== ver) return;
  const was = r.div.querySelector(":scope > canvas");
  if (was) was.replaceWith(canvas);
  else r.div.prepend(canvas); // under the marks and note pins
  r.shown = scale;
  if (!r.first) return;
  r.first = false;
  try {
    // selectable text, in the page's own units: it follows `--s` and is never laid out again
    const layer = el("div", "textLayer");
    canvas.after(layer);
    await new pdfjs.TextLayer({ textContentSource: r.page.streamTextContent(), container: layer, viewport: r.page.getViewport({ scale: 1 }) }).render();
    layer.append(el("div", "endOfContent"));
  } catch {
    // a page whose text cannot be read is still drawn
  }
  await r.later?.(r.page); // a page whose text cannot be read keeps the marks it has
}

/** Frees a page's canvas when the page is far from the view (a canvas is megabytes); it is drawn again when it comes near. */
function releasePage(r: PageRec) {
  r.task?.cancel();
  r.ver++; // a drawing still in flight must not put its canvas back
  const c = r.div.querySelector<HTMLCanvasElement>(":scope > canvas");
  if (c) (c.width = 0, c.remove()); // width 0 lets the backing store go at once, not when the garbage collector gets to it
  r.shown = 0;
}

/** Sets every page of `col` to the column's width times its zoom, in place: nothing is loaded or built again. The
 * drawn canvases stay and stretch; the pages near the view are drawn again at the new size, the far ones when
 * they come near. Where the reader was (`zoomAnchor`, if set) stays under their eyes. */
function rescale(col: HTMLElement) {
  const d = pdfDocs.get(col);
  const wrap = col.querySelector<HTMLElement>(".pages");
  if (!d || !wrap) return;
  d.zoom = zooms.get(col) ?? 1;
  const width = Math.max(col.clientWidth - 16, 300) * d.zoom;
  for (const r of d.recs) {
    fitPage(r, width / r.w);
    d.io.unobserve(r.div); // observing again says who is near now
    d.io.observe(r.div);
  }
  wrap.style.transform = wrap.style.transformOrigin = ""; // the gesture's stand-in scaling ends where the real one begins
  keepAnchor(col);
}

/** Builds one version (or takes its PDF from the cache), finds the changes in it and shows it;
 * returns how long each step took, for the status line. */
async function showSide(s: Shown, side: 0 | 1): Promise<string> {
  const col = side ? $("pb") : $("pa");
  const rev = side ? s.b : s.a;
  const name = rev === "work" ? "the working tree" : rev.slice(0, 7);
  const note = (t: string, busy = false) => col.replaceChildren(el("div", busy ? "note busy" : "note", t));
  let t = performance.now();
  note(`Building ${name}…`, true);
  const args = { path: s.path, main: localStorage.getItem(`main:${s.path}`), engine: engineSel.value };
  // the working tree is built where the editor builds it, a commit in a folder of its own
  const b = rev === "work" ? await buildWork({ ...args, fast: false }) : await invoke<Build>("build_version", { ...args, sha: rev });
  // a past version may have had errors of its own: shown anyway, as Overleaf would
  const built = `${b.cached ? "cached" : "build"} ${secs(t)}${b.errors.length ? ` (${plural(b.errors.length)} in that version)` : ""}`;
  if (s.run !== cmpRun) return "";
  if (!b.pdf) {
    note(`${name} did not build:\n${b.errors.map((e) => `${e.file}:${e.line}: ${e.message}`).join("\n") || b.log}`);
    return `${built}, failed`;
  }
  note(`${b.cached ? "Cached PDF" : "Built"} · finding the changes in it…`, true);
  t = performance.now();
  // the lines to find: those the change has in this version, or the line next to it when it
  // has none here; and which changes each line is looked up for
  const want: [string, number[]][] = [];
  const owner = new Map<string, number[]>();
  s.changes.forEach((c, n) => {
    const file = side ? c.newFile : c.oldFile;
    if (!file) return;
    let f = want.findIndex((w) => w[0] === file);
    if (f < 0) f = want.push([file, []]) - 1;
    const lines = side ? c.add : c.del;
    for (const l of lines.length ? lines : [c.at[side]]) {
      const k = `${f}:${l}`;
      if (!owner.has(k)) (owner.set(k, []), want[f][1].push(l));
      owner.get(k)!.push(n);
    }
  });
  let spans: Span[] = [];
  let found = "";
  try {
    spans = await invoke<Span[]>("synctex_spans", { path: s.path, pdf: b.pdf, want });
    found = `marks ${secs(t)}`;
  } catch (e) {
    found = `no marks (${e})`; // the PDF is still worth showing
  }
  if (s.run !== cmpRun) return "";
  t = performance.now();
  await renderPdf(() => s.run === cmpRun, col, b.pdf, marker(s, side, spans, owner));
  if (s.run !== cmpRun) return "";
  s.built[side] = true;
  if (s.cur < 0) select(0);
  else reveal(col, s.cur);
  return `${built} · ${found} · show ${secs(t)}`;
}

refresh().then(checkAll).catch(oops);

// ---- personal notes on the PDF preview (saved in <project>/.overtree/notes.json) ----
let notes: Note[] = [];
let highlights: Highlight[] = [];
let previewPdf: string | null = null;
let previewMain: string | null = null; // the main file of the build that the preview shows
/** Whether a note or highlight belongs to the document in the preview (one without a main file: to any). */
const inDoc = (x: { main?: string }) => !x.main || x.main === previewMain;

let notesBroken = false;

/** Writes the open project's notes. `p` is the project the caller's notes came from: if another is open by now, the
 * lists in memory are not its notes any more and nothing is written. */
async function saveNotes(p = project) {
  if (!p || p !== project) return;
  if (notesBroken) throw new Error("notes.json could not be read, so new notes are not saved");
  await invoke("save_notes", { path: p.path, notes: [...notes, ...highlights] });
}

function drawNotes() {
  document.querySelector(".notepop")?.remove();
  drawHighlights();
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    page.querySelectorAll(".pin").forEach((e) => e.remove());
    const i = Number(page.dataset.page);
    for (const n of notes.filter((n) => n.page === i && inDoc(n))) {
      const b = document.createElement("button");
      b.className = "pin";
      b.dataset.id = n.id;
      Object.assign(b.style, at({ x: n.x, y: n.y })); // in points: a zoom moves it with no redrawing
      b.title = n.text;
      b.setAttribute("aria-label", `Note: ${n.text || "empty"}`);
      b.onclick = (e) => (e.stopPropagation(), openNote(n, page));
      page.append(b);
    }
  }
}

/** Popover editor for one note, inside its page. Empty text on Done deletes the note. */
function openNote(n: Note, page: HTMLElement) {
  document.querySelector(".notepop")?.remove();
  const pop = document.createElement("div");
  pop.className = "notepop";
  pop.style.left = `min(calc(${n.x} * var(--s) * 1px), calc(100% - 330px))`;
  pop.style.top = `calc(${n.y} * var(--s) * 1px + 18px)`;
  pop.innerHTML = `<textarea rows="4" aria-label="Note text" placeholder="Your note (only on this computer)"></textarea>
    <div class="row"><button class="src quiet"></button><span class="sp"></span><button class="send quiet" title="Put this note in the source as a comment above that line, for your co-authors: they get it when you push. The note itself goes.">To source</button><button class="del quiet">Delete</button><button class="ok primary">Done</button></div>`;
  const ta = pop.querySelector("textarea")!;
  ta.value = n.text;
  const src = pop.querySelector<HTMLButtonElement>(".src")!;
  src.hidden = !n.file;
  src.textContent = n.file ? `${n.file}:${n.line}` : "";
  src.title = "Show this place in the source";
  src.onclick = () => openFile(n.file!, n.line).catch(fail);
  const close = async (keep: boolean) => {
    n.text = ta.value.trim();
    if (!keep || !n.text) notes = notes.filter((x) => x !== n);
    drawNotes();
    await saveNotes().catch(fail);
  };
  const send = pop.querySelector<HTMLButtonElement>(".send")!;
  send.hidden = !n.file;
  send.onclick = async () => {
    if (!ta.value.trim()) return ta.focus();
    try {
      await openFile(n.file!, n.line);
      if (!addComment(ta.value.trim())) return; // the editor is held by a sync: the note stays
      await close(false);
    } catch (e) {
      fail(e);
    }
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(true);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(false);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) (e.preventDefault(), e.stopPropagation(), close(true));
  };
  pop.onclick = pop.ondblclick = (e) => e.stopPropagation();
  page.append(pop);
  ta.focus();
}

/** A note at (`x`, `y`) points of `page`, open for typing. */
function newNote(page: HTMLElement, x: number, y: number) {
  const n: Note = { id: crypto.randomUUID(), page: Number(page.dataset.page), x, y, text: "", created: Date.now(), main: previewMain ?? undefined };
  notes.push(n);
  drawNotes();
  openNote(n, page);
  // which source line is under the note, so the note can jump there later
  const p = project;
  invoke<[string, number] | null>("synctex_edit", { path: project!.path, pdf: previewPdf, page: n.page, x: n.x, y: n.y })
    .then(async (hit) => {
      if (!hit) return;
      [n.file, n.line] = hit;
      // remember which box of that line the note sits on, so it can follow the text later
      const boxes = await lineBoxes(previewPdf!, n.file, n.line);
      const near = nearest(boxes, n);
      if (near) [n.k, n.dy] = [boxes.indexOf(near), n.y - near.y];
      const src = document.querySelector<HTMLButtonElement>(".notepop .src");
      if (src) (src.hidden = false), (src.textContent = `${n.file}:${n.line}`);
      const send = document.querySelector<HTMLButtonElement>(".notepop .send");
      if (send) send.hidden = false;
      if (n.text) saveNotes(p).catch(fail);
    })
    .catch(() => {});
}

const CTX = 8;
/** The printed words just before and just after the selected one, read from the page's text layer. Ranges, not
 * offsets: WebKit's double-click may put the selection's ends on elements rather than inside text. */
function printedContext(range: Range, layer: Element): [string[], string[]] {
  const side = (from: [Node, number], to: [Node, number]) => {
    const r = document.createRange();
    r.setStart(...from);
    r.setEnd(...to);
    const f = r.cloneContents();
    const leaves = [...f.querySelectorAll("span")].filter((x) => !x.querySelector("span"));
    return words(leaves.length ? leaves.map((x) => x.textContent).join(" ") : (f.textContent ?? ""));
  };
  return [side([layer, 0], [range.startContainer, range.startOffset]).slice(-CTX), side([range.endContainer, range.endOffset], [layer, layer.childNodes.length]).slice(0, CTX)];
}

// double-click a word: its place in the source, the same way ⌘-click finds it. ⌥-double-click leaves a note instead.
$("pdf").addEventListener("dblclick", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || !previewPdf || !project) return;
  const sel = getSelection();
  const range = sel?.rangeCount && sel.anchorNode && $("pdf").contains(sel.anchorNode) ? sel.getRangeAt(0) : null; // the double click selected the word
  const word = range?.toString().trim() ?? "";
  // how far along its printed line the word is: of several equal words in the source line, the one about there
  let at = 0.5;
  let ctx: [string[], string[]] = [[], []];
  const layer = page.querySelector(":scope > .textLayer");
  if (range && layer && word) {
    const w = range.getBoundingClientRect();
    const same = [...layer.querySelectorAll("span:not(.markedContent)")].map((x) => x.getBoundingClientRect()).filter((q) => q.width > 0 && Math.abs(q.top + q.height / 2 - (w.top + w.height / 2)) < w.height * 0.4);
    const [l, r] = [Math.min(...same.map((q) => q.left)), Math.max(...same.map((q) => q.right))];
    if (r > l) at = Math.min(1, Math.max(0, ((w.left + w.right) / 2 - l) / (r - l)));
    ctx = printedContext(range, layer);
  }
  sel?.removeAllRanges();
  selbar.hidden = true;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const [x, y] = [(e.clientX - r.left) / sc, (e.clientY - r.top) / sc];
  if (e.altKey) return newNote(page, x, y);
  sourceAt(Number(page.dataset.page), x, y, bareWord(word))
    .then(async (hit) => {
      if (!hit) return status("No source line for this spot: TeX made this part itself");
      await openFile(hit[0], hit[1]);
      const line = view.state.doc.line(Math.min(hit[1], view.state.doc.lines));
      // a footnote mark sticks to its word in the PDF's text ("simulator2", "2CARLA"); see `bareWord`
      const [w, col] = pickInLine(line.text, word, at, ctx);
      if (col >= 0) jump(line.number, col, w.length);
      flash(line.from);
    })
    .catch(fail);
});

/** The source line printed at (x, y) of the preview. SyncTeX (LuaTeX's especially) answers line 0 or a wrong line
 * for some spots, a footnote's first words or a footnote mark, so the line is asked for at several spots along the
 * printed line; the answer whose source line holds `word` wins, else the commonest. */
async function sourceAt(page: number, x: number, y: number, word = ""): Promise<[string, number] | null> {
  const pdf = previewPdf!;
  const xs = [0, -12, 12, -30, 30, -60, 60, -120, 120].map((d) => x + d).filter((v) => v > 0);
  const got = await Promise.all(xs.map((px) => invoke<[string, number] | null>("synctex_edit", { path: project!.path, pdf, page, x: px, y }).catch(() => null)));
  const ranked = rankSources(got, (f) => texFiles.includes(f));
  return chooseSource(ranked, word, async (h) => ((h[0] === file ? view.state.doc.toString() : await invoke<string>("read_file", { path: project!.path, rel: h[0] }).catch(() => "")).split("\n")[h[1] - 1] ?? ""));
}

// ⌘-click in the preview opens the source of what was clicked
$("pdf").addEventListener("click", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!(e.metaKey || e.ctrlKey) || !page || !previewPdf || !project) return;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  sourceAt(Number(page.dataset.page), (e.clientX - r.left) / sc, (e.clientY - r.top) / sc)
    // the table of contents and the like come from files TeX wrote itself
    .then((hit) => (hit ? openFile(...hit) : status("No source line for this spot: TeX made this part itself")))
    .catch(fail);
});

// ---- highlights: select text in the preview, keep it marked ----
const selbar = $("selbar");

/** The user's selection when it is text of the edit view's PDF. */
function pdfSelection() {
  const sel = getSelection();
  const [a, f] = [sel?.anchorNode, sel?.focusNode];
  const ok = sel && !sel.isCollapsed && sel.rangeCount && a && f && $("pdf").contains(a) && $("pdf").contains(f) && !$("work").hidden && !$("edit").hidden;
  return ok ? sel.getRangeAt(0) : null;
}

/** The little "Highlight" button, by the end of the selection, once the mouse is up. */
function offerHighlight() {
  const range = pdfSelection();
  const last = range && [...range.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1).pop();
  selbar.hidden = !last;
  if (!last) return;
  selbar.style.left = `${Math.max(8, Math.min(last.right, innerWidth - 260))}px`;
  selbar.style.top = `${Math.min(last.bottom + 6, innerHeight - 48)}px`;
}
document.addEventListener("pointerup", () => setTimeout(offerHighlight));
document.addEventListener("selectionchange", () => getSelection()?.isCollapsed && (selbar.hidden = true));
$("pdf").addEventListener("scroll", () => (selbar.hidden = true), { passive: true });
selbar.addEventListener("pointerdown", (e) => e.preventDefault()); // keep the selection
$("hlbtn").onclick = () => highlightSelection();
// a note where the selection starts, open for typing
$("notebtn").onclick = () => {
  const range = pdfSelection();
  const first = range && [...range.getClientRects()].find((r) => r.width >= 1 && r.height >= 1);
  const page = first && document.elementFromPoint(first.left + 1, first.top + first.height / 2)?.closest<HTMLElement>(".page");
  if (!first || !page || !previewPdf) return;
  const [pr, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  newNote(page, (first.left - pr.left) / sc, (first.top - pr.top) / sc);
};
// pdf.js's trick: while the mouse is down, the end of the text layer covers the page, so that dragging over the gaps
// between lines keeps the selection going instead of jumping
document.addEventListener("pointerdown", (e) => (e.target as Element).closest?.(".textLayer")?.classList.add("selecting"));
for (const ev of ["pointerup", "pointercancel"]) document.addEventListener(ev, () => document.querySelectorAll(".textLayer.selecting").forEach((l) => l.classList.remove("selecting")));

/** Keeps the selected text of the PDF marked: one highlight per page it touches. */
function highlightSelection() {
  const range = pdfSelection();
  if (!range) return false;
  const made: Highlight[] = [];
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    const layer = page.querySelector<HTMLElement>(":scope > .textLayer");
    if (!layer || !range.intersectsNode(layer)) continue;
    const part = document.createRange(); // the part of the selection on this page
    part.selectNodeContents(layer);
    if (range.compareBoundaryPoints(Range.START_TO_START, part) > 0) part.setStart(range.startContainer, range.startOffset);
    if (range.compareBoundaryPoints(Range.END_TO_END, part) < 0) part.setEnd(range.endContainer, range.endOffset);
    const [pr, sc] = [page.getBoundingClientRect(), Number(page.dataset.scale)];
    const boxes = [...part.getClientRects()].filter((r) => r.width >= 1 && r.height >= 1 && r.height < pr.height / 2).map((r) => ({ x: (r.left - pr.left) / sc, y: (r.top - pr.top) / sc, w: r.width / sc, h: r.height / sc }));
    const copy = part.cloneContents();
    copy.querySelectorAll("br").forEach((b) => b.replaceWith(" "));
    const text = (copy.textContent ?? "").replace(/\s+/g, " ").trim();
    if (boxes.length && text) made.push({ kind: "highlight", id: crypto.randomUUID(), page: Number(page.dataset.page), rects: lines(boxes), text, color: "#ffd400", created: Date.now(), main: previewMain ?? undefined, ctx: printedContext(part, layer) });
  }
  if (!made.length) return false;
  highlights.push(...made);
  getSelection()?.removeAllRanges();
  selbar.hidden = true;
  drawHighlights();
  saveNotes().catch(fail);
  return true;
}

/** Draws the saved highlights on the edit view's pages, in points, so a zoom needs no redrawing. */
function drawHighlights() {
  for (const page of $("pdf").querySelectorAll<HTMLElement>(".page")) {
    page.querySelector(":scope > .hls")?.remove();
    const mine = highlights.filter((h) => h.page === Number(page.dataset.page) && inDoc(h));
    if (!mine.length) continue;
    const layer = el("div", "hls");
    for (const h of mine)
      for (const r of h.rects) {
        const m = el("div", h.note ? "hl noted" : "hl");
        m.style.background = safeColor(h.color); // the notes file may be written by a document
        m.title = h.note ?? "";
        m.dataset.id = h.id;
        Object.assign(m.style, at(r));
        layer.append(m);
      }
    page.append(layer);
  }
  renderMenu();
}

// a click (no drag) on a highlight asks what to do with it; the layer lets every click through, so the text under it stays selectable
$("pdf").addEventListener("click", (e) => {
  const page = (e.target as HTMLElement).closest<HTMLElement>(".page");
  if (!page || e.metaKey || e.ctrlKey || !getSelection()?.isCollapsed) return;
  const r = page.getBoundingClientRect();
  const sc = Number(page.dataset.scale);
  const [x, y] = [(e.clientX - r.left) / sc, (e.clientY - r.top) / sc];
  const h = highlights.find((h) => inDoc(h) && h.page === Number(page.dataset.page) && h.rects.some((b) => x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h));
  if (h) openHighlight(h, page);
});

/** The note popover's little brother for a highlight: add a note to it, or remove it. */
function openHighlight(h: Highlight, page: HTMLElement) {
  document.querySelector(".notepop")?.remove();
  const pop = el("div", "notepop");
  pop.style.left = `min(calc(${h.rects[0].x} * var(--s) * 1px), calc(100% - 330px))`;
  pop.style.top = `calc(${h.rects[0].y + h.rects[0].h} * var(--s) * 1px + 6px)`;
  pop.innerHTML = `<q class="quote"></q><textarea rows="3" aria-label="Note" placeholder="Your note on this text (only on this computer)"></textarea>
    <div class="row"><span class="sp"></span><button class="add quiet">Add note</button><button class="del quiet">Remove</button><button class="ok primary">Done</button></div>`;
  pop.querySelector(".quote")!.textContent = h.text.length > 160 ? `${h.text.slice(0, 160)}…` : h.text;
  const ta = pop.querySelector("textarea")!;
  const add = pop.querySelector<HTMLButtonElement>(".add")!;
  ta.value = h.note ?? "";
  ta.hidden = add.hidden = !!h.note;
  ta.hidden = !h.note;
  add.onclick = () => ((ta.hidden = false), (add.hidden = true), ta.focus());
  const close = async (remove: boolean) => {
    if (remove) highlights = highlights.filter((x) => x !== h);
    else h.note = ta.value.trim() || undefined;
    pop.remove();
    drawHighlights();
    await saveNotes().catch(fail);
  };
  pop.querySelector<HTMLButtonElement>(".ok")!.onclick = () => close(false);
  pop.querySelector<HTMLButtonElement>(".del")!.onclick = () => close(true);
  ta.onkeydown = (e) => {
    if (e.key === "Escape" || (e.key === "Enter" && e.metaKey)) (e.preventDefault(), e.stopPropagation(), close(false));
  };
  pop.onclick = pop.ondblclick = (e) => e.stopPropagation();
  page.append(pop);
  if (h.note) ta.focus();
}

// ---- the highlights menu: every highlight and note of the project, in a list over the PDF ----
type Entry = { id: string; page: number; y: number; created: number; text: string; note?: string; hl?: Highlight; n?: Note };
const hlpanel = $("hlpanel");
const entries = (): Entry[] =>
  [
    ...highlights.filter(inDoc).map((h) => ({ id: h.id, page: h.page, y: h.rects[0]?.y ?? 0, created: h.created, text: h.text, note: h.note, hl: h })),
    ...notes.filter(inDoc).map((n) => ({ id: n.id, page: n.page, y: n.y, created: n.created, text: n.text, n })),
  ].sort((a, b) => a.page - b.page || a.y - b.y);
const day = (t: number) => new Date(t).toLocaleDateString("sv"); // 2026-12-21

/** The count on the menu's button, and the list itself when it is open. Called wherever highlights or notes are drawn. */
function renderMenu() {
  const all = entries();
  $("hlcount").textContent = String(all.length);
  $("hlcount").hidden = !all.length; // a badge that says 0 is only noise
  if (hlpanel.hidden) return;
  $("hltools").hidden = !all.length; // nothing to filter or to copy yet
  const show = $<HTMLSelectElement>("hlshow").value;
  const rows = all.filter((x) => (show === "hl" ? x.hl : show === "note" ? x.n : true));
  const act = (label: string, title: string, on: () => void) => Object.assign(el("button", "quiet", label), { title, onclick: (e: Event) => (e.stopPropagation(), on()) });
  $("hllist").replaceChildren(
    ...(rows.length
      ? rows.map((x) => {
          const li = el("li", "hli");
          const sw = el("i", x.hl ? "swatch" : "swatch pin");
          if (x.hl) sw.style.background = safeColor(x.hl.color);
          const body = el("div");
          body.append(el("div", "meta", `${x.hl ? "Highlight" : "Note"} · page ${x.page} · ${day(x.created)}${x.n?.file ? ` · ${x.n.file}:${x.n.line}` : ""}`));
          const text = x.text.length > 220 ? `${x.text.slice(0, 220)}…` : x.text;
          body.append(el("div", "q", text || "(empty note)"));
          if (x.note) body.append(el("div", "n", x.note));
          const acts = el("div", "acts");
          acts.append(act(x.hl ? (x.note ? "Edit note" : "Add note") : "Edit", "Show it in the PDF and edit its note", () => goTo(x, true)), act("Remove", "Delete it", () => removeEntry(x)));
          li.append(sw, body, acts);
          li.onclick = () => goTo(x);
          return li;
        })
      : [el("li", "none", all.length ? "Nothing of this kind." : "Nothing yet. Select text in the PDF, then choose Highlight (⇧⌘H) or Note.")]),
  );
}

function removeEntry(x: Entry) {
  if (x.hl) (highlights = highlights.filter((h) => h !== x.hl)), drawHighlights();
  else (notes = notes.filter((n) => n !== x.n)), drawNotes();
  saveNotes().catch(fail);
}

/** Scrolls the PDF to the entry, flashes it, and with `edit` opens its note. */
async function goTo(x: Entry, edit = false) {
  const wasFolded = $("pdfpane").classList.contains("folded");
  editSplit.reveal($("pdfpane"));
  if (wasFolded) await new Promise((r) => setTimeout(r, 300)); // the pane is refitted to its width first
  const col = $("pdf");
  const marks = [...col.querySelectorAll<HTMLElement>(`[data-id="${CSS.escape(x.id)}"]`)];
  if (!marks[0]) return status("Compile first: there is no PDF to point at", true);
  const far = Math.abs(marks[0].getBoundingClientRect().top - col.getBoundingClientRect().top) > col.clientHeight * 3;
  marks[0].scrollIntoView({ block: "center", behavior: far ? "auto" : "smooth" });
  marks.forEach((m) => {
    m.classList.remove("flash");
    void m.offsetWidth; // restart the animation
    m.classList.add("flash");
  });
  if (edit) {
    const page = marks[0].closest<HTMLElement>(".page")!;
    if (x.hl) openHighlight(x.hl, page);
    else openNote(x.n!, page);
  }
}

/** All of it as Markdown: a heading per page, a quote per highlight with its note under it, a bullet per note. */
function menuText() {
  const out = [`# Highlights and notes: ${project!.name}`];
  let page = 0;
  for (const x of entries()) {
    if (x.page !== page) out.push("", `## Page ${(page = x.page)}`);
    if (x.hl) out.push("", `> ${x.text}`, ...(x.note ? ["", `Note: ${x.note}`] : []));
    else out.push("", `- Note${x.n?.file ? ` (${x.n.file}:${x.n.line})` : ""}: ${x.text || "(empty)"}`);
  }
  return `${out.join("\n")}\n`;
}

$("hlmenu").onclick = () => {
  hlpanel.hidden = !hlpanel.hidden;
  $("hlmenu").setAttribute("aria-pressed", String(!hlpanel.hidden));
  renderMenu();
  refitPdfs(); // the PDF column is shorter or taller now; its pages keep their width
};
$("hlshow").onchange = renderMenu;
$("hlcopy").onclick = async () => {
  const text = menuText();
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    // no clipboard access for the page: select it in a scratch field and copy as the browser did before
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
  status(`Copied ${entries().length} highlights and notes as text`);
};

/** After a rebuild, puts each highlight on its text again, wherever the text has moved to; one whose text is gone stays. */
async function reanchorHighlights(live: () => boolean) {
  const d = pdfDocs.get($("pdf"));
  const mine = highlights.filter(inDoc); // another document's highlights say nothing about this one's pages
  if (!d || !mine.length) return;
  const pages = await pageTexts(d.doc);
  if (!live()) return;
  let moved = false;
  for (const h of mine) {
    // its printed neighbours, as they were when it was made: a place with none of them is not where it went, say
    // after its words were deleted and the same words stand elsewhere; it stays then
    const ctx = Array.isArray(h.ctx) && h.ctx.length === 2 && h.ctx.every((c) => Array.isArray(c) && c.every((w) => typeof w === "string")) ? h.ctx : undefined; // the file is not ours alone
    const now = locate(pages, h.text, h.page, h.rects[0].y, glyph, ctx, { minShared: 3 });
    if (!now) continue;
    const rects = lines(now.boxes);
    const same = now.page === h.page && rects.length === h.rects.length && rects.every((b, k) => ["x", "y", "w", "h"].every((c) => Math.abs(b[c as keyof Box] - h.rects[k][c as keyof Box]) < 1));
    if (same) continue;
    [h.page, h.rects, moved] = [now.page, rects, true];
  }
  if (moved) (drawHighlights(), await saveNotes());
}

/** Shows where the cursor's line is printed in the preview, as of the last build. */
async function findInPdf() {
  editSplit.reveal($("pdfpane"));
  if (!previewPdf) return status("Compile first: there is no PDF to find the line in", true);
  const line = view.state.doc.lineAt(view.state.selection.main.head).number;
  const b = (await lineBoxes(previewPdf, file, line))[0];
  const page = b && $("pdf").querySelector<HTMLElement>(`.page[data-page="${b.page}"]`);
  if (!page) return status(`Line ${line} of ${file} prints nothing in the PDF`);
  const sc = Number(page.dataset.scale);
  const m = el("div", "here");
  Object.assign(m.style, { left: `${b.x * sc}px`, top: `${b.y * sc}px`, width: `${b.w * sc}px`, height: `${b.h * sc}px` });
  page.append(m);
  m.scrollIntoView({ block: "center" });
  setTimeout(() => m.remove(), 1500);
}
$("topdf").onclick = () => (view.focus(), findInPdf().catch(fail)); // the cursor stays where the typing goes on

// selecting text in the editor marks where it is printed: SyncTeX finds the line's spot, the PDF's own text the words
let selTimer = 0;
let selRun = 0;
function selectionMoved() {
  clearTimeout(selTimer);
  selTimer = window.setTimeout(() => showSelection().catch(() => {}), 250);
}
async function showSelection() {
  const run = ++selRun;
  const col = $("pdf");
  col.querySelectorAll(".selmark").forEach((e) => e.remove());
  const r = view.state.selection.main;
  const d = pdfDocs.get(col);
  if (r.empty || !previewPdf || !d || $("pdfpane").classList.contains("folded")) return;
  // a footnote's words print at the page's foot, not between the words around them: each part is found on its own
  const parts = printedParts(view.state.sliceDoc(Math.max(0, r.from - 2000), r.from), view.state.sliceDoc(r.from, Math.min(r.to, r.from + 2000)))
    .map(sourceText)
    .filter((t) => t.replace(/\s/g, "").length >= 2);
  if (!parts.length) return;
  // the selection may begin on a line that prints nothing (a comment, \label): the first of its lines that does
  const l0 = view.state.doc.lineAt(r.from).number;
  const ls = Array.from({ length: Math.min(view.state.doc.lineAt(r.to).number - l0, 12) + 1 }, (_, k) => l0 + k);
  const b = (await linesBoxes(previewPdf, file, ls)).find((x) => x.length)?.[0];
  if (!b || run !== selRun) return;
  // its neighbours in the source pick the right one of several equal words (one in a footnote, say)
  const near = (a: number, z: number) => words(sourceText(dropNotes(view.state.sliceDoc(a, z))));
  const ctx: [string[], string[]] = [near(Math.max(0, r.from - 800), r.from).slice(-CTX), near(r.to, r.to + 800).slice(0, CTX)];
  const pages = await pageTexts(d.doc);
  if (run !== selRun) return;
  const hits = parts.map((t) => locate(pages, t, b.page, b.y, glyph, ctx, { near: 2 })).filter((h) => h !== null);
  const marks = (hits.length ? hits.map((h) => [h.page, lines(h.boxes)] as const) : [[b.page, [b]] as const]).flatMap(([n, boxes]) => {
    const page = col.querySelector<HTMLElement>(`.page[data-page="${n}"]`);
    return page
      ? boxes.map((x) => {
          const m = el("div", "selmark");
          Object.assign(m.style, at(x));
          page.append(m);
          return m;
        })
      : [];
  });
  if (!marks.length) return;
  const [c, m] = [col.getBoundingClientRect(), marks[0].getBoundingClientRect()];
  if (m.top < c.top || m.bottom > c.bottom) marks[0].scrollIntoView({ block: "center" }); // only when it is out of view
}

// ---- ⇧⌘F: search every text file of the project ----
type FoundLine = { file: string; line: number; before: string; hit: string; after: string; col: number };
const psq = $<HTMLInputElement>("psq");
let psRun = 0; // a search that a newer one replaced is dropped
let psTimer = 0;

function openSearch() {
  if (!project) return;
  editSplit.reveal($("editpane")); // the search and its results live over the editor
  const { from, to } = view.state.selection.main;
  const sel = view.state.sliceDoc(from, to);
  if (sel && sel.length <= 100 && !sel.includes("\n")) psq.value = sel;
  $("psearch").hidden = false;
  psq.focus();
  psq.select();
  findAll().catch(fail);
}
function closeSearch() {
  psRun++;
  $("psearch").hidden = true;
  view.focus();
}
async function findAll() {
  const [run, p, q] = [++psRun, project, psq.value];
  const list = $("psl");
  if (!p || !q) return void (list.replaceChildren(), ($("psn").textContent = ""));
  await save().catch(() => {}); // the search reads the disk: what was typed counts too
  const r = await invoke<{ hits: FoundLine[]; capped: boolean }>("search_project", { path: p.path, query: q });
  if (run !== psRun) return;
  const files = new Set(r.hits.map((h) => h.file)).size;
  $("psn").textContent = !r.hits.length ? "No matches" : r.capped ? `First ${r.hits.length} matches; more are not shown` : `${r.hits.length} line${r.hits.length === 1 ? "" : "s"} in ${files} file${files === 1 ? "" : "s"}`;
  list.replaceChildren(
    ...r.hits.map((h, i) => {
      const b = el("button", i ? "hit" : "hit on");
      const snip = el("span", "snip");
      snip.append(h.before, Object.assign(document.createElement("mark"), { textContent: h.hit }), h.after);
      b.append(el("span", "where", `${h.file}:${h.line}`), snip);
      b.onclick = () => openFile(h.file, h.line, h.col, h.hit.length).catch(fail);
      return b;
    }),
  );
}
psq.oninput = () => {
  clearTimeout(psTimer);
  psTimer = window.setTimeout(() => findAll().catch(fail), 200);
};
$("psearch").onkeydown = (e) => {
  const rows = [...$("psl").querySelectorAll<HTMLElement>(".hit")];
  const on = rows.findIndex((r) => r.classList.contains("on"));
  if (e.key === "Escape") (e.preventDefault(), closeSearch());
  else if (e.target === psq && (e.key === "ArrowDown" || e.key === "ArrowUp") && rows.length) {
    e.preventDefault();
    rows[on]?.classList.remove("on");
    const to = rows[(on + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length];
    to.classList.add("on");
    to.scrollIntoView({ block: "nearest" });
  } else if (e.target === psq && e.key === "Enter") (e.preventDefault(), rows[Math.max(on, 0)]?.click());
};
$("psx").onclick = closeSearch;
$("findall").onclick = openSearch;

async function lineBoxes(pdf: string, file: string, line: number) {
  return (await linesBoxes(pdf, file, [line]))[0];
}

/** The boxes of each of `lines` of `file` (one call to SyncTeX for all of them), sorted by page and height. */
async function linesBoxes(pdf: string, file: string, lines: number[]) {
  const r = await invoke<Rect[]>("synctex_boxes", { path: project!.path, pdf, file, lines });
  return lines.map((l) => r.filter((b) => b.line === l).sort((a, b) => a.page - b.page || a.y - b.y));
}

function nearest(boxes: Rect[], n: Note) {
  const same = boxes.filter((b) => b.page === n.page);
  return same.sort((a, b) => Math.abs(a.y + a.h / 2 - n.y) - Math.abs(b.y + b.h / 2 - n.y))[0];
}

/** After a rebuild, moves each note to where its source line landed now (text above it may
 * have grown or shrunk). Notes without a source line, e.g. on a figure, stay put. */
async function reanchorNotes(pdf: string, live: () => boolean) {
  let moved = false;
  const anchored = notes.filter((n) => inDoc(n) && n.file && n.line && n.k !== undefined);
  // one SyncTeX call per file, with every line of its notes
  const found = new Map<string, Rect[]>();
  for (const f of new Set(anchored.map((n) => n.file!))) {
    const ls = [...new Set(anchored.filter((n) => n.file === f).map((n) => n.line!))];
    const boxes = await linesBoxes(pdf, f, ls);
    if (!live()) return;
    ls.forEach((l, i) => found.set(`${f}:${l}`, boxes[i]));
  }
  for (const n of anchored) {
    const boxes = found.get(`${n.file}:${n.line}`)!;
    const b = boxes[Math.min(n.k!, boxes.length - 1)];
    if (!b) continue;
    const y = b.y + (n.dy ?? 0);
    if (b.page !== n.page || Math.abs(y - n.y) > 0.5) {
      n.page = b.page;
      n.y = y;
      moved = true;
    }
  }
  if (moved) await saveNotes();
}

/** After a build, in the background: notes and highlights follow their text, then the pins are drawn again.
 * Stops when another build or project has taken the preview meanwhile. */
async function reanchor(p: Project, run: number, pdf: string) {
  const live = () => p === project && run === pdfRun;
  await reanchorNotes(pdf, live).catch(() => {}); // keep notes where they were if SyncTeX fails
  await reanchorHighlights(live).catch(() => {});
  if (live() && !document.querySelector(".notepop")) drawNotes(); // a note being typed would be closed unsaved
}

// ---- git: one Sync commits what changed, merges the co-authors' commits and pushes ----
const gitChip = $<HTMLButtonElement>("gitstate");
const syncBtn = $<HTMLButtonElement>("gsync");
let git: GitState | null = null; // as last read; null until then, and where the folder is no repository
let syncing = false;
let fetching: Promise<unknown> = Promise.resolve(); // the fetch in the background; a sync waits for it, two would fight over the same refs
let fetchedAt = 0;
const FETCH_EVERY = 5 * 60_000; // back in the window after this long, the server is asked again: there is no Fetch button

/** The chip beside Sync: the branch, then what a sync would do. Nothing to do is not spelled out in zeros. */
function paintGit(s: GitState) {
  git = s;
  const arrows = el("span");
  if (s.ahead) arrows.append(`↑${s.ahead}`);
  if (s.behind) arrows.append(s.ahead ? " " : "", el("span", "theirs", `↓${s.behind}`)); // the one part that is news
  const bits = s.merging
    ? [el("span", "error", "unfinished merge")]
    : [s.upstream ? "" : "local only", arrows.textContent ? arrows : "", s.changed ? `${s.changed} changed` : ""].filter(Boolean);
  gitChip.replaceChildren(s.branch, ...(bits.length ? bits : ["up to date"]).flatMap((b) => [" · ", b]));
  gitChip.disabled = syncing || (!s.merging && !s.changed); // the commit message, or during a merge the way to undo it
  syncBtn.disabled = syncing;
  gitChip.title = s.merging
    ? "The merge with your co-authors' commits stopped at a conflict. In each conflict choose Keep mine, Keep theirs or Keep both (or edit the text and delete its <<<<<<<, ======= and >>>>>>> lines), then Sync. Click here to undo the merge instead."
    : s.changed
      ? "Read or edit the message your changes are committed with. Sync writes one by itself."
      : "Branch · ↑ your commits the server lacks · ↓ co-authors' commits you lack, as of the last check";
}

async function refreshGit(fetchFirst = false) {
  const p = project;
  if (!p) return;
  try {
    if (fetchFirst && !syncing) {
      fetchedAt = Date.now();
      if (!git) gitChip.textContent = "checking…";
      await (fetching = invoke("git_run", { path: p.path, action: "fetch" }).catch(() => {})); // offline is fine
    }
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (isOpen(p)) paintGit(s);
  } catch (e) {
    if (!isOpen(p)) return;
    git = null;
    gitChip.textContent = "not a git repo?";
    gitChip.title = String(e);
    gitChip.disabled = syncBtn.disabled = true;
  }
}

/** A sync can delete the open file. Left in the editor, the next keystroke would save it back: show the main file instead (or nothing).
 * Says what it did, or nothing. */
async function closeIfGone(files: string[]) {
  const gone = file;
  if (!gone || files.includes(gone) || (await invoke("read_file", { path: project!.path, rel: gone }).then(() => true, () => false))) return "";
  const main = localStorage.getItem(mainKey());
  const next = main && files.includes(main) ? await invoke<string>("read_file", { path: project!.path, rel: main }).catch(() => null) : null;
  if (file !== gone) return ""; // the user opened something else meanwhile
  dirty = false; // what was typed into a deleted file is not saved back
  if (next !== null) show(main!, next);
  else show("", "");
  showDiagnostics();
  return `The sync deleted ${gone}${next !== null ? `; showing ${main}` : ""}`;
}

/** After git rewrote files (a merge, an undone one): the open file as it is on disk now, the files it brought or
 * took away, and what happens to an open file that is gone. If the user typed meanwhile, the next save asks which
 * version of the open file to keep. Says what it did to the open file, or nothing. */
async function afterGit(p: Project) {
  await fromDisk();
  index = null; // their labels and keys
  const now = await invoke<{ files: string[] }>("list_tex", { path: p.path }).catch(() => null);
  if (!now || !isOpen(p)) return "";
  if (String(now.files) !== String(texFiles)) (buildTree((texFiles = now.files)), markActive());
  return closeIfGone(now.files);
}

let restored: { path: string; message: string } | null = null; // set by a restore, until the next sync has committed it

/** The message a sync commits with when the user wrote none: made from what changed since the commit `head`. */
async function autoMessage(p: Project, head: string) {
  if (restored?.path === p.path) return restored.message; // the sync that commits a restore says so
  try {
    const [files, outline] = await Promise.all([
      invoke<FileDiff[]>("diff_tex", { path: p.path, a: head, b: "work" }),
      invoke<Heading[]>("outline", { path: p.path, rev: "work", main: localStorage.getItem(`main:${p.path}`) }).catch(() => [] as Heading[]), // without it the message goes by file
    ]);
    return commitMessage(files, outline);
  } catch {
    return "Update"; // a project without a first commit, say: the sync matters more than its message
  }
}

/** Sync: saves, commits what changed (with `message`, or one made from the changes), merges what the co-authors
 * pushed, pushes. The backend does it in three steps: the editor is held only for the middle one, which rewrites
 * files; the wait for the server, before and after it, leaves it free. */
// shortcut: the autosave is not held back while git merges. A save that lands before the merge makes git refuse
// it ("Sync again"), one that lands after it meets the disk guard; hold saves for the merge itself if the gap
// between that guard's check and its write ever bites
async function sync(message?: string, settled = "") { // `settled`: the words of conflicting paragraphs were merged just now, and this is the sync that finishes the merge
  const p = project;
  if (!p || syncing) return;
  syncing = true;
  syncBtn.disabled = gitChip.disabled = true;
  status("Syncing…");
  const hold = (on: boolean) => view.dispatch({ effects: lockSlot.reconfigure(EditorState.readOnly.of((locked = on))) });
  const step = (action: string, done: string) => invoke<string>("git_run", { path: p.path, action, message, done });
  let said = ""; // what the sync did, shown again when the build after it has nothing to say
  let resume = ""; // set when a stopped merge was settled by merging words: sync again, which finishes it
  try {
    await save();
    await fetching;
    const s = await invoke<GitState>("git_state", { path: p.path });
    if (!message?.trim() && s.changed && !s.merging) message = await autoMessage(p, s.head);
    let done = await step("sync-fetch", "");
    // the merge rewrites files, and typing then would be saved over their merged text: held until they are read back
    hold(true);
    const merged = await save()
      .then(() => step("sync-merge", done)) // commits first what was typed while the server answered
      .then((d) => ({ d }), (e) => ({ e }));
    let note = "";
    try {
      if (isOpen(p)) note = await afterGit(p);
    } finally {
      hold(false);
    }
    if ("e" in merged) throw merged.e;
    done = merged.d;
    said = await step("sync-push", done);
    [syncFails, retryAt] = [0, 0]; // a sync that went through, by hand too, ends auto-sync's waiting after a failure
    if (note) said += `. ${note}`;
    if (settled) said = `${settled}. ${said}`;
    status(said, !!note);
  } catch (e) {
    const err = String(e);
    if (err.startsWith("AUTH_REQUIRED:")) {
      const [host, why] = err.slice("AUTH_REQUIRED:".length).split(":");
      // the field names its host itself: a label beside it left the field 70 px wide in a 1000 pt window
      Object.assign($<HTMLInputElement>("gtok"), { placeholder: `Token for ${host}`, title: `Token for ${host}` }).dataset.host = host;
      $("gitgroup").hidden = true;
      $("gtokform").hidden = false;
      $("gtok").focus();
      status(
        why === "rejected"
          ? "Not synced: the server rejected the saved token"
          : why === "forbidden"
            ? "Not synced: the server refused access (403). The project may be read-only for you, or the token may not be allowed to write"
            : "Not synced: the server wants a token",
        true,
      );
    } else if (err.startsWith("CONFLICT:")) {
      if (isOpen(p)) {
        // the blocks whose words merge cleanly are settled here; only the rest is left to the user. Once, not again after the sync it starts
        const words = settled ? null : await mergeWords(p, err.slice("CONFLICT:".length), hold).catch(() => null);
        if (words?.note && !words.report.trim()) resume = words.note;
        else await showConflict(words?.note ? words.report : err.slice("CONFLICT:".length), words?.note).catch(fail);
      }
    } else status(err, true);
  } finally {
    syncing = false;
    restored = null; // its commit was made by the first step
    syncBtn.disabled = false;
    refreshGit();
    // what the sync brought in is in the PDF at once; when nothing came, the build cache answers without TeX
    if (said && isOpen(p)) compile(false, said).catch(() => {}); // a sync that failed keeps its message on screen; a conflict is not built
    if (resume && isOpen(p)) await sync(message, resume); // not if the user opened another project meanwhile
  }
}

/** A merge stopped at `report` (see `showConflict`). git merges lines, and a paragraph is one line: two authors who
 * changed different words of it collide. Each file with marks is read, every block whose words merge cleanly
 * (`autoResolve`) is settled, the others lose their base section and stay for Keep mine / theirs / both, and the file
 * is written back (the disk guard and the line ends as in `save`). A file that cannot be read as text, or changed
 * on disk meanwhile, stays as git left it. The editor is held (`hold`) while the files are rewritten.
 * Gives what the status line says of it (empty if no block merged) and the report of what is left to settle. */
async function mergeWords(p: Project, report: string, hold: (on: boolean) => void) {
  const [marked, plain] = report.split("\n\n");
  const [merged, left] = [[] as string[], [] as string[]];
  let wrote = false;
  hold(true);
  try {
    await save();
    for (const rel of marked.split("\n").filter(Boolean)) {
      try {
        const text = await invoke<string>("read_file", { path: p.path, rel });
        const r = autoResolve(text);
        if (r.text !== text) (await invoke("write_file", { path: p.path, rel, content: r.text, base: text }), (wrote = true));
        if (r.merged) merged.push(rel);
        if (!r.clean) left.push(rel);
      } catch {
        left.push(rel);
      }
    }
    if (wrote && isOpen(p)) await afterGit(p); // the open file as it is now
  } finally {
    hold(false);
  }
  const note = merged.length ? `Merged your and your co-authors' edits in the same paragraph (${merged.join(", ")})` : "";
  return { note, report: `${left.join("\n")}${plain ? `\n\n${plain}` : ""}` };
}

/** A merge stopped. `report` lists the files that hold git's marks, one per line, and after an empty line those
 * that hold none (a picture both sides changed, a file one side deleted). Says what to do, in the order that
 * survives a short status line: nothing is pushed, the instruction, then the files. Puts the cursor on the first
 * mark in the first file the editor can open. */
async function showConflict(report: string, merged = "") {
  const [marked, plain = []] = report.split("\n\n").map((l) => l.split("\n").filter(Boolean));
  const parts = [...(merged ? [`${merged}.`] : []), "Conflict, nothing was pushed."];
  conflictFiles = new Set(marked);
  if (marked.length) parts.push(`Choose Keep mine, Keep theirs or Keep both above each conflict (or edit the text and delete the <<<<<<<, ======= and >>>>>>> lines), then Sync: ${marked.join(", ")}.`);
  if (plain.length) parts.push(`Both sides changed ${plain.join(", ")}: Sync ${marked.length ? "" : "again "}keeps what is on your disk now.`);
  status(parts.join(" "), true);
  const rel = marked.find((f) => texFiles.includes(f)) ?? marked[0]; // a .gitignore or a .txt is no tree file, and opens all the same
  if (!rel) return;
  await openFile(rel);
  const doc = view.state.doc;
  const first = findConflicts(doc.toString())[0];
  if (first) return jump(doc.lineAt(first.from).number);
  for (let n = 1; n <= doc.lines; n++) if (/^(<{7}|={7}$|>{7})/.test(doc.line(n).text)) return jump(n); // a mark left alone, ======= too
}

let conflictFiles = new Set<string>(); // the files a stopped merge left with marks, as far as the user has not settled them
/** The open file holds no conflict block any more. */
function settled() {
  if (!conflictFiles.delete(file) && !git?.merging) return;
  status(conflictFiles.size ? `Conflict settled in ${file}. Still to settle: ${[...conflictFiles].join(", ")}` : `Conflict settled in ${file}: you can Sync now`);
}

const closeTok = () => {
  $("gtokform").hidden = true;
  $("gitgroup").hidden = false;
  $<HTMLInputElement>("gtok").value = "";
};
$("gtokcancel").onclick = closeTok;
$("gtokform").onsubmit = async (e) => {
  e.preventDefault();
  try {
    await invoke("set_token", { host: $("gtok").dataset.host, token: $<HTMLInputElement>("gtok").value });
  } catch (err) {
    return fail(err); // e.g. a broken tokens.toml: retrying would only hide this message
  }
  closeTok();
  await sync(); // what there was to commit is committed by now: this fetches, merges and pushes
};
syncBtn.onclick = () => sync();
// the chip opens the message the changes would be committed with, to read or to rewrite; Sync alone never asks
let autoBody = ""; // the lines under the subject: one per file, kept whatever the subject becomes
const cmsg = $<HTMLInputElement>("cmsg");
gitChip.onclick = async () => {
  const [p, s] = [project, git]; // as they are now: leaving the project meanwhile clears `git`
  if (!p || !s) return;
  if (s.merging) {
    // the way out of a merge the user does not want to settle: back to their own last commit
    const undo = await confirm("Undo the unfinished merge? Your files go back to how they were before the sync; the co-authors' changes stay on the server for the next sync.", { title: "Unfinished merge", kind: "warning", okLabel: "Undo merge", cancelLabel: "Keep resolving" }).catch(() => false);
    if (!undo || !isOpen(p)) return;
    const undone = await invoke<string>("git_run", { path: p.path, action: "abort" }).then((m) => (status(m), true), (e) => (fail(e), false));
    if (undone) conflictFiles.clear();
    const note = await afterGit(p).catch(() => ""); // the files the merge had brought are gone again, and the open one may be
    if (undone && note) status(note, true);
    return refreshGit();
  }
  gitChip.disabled = true; // until the next state is painted
  await save().catch(fail);
  const [subject, ...rest] = (await autoMessage(p, s.head)).split("\n");
  if (!isOpen(p)) return;
  autoBody = rest.length ? `\n${rest.join("\n")}` : "";
  cmsg.value = subject;
  $("gitgroup").hidden = true;
  $("commitform").hidden = false;
  cmsg.focus();
  cmsg.select(); // typing replaces it, Enter takes it as it is
};
const closeCommit = () => {
  $("commitform").hidden = true;
  $("gitgroup").hidden = false;
  refreshGit();
};
$("ccancel").onclick = closeCommit;
cmsg.onkeydown = (e) => {
  if (e.key === "Escape") closeCommit(); // a block, not an expression: a handler that returns false swallows the key
};
$("commitform").onsubmit = async (e) => {
  e.preventDefault();
  closeCommit();
  await sync(cmsg.value.trim() && `${cmsg.value.trim()}${autoBody}`);
};
// coming back to the window: a project shows its git state and the open file as they are now, and asks the
// server again if the last time is a while ago; the list is checked again if its last round is old
window.addEventListener("focus", () => (project ? (refreshGit(Date.now() - fetchedAt > FETCH_EVERY), fromDisk()) : checkedAt && Date.now() - checkedAt > HALF_HOUR && checkAll()));
window.addEventListener("blur", () => save().catch(fail)); // leaving the window saves at once

// ---- Auto-sync: a sync by itself when typing pauses and when co-authors push (off until switched on, per project) ----
// One timer looks every 10 s (autoSyncDue says whether now is the time); it also asks the server every POLL_MS.
// The sync is the manual one, as it is: its failures show in the status line, never in a dialog.
const autoBox = $<HTMLInputElement>("autosync");
const autoBadge = $("autobadge");
const autoKey = () => `autosync:${project!.path}`;
let typedAt = 0; // the last keystroke
let touched = false; // typed since git was last read: what git says about the changes is stale
let syncFails = 0; // auto-syncs that failed in a row
let retryAt = 0;
let autoTimer = 0;
let autoRunning = false;

const autoState = (): AutoState => ({
  on: autoBox.checked,
  now: Date.now(),
  typedAt,
  unsynced: !!git && (git.changed > 0 || git.ahead > 0),
  behind: git?.behind ?? 0,
  upstream: !!git?.upstream,
  busy: syncing || $<HTMLButtonElement>("compile").disabled || $<HTMLButtonElement>("runcmp").disabled,
  merging: !!git?.merging || conflictFiles.size > 0,
  hidden: document.hidden,
  offline: !navigator.onLine,
  prompt: !$("gtokform").hidden || !$("commitform").hidden,
  failures: syncFails,
  retryAt,
});

function paintAuto() {
  const on = autoBox.checked && !!project;
  const why = on ? pausedReason(autoState()) : "";
  autoBadge.hidden = !on;
  autoBadge.textContent = why ? "auto · paused" : "auto";
  autoBadge.classList.toggle("paused", !!why);
  autoBadge.title = why ? `Auto-sync paused: ${why}` : "Auto-sync is on: Sync runs by itself when you pause typing and when co-authors push";
}

function armAuto() {
  clearInterval(autoTimer);
  autoTimer = project && autoBox.checked ? window.setInterval(() => autoTick().catch(() => {}), 10_000) : 0;
  paintAuto();
}

async function autoTick() {
  const p = project;
  if (!p || autoRunning || !autoBox.checked) return;
  autoRunning = true;
  try {
    if (autoState().busy) return;
    if (touched && Date.now() - typedAt >= 60_000) {
      touched = false; // git is read again once, after the pause: it knows what was typed and saved by now
      await save();
      await refreshGit();
    }
    if (pollDue(autoState(), fetchedAt)) await refreshGit(true); // a fetch that finds nothing new changes nothing
    if (!isOpen(p) || !autoSyncDue(autoState())) return;
    errorSeen = "";
    await sync();
    if (!isOpen(p)) return;
    // a conflict or a token prompt has its own place on screen, and stops Auto-sync by itself; any other error is a failure to retry later
    if (errorSeen && !conflictFiles.size) retryAt = Date.now() + backoff(++syncFails);
    else [syncFails, retryAt] = [0, 0];
  } finally {
    autoRunning = false;
    paintAuto();
  }
}

autoBox.onchange = () => {
  if (!project) return;
  localStorage.setItem(autoKey(), autoBox.checked ? "1" : "0");
  [syncFails, retryAt] = [0, 0];
  armAuto();
  status(autoBox.checked ? "Auto-sync is on" : "Auto-sync is off");
};
// back in view or online again: catch up without waiting for the next look
document.addEventListener("visibilitychange", () => !document.hidden && autoTick().catch(() => {}));
window.addEventListener("online", () => autoTick().catch(() => {}));

// ---- zoom any PDF column with ⌘/Ctrl + wheel or a trackpad pinch (WebKit sends pinch as ctrl+wheel) ----
/** Where the cursor was when a zoom gesture began: page index, fraction inside that page, and the
 * cursor's position in the column, so the re-render puts that spot back under the cursor. */
type Anchor = { i: number; fx: number; fy: number; mx: number; my: number };
const zoomAnchor = new Map<HTMLElement, Anchor>();

/** Scrolls `col` so that the spot its anchor names is back where the reader had it; false when there is no anchor. */
function keepAnchor(col: HTMLElement) {
  const a = zoomAnchor.get(col);
  zoomAnchor.delete(col);
  const pg = a && col.querySelectorAll(".page")[a.i];
  if (!a || !pg) return false;
  const c = col.getBoundingClientRect();
  const r = pg.getBoundingClientRect();
  col.scrollTop += r.top - c.top + a.fy * r.height - a.my;
  col.scrollLeft += r.left - c.left + a.fx * r.width - a.mx;
  return true;
}

for (const id of ["pdf", "pa", "pb"]) {
  const col = $(id);
  let timer = 0;
  let gesture: Anchor | null = null;
  col.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const drawn = pdfDocs.get(col);
      const wrap = col.querySelector<HTMLElement>(".pages");
      if (!drawn || !wrap) return;
      // a mouse notch is ~100, a pinch step ~2: clamp so a notch is one gentle step, not ×2.7
      const d = Math.max(-25, Math.min(25, e.deltaY));
      const z = Math.min(4, Math.max(0.4, (zooms.get(col) ?? 1) * Math.exp(-d * 0.01)));
      zooms.set(col, z);
      if (!gesture) {
        const pages = [...wrap.children] as HTMLElement[];
        const dist = (p: HTMLElement) => {
          const r = p.getBoundingClientRect();
          return e.clientY < r.top ? r.top - e.clientY : e.clientY > r.bottom ? e.clientY - r.bottom : 0;
        };
        const i = pages.reduce((best, p, k) => (dist(p) < dist(pages[best]) ? k : best), 0);
        const r = pages[i].getBoundingClientRect();
        const c = col.getBoundingClientRect();
        gesture = { i, fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height, mx: e.clientX - c.left, my: e.clientY - c.top };
        // scale around the cursor's spot in the content (transform doesn't move the scroll box)
        wrap.style.transformOrigin = `${col.scrollLeft + gesture.mx}px ${col.scrollTop + gesture.my}px`;
      }
      wrap.style.transform = `scale(${z / drawn.zoom})`; // instant; a sharp re-render follows
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        zoomAnchor.set(col, gesture!);
        gesture = null;
        rescale(col);
      }, 200);
    },
    { passive: false },
  );
}

// ---- ⌘F with the pointer or the focus on a PDF: a find bar over that PDF ----
type Find = { wrap: HTMLElement; input: HTMLInputElement; count: HTMLElement; hits: PdfHit[]; capped: boolean; cur: number; lit: number; els: HTMLElement[][]; run: number; timer: number };
const finds = new Map<HTMLElement, Find>(); // the PDF columns whose find bar is open
const texts = new Map<string, Promise<PageText[]>>(); // what each PDF says, by what identifies the document: a zoom, or the recompile of an unchanged file, reads nothing again
let pointerCol: HTMLElement | null = null;
document.addEventListener("pointerover", (e) => (pointerCol = (e.target as Element).closest?.<HTMLElement>(".pdfcol") ?? null));

/** The text of every page, read once per document; pages are read whether or not they are drawn. */
function pageTexts(doc: pdfjs.PDFDocumentProxy) {
  const key = `${doc.fingerprints[0]}`;
  let t = texts.get(key);
  if (!t) {
    const mine = (t = (async () => {
      const out: PageText[] = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const [tc, vp] = [await page.getTextContent(), page.getViewport({ scale: 1 })];
        out.push(indexPage(tc.items, (f) => tc.styles[f]?.fontFamily ?? "serif", (x, y) => vp.convertToViewportPoint(x, y)));
      }
      return out;
    })());
    texts.set(key, mine);
    if (texts.size > 6) texts.delete(texts.keys().next().value!);
    mine.catch(() => texts.get(key) === mine && texts.delete(key)); // a document destroyed meanwhile is read again next time
  }
  return t;
}

function openFind(col: HTMLElement) {
  if (!pdfDocs.has(col) || !col.querySelector(".page")) return status("There is no PDF here to search yet");
  let f = finds.get(col);
  if (!f) {
    const input = Object.assign(document.createElement("input"), { placeholder: "Find in PDF", spellcheck: false });
    input.setAttribute("aria-label", "Find in this PDF");
    const count = el("span", "cnt");
    count.setAttribute("role", "status");
    const btn = (label: string, title: string, on: () => void) => {
      const b = Object.assign(el("button", "quiet step", label), { title, onclick: on });
      b.setAttribute("aria-label", title);
      return b;
    };
    const [wrap, bar] = [el("div", "pfindwrap"), el("div", "pfind")];
    bar.append(input, count, btn("↑", "Previous match (⇧↵)", () => stepFind(col, -1)), btn("↓", "Next match (↵)", () => stepFind(col, 1)), btn("×", "Close (Esc)", () => closeFind(col)));
    wrap.append(bar);
    const mine: Find = { wrap, input, count, hits: [], capped: false, cur: -1, lit: -1, els: [], run: 0, timer: 0 };
    finds.set(col, (f = mine));
    input.oninput = () => (clearTimeout(mine.timer), (mine.timer = window.setTimeout(() => runFind(col, true), 120)));
    input.onkeydown = (e) => {
      if (e.key === "Enter") (e.preventDefault(), stepFind(col, e.shiftKey ? -1 : 1));
      else if (e.key === "Escape") (e.preventDefault(), closeFind(col));
    };
  }
  col.prepend(f.wrap);
  const sel = getSelection();
  const picked = sel?.toString().trim() ?? "";
  if (picked && picked.length <= 100 && !picked.includes("\n") && sel?.anchorNode && col.contains(sel.anchorNode)) f.input.value = picked;
  f.input.focus();
  f.input.select();
  runFind(col, true);
}

function closeFind(col: HTMLElement) {
  const f = finds.get(col);
  if (!f) return;
  f.run++;
  clearTimeout(f.timer);
  f.wrap.remove();
  col.querySelectorAll(".finds").forEach((e) => e.remove());
  finds.delete(col);
}
const closeFinds = () => [...finds.keys()].forEach(closeFind);

/** A PDF was drawn anew (a recompile, a new version): the bar is put back and the matches are found on the new pages. */
function findRefresh(col: HTMLElement) {
  const f = finds.get(col);
  if (!f) return;
  col.prepend(f.wrap);
  runFind(col, false);
}

async function runFind(col: HTMLElement, fresh: boolean) {
  const [f, d] = [finds.get(col), pdfDocs.get(col)];
  if (!f || !d) return;
  const run = ++f.run;
  const q = f.input.value;
  let pages: PageText[] = [];
  if (foldQuery(q)) {
    if (!texts.has(`${d.doc.fingerprints[0]}`)) f.count.textContent = "Reading text…";
    try {
      pages = await pageTexts(d.doc);
    } catch {
      if (run === f.run) f.count.textContent = "Can't read the text of this PDF";
      return;
    }
    if (run !== f.run) return; // a newer search, or the bar was closed
  }
  const r = search(pages, q, 5000, glyph); // shortcut: 5000 matches, shown as "n / 5000+"; one letter in a thesis has more
  [f.hits, f.capped] = [r.hits, r.capped];
  const top = Number([...col.querySelectorAll<HTMLElement>(".page")].find((p) => p.getBoundingClientRect().bottom > col.getBoundingClientRect().top)?.dataset.page ?? 1);
  f.cur = !r.hits.length ? -1 : fresh ? Math.max(0, r.hits.findIndex((h) => h.page >= top)) : Math.min(Math.max(f.cur, 0), r.hits.length - 1); // a new search starts at what is in view
  paintFinds(col);
  showFind(col, fresh);
}

/** Puts a box on its page for every match. They are in points, so a zoom moves them, and the page need not be drawn. */
function paintFinds(col: HTMLElement) {
  col.querySelectorAll(".finds").forEach((e) => e.remove());
  const f = finds.get(col)!;
  const layers = new Map<number, HTMLElement>();
  const pages = new Map([...col.querySelectorAll<HTMLElement>(".page")].map((p) => [Number(p.dataset.page), p]));
  f.lit = -1;
  f.els = f.hits.map((h) => {
    const page = pages.get(h.page);
    if (!page) return [];
    let layer = layers.get(h.page);
    if (!layer) (layer = el("div", "finds"), page.append(layer), layers.set(h.page, layer));
    const into = layer;
    return h.boxes.map((b) => {
      const m = el("div", "find");
      Object.assign(m.style, at(b));
      into.append(m);
      return m;
    });
  });
}

/** Shows which match is the current one (the stronger mark), and "n / N"; `scroll` brings it to the middle of the view. */
function showFind(col: HTMLElement, scroll: boolean) {
  const f = finds.get(col)!;
  const asked = !!foldQuery(f.input.value);
  f.count.textContent = !asked ? "" : f.hits.length ? `${f.cur + 1} / ${f.hits.length}${f.capped ? "+" : ""}` : "No matches";
  f.input.classList.toggle("none", asked && !f.hits.length);
  f.els[f.lit]?.forEach((m) => m.classList.remove("on"));
  f.els[f.cur]?.forEach((m) => m.classList.add("on"));
  f.lit = f.cur;
  if (scroll) f.els[f.cur]?.[0]?.scrollIntoView({ block: "center", inline: "nearest" });
}

function stepFind(col: HTMLElement, by: number) {
  const f = finds.get(col)!;
  if (!f.hits.length) return;
  f.cur = (f.cur + by + f.hits.length) % f.hits.length;
  showFind(col, true);
}

// ⌘F (Ctrl+F) finds in the PDF the pointer or the focus is on; in the editor it stays CodeMirror's own search.
// ⇧⌘F searches all the files, ⇧⌘H highlights the selected PDF text. Capturing: before CodeMirror and the webview see them.
window.addEventListener(
  "keydown",
  (e) => {
    if ($("work").hidden || !(e.metaKey || e.ctrlKey) || e.altKey) return;
    const t = e.target as HTMLElement;
    const stop = () => (e.preventDefault(), e.stopPropagation());
    if (e.code === "KeyF" && e.shiftKey) {
      if ($("cmp").hidden) (stop(), openSearch());
    } else if (e.code === "KeyH" && e.shiftKey) {
      if (pdfSelection() && highlightSelection()) stop();
    } else if (e.code === "KeyF") {
      if (t.closest?.(".cm-editor") || (t.closest?.("input, textarea, select") && !t.closest(".pfind"))) return;
      const col = t.closest?.<HTMLElement>(".pdfcol") ?? (pointerCol?.offsetParent ? pointerCol : null);
      if (col) (stop(), openFind(col));
    }
  },
  true,
);

// ---- draggable dividers between the panes; widths remembered per layout ----
let refitTimer = 0;
/** Fits every shown PDF to its column's new width in place (zoom stays relative to it); what
 * was at the top of the view stays there. */
function refitPdfs() {
  clearTimeout(refitTimer);
  refitTimer = window.setTimeout(() => {
    for (const col of pdfDocs.keys()) {
      if (!col.isConnected || !col.offsetParent) continue;
      const c = col.getBoundingClientRect();
      const pages = [...col.querySelectorAll<HTMLElement>(".page")];
      const i = pages.findIndex((p) => p.getBoundingClientRect().bottom > c.top);
      if (i >= 0) {
        const r = pages[i].getBoundingClientRect();
        const gap = Math.max(0, r.top - c.top); // the view starts in the space above this page
        zoomAnchor.set(col, { i, fx: 0, fy: gap ? 0 : (c.top - r.top) / r.height, mx: r.left - c.left, my: gap });
      }
      rescale(col);
    }
  }, 150);
}
window.addEventListener("resize", refitPdfs);

/** Splits `container` into resizable panes (drag the gutters; widths are remembered) that fold into a thin strip
 * (the − in a header, or a click on the strip) so the others take the room. At least one stays open. Returns
 * `restore`, which lays the panes out again after one was shown or hidden, `toggle` (the nth shown pane) and
 * `reveal` (opens a pane if it is folded). */
function splitters(container: HTMLElement) {
  const all = () => [...container.children].filter((c) => !c.classList.contains("gutter")) as HTMLElement[];
  const panes = () => all().filter((p) => !p.hidden);
  const folded = (p: HTMLElement) => p.classList.contains("folded");
  all().slice(1).forEach((p) => {
    const g = document.createElement("div");
    g.className = "gutter";
    g.setAttribute("role", "separator");
    g.setAttribute("aria-orientation", "vertical");
    g.title = "Drag to resize";
    p.before(g);
  });
  // one layout per number of panes shown (Compare's old PDF comes and goes); widths also per set of folded panes
  const layout = () => `${container.id}${panes().length === all().length ? "" : `:${panes().length}`}`;
  const key = () => `split:${layout()}${panes().some(folded) ? `:f${panes().map((p) => +folded(p)).join("")}` : ""}`;
  const apply = (ws: number[]) => panes().forEach((p, i) => (p.style.flex = folded(p) ? "" : `${ws[i]} 1 0px`));
  const stored = (k: string): unknown => {
    try {
      return JSON.parse(localStorage.getItem(k) ?? "null");
    } catch {
      return null; // no saved layout: CSS defaults
    }
  };
  const store = (k: string, v: unknown) => {
    try {
      localStorage.setItem(k, JSON.stringify(v));
    } catch {
      // storage off: the layout just isn't remembered
    }
  };
  const widths = () => {
    const saved = stored(key());
    if (Array.isArray(saved) && saved.length === panes().length) apply(saved);
  };

  // the scroll places inside a pane are lost when it is hidden: kept while it is folded
  const places = new WeakMap<HTMLElement, [HTMLElement, number, number][]>();
  const setFolded = (p: HTMLElement, on: boolean) => {
    if (folded(p) === on) return;
    if (on) places.set(p, [...p.querySelectorAll<HTMLElement>(".pdfcol, .cm-scroller, #tree, #diff, #psl, #hllist, #errlist")].map((e) => [e, e.scrollTop, e.scrollLeft]));
    p.classList.toggle("folded", on);
    if (!on) for (const [e, top, left] of places.get(p) ?? []) [e.scrollTop, e.scrollLeft] = [top, left];
  };
  const buttons = new Map<HTMLElement, HTMLButtonElement>();
  const sync = () => {
    const open = panes().filter((p) => !folded(p));
    for (const [p, b] of buttons) {
      const [on, title] = [folded(p), p.dataset.name ?? p.querySelector(".ptitle")?.textContent ?? "pane"]; // the editor's title is its file
      const last = !on && open.length === 1 && open[0] === p;
      b.textContent = on ? "+" : "−";
      b.disabled = last;
      b.title = last ? "The last open pane stays open" : `${on ? "Expand" : "Collapse"} ${title}`;
      b.setAttribute("aria-label", b.title);
      b.setAttribute("aria-expanded", String(!on));
    }
  };
  const toggle = (p: HTMLElement, on = !folded(p)) => {
    if (on && !panes().some((q) => q !== p && !folded(q))) return status("One pane always stays open"); // not the last one
    setFolded(p, on);
    store(`fold:${layout()}`, panes().map(folded));
    widths();
    sync();
    refitPdfs(); // the PDFs fit their new widths in place
  };
  for (const p of all()) {
    const head = p.querySelector<HTMLElement>(":scope > .panehead");
    if (!head) continue;
    const b = Object.assign(document.createElement("button"), { className: "quiet fold", type: "button", onclick: () => toggle(p) });
    head.append(b); // at the right end, where a window's own controls for this would be
    buttons.set(p, b);
  }
  container.addEventListener("click", (e) => {
    const t = e.target as HTMLElement;
    const p = all().find((q) => q.contains(t));
    if (p && folded(p) && t.closest(".panehead") && !t.closest(".fold")) toggle(p, false); // the strip opens the pane
  });

  const restore = () => {
    const list = panes();
    list.forEach((p) => (p.style.flex = ""));
    const saved = stored(`fold:${layout()}`);
    const want = Array.isArray(saved) && saved.length === list.length ? saved.map(Boolean) : list.map(() => false);
    if (want.every(Boolean)) want[0] = false;
    all().filter((p) => p.hidden).forEach((p) => setFolded(p, false));
    list.forEach((p, i) => setFolded(p, want[i]));
    widths();
    sync();
  };
  restore();
  container.addEventListener("pointerdown", (e) => {
    const g = e.target as HTMLElement;
    if (!g.classList.contains("gutter")) return;
    e.preventDefault();
    const items = panes();
    const ws = items.map((p) => p.getBoundingClientRect().width);
    const i = items.indexOf(g.nextElementSibling as HTMLElement) - 1; // the pane before it in the markup may be hidden
    if (i < 0) return;
    const [a, b, x0] = [ws[i], ws[i + 1], e.clientX];
    g.setPointerCapture(e.pointerId);
    g.classList.add("drag");
    const move = (m: PointerEvent) => {
      const d = Math.max(120 - a, Math.min(b - 120, m.clientX - x0)); // no pane narrower than 120px
      [ws[i], ws[i + 1]] = [a + d, b - d];
      apply(ws);
    };
    const up = () => {
      g.removeEventListener("pointermove", move);
      g.removeEventListener("pointerup", up);
      g.classList.remove("drag");
      store(key(), ws);
      refitPdfs();
    };
    g.addEventListener("pointermove", move);
    g.addEventListener("pointerup", up);
  });
  return { restore, toggle: (n: number) => panes()[n] && toggle(panes()[n]), reveal: (p: HTMLElement) => folded(p) && toggle(p, false) };
}
const editSplit = splitters($("edit"));
const cmpSplit = splitters($("cmp"));
// ⌥⌘1, ⌥⌘2, ⌥⌘3 fold or open the first, second, third pane of the layout on screen
window.addEventListener(
  "keydown",
  (e) => {
    const n = /^Digit([1-9])$/.exec(e.code)?.[1];
    if (!n || !e.altKey || !(e.metaKey || e.ctrlKey) || e.shiftKey || $("work").hidden) return;
    e.preventDefault();
    e.stopPropagation();
    ($("cmp").hidden ? editSplit : cmpSplit).toggle(Number(n) - 1);
  },
  true,
);

// ---- people from Overleaf's own history (the git bridge books group edits on one person) ----
async function readOverleafHistory(loud: boolean) {
  try {
    if (loud) say("Reading Overleaf history…");
    const n = await invoke<number>("overleaf_people", { force: loud }); // in the background, only the projects that changed
    if (loud) say(`Overleaf history: ${n} people across your projects`);
    olConnected(true);
    if (loud || !typingInList()) await refresh();
  } catch (e) {
    const err = String(e);
    if (err === "NO_SESSION") return olConnected(false);
    if (err.includes("OVERLEAF_LOGIN")) {
      olConnected(false);
      say("Overleaf signed you out — press Connect Overleaf to sign in again", true);
    } else if (loud) say(err, true);
  }
}
let olOn = false;
/** The button says whether Overleaf is linked; once it is, a click re-reads the history. */
function olConnected(on: boolean) {
  olOn = on;
  const b = $("olbtn");
  b.textContent = on ? "✓ Overleaf connected" : "Connect Overleaf";
  b.classList.toggle("ok", on);
  b.title = on
    ? "Signed in to Overleaf: authors include everyone in each project's Overleaf history. Click to read it again."
    : "Sign in to Overleaf once so overtree can read who edited each project from Overleaf's own history (the git bridge books group edits on one person)";
}
$("olbtn").onclick = () => (olOn ? readOverleafHistory(true) : invoke("overleaf_connect").catch(oops));
listen("overleaf-connected", () => readOverleafHistory(true));

// ---- the ⋯ menu: updates, and signing out of Overleaf and git ----
let releaseUrl = "";
const MS_DAY = 86_400_000;
/** Asks GitHub for the newest release. `loud` (the menu item) says what it found; the daily check says something only when there is news. */
async function checkUpdate(loud: boolean) {
  try {
    if (loud) say("Checking for updates…");
    const u = await invoke<{ current: string; latest: string; newer: boolean; url: string }>("check_update");
    try {
      localStorage.setItem("update-checked", String(Date.now()));
    } catch {
      // not remembered: it asks again next start
    }
    if (u.newer) {
      releaseUrl = u.url;
      $("updtext").textContent = `overtree ${u.latest} is available (this is ${u.current}).`;
      $("upd").hidden = false;
      if (loud) say("");
    } else if (loud) say(`You're up to date (overtree ${u.current}).`);
  } catch {
    if (loud) say("Couldn't reach GitHub to check for updates. Are you offline?");
  }
}
$("updopen").onclick = () => invoke("open_release", { url: releaseUrl }).catch(oops);
$("updx").onclick = () => ($("upd").hidden = true);
try {
  if (Date.now() - Number(localStorage.getItem("update-checked") ?? 0) > MS_DAY) checkUpdate(false);
} catch {
  // storage off: no daily check, the menu still works
}

$("acctbtn").onclick = async () => {
  const r = $("acctbtn").getBoundingClientRect();
  const hosts = await invoke<string[]>("git_token_hosts").catch(() => [] as string[]);
  const forget = (host: string | null) => async () => {
    const what = host ?? "every host";
    const sure = await confirm(
      `The saved token for ${what} is removed from this computer. The next Sync or Fetch to ${host ?? "any of them"} asks for a token again. The token itself stays valid on the server until you revoke it there.`,
      { title: host ? `Forget the token for ${host}?` : "Forget all git tokens?", kind: "warning", okLabel: "Forget", cancelLabel: "Keep" },
    ).catch(() => false);
    if (!sure) return;
    const n = await invoke<number>("forget_git_tokens", { host }).catch(oops);
    if (n !== undefined) say(n ? `Forgot ${n === 1 ? "1 git token" : `${n} git tokens`}. The next Sync or Fetch asks again.` : "No such token was saved.");
  };
  popup(r.right - 190, r.bottom + 4, [
    { label: "Check for updates", run: () => checkUpdate(true) },
    "-",
    {
      label: "Sign out of Overleaf…",
      disabled: !olOn,
      run: async () => {
        const sure = await confirm(
          "overtree forgets your Overleaf sign-in, including the cookies of its sign-in window. Authors and versions from Overleaf's history stop updating until you press Connect Overleaf and sign in again. Git tokens are kept.",
          { title: "Sign out of Overleaf?", kind: "warning", okLabel: "Sign out", cancelLabel: "Stay signed in" },
        ).catch(() => false);
        if (!sure) return;
        try {
          const warn = await invoke<string>("overleaf_signout");
          olConnected(false);
          say(warn || "Signed out of Overleaf.", !!warn);
        } catch (e) {
          oops(e);
        }
      },
    },
    "-",
    ...(hosts.length ? hosts.map((h) => ({ label: `Forget git token: ${h}…`, run: forget(h) })) : [{ label: "No saved git tokens", disabled: true }]),
    ...(hosts.length > 1 ? [{ label: "Forget all git tokens…", run: forget(null) }] : []),
  ]);
};
