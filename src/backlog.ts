// The Project notes window: "backlog" in the code, in the file's name and in the plugins' API. One short page per
// project that a person reads at a glance and coding agents
// keep current. The file stays plain Markdown (.overtree/backlog.md); this module only edits it.
import { invoke } from "@tauri-apps/api/core";
import { agentBusy } from "./edits";
import { project } from "./editor";
import { popup } from "./home";
import type { Project } from "./types";
import { $, el } from "./util";
import {
  addItem,
  diff,
  dropItem,
  editItem,
  emptyDoc,
  items,
  moveItem,
  outdateItem,
  parse,
  print,
  removeItem,
  SECTIONS,
  templateText,
  toggleDone,
  type Doc,
  type DocChange,
  type Item,
  type SectionKey,
} from "./backlogDoc";
import "./backlog.css";

type Who = "you" | "agent" | "file";
type HistoryEntry = { time: number; who: Who; changes: DocChange[] };
type BacklogRead = { text: string; exists: boolean; last?: string };
type Tab = "now" | "history";

type DraftEdit = { section: SectionKey; original: string; value: string; start: number; end: number };

type View = {
  p: Project;
  /** The text on disk as the app last read or wrote it; every write is checked against this. */
  text: string;
  exists: boolean;
  doc: Doc;
  tab: Tab;
  query: string;
  doneOpen: boolean;
  history: HistoryEntry[];
  historyLoaded: boolean;
  busy: boolean;
  /** Text typed into an add box, kept across a redraw (a refresh from disk must never eat it). */
  drafts: Partial<Record<SectionKey, string>>;
  editDraft: DraftEdit | null;
};

type Action =
  | { kind: "start" }
  | { kind: "add"; section: SectionKey; text: string }
  | { kind: "edit"; section: SectionKey; id?: string; text: string; newText: string }
  | { kind: "toggle"; section: SectionKey; id?: string; text: string }
  | { kind: "move"; section: SectionKey; id?: string; text: string; to: SectionKey }
  | { kind: "drop"; section: SectionKey; id?: string; text: string; why: string }
  | { kind: "outdate"; section: SectionKey; id?: string; text: string; now: string }
  | { kind: "remove"; section: SectionKey; id?: string; text: string };

const UI_TITLE: Record<SectionKey, string> = {
  goals: "Goals",
  state: "State now: what is true today",
  todo: "To do",
  decisions: "Decisions",
  dropped: "Dropped: ideas not to try again",
  outdated: "Outdated: old facts, now wrong",
};
const SHORT_TITLE: Record<SectionKey, string> = {
  goals: "Goals",
  state: "State now",
  todo: "To do",
  decisions: "Decisions",
  dropped: "Dropped",
  outdated: "Outdated",
};
const EMPTY_LINE: Record<SectionKey, string> = {
  goals: "What this project is for. One goal per line.",
  state: "Facts and results that hold. A new result goes here: “Lidar finds 91% at night, the camera 64%”.",
  todo: "What is still to be done. Check things off as they finish.",
  decisions: "Choices made, so nobody has to decide them again.",
  dropped: "Ideas you rejected, and why: “Train on synthetic images”, because it made results worse.",
  outdated: "Write the old fact, the one that is wrong now: “The sensor runs at 10 Hz”. Then say what is true instead.",
};
const ADD_PLACEHOLDER: Record<SectionKey, string> = {
  goals: "Add a goal…",
  state: "Add a fact or result that is true…",
  todo: "Add a to-do…",
  decisions: "Add a decision…",
  dropped: "Add a rejected idea…",
  outdated: "Add an old fact that is wrong now…",
};
const ICON_PATHS: Record<string, string> = {
  backlog: "M5 3h11a2 2 0 0 1 2 2v14l-4-2.5L12 19l-2.5-2.5L7 19V5a2 2 0 0 1 2-2Zm2 5h7M7 11h6",
  goals: "M12 3v3m0 12v3M3 12h3m12 0h3M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10Zm0 3.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3Z",
  state: "M4 13h3l2-6 4 10 2-4h5",
  todo: "M9 5h10M9 12h10M9 19h10M4 5l1.2 1.2L7 4M4 12l1.2 1.2L7 11M4 19l1.2 1.2L7 18",
  decisions: "M9 12l2 2 4-4M12 3l7 3v5c0 4.5-2.9 8.3-7 10-4.1-1.7-7-5.5-7-10V6l7-3Z",
  dropped: "M5.5 5.5l13 13m0-13-13 13M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z",
  outdated: "M4 5v5h5M4.5 10A8 8 0 1 1 6 17.5M12 8v4l3 2",
  history: "M4 5v5h5M4.5 10A8 8 0 1 1 6 17.5M12 8v4l3 2",
  search: "M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14Zm9 16-4.2-4.2",
  menu: "M12 5h.01M12 12h.01M12 19h.01",
  plus: "M12 5v14M5 12h14",
};

let view: View | null = null;
let overlay: HTMLElement | null = null;
let win: HTMLElement | null = null;
let bodyEl: HTMLElement | null = null;
let noteEl: HTMLElement | null = null;
let filterEl: HTMLInputElement | null = null;
let projEl: HTMLElement | null = null;
let tabs: { now: HTMLButtonElement; history: HTMLButtonElement } | null = null;
let opener: HTMLElement | null = null;
let noteTimer = 0;
let historyRun = 0;
let ask: { el: HTMLElement; cancel: () => void } | null = null;
let focusAdd: { section: SectionKey; pos: number } | null = null;

// ---- small helpers ----

const pad2 = (n: number) => String(n).padStart(2, "0");
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}
const nowSec = () => Math.floor(Date.now() / 1000);
/** What happened to a to-do's tick. */
const tickText = (c: DocChange) => (c.done === undefined ? "" : c.done ? "✓ marked done" : "↺ marked not done");
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().trim();

function icon(name: keyof typeof ICON_PATHS, cls = "bl-ico"): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", cls);
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", ICON_PATHS[name]);
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.7");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  svg.append(p);
  return svg;
}

function note(text: string, error = false) {
  if (!noteEl) return;
  clearTimeout(noteTimer);
  if (!text) {
    noteEl.hidden = true;
    noteEl.textContent = "";
    noteEl.className = "bl-note";
    return;
  }
  noteEl.hidden = false;
  noteEl.textContent = text;
  noteEl.className = `bl-note${error ? " error" : ""}`;
  // errors stay until the next action; a quiet conflict note fades on its own
  noteTimer = window.setTimeout(() => note(""), error ? 9000 : 5000);
}

// ---- overlay frame ----

function ensureOverlay() {
  if (overlay) return;
  overlay = el("div", "backlog-overlay");
  overlay.id = "backlog-overlay";
  overlay.hidden = true;
  const section = el("section", "backlog-win");
  section.id = "backlog-win";
  section.setAttribute("role", "dialog");
  section.setAttribute("aria-modal", "true");
  section.setAttribute("aria-labelledby", "backlog-title");
  section.tabIndex = -1;
  win = section;

  const head = el("header", "bl-head");
  const titleWrap = el("div", "bl-titlewrap");
  titleWrap.append(icon("backlog", "bl-ico bl-logo"));
  const h = el("h2", "", "Project notes");
  h.id = "backlog-title";
  projEl = el("span", "bl-proj");
  titleWrap.append(h, projEl);

  const tabWrap = el("div", "bl-tabs");
  tabWrap.setAttribute("role", "tablist");
  tabWrap.setAttribute("aria-label", "Project notes view");
  const nowTab = el("button", "bl-tab", "Now");
  nowTab.type = "button";
  nowTab.id = "bl-tab-now";
  nowTab.setAttribute("role", "tab");
  nowTab.setAttribute("aria-selected", "true");
  nowTab.setAttribute("aria-controls", "backlog-body");
  const historyTab = el("button", "bl-tab", "History");
  historyTab.type = "button";
  historyTab.id = "bl-tab-history";
  historyTab.setAttribute("role", "tab");
  historyTab.setAttribute("aria-selected", "false");
  historyTab.setAttribute("aria-controls", "backlog-body");
  tabs = { now: nowTab, history: historyTab };
  nowTab.onclick = () => selectTab("now");
  historyTab.onclick = () => selectTab("history");
  tabWrap.append(nowTab, historyTab);

  const filterWrap = el("label", "bl-search");
  filterWrap.append(icon("search", "bl-ico bl-searchico"));
  filterEl = el("input") as HTMLInputElement;
  filterEl.type = "search";
  filterEl.id = "backlog-filter";
  filterEl.placeholder = "Filter…";
  filterEl.setAttribute("aria-label", "Filter notes");
  filterEl.autocomplete = "off";
  filterEl.spellcheck = false;
  filterEl.oninput = () => {
    if (!view) return;
    view.query = filterEl!.value;
    renderBody();
  };
  filterWrap.append(filterEl);

  const close = el("button", "x bl-close", "×");
  close.type = "button";
  close.id = "backlog-close";
  close.setAttribute("aria-label", "Close project notes");
  close.title = "Close (Esc)";
  close.onclick = () => closeBacklog();

  head.append(titleWrap, tabWrap, el("span", "sp"), filterWrap, close);

  noteEl = el("div", "bl-note");
  noteEl.id = "backlog-note";
  noteEl.setAttribute("role", "status");
  noteEl.hidden = true;

  bodyEl = el("div", "bl-body");
  bodyEl.id = "backlog-body";
  bodyEl.setAttribute("role", "tabpanel");

  section.append(head, noteEl, bodyEl);
  overlay.append(section);
  overlay.addEventListener("pointerdown", (e) => {
    if (e.target === overlay) closeBacklog();
  });
  document.body.append(overlay);
}

function renderChrome() {
  if (!view || !filterEl || !projEl || !tabs) return;
  projEl.textContent = view.p.name;
  projEl.title = view.p.name;
  const onHistory = view.tab === "history";
  tabs.now.classList.toggle("on", !onHistory);
  tabs.history.classList.toggle("on", onHistory);
  tabs.now.setAttribute("aria-selected", String(!onHistory));
  tabs.history.setAttribute("aria-selected", String(onHistory));
  filterEl.placeholder = onHistory ? "Filter history…" : "Filter notes…";
  if (filterEl.value !== view.query) filterEl.value = view.query;
  filterEl.disabled = view.tab === "now" && !view.exists;
}

// ---- reading and writing the file ----

function parseHistory(raw: unknown): HistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const keys = new Set<string>(SECTIONS.map((s) => s.key));
  const out: HistoryEntry[] = [];
  for (const e of raw) {
    if (!e || typeof e !== "object") continue;
    const r = e as Record<string, unknown>;
    const who: Who = r.who === "you" || r.who === "agent" || r.who === "file" ? r.who : "file";
    const changes: DocChange[] = [];
    for (const c of Array.isArray(r.changes) ? r.changes : []) {
      if (!c || typeof c !== "object") continue;
      const d = c as Record<string, unknown>;
      if (!["added", "removed", "changed", "moved"].includes(String(d.kind))) continue;
      if (typeof d.section !== "string" || !keys.has(d.section) || typeof d.text !== "string") continue;
      const ch: DocChange = { kind: d.kind as DocChange["kind"], section: d.section as SectionKey, text: d.text };
      if (typeof d.from === "string" && keys.has(d.from)) ch.from = d.from as SectionKey;
      if (typeof d.before === "string") ch.before = d.before;
      if (typeof d.done === "boolean") ch.done = d.done;
      changes.push(ch);
    }
    if (changes.length) out.push({ time: typeof r.time === "number" ? r.time : 0, who, changes });
  }
  return out;
}

async function loadHistory(v: View) {
  const run = ++historyRun;
  try {
    const raw = await invoke<unknown>("backlog_history", { path: v.p.path });
    if (run !== historyRun) return;
    v.history = parseHistory(raw);
    v.historyLoaded = true;
  } catch (e) {
    if (run !== historyRun) return;
    v.history = [];
    v.historyLoaded = true;
    note(`Could not read the history of the notes: ${String(e)}`, true);
  }
}

/** Writes the diff against the last text the app knew and moves `last` forward. Returns the entry, if any. */
async function recordChange(p: Project, text: string, last: string, who: Who): Promise<HistoryEntry | null> {
  if (text === last) return null;
  const changes = diff(last, text);
  if (!changes.length) return null;
  const entry: HistoryEntry = { time: nowSec(), who, changes };
  await invoke("backlog_log", { path: p.path, entry, last: text });
  return entry;
}

/** What changed between what the app knew and what is on disk now; any program may have written it. */
async function recordExternal(v: View, text: string, last: string, who: Who) {
  try {
    await recordChange(v.p, text, last, who);
  } catch (e) {
    note(`Saved, but the change was not recorded in history: ${String(e)}`, true);
  }
}

/** Who changed the file if it was not this window: the agent while one works here. */
const other = (p: Project): Who => (agentBusy(p.path) ? "agent" : "file");

// ---- actions, including replay after CHANGED_ON_DISK ----

function locate(doc: Doc, action: Exclude<Action, { kind: "start" | "add" }>): Item | undefined {
  if (action.id) {
    for (const s of SECTIONS) {
      const it = items(doc, s.key).find((i) => i.id === action.id);
      if (it) return it;
    }
  }
  const inSection = items(doc, action.section).find((i) => i.text === action.text);
  if (inSection) return inSection;
  for (const s of SECTIONS) {
    const it = items(doc, s.key).find((i) => i.text === action.text);
    if (it) return it;
  }
  return undefined;
}

/** Applies a user action to any copy of the document, so it can be replayed on a newer file from disk. */
function applyAction(doc: Doc, action: Action): Doc {
  if (action.kind === "start") return emptyDoc();
  if (action.kind === "add") return addItem(doc, action.section, action.text, { date: today() });
  const item = locate(doc, action);
  switch (action.kind) {
    case "edit":
      if (item) return editItem(doc, item.id, action.newText);
      // the item disappeared in the meantime: keep what the user typed as a new item
      return addItem(doc, action.section, action.newText, { date: today() });
    case "toggle":
      if (!item) return doc;
      return items(doc, "todo").some((i) => i.id === item.id) ? toggleDone(doc, item.id) : doc;
    case "move":
      return item ? moveItem(doc, item.id, action.to) : doc;
    case "drop":
      if (item) return dropItem(doc, item.id, action.why, today());
      return addItem(doc, "dropped", action.text, { why: action.why, date: today() });
    case "outdate":
      if (item) return outdateItem(doc, item.id, action.now, today());
      return addItem(doc, "outdated", action.text, { now: action.now, date: today() });
    case "remove":
      return item ? removeItem(doc, item.id) : doc;
  }
}

// Actions run one after another: a quick second Enter queues behind the first write.
let actionChain: Promise<void> = Promise.resolve();

function runAction(action: Action): Promise<void> {
  const next = actionChain.then(() => doAction(action));
  actionChain = next.catch(() => {});
  return next;
}

/** Puts the words of a change that was not saved back into the section's add box. */
function keepTyped(v: View, action: Action) {
  if (action.kind !== "add" && action.kind !== "edit") return;
  const typed = action.kind === "add" ? action.text : action.newText;
  const box = view === v ? bodyEl?.querySelector<HTMLInputElement>(`input[data-add="${action.section}"]`) : null;
  const kept = [box?.value ?? v.drafts[action.section], typed].filter(Boolean).join(" ");
  v.drafts[action.section] = kept;
  if (box) box.value = kept; // the redraw reads the boxes before it replaces them
}

async function doAction(action: Action) {
  const v = view;
  if (!v) return;
  note(""); // the error of the action before
  v.busy = true;
  let curDoc = v.doc;
  let curText = v.text;
  let applied = applyAction(curDoc, action);
  let nextText = print(applied);
  let settled = false;
  let wrote = false;
  try {
    if (action.kind !== "start" && nextText === curText) {
      settled = true;
      return;
    }
    for (let attempt = 0; attempt < 8 && !settled; attempt++) {
      try {
        await invoke("backlog_write", { path: v.p.path, text: nextText, base: curText });
        const changes = diff(curDoc, applied);
        v.doc = applied;
        v.text = nextText;
        v.exists = true;
        wrote = true;
        settled = true;
        if (changes.length) {
          const entry: HistoryEntry = { time: nowSec(), who: "you", changes };
          try {
            await invoke("backlog_log", { path: v.p.path, entry, last: nextText });
          } catch (e) {
            note(`Saved, but the change was not recorded in history: ${String(e)}`, true);
          }
        } else if (attempt > 0) {
          note("The file changed on disk; your change was applied to the new version.");
        }
      } catch (e) {
        if (!String(e).startsWith("CHANGED_ON_DISK")) throw e;
        // Read what is actually there and apply the same action to it; never clobber another writer.
        const r = await invoke<BacklogRead>("backlog_read", { path: v.p.path });
        const last = r.last ?? "";
        await recordExternal(v, r.text, last, other(v.p));
        if (action.kind === "start" && (r.exists || r.text.trim())) {
          // someone created the file meanwhile: show theirs, write nothing
          curText = r.text;
          curDoc = parse(r.text);
          applied = curDoc;
          nextText = r.text;
          v.doc = curDoc;
          v.text = curText;
          v.exists = r.exists;
          settled = true;
          break;
        }
        curText = r.text;
        curDoc = parse(r.text);
        applied = applyAction(curDoc, action);
        nextText = print(applied);
        if (nextText === curText) {
          v.doc = curDoc;
          v.text = curText;
          v.exists = r.exists;
          settled = true;
          break;
        }
      }
    }
    if (!settled) {
      // Kept changing under us: never lose what the user typed; it is left in that section's box.
      keepTyped(v, action);
      note("The notes kept changing on disk; your change was not saved. Press Enter to try again.", true);
    }
  } catch (e) {
    if (!wrote) keepTyped(v, action);
    note(`Could not save the notes: ${String(e)}`, true);
  } finally {
    v.busy = false;
    if (view === v) {
      if (wrote || settled) renderChrome();
      renderBody();
      if (action.kind === "add" && view === v) {
        // keep the cursor in the add box so Enter adds the next one
        const inp = bodyEl?.querySelector<HTMLInputElement>(`input[data-add="${action.section}"]`);
        inp?.focus();
        inp?.setSelectionRange(inp.value.length, inp.value.length);
      }
    }
  }
}

// ---- drafts, so a redraw never eats what is being typed ----

function captureInputs() {
  if (!view || !bodyEl) return;
  bodyEl.querySelectorAll<HTMLInputElement>("input[data-add]").forEach((inp) => {
    const key = inp.dataset.add as SectionKey;
    if (key) view!.drafts[key] = inp.value;
  });
  const active = document.activeElement as HTMLElement | null;
  if (active?.classList.contains("bl-edit")) {
    const inp = active as HTMLInputElement;
    const row = inp.closest<HTMLElement>(".bl-item");
    if (row) {
      const section = row.dataset.section as SectionKey;
      const original = inp.dataset.original ?? "";
      view.editDraft = { section, original, value: inp.value, start: inp.selectionStart ?? inp.value.length, end: inp.selectionEnd ?? inp.value.length };
      // the old input is about to leave the page: do not let its blur commit a stale edit
      inp.onblur = null;
      inp.onkeydown = null;
    }
  }
  if (active instanceof HTMLInputElement && active.dataset.add) {
    focusAdd = { section: active.dataset.add as SectionKey, pos: active.selectionStart ?? active.value.length };
  }
}

function restoreInputs() {
  if (!view || !bodyEl) return;
  if (view.editDraft) {
    const d = view.editDraft;
    view.editDraft = null;
    const it = items(view.doc, d.section).find((i) => i.text === d.original);
    const row = it ? bodyEl.querySelector<HTMLElement>(`.bl-item[data-id="${it.id}"]`) : null;
    if (it && row) {
      beginEdit(row, it, d.section, d);
      return;
    }
    // the item itself is gone (someone changed it): keep the typed words in the add box
    const add = bodyEl.querySelector<HTMLInputElement>(`input[data-add="${d.section}"]`);
    const old = view.drafts[d.section] ?? "";
    const kept = old ? `${old} ${d.value}` : d.value;
    view.drafts[d.section] = kept;
    if (add) add.value = kept;
  }
  if (focusAdd) {
    const f = focusAdd;
    focusAdd = null;
    const inp = bodyEl.querySelector<HTMLInputElement>(`input[data-add="${f.section}"]`);
    if (inp) {
      inp.focus();
      const pos = Math.min(f.pos, inp.value.length);
      inp.setSelectionRange(pos, pos);
    }
  }
}

// ---- rendering the Now tab ----

function itemSearchText(it: Item): string {
  return fold([it.text, it.why ?? "", it.now ?? "", it.date ?? ""].join(" "));
}

function beginEdit(row: HTMLElement, item: Item, section: SectionKey, draft?: DraftEdit) {
  if (row.querySelector("input.bl-edit")) return;
  const textEl = row.querySelector<HTMLElement>(".bl-text");
  if (!textEl) return;
  const input = document.createElement("input");
  input.className = "bl-edit";
  input.type = "text";
  input.value = draft ? draft.value : item.text;
  input.dataset.original = item.text;
  input.setAttribute("aria-label", `Edit item in ${SHORT_TITLE[section]}`);
  input.autocomplete = "off";
  input.spellcheck = true;
  textEl.replaceWith(input);
  input.focus();
  if (draft) input.setSelectionRange(draft.start, draft.end);
  else input.select();
  let done = false;
  const finish = async (save: boolean) => {
    if (done) return;
    done = true;
    input.onblur = null;
    input.onkeydown = null;
    const value = input.value.replace(/\s+/g, " ").trim();
    if (!save || !value || value === item.text) {
      input.replaceWith(textEl);
      row.focus();
      return;
    }
    input.blur();
    await runAction({ kind: "edit", section, id: item.id, text: item.text, newText: value });
  };
  input.onkeydown = (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  };
  input.onblur = () => finish(true);
}

function openMoveMenu(item: Item, section: SectionKey, x: number, y: number) {
  popup(
    x,
    y,
    SECTIONS.filter((s) => s.key !== section).map((s) => ({
      label: SHORT_TITLE[s.key],
      run: () => runAction({ kind: "move", section, id: item.id, text: item.text, to: s.key }),
    })),
  );
}

function openItemMenu(item: Item, section: SectionKey, anchor: HTMLElement) {
  const r = anchor.getBoundingClientRect();
  const x = r.left;
  const y = r.bottom + 4;
  popup(x, y, [
    { label: "Move to…", run: () => openMoveMenu(item, section, x, y) },
    {
      label: "Drop with a reason…",
      run: async () => {
        const why = await askLine("Why was this dropped?", "e.g. too slow on 10k points", item.why ?? "", r, "Drop");
        if (why !== null) await runAction({ kind: "drop", section, id: item.id, text: item.text, why });
      },
    },
    {
      label: "Mark outdated…",
      run: async () => {
        const now = await askLine("What is true instead?", "e.g. 2 kHz after the new ADC", item.now ?? "", r, "Mark outdated");
        if (now !== null) await runAction({ kind: "outdate", section, id: item.id, text: item.text, now });
      },
    },
    "-",
    { label: "Delete", run: () => runAction({ kind: "remove", section, id: item.id, text: item.text }) },
  ]);
}

/** An item typed into Outdated or Dropped says only half: asks for the other half. Without an answer it stays as typed. */
async function askRest(section: "outdated" | "dropped", text: string) {
  const box = () => bodyEl?.querySelector<HTMLInputElement>(`input[data-add="${section}"]`);
  const add = box()?.getBoundingClientRect();
  if (!add || overlay?.hidden || !view || !items(view.doc, section).some((i) => i.text === text)) return;
  const at = new DOMRect(add.left + 260, add.top, add.width, add.height); // askLine puts its box 260 px left of a menu button
  if (section === "outdated") {
    const now = await askLine("What is true instead?", "e.g. 20 Hz since the new sensor", "", at, "Save", "Skip");
    if (now !== null) await runAction({ kind: "outdate", section, text, now });
  } else {
    const why = await askLine("Why was this dropped?", "e.g. too slow on 10k points", "", at, "Save", "Skip");
    if (why !== null) await runAction({ kind: "drop", section, text, why });
  }
  box()?.focus();
}

/** A small inline ask beside the item (not a browser prompt, which the app's webview does not have). */
function askLine(title: string, placeholder: string, initial: string, anchor: DOMRect, confirmLabel: string, cancelLabel = "Cancel"): Promise<string | null> {
  closeAsk();
  return new Promise((resolve) => {
    const box = el("div", "bl-ask");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", title);
    const label = el("label", "bl-ask-title", title);
    const input = document.createElement("input");
    input.type = "text";
    input.value = initial;
    input.placeholder = placeholder;
    input.setAttribute("aria-label", title);
    input.autocomplete = "off";
    input.spellcheck = true;
    const row = el("div", "bl-ask-row");
    const cancel = el("button", "quiet", cancelLabel);
    cancel.type = "button";
    const ok = el("button", "primary", confirmLabel);
    ok.type = "button";
    row.append(el("span", "sp"), cancel, ok);
    box.append(label, input, row);
    document.body.append(box);
    const width = 300;
    const left = Math.max(8, Math.min(anchor.left - width + 40, innerWidth - width - 8));
    const height = box.offsetHeight || 104;
    const top = anchor.bottom + 6 + height > innerHeight - 8 ? Math.max(8, anchor.top - height - 6) : anchor.bottom + 6;
    box.style.left = `${left}px`;
    box.style.top = `${top}px`;

    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      cleanup();
      resolve(value);
    };
    const cleanup = () => {
      window.removeEventListener("pointerdown", away, true);
      box.remove();
      ask = null;
    };
    const away = (e: Event) => {
      if (!box.contains(e.target as Node)) finish(null);
    };
    const submit = () => {
      const v = input.value.replace(/\s+/g, " ").trim();
      finish(v || null);
    };
    cancel.onclick = () => finish(null);
    ok.onclick = submit;
    input.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        submit();
      }
    };
    ask = { el: box, cancel: () => finish(null) };
    window.addEventListener("pointerdown", away, true);
    input.focus();
    input.select();
  });
}

function closeAsk() {
  ask?.cancel();
}

function renderItem(item: Item, section: SectionKey, query: string): HTMLElement {
  const row = el("div", "bl-item");
  row.dataset.id = item.id;
  row.dataset.section = section;
  row.tabIndex = 0;
  if (section === "dropped") row.classList.add("dropped");
  if (section === "outdated") row.classList.add("outdated");
  if (section === "todo" && item.done) row.classList.add("done");
  if (query) row.classList.add("match");

  if (section === "todo") {
    const check = document.createElement("input");
    check.type = "checkbox";
    check.className = "bl-check";
    check.checked = !!item.done;
    check.setAttribute("aria-label", item.done ? `Mark "${item.text}" as not done` : `Mark "${item.text}" as done`);
    check.onclick = (e) => e.stopPropagation();
    check.onchange = () => {
      runAction({ kind: "toggle", section, id: item.id, text: item.text });
    };
    row.append(check);
  }

  const text = el("span", "bl-text", item.text);
  row.append(text);

  const subs = el("div", "bl-subs");
  for (const [k, v] of [["Why", item.why], ["Instead", item.now]]) {
    if (!v) continue;
    const sub = el("div", "bl-sub");
    sub.append(el("span", "bl-sub-k", k), el("span", "bl-sub-v", v));
    subs.append(sub);
  }
  if (subs.childElementCount) row.append(subs);

  const meta = el("div", "bl-meta");
  if (item.date && (section === "dropped" || section === "outdated" || item.why || item.now)) {
    meta.append(el("span", "bl-date", item.date));
  }
  const menuBtn = el("button", "quiet bl-more", "⋯");
  menuBtn.type = "button";
  menuBtn.setAttribute("aria-label", `Actions for "${item.text}"`);
  menuBtn.setAttribute("aria-haspopup", "menu");
  menuBtn.title = "Actions";
  menuBtn.onclick = (e) => {
    e.stopPropagation();
    openItemMenu(item, section, menuBtn);
  };
  meta.append(menuBtn);
  row.append(meta);

  row.onclick = (e) => {
    const t = e.target as HTMLElement;
    if (t.closest("button, input, .bl-sub, .bl-meta")) return;
    beginEdit(row, item, section);
  };
  row.onkeydown = (e) => {
    if (e.target !== row) return;
    if (e.key === "Enter") {
      e.preventDefault();
      beginEdit(row, item, section);
    }
  };
  return row;
}

function renderSection(key: SectionKey, query: string, quiet = false): HTMLElement | null {
  if (!view) return null;
  const v = view;
  const all = items(v.doc, key);
  const q = fold(query);
  const matches = (it: Item) => !q || itemSearchText(it).includes(q);

  const sec = el("section", `bl-sec${quiet ? " quiet-sec" : ""}`);
  sec.dataset.section = key;
  const head = el("div", "bl-sec-head");
  head.append(icon(key));
  const title = el("h3", "", UI_TITLE[key]);
  head.append(title);
  sec.append(head);

  const list = el("div", "bl-items");
  let shown = 0;
  let emptyLine = "";

  if (key === "todo") {
    const active = all.filter((i) => !i.done);
    const done = all.filter((i) => i.done);
    const shownActive = active.filter(matches);
    const shownDone = q ? done.filter(matches) : done;
    for (const it of shownActive) {
      list.append(renderItem(it, key, q));
      shown++;
    }
    if (done.length) {
      if (q && shownDone.length === 0) {
        // keep the Done fold out of the way when filtering and nothing matches it
      } else {
        const foldBtn = el("button", "bl-fold");
        foldBtn.type = "button";
        const open = q ? true : v.doneOpen;
        foldBtn.setAttribute("aria-expanded", String(open));
        foldBtn.append(el("span", "bl-caret", open ? "▾" : "▸"), el("span", "", `Done (${done.length})`));
        foldBtn.onclick = () => {
          if (q) return;
          v.doneOpen = !v.doneOpen;
          renderBody();
        };
        list.append(foldBtn);
        if (open) {
          for (const it of shownDone) {
            list.append(renderItem(it, key, q));
            shown++;
          }
        }
      }
    }
    if (shown === 0 && !q) emptyLine = EMPTY_LINE[key];
    if (q && shown === 0) return null;
    if (q && done.length && !shownDone.length && !shownActive.length) return null;
  } else {
    const shownItems = all.filter(matches);
    for (const it of shownItems) {
      list.append(renderItem(it, key, q));
      shown++;
    }
    if (q && shown === 0) return null;
    if (!all.length && !q) emptyLine = EMPTY_LINE[key];
  }

  if (emptyLine) list.append(el("p", "bl-empty", emptyLine));
  sec.append(list);

  if (!(q && shown === 0)) {
    const add = el("div", "bl-add");
    add.append(icon("plus", "bl-ico bl-plus"));
    const inp = document.createElement("input");
    inp.type = "text";
    inp.dataset.add = key;
    inp.placeholder = ADD_PLACEHOLDER[key];
    inp.setAttribute("aria-label", ADD_PLACEHOLDER[key]);
    inp.autocomplete = "off";
    inp.spellcheck = true;
    inp.value = v.drafts[key] ?? "";
    inp.oninput = () => {
      v.drafts[key] = inp.value;
    };
    inp.onkeydown = (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        const text = inp.value.replace(/\s+/g, " ").trim();
        if (!text) return;
        inp.value = "";
        delete v.drafts[key];
        const added = runAction({ kind: "add", section: key, text });
        if (key === "outdated" || key === "dropped") void added.then(() => askRest(key, text));
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (inp.value) {
          inp.value = "";
          delete v.drafts[key];
        } else {
          inp.blur();
        }
      }
    };
    add.append(inp);
    sec.append(add);
  }
  return sec;
}

function renderNow(host: HTMLElement) {
  if (!view) return;
  const q = view.query;
  const anyMatch = () => {
    if (!fold(q)) return true;
    return SECTIONS.some((s) => items(view!.doc, s.key).some((it) => itemSearchText(it).includes(fold(q))));
  };
  if (fold(q) && !anyMatch()) {
    const none = el("div", "bl-nomatch");
    none.append(icon("state", "bl-ico bl-noneico"), el("p", "", `Nothing matches “${q.trim()}”.`));
    host.append(none);
    return;
  }

  const wrap = el("div", "bl-now");
  wrap.append(el("p", "bl-about", "Agents read this before they work, and update it as they go."));
  const cols = el("div", "bl-cols");
  const left = el("div", "bl-col bl-main");
  const right = el("div", "bl-col bl-side");
  for (const key of ["goals", "state"] as SectionKey[]) {
    const s = renderSection(key, q);
    if (s) left.append(s);
  }
  for (const key of ["todo", "decisions"] as SectionKey[]) {
    const s = renderSection(key, q);
    if (s) right.append(s);
  }
  cols.append(left, right);
  wrap.append(cols);

  const dropped = renderSection("dropped", q, true);
  const outdated = renderSection("outdated", q, true);
  if (dropped || outdated) {
    const band = el("div", "bl-quiet");
    const bandHead = el("div", "bl-quiet-head");
    bandHead.append(icon("dropped", "bl-ico"), el("span", "", "Rejected or out of date"));
    band.append(bandHead);
    const grid = el("div", "bl-quiet-grid");
    if (dropped) grid.append(dropped);
    if (outdated) grid.append(outdated);
    band.append(grid);
    wrap.append(band);
  }
  host.append(wrap);
}

function renderEmpty(host: HTMLElement) {
  const box = el("div", "bl-onboard");
  const art = el("div", "bl-onboard-art");
  art.append(icon("backlog", "bl-ico bl-bigico"));
  const h = el("h3", "", "No notes for this project yet");
  const p1 = el(
    "p",
    "",
    "Project notes are one short page about the project: what it is for, what is true now, what is left to do, the decisions made, and the ideas that were tried and dropped.",
  );
  const p2 = el(
    "p",
    "muted",
    "They live in .overtree/backlog.md on this computer only (never in git). Agents read them before they work and update them as they go, so what was rejected stays out of reach and what stopped being true is not repeated.",
  );
  const start = el("button", "primary bl-start", "Start the notes");
  start.type = "button";
  start.onclick = () => runAction({ kind: "start" });
  box.append(art, h, p1, p2, start);
  host.append(box);
}

// ---- rendering the History tab ----

function renderHistory(host: HTMLElement) {
  if (!view) return;
  const v = view;
  if (!v.historyLoaded) {
    host.append(el("p", "bl-loading", "Reading the history…"));
    return;
  }
  const q = fold(v.query);
  const changeMatches = (c: DocChange) =>
    !q || fold([c.kind, tickText(c), c.text, c.before ?? "", c.from ?? "", c.section, SHORT_TITLE[c.section], SHORT_TITLE[c.from ?? c.section]].join(" ")).includes(q);
  const entries = v.history
    .map((e, i) => ({ e, i }))
    .sort((a, b) => b.e.time - a.e.time || b.i - a.i) // newest first; later lines win ties within one second
    .map(({ e }) => {
      const matching = q ? e.changes.filter(changeMatches) : e.changes;
      if (q && !matching.length && !fold(e.who).includes(q)) return null;
      return { ...e, shown: q && !matching.length ? e.changes : matching };
    })
    .filter((e): e is HistoryEntry & { shown: DocChange[] } => !!e);

  if (!entries.length) {
    const none = el("div", "bl-nomatch");
    if (q) none.append(icon("state", "bl-ico bl-noneico"), el("p", "", `No history matches “${q.trim()}”.`));
    else {
      none.append(icon("history", "bl-ico bl-noneico"), el("p", "", "No changes recorded yet."));
      const sub = el("p", "bl-nomatch-sub", "Edits made here, by an agent, or in a text editor show up here on the next reading of the file.");
      none.append(sub);
    }
    host.append(none);
    return;
  }

  const dayKey = (sec: number) => {
    const d = new Date(sec * 1000);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  };
  const now = new Date();
  const todayKey = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
  const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  const yestKey = `${yest.getFullYear()}-${pad2(yest.getMonth() + 1)}-${pad2(yest.getDate())}`;

  const groups = new Map<string, (HistoryEntry & { shown: DocChange[] })[]>();
  for (const e of entries) {
    const k = dayKey(e.time);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(e);
  }

  const wrap = el("div", "bl-history");
  for (const [key, list] of groups) {
    const day = el("section", "bh-day");
    const d = new Date(list[0].time * 1000);
    const title = el("h3", "bh-daytitle");
    const label = key === todayKey ? "Today" : key === yestKey ? "Yesterday" : "";
    if (label) title.append(el("span", "bh-today", label));
    title.append(el("span", "bh-date", d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric" })));
    day.append(title);
    const ul = el("div", "bh-entries");
    for (const e of list) {
      const entry = el("article", "bh-entry");
      const meta = el("div", "bh-meta");
      const badge = el("span", `bh-badge ${e.who}`, e.who);
      const d2 = new Date(e.time * 1000);
      const time = el("time", "bh-time", `${pad2(d2.getHours())}:${pad2(d2.getMinutes())}`);
      time.dateTime = d2.toISOString();
      meta.append(badge, time);
      entry.append(meta);
      const changes = el("ul", "bh-changes");
      for (const c of e.shown) {
        const li = el("li", `bh-change ${c.kind}`);
        if (c.kind === "moved") {
          const from = el("span", "bh-sec from", SHORT_TITLE[c.from ?? c.section]);
          const arrow = el("span", "bh-arrow", "→");
          const to = el("span", "bh-sec to", SHORT_TITLE[c.section]);
          const move = el("span", "bh-move");
          move.append(from, arrow, to);
          li.append(move, el("span", "bh-moved-text", c.text));
        } else if (c.kind === "changed") {
          const sec = el("span", "bh-sec", SHORT_TITLE[c.section]);
          const before = c.before ?? "";
          if (before === c.text) {
            li.append(sec, el("span", "bh-text", c.text));
            if (c.done === undefined) li.append(el("span", "bh-tag", "changed"));
          } else {
            const old = el("span", "bh-old", before);
            const arrow = el("span", "bh-arrow", "→");
            const nu = el("span", "bh-new", c.text);
            li.append(sec, old, arrow, nu);
          }
          if (c.done !== undefined) li.append(el("span", `bh-tag${c.done ? " done" : " undone"}`, tickText(c)));
        } else if (c.kind === "removed") {
          const sec = el("span", "bh-sec", SHORT_TITLE[c.section]);
          li.append(sec, el("span", "bh-sign", "−"), el("span", "bh-old", c.text));
        } else {
          const sec = el("span", "bh-sec", SHORT_TITLE[c.section]);
          li.append(sec, el("span", "bh-sign", "+"), el("span", "bh-new", c.text));
        }
        changes.append(li);
      }
      entry.append(changes);
      ul.append(entry);
    }
    day.append(ul);
    wrap.append(day);
  }
  host.append(wrap);
}

// ---- opening, closing, and drawing ----

function renderBody(opts: { resetScroll?: boolean } = {}) {
  if (!bodyEl || !view) return;
  captureInputs();
  const scroll = bodyEl.scrollTop;
  bodyEl.replaceChildren();
  if (view.tab === "history") renderHistory(bodyEl);
  else if (!view.exists) renderEmpty(bodyEl);
  else renderNow(bodyEl);
  bodyEl.scrollTop = opts.resetScroll ? 0 : scroll;
  restoreInputs();
}

function selectTab(tab: Tab) {
  if (!view) return;
  if (view.tab === tab) return;
  captureInputs();
  view.tab = tab;
  if (tab === "history") view.historyLoaded = false;
  renderChrome();
  renderBody({ resetScroll: true });
  if (tab === "history") {
    const v = view;
    loadHistory(v).then(() => {
      if (view === v) renderBody();
    });
  }
}

async function syncOpen(recordWho: Who, resetScroll: boolean) {
  if (!view) return;
  const v = view;
  try {
    const r = await invoke<BacklogRead>("backlog_read", { path: v.p.path });
    const last = r.last ?? "";
    if (r.text !== last) await recordExternal(v, r.text, last, recordWho);
    if (view !== v) return;
    v.text = r.text;
    v.exists = r.exists;
    v.doc = parse(r.text);
    if (v.tab === "history") await loadHistory(v);
    if (view === v) {
      renderChrome();
      renderBody({ resetScroll });
    }
  } catch (e) {
    note(`Could not read the notes: ${String(e)}`, true);
    if (view === v) renderBody({ resetScroll });
  }
}

export async function openBacklog() {
  const p = project;
  if (!p || !$("work") || $("work").hidden) return;
  ensureOverlay();
  opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const same = view?.p.path === p.path;
  if (!same) {
    view = {
      p,
      text: "",
      exists: false,
      doc: parse(""),
      tab: "now",
      query: "",
      doneOpen: false,
      history: [],
      historyLoaded: false,
      busy: false,
      drafts: {},
      editDraft: null,
    };
  } else if (view) {
    // reopening starts on Now with the whole backlog in view
    view.tab = "now";
    view.query = "";
    view.historyLoaded = false;
  }
  if (filterEl) filterEl.value = view?.query ?? "";
  if (!overlay) return;
  overlay.hidden = false;
  window.addEventListener("keydown", onKeyDown, true);
  renderChrome();
  win?.focus();
  renderBody({ resetScroll: !same });
  await syncOpen(other(p), !same);
}

function closeBacklog() {
  if (!overlay || overlay.hidden) return;
  closeAsk();
  const menu = document.querySelector(".menu");
  if (menu) {
    menu.remove();
    // popup()'s own listeners clean themselves up on the next pointer or key event
  }
  captureInputs();
  overlay.hidden = true;
  window.removeEventListener("keydown", onKeyDown, true);
  note("");
  if (opener?.isConnected && !$("work").hidden) opener.focus();
  opener = null;
}

function onKeyDown(e: KeyboardEvent) {
  if (!overlay || overlay.hidden) return;
  if (e.key === "Escape") {
    if (ask) {
      e.preventDefault();
      e.stopPropagation();
      closeAsk();
      return;
    }
    if (document.querySelector(".menu")) return; // popup() closes its menu first
    const t = e.target as HTMLElement | null;
    if (t?.closest?.(".bl-edit, .bl-add input")) return; // the field cancels its own edit first
    const active = document.activeElement as HTMLElement | null;
    if (active?.closest?.(".bl-edit, .bl-add input")) return;
    e.preventDefault();
    e.stopPropagation();
    closeBacklog();
    return;
  }
  if (e.key === "Tab") {
    if (ask || document.querySelector(".menu") || !win) return;
    const focusables = [...win.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]')].filter(
      (h) => h.offsetParent !== null && !h.hasAttribute("hidden"),
    );
    if (!focusables.length) {
      e.preventDefault();
      win.focus();
      return;
    }
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement as HTMLElement | null;
    if (!active || !win.contains(active)) {
      e.preventDefault();
      first.focus();
    } else if (e.shiftKey && (active === first || active === win)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  }
}

/** Gives `p` an empty backlog if it has none, for an agent to fill. */
export async function startBacklog(p: Project) {
  const r = await invoke<BacklogRead>("backlog_read", { path: p.path });
  if (!r.text.trim()) await invoke("backlog_write", { path: p.path, text: templateText(), base: r.text });
}

/** Called after an agent's run (or a file change noticed elsewhere): records the diff in the history
 * and refreshes the window if it is open. */
export async function noteBacklogChange(p: Project, who: "agent" | "file") {
  try {
    const r = await invoke<BacklogRead>("backlog_read", { path: p.path });
    const last = r.last ?? "";
    if (r.text !== last) {
      const changes = diff(last, r.text);
      if (changes.length) {
        const entry: HistoryEntry = { time: nowSec(), who, changes };
        await invoke("backlog_log", { path: p.path, entry, last: r.text });
      }
    }
    if (view && view.p.path === p.path && overlay && !overlay.hidden) {
      captureInputs();
      view.text = r.text;
      view.exists = r.exists;
      view.doc = parse(r.text);
      if (view.tab === "history") await loadHistory(view);
      renderChrome();
      renderBody();
    }
  } catch (e) {
    if (view && view.p.path === p.path && overlay && !overlay.hidden) note(`Could not record the change in the notes: ${String(e)}`, true);
  }
}
