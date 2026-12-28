// People from Overleaf's history, and the ⋯ menu: updates, signing out of Overleaf and git.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { confirm, message } from "@tauri-apps/plugin-dialog";
import { $, oops, say, status } from "./util";
import { popup, refresh, typingInList } from "./home";
import { openPlugins } from "./plugins";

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
/** Asks GitHub for the newest release. `loud` (the menu items) says what it found, in a dialog: a project may be open; the daily check says something only when there is news. */
export async function checkUpdate(loud: boolean) {
  const note = (text: string) => loud && (say(text), status(text));
  try {
    note("Checking for updates…");
    const u = await invoke<{ current: string; latest: string; newer: boolean; url: string; how: string; command: string }>("check_update");
    try {
      localStorage.setItem("update-checked", String(Date.now()));
    } catch {
      // not remembered: it asks again next start
    }
    if (u.newer) {
      releaseUrl = u.url;
      // how this copy was installed says how to update it: Homebrew has a command, Nix updates with the flake or channel
      $("updtext").textContent = `overtree ${u.latest} is available (this is ${u.current}).${u.how === "nix" ? " It was installed with Nix: update the overtree input of your flake, or your channel, and rebuild." : ""}`;
      $("updcmd").textContent = u.command;
      $("updcmd").hidden = $("updcopy").hidden = !u.command;
      $("upd").hidden = false;
      note("");
      const text = [$("updtext").textContent, u.command && `To update, run in a terminal:\n${u.command}`].filter(Boolean).join("\n\n");
      if (loud && (await confirm(text, { title: "Update available", okLabel: "View release", cancelLabel: "Later" }))) invoke("open_release", { url: releaseUrl }).catch(oops);
    } else if (loud) {
      note("");
      await message(`You have the newest version, ${u.current}.`, { title: "overtree is up to date" });
    }
  } catch {
    note("");
    if (loud) await message("Couldn't reach GitHub to check for updates. Are you offline?", { title: "Check for updates", kind: "warning" }).catch(oops);
  }
}
$("updcopy").onclick = () =>
  navigator.clipboard.writeText($("updcmd").textContent ?? "").then(
    () => say("Copied. Paste it into a terminal."),
    () => say("Couldn't copy: select the command and copy it by hand.", true),
  );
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
    { label: "Plugins…", run: () => void openPlugins() },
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
