// The home screen: the project list (groups, tags, news, sorting), cloning, and the token form.
import { invoke } from "@tauri-apps/api/core";
import { confirm, open } from "@tauri-apps/plugin-dialog";
import { parseCollapsed, sections } from "./groups";
import type { Check, Overview, Project } from "./types";
import { $, el, FORBIDDEN, oops, say, tilde } from "./util";
import { drawGraph } from "./graph";
import { openProject, project } from "./editor";
import { enterCompare } from "./compareView";
import { readOverleafHistory } from "./account";
import { explainNoGit, noGitHidden, offerServer, publishMoved } from "./move";

let parent = localStorage.getItem("parent"); // the folder the last clone went into
/** The folder button of the clone bar names the folder itself: a long path by its last two folders, which are
 * what tells folders apart (every iCloud Drive path starts with the same 48 characters). */
function showParent() {
  const t = tilde(parent ?? "");
  $("pick").textContent = !parent ? "Choose folder…" : t.length > 34 ? `…/${t.split("/").slice(-2).join("/")}` : t;
  $("pick").title = parent ? `New clones go into ${parent}. Click to choose another folder.` : "Choose the folder new clones go into";
}
showParent();

export let tagFilter: string | null = null;

function chip(text: string, cls: string, onclick: () => void) {
  const b = document.createElement("button");
  b.className = `chip ${cls}`;
  b.textContent = text;
  b.onclick = onclick;
  return b;
}

/** "Eliška Zeinerová" and "eliska zeinerova" are one person in filters and the graph. */
export const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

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

export function setFilter(tag: string | null) {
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

type MenuItem = { label: string; kbd?: string; run?: () => void; checked?: boolean; disabled?: boolean } | "-";
/** A small menu at a point of the window; it closes on a pick, a click elsewhere or Escape. */
export function popup(x: number, y: number, items: readonly MenuItem[]) {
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
    b.append(el("span", "tick", it.checked ? "✓" : ""), it.label, ...(it.kbd ? [el("kbd", "", it.kbd)] : []));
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

export async function refresh() {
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
  $("empty").textContent = tagFilter ? "No project has this tag." : "No projects yet. Paste an Overleaf project link or a git URL above to clone your first one, or start a new document.";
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
export let checkedAt = 0; // when the last round over every project ended
export const HALF_HOUR = 30 * 60_000; // a round older than this is made again when the user comes back to the list
/** A full redraw of the list would take the tag being typed, or the card being dragged, out of the user's hands. */
export const typingInList = () => !!document.querySelector("#list input:focus, #list .dragging");
/** A failed fetch in a few words: the token problem, or the last line git said. */
const why = (e: string) =>
  e.startsWith("AUTH_REQUIRED:")
    ? e.endsWith(":rejected") ? "the server rejected the saved token" : e.endsWith(":forbidden") ? FORBIDDEN : "the server wants a token"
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
  // a 403 is no question for a token: the card says it
  if (error?.startsWith("AUTH_REQUIRED:") && !error.endsWith(":forbidden")) askToken(error, () => (round ?? Promise.resolve()).then(checkAll)); // a round still running ends first
}

let round: Promise<void> | null = null;
/** Checks every project for new commits, four at a time, in the order of the list. Each card shows its own result
 * as it comes; the list is put in order again at the end. One round at a time. */
export function checkAll(): Promise<void> {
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
export async function home() {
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

/** Opens the project in Compare: what the user last saw → the newest pushed version. */
async function whatsNew(p: Project, o: Overview) {
  if (!o.tip || !p.seen) return;
  await openProject(p);
  if (project !== p) return; // it did not open (no .tex file)
  if (!(await enterCompare(p.seen, o.tip))) return; // which compares them at once
  await invoke("set_seen", { path: p.path, sha: o.tip });
}

$("fclear").onclick = () => setFilter(null);
// a plain scroll over the graph has to scroll the page, not zoom it; ctrl + scroll still zooms
async function pickFolder() {
  const dir = await open({ directory: true, defaultPath: parent ?? undefined });
  if (typeof dir === "string") {
    parent = dir;
    localStorage.setItem("parent", dir);
    showParent();
  }
}

/** Asks for the folder that projects go into, if it was never chosen. Says so where there is none. */
async function haveParent() {
  if (!parent) await pickFolder();
  if (!parent) say("Choose a folder for your projects first", true);
  return !!parent;
}

async function clone() {
  if (!(await haveParent())) return;
  const btn = $<HTMLButtonElement>("clonebtn");
  btn.disabled = true;
  $("token").hidden = $("olcopy").hidden = true;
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
      $("nogit").hidden = $("host").textContent !== "git.overleaf.com";
      $("tok").focus();
    } else {
      if (err.includes("no git access")) showCopy(); // the way without Overleaf's git
      say(`Could not clone: ${err}`, true);
    }
  } finally {
    btn.disabled = false;
  }
}

/** A document in the folder the user picks: an empty one gets a main.tex, one with .tex files is opened as it is. */
async function newDocument() {
  const path = await open({ directory: true, title: "Choose or make a folder for the document", defaultPath: parent ?? undefined });
  if (typeof path !== "string") return;
  const make = (sure: boolean) => invoke<Project>("open_folder", { path, sure });
  const p = await make(false).catch(async (e) => {
    if (e !== "HAS_FILES") throw e;
    const sure = await confirm(`Everything in ${tilde(path)} becomes the project. If the folder has no git history yet, one is started in it, on this computer only.\n\nOpen only a folder you trust: the git settings in it can start programs.`, { title: "There are .tex files in this folder. Open it?", okLabel: "Open" });
    return sure ? make(true) : null;
  });
  if (p) await openProject(p);
}
$("newdoc").onclick = () => newDocument().catch(oops);

let afterToken: () => unknown = () => {}; // what the token form tries again once the token is saved
/** Shows the token form for the host that refused us; `err` is an `AUTH_REQUIRED:<host>:<why>` error. */
function askToken(err: string, retry: () => unknown) {
  const [host, reason] = err.slice("AUTH_REQUIRED:".length).split(":");
  afterToken = retry;
  $("host").textContent = host;
  $("token").hidden = false;
  $("nogit").hidden = true; // only for a clone
  say(reason === "notfound" ? `${host} knows no such repository, or does not show it to this computer's sign-in. Check the address; if it is right, paste a token that may read it` : reason === "rejected" ? "Server rejected the saved token — paste a new one" : reason === "forbidden" ? `Not cloned: ${FORBIDDEN}` : `Repository needs a token (saved locally)${host === "github.com" ? ". Get a token fits your own repositories: choose this one there. For one you were invited to, make a classic token with the “repo” right" : ""}`, true);
}

// ---- a copy of an Overleaf project without its git: the user downloads the zip, the app does the rest ----
$("nogit").onclick = () => (noGitHidden() ? showCopy() : explainNoGit());
/** The card that makes a project of an Overleaf project's zip. */
export function showCopy() {
  $("token").hidden = true;
  $("olcopy").hidden = false;
  $<HTMLInputElement>("url").focus();
  say(askedUrl() ? "" : "Paste the link of your Overleaf project above, then press Download the project");
}
$("olcancel").onclick = () => ($("olcopy").hidden = true);
/** Opens the project that `get` makes of the zip, and offers a server for it. */
async function openCopy(get: () => Promise<Project>) {
  const btn = $<HTMLButtonElement>("olget");
  btn.disabled = true;
  try {
    const p = await get();
    $("olcopy").hidden = true;
    $<HTMLInputElement>("url").value = "";
    say("");
    const server = await offerServer(p.name);
    await openProject(p);
    if (server) publishMoved();
  } catch (e) {
    if (e === "CLOSED") say("The window was closed before the zip was downloaded. If you could not sign in there, or the download did not start, use Open in the browser, then Choose the zip… If your browser unpacked the zip, use New document and choose that folder", true);
    else say(`No project was made: ${e}`, true);
  } finally {
    btn.disabled = false;
  }
}
const askedUrl = () => $<HTMLInputElement>("url").value;
$("olget").onclick = async () => {
  if (!askedUrl().trim()) return showCopy();
  if (!(await haveParent().catch(oops))) return;
  say("Waiting for the download in the Overleaf window…");
  void openCopy(() => invoke<Project>("overleaf_download", { url: askedUrl(), parent }));
};
$("olbrowser").onclick = () => !askedUrl().trim() ? showCopy() : invoke("open_link", { url: `https://www.overleaf.com/project/${/overleaf\.com\/(?:project\/)?([0-9a-z]+)/i.exec(askedUrl())?.[1] ?? ""}` }).catch(oops);
$("olzip").onclick = async () => {
  if (!(await haveParent().catch(oops))) return;
  const zip = await open({ title: "Choose the zip from Overleaf", filters: [{ name: "Zip", extensions: ["zip"] }] }).catch(oops);
  if (typeof zip === "string") void openCopy(() => invoke<Project>("add_from_zip", { zip, parent }));
};

$("pick").onclick = () => pickFolder().catch(oops);
$("add").onsubmit = (e) => (e.preventDefault(), clone().catch(oops));
$("tokhelp").onclick = () => invoke("open_token_page", { host: $("host").textContent }).catch(oops);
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
