// Two windows: making a private repository on GitHub, and what to do without Overleaf's git.
import "./move.css";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { el, say as sayHome, status } from "./util";
import { repoName } from "./repoName";
import type { Discard } from "./types";
import { project } from "./editor";
import { showCopy } from "./home";
import { askServer, publish } from "./sync";

const button = (label: string, onclick: () => unknown, className = "") => Object.assign(el("button", className, label), { type: "button", onclick });

/** An empty window with a title; it is taken away when it closes. */
function dialog(title: string) {
  const dlg = el("dialog", "plugins move");
  dlg.setAttribute("aria-label", title);
  const head = el("div", "pl-head");
  head.append(el("h2", "", title), el("span", "sp"), button("Close", () => dlg.close(), "quiet"));
  const body = el("div", "pl-body");
  dlg.append(head, body);
  dlg.addEventListener("close", () => dlg.remove());
  document.body.append(dlg);
  dlg.showModal();
  return { dlg, body };
}

// ---- a private repository on GitHub ----

/** Asks for a token if there is none, then for a name; makes the repository and publishes the open project there. */
export async function createOnGithub() {
  const p = project;
  if (!p) return;
  const { dlg, body } = dialog("New private repository on GitHub");
  const note = Object.assign(el("p", "muted"), { role: "status" });
  const say = (text: string, bad = false) => ((note.textContent = text), (note.className = bad ? "error" : "muted"));
  const byHand = () => button("I'll make it myself", () => {
    dlg.close();
    askServer();
    void invoke("open_new_repo", { gitlab: false }).catch(() => {});
  }, "quiet");

  function askToken(why: string) {
    const field = Object.assign(el("input"), { type: "password", required: true, placeholder: "Paste the token", autocomplete: "off" });
    field.setAttribute("aria-label", "Token for github.com");
    const form = el("form", "row");
    form.append(field, Object.assign(el("button", "primary", "Save"), { type: "submit" }));
    form.onsubmit = async (e) => {
      e.preventDefault();
      try {
        await invoke("set_token", { host: "github.com", token: field.value });
        await start(true);
      } catch (err) {
        say(String(err), true);
      }
    };
    const acts = el("div", "row");
    acts.append(button("Get a token", () => invoke("open_token_page", { host: "github.com/create" }).catch((e) => say(String(e), true))), byHand());
    body.replaceChildren(
      el("p", "", "OverTree needs a token of your GitHub account, once. Get a token opens GitHub's page with the name and the rights filled in. Being signed in to GitHub in your browser is not enough: OverTree does not see that."),
      el("p", "mv-must", "There, under “Repository access”, choose “All repositories” yourself. Without it the token cannot reach the new repository."),
      acts,
      form,
      note,
      el("p", "muted", "This is a strong token: with Administration and Contents it can change and delete any repository you own. OverTree keeps it in a file on this computer and sends it only to GitHub. If that is too much, make the repository yourself: then a token for that one repository, with Contents only, is enough. OverTree keeps one token for GitHub: this one takes the place of the one saved before, so if that was for a co-author's repository, it has to reach that too."),
    );
    say(why, !!why);
    field.focus();
  }

  function askName(login: string, gh: boolean) {
    const name = Object.assign(el("input"), { required: true, value: repoName(p!.path.split(/[\\/]/).pop() ?? ""), spellcheck: false, autocomplete: "off" });
    name.setAttribute("aria-label", "Name of the repository");
    const go = Object.assign(el("button", "primary", "Create and publish"), { type: "submit" });
    const form = el("form", "row");
    form.append(el("span", "", `github.com/${login}/`), name, el("span", "mv-private", "Private"), go);
    form.onsubmit = async (e) => {
      e.preventDefault();
      go.disabled = true;
      say("Making the repository…");
      try {
        const url = await invoke<string>("github_create", { name: name.value.trim(), gh });
        // closed, or another project opened, meanwhile: nothing is sent, and the user hears of the repository that is there now
        if (!dlg.open || project !== p) return (project ? status : sayHome)(`Not published. An empty private repository was made: ${url}. To use it, paste that link in Publish…`, true);
        dlg.close();
        // the address first: if the push fails, the form holds it for another try
        await publish(url, undefined, gh);
      } catch (err) {
        if (String(err).startsWith("AUTH_REQUIRED:")) return askToken("GitHub rejected the saved token");
        say(String(err), true);
        go.disabled = false;
      }
    };
    const acts = el("div", "row");
    acts.append(button(gh ? "Use a token instead" : "Use another token", () => askToken(""), "quiet"), byHand());
    body.replaceChildren(el("p", "", `All files of ${p!.name} and their history go to a new repository in the account ${login}${gh ? ", which GitHub's program gh is signed in to on this computer" : ""}. Only you see it, until you invite others.${p!.url ? " Sync goes there from then on. The repository it has now stays as it is." : ""}`), form, note, acts);
    say("");
    name.select();
  }

  /** `token`: with the saved token, whatever else there is. */
  async function start(token = false) {
    say("Asking GitHub…");
    try {
      const [login, gh] = await invoke<[string, boolean]>("github_login", { token });
      if (dlg.open) askName(login, gh);
    } catch (e) {
      const err = String(e);
      askToken(err.endsWith(":missing") ? "" : err.startsWith("AUTH_REQUIRED:") ? "GitHub rejected the saved token" : err);
    }
  }
  body.append(note);
  await start();
}

/** After a download: whether to publish the new project now. A window of our own: Escape closes it, which the system's does only with a button called Cancel. */
export function offerServer(name: string): Promise<boolean> {
  const { dlg, body } = dialog(`${name} is ready`);
  let yes = false;
  const go = button("Publish…", () => ((yes = true), dlg.close()), "primary");
  const acts = el("div", "row");
  acts.append(go, button("Not now", () => dlg.close()));
  body.append(
    el("p", "", "It is a project on this computer now, with a history of its own, and works without a server."),
    el("p", "", "It is not linked to Overleaf: co-authors' later changes there do not come here. To write together from now on, or to have a copy on a server, publish it to GitHub or GitLab. You can do that later too, with Publish…"),
    acts,
  );
  go.focus();
  return new Promise((done) => dlg.addEventListener("close", () => done(yes)));
}

// ---- going back to the server's version ----

/** Asks whether what the user changed may go. `note`: what to know before that, in red. Anything but the two buttons is a no. */
export function confirmDiscard(d: Discard, note: string): Promise<"discard" | "see" | ""> {
  const { dlg, body } = dialog("Discard my changes?");
  const list = (title: string, items: string[]) => {
    if (!items.length) return [];
    const l = el("ul", "mv-files");
    l.append(...items.map((t) => el("li", "", t)));
    return [el("h3", "", `${title} (${items.length})`), l];
  };
  const said = { removed: " · yours alone: removed from this computer", back: "", returned: " · you deleted it: it comes back" };
  let choice: "discard" | "see" | "" = "";
  const pick = (c: typeof choice) => () => ((choice = c), dlg.close());
  const cancel = button("Cancel", () => dlg.close());
  const acts = el("div", "row");
  acts.append(cancel, button("Discard my changes", pick("discard"), "danger"));
  if (d.server?.commits.length) acts.append(el("span", "sp"), button("See theirs in Compare", pick("see"), "quiet"));
  body.append(
    ...(note ? [el("p", "mv-must mv-danger", note)] : []),
    el("p", "", d.server ? "The project becomes what the server has. Nothing of yours is sent there." : "This project has no server for its branch, so it goes back to your last commit. The commits themselves stay."),
    ...list("Your files that change", d.files.map(([f, what]) => f + said[what])),
    ...list("Your commits that are not on the server", d.commits.map((c) => c.summary)),
    ...list("New from the server", (d.server?.commits ?? []).map((c) => `${c.author}: ${c.summary}`)),
    ...list("Not touched, and not kept in the history: private, built or ignored", d.stay),
    el("p", "muted", `What you have now is kept on this computer first: Compare lists it as “Before discarding my changes”, and can bring it back${d.files.some(([f]) => /(^|\/)\.gitignore$/.test(f)) ? ", except .gitignore, which Restore leaves alone" : ""}.${d.server?.commits.length ? " Bringing back all of it takes the new work from the server out again; bringing back one file touches only that file." : ""}`),
    acts,
  );
  cancel.focus();
  return new Promise((done) => dlg.addEventListener("close", () => done(choice)));
}

// ---- an Overleaf project that has other files ----

export type Overwrite = { key: string; files: number; gone: string[]; changed: string[]; large: boolean; sent: boolean };
/** Asks whether the files here may take the place of those on Overleaf. Anything but the button is a no. */
export function confirmOverwrite(lost: Overwrite, name: string): Promise<boolean> {
  const { dlg, body } = dialog("Replace the files on Overleaf?");
  const files = (title: string, names: string[]) => {
    if (!names.length) return [];
    const l = el("ul", "mv-files");
    l.append(...names.map((f) => el("li", "", f)));
    return [el("h3", "", title), l];
  };
  let yes = false;
  const cancel = button("Cancel", () => dlg.close());
  const acts = el("div", "row");
  acts.append(cancel, button("Connect and replace", () => ((yes = true), dlg.close()), lost.large ? "danger" : ""));
  body.append(
    el("p", "", `That Overleaf project has files of its own. If you connect ${name} to it, the next Sync puts the files from here in their place.`),
    ...(lost.large ? [el("p", "mv-must mv-danger", `This looks like more than an empty project: ${lost.files} file${lost.files === 1 ? "" : "s"}. Is it the right link, and not a paper someone is working on?`)] : []),
    ...(lost.sent ? [el("p", "mv-must mv-danger", "You sent this project to Overleaf before. This may be that one, edited a lot since: then those edits go out of its files too.")] : []),
    ...files(`Removed from Overleaf, because they are not here (${lost.gone.length})`, lost.gone),
    ...files(`Replaced with the version from here (${lost.changed.length})`, lost.changed),
    el("p", "muted", "What is there now stays in this project's history: Compare can show it and bring it back. Overleaf does not change before the next Sync, which Auto-sync does by itself if it is on."),
    acts,
  );
  cancel.focus();
  return new Promise((done) => dlg.addEventListener("close", () => done(yes)));
}

// ---- without Overleaf's git ----

const HIDDEN = "no-overleaf-git-hidden";
export const noGitHidden = () => localStorage.getItem(HIDDEN) === "1";
let wanted: "github" | "gitlab" = "github"; // where the user said the copy of the project should go

/** Publishes the open project to where the user chose to move. */
export function publishMoved() {
  if (wanted === "github") return void createOnGithub();
  askServer();
  void invoke("open_new_repo", { gitlab: true }).catch(() => {});
}

/** Explains what a free plan on Overleaf leaves out, and the way to GitHub or GitLab. `account`: it was just seen that this one has no git. */
export function explainNoGit(account = false) {
  if (document.querySelector("dialog.move[open]")) return;
  const { dlg, body } = dialog(account ? "Your Overleaf account has no git access" : "Without Overleaf's git access");
  const list = (tag: "ul" | "ol", items: string[]) => {
    const l = el(tag);
    l.append(...items.map((t) => el("li", "", t)));
    return l;
  };
  const go = (to: typeof wanted) => {
    wanted = to;
    dlg.close();
    if (project) publishMoved();
    else showCopy();
  };
  const box = Object.assign(el("input"), { type: "checkbox", checked: noGitHidden() });
  const never = el("label", "pl-on");
  never.append(box, " Don't show this again");
  const steps = list("ol", [
    "Download it from Overleaf. OverTree opens the page; you press download, and it becomes a project here.",
    "Give OverTree a GitHub token, once.",
    "OverTree makes a private repository and publishes the project there.",
    "Invite your co-authors: on GitHub, the repository's Settings → Collaborators. They clone it in OverTree. If their computer is not connected to GitHub yet, they need a classic token with the “repo” right: GitHub's fine-grained tokens do not work for someone else's repository.",
    "From then on, Sync sends your work and brings theirs.",
  ]);
  const token = steps.children[1] as HTMLElement; // only for whom this computer has no sign-in to GitHub
  token.hidden = true;
  invoke("github_login", { token: false }).catch(() => (token.hidden = false));
  const acts = el("div", "row");
  const first = button("Move to GitHub", () => go("github"), "primary");
  acts.append(first, button("GitLab", () => go("gitlab")), button("Not now", () => dlg.close(), "quiet"), el("span", "sp"), never);
  body.append(
    el("p", "", "Overleaf gives git access by the plan of a project's owner, and only paid plans have it."),
    el("h3", "", "What this means"),
    list("ul", [
      "Clone and Sync do not work with Overleaf projects whose owner is on a free plan, yours too if you are.",
      "They do work with a project whose owner pays, such as a co-author's or your group's.",
      "Everything else in OverTree works: writing, building the PDF, comparing versions, and the history on this computer.",
    ]),
    el("h3", "", "A free way to sync: GitHub"),
    el("p", "", "GitHub's free plan has private repositories and co-authors without a limit on their number. To move a project:"),
    steps,
    el("p", "muted", "Your co-authors have to move too. What someone still changes on Overleaf after that does not come here."),
    acts,
  );
  dlg.addEventListener("close", () => localStorage.setItem(HIDDEN, box.checked ? "1" : "0"));
  first.focus();
}

// asked once, right after signing in. An answer that cannot be read shows nothing
listen("overleaf-connected", async () => {
  if (!noGitHidden() && (await invoke<boolean | null>("overleaf_git").catch(() => null)) === false) explainNoGit(true);
}).catch(() => {});
