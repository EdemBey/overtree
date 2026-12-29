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
    /// How many autosaves are on top of the history (see `autosaves`), and the commit under them.
    pub(crate) autosaves: u32,
    pub(crate) base: String,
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
    let mut st = GitState { merging: merging(&path), ..parse_git_status(&String::from_utf8_lossy(&out.stdout)) };
    st.base.clone_from(&st.head);
    if let Some((base, n)) = autosaves(&path) {
        (st.base, st.autosaves) = (base, n);
    }
    Ok(st)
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

/// Git credential helper that answers only for `$OVERTREE_HOST` (git sends `host=name:port`, so the port is cut
/// off before comparing). printf, not echo: a token with a backslash must survive.
pub(crate) const CRED_HELPER: &str = r#"credential.helper=!f() { test "$1" = get || return 0; h=; while read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; h="${h%:*}"; test "$h" = "$OVERTREE_HOST" && printf '%s\n' username=git "password=$OVERTREE_TOKEN"; }; f"#;

/// A git command that talks to origin, with the saved token for origin's host if there is one.
pub(crate) fn git_remote(path: &Path, args: &[&str]) -> Result<String, String> {
    let mut c = git(path);
    // shortcut: a transfer that gets no bytes for five minutes is given up, so a dead connection (after sleep, say)
    // cannot hold a project or a queue place forever; raise it if a huge project's first snapshot takes longer
    c.args(["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=300"]);
    let url = run_git(git(path).args(["remote", "get-url", "origin"])).unwrap_or_default();
    let host = parse_url(&url).ok().map(|(host, ..)| host);
    if let Some((host, token)) = host.as_ref().and_then(|h| Some((h, token_for(h)?))) {
        // the token reaches git through the environment, never the command line, and only
        // for origin's host: another remote or a submodule elsewhere never sees it
        c.env("OVERTREE_TOKEN", token).env("OVERTREE_HOST", host).args([
            "-c",
            "credential.helper=",
            "-c",
            CRED_HELPER,
        ]);
    }
    run_git(c.args(args)).map_err(|e| {
        // the UI asks for a new token on this prefix (same as a failed clone)
        let auth = ["Authentication failed", "could not read Username", "returned error: 403", "returned error: 401"].iter().any(|m| e.contains(m));
        match (&host, auth) {
            (Some(h), true) => format!("AUTH_REQUIRED:{h}:{}", refused(token_for(h).is_some(), e.contains("returned error: 403"))),
            _ => e,
        }
    })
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
const PRIVATE: [&str; 2] = [".overtree", ".cache"];

/// Stages everything but `PRIVATE`, which leaves git if it got there; the files stay on the disk.
pub(crate) fn stage(path: &Path) -> Result<String, String> {
    run_git(git(path).args(["add", "-A"]))?;
    run_git(git(path).args(["rm", "-r", "-f", "-q", "--cached", "--ignore-unmatch", "--"]).args(PRIVATE.map(|d| format!(":(top,icase){d}"))))
}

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
        || name.ends_with(".synctex.gz")
        || name.ends_with(".run.xml")
        // no PDF here: a standalone figure's PDF, or a main.pdf kept for a supervisor, is meant to be published
        || ["pem", "key", "p12", "aux", "log", "fls", "fdb_latexmk", "blg", "out", "toc", "lof", "lot", "xdv", "bcf", "nav", "snm", "idx"].contains(&ext)
}

/// The message of an autosave; its last line is what tells it from a commit of the user's.
const AUTOSAVE: &str = "Autosave\n\nMade by OverTree while you typed. The next commit or Sync puts it into one commit with the others.";

/// The autosaves on top of the history that no server has: the commit under them, and how many there are. None
/// without any. They are this copy's alone, so they may be folded into one commit.
pub(crate) fn autosaves(path: &Path) -> Option<(String, u32)> {
    let log = run_git(git(path).args(["log", "-n", "5000", "--first-parent", "--format=%P%x1f%B%x1e", "HEAD", "--not", "--remotes"])).ok()?;
    let mut found = None;
    for (parents, message) in log.split('\x1e').filter_map(|c| c.trim_start().split_once('\x1f')) {
        if message.trim() != AUTOSAVE || parents.is_empty() || parents.contains(' ') {
            break;
        }
        found = Some((parents.to_string(), found.map_or(1, |(_, n)| n + 1)));
    }
    found
}

/// A commit of what is on the disk now, made while the user pauses: a point to come back to, on this computer only.
/// Says whether there was anything to commit.
pub(crate) fn autosave(path: &Path) -> Result<bool, String> {
    if merging(path) {
        return Ok(false);
    }
    ready(path)?;
    stage(path)?;
    if run_git(git(path).args(["diff", "--cached", "--quiet"])).is_ok() {
        return Ok(false);
    }
    need_identity(path)?;
    // no hooks and no signature: either may ask the user something, every half minute
    run_git(git(path).args(["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m", AUTOSAVE])).map(|_| true)
}

/// The first step of a sync, and again at the start of the next: finishes a merge whose marks are gone, or commits
/// what changed since the last commit that is no autosave: those become part of this one. Never a key, a password
/// file or TeX's own output from a terminal build.
pub(crate) fn commit(path: &Path, message: &str, done: &mut Vec<String>) -> Result<(), String> {
    ready(path)?;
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
        stage(path)?;
        let was = run_git(git(path).args(["rev-parse", "-q", "--verify", "HEAD"])).ok();
        let folded = autosaves(path);
        if let Some((base, _)) = &folded {
            run_git(git(path).args(["reset", "-q", "--soft", base]))?; // the files and what is staged stay as they are
        }
        if run_git(git(path).args(["diff", "--cached", "--quiet"])).is_err() {
            let message = if message.trim().is_empty() { "Update" } else { message.trim() };
            let made = need_identity(path).and_then(|()| run_git(git(path).args(["commit", "-m", message])));
            if let (Err(_), Some(_), Some(was)) = (&made, &folded, &was) {
                run_git(git(path).args(["reset", "-q", "--soft", was]))?; // the autosaves are the history again
            }
            made?;
            if !done.iter().any(|d| d.starts_with("committed")) {
                done.push(format!("committed “{}”", message.lines().next().unwrap_or_default()));
            }
        }
    }
    Ok(())
}

/// Whether the project can be committed: a branch is checked out, and nothing new in it is private or not its own.
fn ready(path: &Path) -> Result<(), String> {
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
        "autosave" => autosave(&path).map(|made| if made { "made".into() } else { String::new() }),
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
