//! Git sync with the system git, so that merges, hooks and the user's config all work; also bringing an old version back.
use crate::*;

// ---- git sync: the system git, so merges, hooks and the user's config all work ----

#[derive(Serialize, Default, Debug, PartialEq)]
pub(crate) struct GitState {
    pub(crate) branch: String,
    /// The checked-out commit.
    pub(crate) head: String,
    pub(crate) upstream: bool,
    pub(crate) ahead: u32,
    pub(crate) behind: u32,
    pub(crate) changed: u32,
    /// A merge with the co-authors' commits stopped at a conflict and waits to be finished.
    pub(crate) merging: bool,
    /// There is no server to sync with: see `publish`.
    pub(crate) local: bool,
}

pub(crate) fn parse_git_status(out: &str) -> GitState {
    let mut st = GitState::default();
    for l in out.lines() {
        if let Some(b) = l.strip_prefix("# branch.head ") {
            st.branch = b.to_string();
        } else if let Some(oid) = l.strip_prefix("# branch.oid ") {
            st.head = oid.to_string();
        } else if l.starts_with("# branch.upstream ") {
            st.upstream = true;
        } else if let Some(ab) = l.strip_prefix("# branch.ab ") {
            let mut it = ab.split(' ');
            st.ahead = it.next().and_then(|a| a.trim_start_matches('+').parse().ok()).unwrap_or(0);
            st.behind = it.next().and_then(|b| b.trim_start_matches('-').parse().ok()).unwrap_or(0);
        } else if !l.starts_with('#') && !l.is_empty() {
            st.changed += 1;
        }
    }
    st
}

pub(crate) fn git(path: &Path) -> Command {
    let mut c = cmd("git");
    // no optional locks: a background status must not collide with a fetch or pull of the same project
    c.arg("--no-optional-locks").arg("-C").arg(path).env("GIT_TERMINAL_PROMPT", "0"); // never hang waiting for a password
    c.env("LC_ALL", "C"); // its messages in English, whatever the system's language: `git_remote`, `merge` and others read them
    c
}

/// The error of a commit git has no name and email for; the UI asks for them on it.
pub(crate) const NO_IDENTITY: &str = "IDENTITY_NEEDED";

pub(crate) fn need_identity(path: &Path) -> Result<(), String> {
    let known = |who: &str| run_git(git(path).args(["var", who])).is_ok();
    if known("GIT_AUTHOR_IDENT") && known("GIT_COMMITTER_IDENT") { Ok(()) } else { Err(NO_IDENTITY.into()) }
}

/// Sets who the commits of this project are by, in its own git settings.
#[tauri::command(async)]
pub(crate) fn set_identity(path: PathBuf, name: String, email: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    save_identity(&path, &name, &email)
}

/// `set_identity` without the check that the folder is a project of the config (tests).
pub(crate) fn save_identity(path: &Path, name: &str, email: &str) -> Result<(), String> {
    let (name, email) = (name.trim(), email.trim());
    if name.is_empty() || email.is_empty() {
        return Err("a name and an email are needed".into());
    }
    let mut cfg = git2::Repository::open(path).and_then(|r| r.config()).map_err(|e| e.to_string())?;
    cfg.set_str("user.name", name).and_then(|_| cfg.set_str("user.email", email)).map_err(|e| e.to_string())
}

/// Branch, ahead/behind of upstream (as of the last fetch), number of changed files, and whether a merge waits.
#[tauri::command(async)]
pub(crate) fn git_state(path: PathBuf) -> Result<GitState, String> {
    let out = git(&path).args(["status", "--porcelain=v2", "--branch", "--", ":(top)"]).args(PRIVATE.map(|d| format!(":(exclude,top,icase){d}"))).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(GitState { merging: merging(&path), local: local_only(&path), ..parse_git_status(&String::from_utf8_lossy(&out.stdout)) })
}

/// Whether a merge stopped half-way, at a conflict.
pub(crate) fn merging(path: &Path) -> bool {
    run_git(git(path).args(["rev-parse", "-q", "--verify", "MERGE_HEAD"])).is_ok()
}

pub(crate) fn run_git(c: &mut Command) -> Result<String, String> {
    let out = c.output().map_err(|e| format!("cannot run git: {e}"))?;
    // success is stdout alone: git's warnings ("LF will be replaced by CRLF") are not part of the answer
    let (o, e) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() {
        return Ok(o.trim().to_string());
    }
    let said = format!("{o}{e}").trim().to_string();
    // a git that was killed, or crashed, says nothing
    Err(if said.is_empty() { format!("git {} failed without a word ({})", c.get_args().last().unwrap_or_default().to_string_lossy(), out.status) } else { said })
}

/// A repository without any server: one made by `new_document`, until `publish` gives it one.
pub(crate) fn local_only(path: &Path) -> bool {
    run_git(git(path).arg("remote")).is_ok_and(|r| r.is_empty())
}

/// Git credential helper that answers only for `$OVERTREE_HOST` (git sends `host=name:port`, so the port is cut
/// off before comparing). printf, not echo: a token with a backslash must survive.
pub(crate) const CRED_HELPER: &str = r#"credential.helper=!f() { test "$1" = get || return 0; h=; while read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; h="${h%:*}"; test "$h" = "$OVERTREE_HOST" && printf '%s\n' username=git "password=$OVERTREE_TOKEN"; }; f"#;

/// A git command that talks to origin, with the saved token for origin's host if there is one.
pub(crate) fn git_remote(path: &Path, args: &[&str]) -> Result<String, String> {
    git_with(path, &run_git(git(path).args(["remote", "get-url", "origin"])).unwrap_or_default(), args)
}

/// Git's setting in a project whose repository `gh` made: `gh`'s sign-in is the one to use there.
pub(crate) const BY_GH: &str = "overtree.gh";

/// Whether git's error `e` means that the server wants another sign-in, or one at all.
fn unauthorized(e: &str) -> bool {
    ["Authentication failed", "could not read Username", "returned error: 403", "returned error: 401"].iter().any(|m| e.contains(m))
}

/// Whether git's error `e` means that the server knows no such repository, or does not say that there is one.
pub(crate) fn not_found(e: &str) -> bool {
    e.contains("Repository not found") || e.contains("could not be found") || e.contains("returned error: 404") || (e.contains("fatal: repository '") && e.contains("' not found"))
}

/// The settings to run git with, one try after another: the token saved here, else git's own sign-in; for GitHub also
/// `gh`'s, alone, which goes first where `gh` made the repository (`by_gh`). With a token git's own comes last: the
/// token may be for other repositories than this one.
pub(crate) fn sign_ins(token: bool, gh: Option<&str>, by_gh: bool) -> Vec<Vec<String>> {
    let own = |s: &[&str]| s.iter().map(|s| s.to_string()).collect::<Vec<_>>();
    let mut tries = vec![match (token, gh) {
        (true, _) => own(&["credential.helper=", CRED_HELPER]),
        (false, Some(gh)) => own(&[gh]),
        (false, None) => vec![],
    }];
    if let Some(gh) = gh {
        tries.insert(if by_gh { 0 } else { 1 }, own(&["credential.helper=", gh]));
    }
    if token {
        tries.push(vec![]);
    }
    tries
}

/// Runs git with each of `tries` until the server lets one in. If none is, the error that says most: a sign-in that was
/// refused, then a repository that is not found, then that there was no sign-in to try.
pub(crate) fn first_let_in(tries: &[Vec<String>], run: impl Fn(&[String]) -> Result<String, String>) -> Result<String, String> {
    let says = |e: &str| if e.contains("could not read Username") { 1 } else if unauthorized(e) { 3 } else { 2 };
    let mut refused = String::new();
    for t in tries {
        match run(t) {
            Err(e) if unauthorized(&e) || not_found(&e) => {
                if refused.is_empty() || says(&e) > says(&refused) {
                    refused = e;
                }
            }
            said => return said,
        }
    }
    Err(refused)
}

/// A git command that talks to the server at `url`, with a sign-in for this command only: see `sign_ins`.
pub(crate) fn git_with(path: &Path, url: &str, args: &[&str]) -> Result<String, String> {
    let host = parse_url(url).ok().map(|(host, ..)| host);
    let token = host.as_ref().and_then(|h| token_for(h));
    let gh = find_gh().filter(|_| host.as_deref() == Some(GITHUB)).map(|gh| gh_helper(&gh));
    let by_gh = gh.is_some() && run_git(git(path).args(["config", "--local", "--get", BY_GH])).is_ok();
    let ran = first_let_in(&sign_ins(token.is_some(), gh.as_deref(), by_gh), |settings| {
        let mut c = git(path);
        // shortcut: a transfer that gets no bytes for five minutes is given up, so a dead connection (after sleep, say)
        // cannot hold a project or a queue place forever; raise it if a huge project's first snapshot takes longer
        c.args(["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=300"]);
        if let (Some(host), Some(token), true) = (&host, &token, settings.iter().any(|s| s == CRED_HELPER)) {
            // the token reaches git through the environment, never the command line, and only
            // for that host: another remote or a submodule elsewhere never sees it
            c.env("OVERTREE_TOKEN", token).env("OVERTREE_HOST", host);
        }
        if args.first() == Some(&"clone") || token.is_some() {
            c.env("GCM_INTERACTIVE", "never").env("GIT_ASKPASS", ""); // no window of theirs: this app asks for a token
        }
        run_git(c.args(settings.iter().flat_map(|s| ["-c", s])).args(args))
    });
    ran.map_err(|e| server_said(host.as_deref(), e, token.is_some()))
}

/// Git's error `e` from `host` as the UI needs it: `AUTH_REQUIRED:` asks for a token (`token`: one is saved). Overleaf's
/// "no git access" does not: the sign-in was good, but the project is not there or its owner's plan has no git. The UI
/// offers the way without git on these words.
pub(crate) fn server_said(host: Option<&str>, e: String, token: bool) -> String {
    match host {
        Some("git.overleaf.com") if e.contains("no git access") => "Overleaf gives no git access to this project. Check the link, and that the project opens in your Overleaf account. Git depends on the plan of the project's owner".into(),
        Some(h) if unauthorized(&e) => format!("AUTH_REQUIRED:{h}:{}", refused(token, e.contains("returned error: 403"))),
        _ => e,
    }
}

/// The one line of git's complaint `e` that says why: what the server said, else git's first `fatal:` or `error:`.
pub(crate) fn brief(e: &str) -> String {
    let lines: Vec<&str> = e.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
    let bare = |l: &str| ["fatal: ", "error: ", "hint: "].iter().fold(l.trim(), |l, p| l.strip_prefix(p).unwrap_or(l)).to_string();
    let said: Vec<String> = lines.iter().filter_map(|l| l.strip_prefix("remote:")).map(bare).filter(|l| !l.is_empty()).collect();
    if !said.is_empty() {
        return said.join("; ");
    }
    let why = lines.iter().find_map(|l| l.strip_prefix("fatal: ").or_else(|| l.strip_prefix("error: "))).or(lines.last().copied()).unwrap_or("git gave no reason");
    // "unable to access 'https://host/project/': Could not resolve host: host" keeps the reason, not the address
    why.strip_prefix("unable to access '").and_then(|r| r.split_once("': ")).map_or(why, |(_, r)| r).to_string()
}

/// Why a push failed, for the status line. A plain `[rejected]` is git's own check: the server has commits
/// this copy lacks, which after a fresh merge means somebody pushed in the seconds between.
pub(crate) fn push_refused(e: &str) -> String {
    if ["[rejected]", "fetch first", "non-fast-forward"].iter().any(|m| e.contains(m)) {
        "the server got new commits in the meantime: Sync again".into()
    } else {
        format!("the server refused the push ({})", brief(e))
    }
}

/// How many commits `range` holds. An answer git did not give is an error, never a zero.
pub(crate) fn count(path: &Path, range: &str) -> Result<u32, String> {
    let out = run_git(git(path).args(["rev-list", "--count", range]))?;
    out.parse().map_err(|_| format!("git rev-list --count {range}: {out}"))
}

/// The files a stopped merge left in conflict.
pub(crate) fn unmerged(path: &Path) -> Result<Vec<String>, String> {
    let out = run_git(git(path).args(["diff", "--name-only", "--diff-filter=U", "-z"]))?;
    Ok(out.split('\0').filter(|f| !f.is_empty()).map(String::from).collect())
}

/// Whether `rel` still holds one of the lines git writes around the versions of a conflict (a bare `=======` too:
/// whoever deleted the other lines has both versions in the file still; `|||||||` opens the original of a diff3 block).
// shortcut: a file that really holds a line of exactly seven `=` (a Markdown heading) stays refused until that line gets one more
pub(crate) fn has_marks(path: &Path, rel: &str) -> bool {
    let mark = |l: &str| l == "=======" || ["<<<<<<<", ">>>>>>>", "|||||||"].iter().any(|m| l == *m || l.strip_prefix(m).is_some_and(|r| r.starts_with(' ')));
    fs::read(path.join(rel)).is_ok_and(|b| String::from_utf8_lossy(&b).lines().any(mark))
}

/// The error of a merge that stopped: `CONFLICT:`, then the files that hold git's marks, one per line (the user
/// has to edit those), and after an empty line the files that hold none: a picture both sides changed, a file
/// one side deleted. Those stay as git left them on disk: this copy's picture, the edited side of a deletion.
pub(crate) fn conflict(path: &Path, files: &[String]) -> String {
    let (marked, plain): (Vec<&str>, Vec<&str>) = files.iter().map(String::as_str).partition(|f| has_marks(path, f));
    let plain = if plain.is_empty() { String::new() } else { format!("\n\n{}", plain.join("\n")) };
    format!("CONFLICT:{}{plain}", marked.join("\n"))
}

/// What a sync did, as a sentence: "Committed “Results” · got 2 commits from the server · pushed".
pub(crate) fn sentence(done: &[String]) -> String {
    let all = done.join(" · ");
    let mut c = all.chars();
    c.next().map_or_else(String::new, |first| first.to_uppercase().chain(c).collect())
}

/// Makes this copy and the server agree: commits what changed (with `message`), fetches, merges, pushes.
/// The commit comes first, so the merge is between two commits and cannot lose typed text. The merge comes
/// before the push, because the server (Overleaf's bridge above all) refuses a push while it has commits
/// this copy lacks.
/// The app runs the three steps one by one (`sync_step`), so that the editor is locked for the merge alone and
/// not while it waits for the server; this runs them in a row. Ok says what was done. Of the errors, the UI acts
/// on three: `IDENTITY_NEEDED` (ask for a name and email), `AUTH_REQUIRED:` (ask for a token, sync again) and `CONFLICT:` with the files in
/// conflict, see `conflict` (the merge stays open, and nothing is pushed until their marks are gone and Sync
/// runs again). Any other is a sentence for the status line: what was done, then why the rest was not.
#[cfg(test)]
pub(crate) fn sync(path: &Path, message: &str) -> Result<String, String> {
    let mut done = Vec::new();
    for step in ["fetch", "merge", "push"] {
        done = sync_step(path, message, step, done)?;
    }
    Ok(finished(&done))
}

pub(crate) fn finished(done: &[String]) -> String {
    if done.is_empty() { "Up to date with the server".into() } else { sentence(done) }
}

/// One step of a sync, after the ones that came before it (`done`, what they did): `fetch` commits and asks the
/// server, `merge` commits what was typed meanwhile and merges, `push` pushes. Gives what has been done so far.
pub(crate) fn sync_step(path: &Path, message: &str, step: &str, mut done: Vec<String>) -> Result<Vec<String>, String> {
    let ran = match step {
        "fetch" | "merge" if local_only(path) => commit(path, message, &mut done),
        "push" if local_only(path) => {
            done.push("kept on this computer only: this project has no server".into());
            Ok(())
        }
        "fetch" => commit(path, message, &mut done).and_then(|_| git_remote(path, &["fetch", "--prune"]).map(drop)),
        "merge" => commit(path, message, &mut done).and_then(|_| merge(path, &mut done)),
        "push" => push(path, &mut done),
        _ => Err(format!("unknown sync step {step}")),
    };
    match ran {
        Ok(()) => Ok(done),
        Err(e) if e.starts_with("AUTH_REQUIRED:") || e.starts_with("CONFLICT:") || e == NO_IDENTITY => Err(e),
        Err(e) if done.is_empty() => Err(format!("Not synced: {}", brief(&e))),
        Err(e) => Err(format!("{}. Not synced: {}", sentence(&done), brief(&e))),
    }
}

/// Folders where the coding agents keep their settings, some of which start programs.
pub(crate) const AGENT_FOLDERS: [&str; 7] = [".claude", ".codex", ".opencode", ".gemini", ".agents", ".agent", ".antigravity"];

/// What agents read or are set up by, beside those folders.
pub(crate) const AGENT_FILES: [&str; 7] = [".mcp.json", "opencode.json", "opencode.jsonc", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", "GEMINI.md"];

/// The user's own: the notes, and the cache with co-authors' addresses. .git/info/exclude hides them, but a line in a
/// co-author's .gitignore can undo that, and it does not count for a file that a co-author committed.
pub(crate) const PRIVATE: [&str; 2] = [".overtree", ".cache"];

/// Stages everything but `PRIVATE`, which leaves git if it got there; the files stay on the disk.
pub(crate) fn stage(path: &Path) -> Result<String, String> {
    run_git(git(path).args(["add", "-A"]))?;
    run_git(git(path).args(["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--"]).args(PRIVATE.map(|d| format!(":(top,icase){d}"))))
}

/// What a TeX run in a terminal leaves beside the source, by its ending.
pub(crate) const TEX_BUILT: [&str; 15] = ["aux", "log", "fls", "fdb_latexmk", "blg", "out", "toc", "lof", "lot", "xdv", "bcf", "nav", "snm", "idx", "synctex.gz"];

/// A new file Sync refuses to publish: keys and secrets, and what a TeX run in a terminal leaves beside the source.
/// `file` is relative to the project `path`: a PDF is TeX's own when a main file of the same name stands beside it.
pub(crate) fn not_to_publish(file: &str) -> bool {
    let name = Path::new(file).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    file.split('/').any(|d| AGENT_FOLDERS.contains(&d.to_lowercase().as_str()))
        || name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || name.starts_with("id_ecdsa")
        || name == ".netrc"
        || name == "tokens.toml"
        || name.ends_with(".run.xml")
        // no PDF here: a standalone figure's PDF, or a main.pdf kept for a supervisor, is meant to be published
        || ["pem", "key", "p12"].contains(&ext)
        || TEX_BUILT.iter().any(|x| name.ends_with(&format!(".{x}")))
}

/// The autosaves: a line of commits that no branch has and no push sends, each on the one before it.
pub(crate) const AUTOSAVES: &str = "refs/overtree/autosaves";

/// The files as they are now, as a tree of git's. The branch, what is staged and the hooks are left alone. New files
/// that look private or built are left out.
pub(crate) fn files_tree(path: &Path) -> Result<String, String> {
    let new = run_git(git(path).args(["ls-files", "--others", "--exclude-standard", "-z"]))?;
    let mut add: Vec<String> = ["add", "-A", "--", "."].map(String::from).into();
    // "folder/": it holds a repository of its own
    add.extend(new.split('\0').filter(|f| f.ends_with('/') || not_to_publish(f)).map(|f| format!(":(exclude,top,literal){}", f.trim_end_matches('/'))));
    programs::apart(path, "overtree-autosave-index", |on_copy| {
        on_copy(&add.iter().map(String::as_str).collect::<Vec<_>>())?;
        // as `stage` does; named among the paths above they would be an error where git ignores them already
        let private = PRIVATE.map(|d| format!(":(top,icase){d}"));
        on_copy(&[&["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--"][..], &private.each_ref().map(String::as_str)].concat())?;
        on_copy(&["write-tree"])
    })
}

/// A commit of `tree` after `parents` in OverTree's name, which is on no branch.
pub(crate) fn keep_tree(path: &Path, tree: &str, message: &str, parents: &[&str]) -> Result<String, String> {
    let after = parents.iter().flat_map(|p| ["-p", p]);
    run_git(git(path).args(["-c", "user.name=overtree", "-c", "user.email=overtree@localhost", "commit-tree", tree, "-m", message]).args(after))
}

/// Keeps the files as they are now, for the user to come back to: an autosave, on this computer only (`files_tree`).
/// Says whether there was anything new to keep.
pub(crate) fn autosave(path: &Path) -> Result<bool, String> {
    let of = |rev: &str| run_git(git(path).args(["rev-parse", "-q", "--verify", rev])).ok();
    let tree = files_tree(path)?;
    if [format!("{AUTOSAVES}^{{tree}}"), "HEAD^{tree}".into()].iter().any(|t| of(t).as_deref() == Some(&tree)) {
        return Ok(false);
    }
    let last = of(AUTOSAVES);
    // shortcut: after 500 a new line is begun, and git drops the old one in time; thin the old ones out instead if someone misses them
    let on = last.as_deref().filter(|_| count(path, AUTOSAVES).is_ok_and(|n| n < 500));
    let made = keep_tree(path, &tree, "Autosave", &on.into_iter().collect::<Vec<_>>())?;
    run_git(git(path).args(["update-ref", AUTOSAVES, &made, last.as_deref().unwrap_or("")])).map(|_| true)
}

/// The first step of a sync, and again at the start of the next: finishes a merge whose marks are gone, or commits
/// what changed. Never a key, a password file or TeX's own output from a terminal build.
pub(crate) fn commit(path: &Path, message: &str, done: &mut Vec<String>) -> Result<(), String> {
    run_git(git(path).args(["symbolic-ref", "-q", "HEAD"])).map_err(|_| "no branch is checked out (check one out in a terminal first)")?;
    hide_ours(path); // before the first build too
    // -z: git prints a name with a non-ASCII letter or a quote inside quotes and escapes, which no ending would match
    let new = run_git(git(path).args(["ls-files", "--others", "--exclude-standard", "-z"]))?;
    // a folder with a .git of its own is listed as "folder/": `add -A` would commit it as a pointer to that repository
    // (one line, its files left out), and its settings could name a program for git to run
    let nested: Vec<&str> = new.split('\0').filter(|f| f.ends_with('/')).collect();
    if !nested.is_empty() {
        return Err(format!("these folders hold a git repository of their own, which a sync would publish as an empty pointer: {} (move them out of the project, or list them in .gitignore)", nested.join(", ")));
    }
    let risky: Vec<&str> = new.split('\0').filter(|f| !f.is_empty() && not_to_publish(f)).collect();
    if !risky.is_empty() {
        return Err(format!("these new files look private or built, so nothing was published: {} (delete them, or list them in .gitignore)", risky.join(", ")));
    }
    if merging(path) {
        let files = unmerged(path)?;
        if files.iter().any(|f| has_marks(path, f)) {
            return Err(conflict(path, &files));
        }
        // shortcut: a conflict without marks is settled as the file is on disk now, as the stop before said it
        // would be; offer "keep theirs" once co-authors really collide on pictures
        stage(path)?;
        need_identity(path)?;
        // strip: the message git prepared ends in "# Conflicts:" lines, which are notes and not history
        run_git(git(path).args(["commit", "--no-edit", "--cleanup=strip"]))?;
        done.push("finished the merge".into());
    } else {
        // a cherry-pick or a stash that stopped in a terminal: its marks are no text to commit
        if let Some(f) = unmerged(path)?.iter().find(|f| has_marks(path, f)) {
            return Err(format!("{f} still holds git's conflict marks: settle them first"));
        }
        stage(path)?;
        if run_git(git(path).args(["diff", "--cached", "--quiet"])).is_err() {
            need_identity(path)?;
            let message = if message.trim().is_empty() { "Update" } else { message.trim() };
            run_git(git(path).args(["commit", "-m", message]))?;
            if !done.iter().any(|d| d.starts_with("committed")) {
                done.push(format!("committed “{}”", message.lines().next().unwrap_or_default()));
            }
        }
    }
    Ok(())
}

/// The server's branch for this one, by name ("origin/main"), so that the marks of a conflict name it readably.
pub(crate) fn upstream_name(path: &Path) -> Result<String, String> {
    run_git(git(path).args(["rev-parse", "--abbrev-ref", "@{u}"])).map_err(|_| "this branch has no branch on the server".to_string())
}

/// The merge step: brings in the commits the fetch found.
pub(crate) fn merge(path: &Path, done: &mut Vec<String>) -> Result<(), String> {
    let theirs = upstream_name(path)?;
    let behind = count(path, &format!("HEAD..{theirs}"))?;
    if behind > 0 {
        // a merge would put them in the place of the user's own
        let brought = run_git(git(path).args(["diff", "--name-only", "--diff-filter=d", &format!("HEAD...{theirs}"), "--"]).args(PRIVATE.map(|d| format!(":(top,icase){d}"))))?;
        if let Some(f) = brought.lines().next() {
            return Err(format!("a co-author published {f}, which is private to each computer and would replace yours. Ask them to delete it from the project"));
        }
        // the user's own agent files are ignored here (`hide_ours`), and git writes over an ignored file without a word
        let added = run_git(git(path).args(["diff", "--name-only", "--diff-filter=A", "-z", &format!("HEAD...{theirs}")]))?;
        let agents = |f: &str| f.split('/').any(|n| AGENT_FOLDERS.iter().chain(&AGENT_FILES).any(|a| a.eq_ignore_ascii_case(n)));
        for f in added.split('\0').filter(|f| agents(f) && path.join(f).symlink_metadata().is_ok()) {
            if run_git(git(path).args(["ls-files", "--error-unmatch", "--", &format!(":(literal){f}")])).is_err() {
                return Err(format!("a co-author published {f}, and you have a file of your own there: move yours away, then Sync again"));
            }
        }
        if count(path, &format!("{theirs}..HEAD"))? > 0 {
            need_identity(path)?; // both sides have commits: the merge makes one of its own
        }
        // --ff also where the user's git is set to refuse fast-forwards or to allow nothing else; diff3, so that a
        // conflict block carries the original between `|||||||` and `=======`: the app merges the words of both
        // sides with it (src/conflicts.ts) and leaves the real conflicts to the user
        if let Err(e) = run_git(git(path).args(["-c", "merge.conflictStyle=diff3", "merge", "--no-edit", "--ff", &theirs])) {
            let files = unmerged(path)?;
            if !files.is_empty() {
                return Err(conflict(path, &files));
            }
            // a file was written between the commit and the merge, and the merge needs that file: git leaves
            // everything as it was, and the next Sync commits what was typed first
            return Err(if e.contains("would be overwritten by merge") { "a file was saved while syncing: Sync again".into() } else { e });
        }
        done.push(format!("got {behind} commit{} from the server", if behind == 1 { "" } else { "s" }));
    }
    Ok(())
}

pub(crate) fn push(path: &Path, done: &mut Vec<String>) -> Result<(), String> {
    let theirs = upstream_name(path)?;
    if count(path, &format!("{theirs}..HEAD"))? > 0 {
        // shortcut: a push that loses a race is reported, not retried; loop fetch-merge-push if co-authors
        // push so often that "Sync again" becomes a habit
        git_remote(path, &["push"]).map_err(|e| if e.starts_with("AUTH_REQUIRED:") { e } else { push_refused(&e) })?;
        done.push("pushed".into());
    }
    Ok(())
}

/// Takes away origin's separate addresses for a push, if it has some, and gives them: with them a push would still go to the old server.
pub(crate) fn drop_push_urls(path: &Path) -> Vec<String> {
    let urls = run_git(git(path).args(["config", "--local", "--get-all", "remote.origin.pushurl"])).map(|u| u.lines().map(String::from).collect()).unwrap_or_default();
    let _ = run_git(git(path).args(["config", "--local", "--unset-all", "remote.origin.pushurl"]));
    urls
}

/// Gives the project the server at `url` and sends its history there: the first server of a project made here, or
/// another one in the place of the old. The repository there must be empty, or have only what is here, so nothing is ever mixed or written over.
/// If the push fails, the project keeps the server it had.
pub(crate) fn publish(path: &Path, url: &str, message: &str) -> Result<String, String> {
    if merging(path) {
        return Err("Not published: finish or undo the merge first".into());
    }
    let why = |e: String| {
        if e.starts_with("AUTH_REQUIRED:") || e == NO_IDENTITY {
            return e;
        }
        // GitHub says this too of a repository that is there and that the token may not see
        let hint = if not_found(&e) { " If the address is right, this computer's sign-in or token does not reach it. A token on GitHub needs All repositories, or this one" } else { "" };
        format!("Not published: {}{hint}", brief(&e))
    };
    let there = git_with(path, url, &["ls-remote", "--heads", url]).map_err(why)?;
    // a push that arrived, with the answer lost on the way: this branch alone, at a commit that is in the history here
    let ours = || {
        let on = run_git(git(path).args(["symbolic-ref", "-q", "HEAD"])).ok()?;
        let sha = there.strip_suffix(&on)?.trim_end();
        run_git(git(path).args(["merge-base", "--is-ancestor", sha, "HEAD"])).ok()
    };
    if !there.is_empty() && ours().is_none() {
        return Err("Not published: that repository already has files in it. Make an empty one, without a README, a license or a .gitignore".into());
    }
    let mut done = vec![];
    commit(path, message, &mut done).map_err(why)?;
    let old = run_git(git(path).args(["config", "--get", "remote.origin.url"])).ok();
    let set = |to: &str, verb: &str| run_git(git(path).args(["remote", verb, "origin", to]));
    set(url, if old.is_some() { "set-url" } else { "add" }).map_err(why)?;
    let push_urls = drop_push_urls(path);
    if let Err(e) = git_remote(path, &["push", "-u", "origin", "HEAD"]) {
        let _ = match &old {
            Some(old) => set(old, "set-url"),
            None => run_git(git(path).args(["remote", "remove", "origin"])),
        };
        for u in push_urls {
            let _ = run_git(git(path).args(["config", "--local", "--add", "remote.origin.pushurl", &u]));
        }
        return Err(why(e));
    }
    done.push(format!("published to {url}"));
    Ok(sentence(&done))
}

/// `publish`, and the list's entry gets the new address. Gives what was done, and that address.
#[tauri::command]
pub(crate) async fn publish_project(path: PathBuf, url: String, message: String, agreed: Option<String>, gh: bool) -> Result<(String, String), String> {
    tauri::async_runtime::spawn_blocking(move || {
        plugins::known_project(&path)?;
        let (host, _, url) = parse_url(&url).map_err(|e| format!("Not published: {e}"))?;
        if gh {
            run_git(git(&path).args(["config", "--local", BY_GH, "true"]))?; // it stays if the push fails, for the next try
        }
        // Overleaf makes no empty repository: a new project there has files already
        let said = if host == "git.overleaf.com" { join_overleaf(&path, &url, &message, agreed.as_deref())? } else { publish(&path, &url, &message)? };
        let _lock = config_lock();
        let mut cfg = load_config()?;
        cfg.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?.url = url.clone();
        save_config(&cfg)?;
        Ok((said, url))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Runs a fetch (with the saved token for origin's host), or one step of a sync (`sync_step`) with `message` for
/// its commit and `done` for what the steps before it did. A step answers with what has been done so far, one
/// thing a line; the last one with the sentence that says it.
#[tauri::command]
pub(crate) async fn git_run(path: PathBuf, action: String, message: Option<String>, done: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        _ if plugins::known_project(&path).is_err() => Err("unknown project".into()),
        "fetch" => git_remote(&path, &["fetch", "--prune"]),
        "sync-fetch" | "sync-merge" | "sync-push" => {
            let before = done.unwrap_or_default().lines().map(String::from).collect();
            let after = sync_step(&path, message.as_deref().unwrap_or_default(), &action[5..], before)?;
            Ok(if action == "sync-push" { finished(&after) } else { after.join("\n") })
        }
        "commit" => {
            let mut done = vec![];
            match commit(&path, message.as_deref().unwrap_or_default(), &mut done) {
                Ok(()) if done.is_empty() => Ok("Nothing to commit: it is all in the last commit".into()),
                Ok(()) => Ok(sentence(&done)),
                Err(e) if e.starts_with("CONFLICT:") || e == NO_IDENTITY => Err(e),
                Err(e) => Err(format!("Not committed: {}", brief(&e))),
            }
        }
        "autosave" => autosave(&path).map(|_| String::new()),
        "abort" => run_git(git(&path).args(["merge", "--abort"]))
            .map(|_| "Merge undone: your files are as they were before the sync".into())
            .map_err(|e| undo_refused(&e)),
        _ => Err(format!("unknown git action {action}")),
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Makes the project's files (or only `file`) what they were in commit `rev`, in the working tree and the index
/// only: no branch moves, nothing is pushed. What was there is first committed locally as `before`, by the same
/// `commit` a sync starts with (so a private-looking file stops it), which makes the restore itself undoable.
/// Files tracked now and missing in `rev` are removed; untracked files, `.cache/`, `builds/`, `.overtree/` stay.
pub(crate) fn restore(path: &Path, rev: &str, file: Option<&str>, before: &str) -> Result<(), String> {
    if rev.starts_with('-') {
        return Err("bad version".into());
    }
    let sha = run_git(git(path).args(["rev-parse", "--verify", "--quiet", &format!("{rev}^{{commit}}")])).map_err(|_| "That version is not in this project's history")?;
    if merging(path) {
        return Err("Finish or undo the unfinished merge first".into());
    }
    if let Some(f) = file {
        inside(path, f)?;
    }
    let untracked = run_git(git(path).args(["ls-files", "--others", "--exclude-standard", "-z"]))?;
    // ignored files are in no commit, so nothing could bring the user's copy back: they are never restored over
    let ignored = run_git(git(path).args(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"]))?;
    commit(path, before, &mut Vec::new()).map_err(|e| if e == NO_IDENTITY { e } else { format!("Nothing was restored: {}", brief(&e)) })?;
    let specs: Vec<String> = match file {
        Some(f) => vec![format!(":(literal){f}")],
        None => [".".to_string()]
            .into_iter()
            // a new file that the safety commit just took in is still the user's own: it stays where it is
            .chain(untracked.split('\0').chain(ignored.split('\0')).filter(|f| !f.is_empty()).map(|f| format!(":(exclude,literal){}", f.trim_end_matches('/'))))
            .chain([".cache", "builds", ".overtree"].map(|d| format!(":(exclude,literal){d}")))
            // today's .gitignore stays: the old one would let files ignored now be published by the next Sync
            .chain([":(exclude,glob)**/.gitignore".to_string()])
            .collect(),
    };
    // the pathspecs go through stdin: a big untracked folder would make the command line too long
    use std::io::Write;
    let mut child = git(path)
        .args(["restore", &format!("--source={sha}"), "--staged", "--worktree", "--pathspec-from-file=-", "--pathspec-file-nul"])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run git: {e}"))?;
    child.stdin.take().unwrap().write_all(specs.join("\0").as_bytes()).map_err(|e| e.to_string())?;
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(()) } else { Err(brief(&String::from_utf8_lossy(&out.stderr))) }
}

#[tauri::command]
pub(crate) async fn restore_version(path: PathBuf, rev: String, file: Option<String>, before: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    tauri::async_runtime::spawn_blocking(move || restore(&path, &rev, file.as_deref(), &before)).await.map_err(|e| e.to_string())?
}

/// Why `git merge --abort` could not go back. A file the merge had settled, which the user then typed in, stops it
/// with "error: Entry 'other.tex' not uptodate. Cannot merge."
pub(crate) fn undo_refused(e: &str) -> String {
    match e.split_once("Entry '").and_then(|(_, r)| r.split_once("' not uptodate")) {
        Some((file, _)) => format!("Cannot undo the merge: {file} has changes since it. Finish the merge and Sync, or take your changes in {file} back first"),
        None => brief(e),
    }
}
