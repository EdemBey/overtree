import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm } from "@tauri-apps/plugin-dialog";
import { $, oops, say, status } from "./util";
import { checkAll, popup, refresh, typingInList } from "./home";
import { refitPdfs } from "./pdf";
import "./graph";
import "./editor";
import "./compareView";
import "./preview";
import "./sync";

refresh().then(checkAll).catch(oops);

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
export const editSplit = splitters($("edit"));
export const cmpSplit = splitters($("cmp"));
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
export async function readOverleafHistory(loud: boolean) {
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
