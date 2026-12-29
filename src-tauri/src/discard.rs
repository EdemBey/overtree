//! What the server has that is not here yet, and going back to it without what was written here.
use crate::*;
use std::collections::HashSet;

/// What was here before a discard: a commit of the files, on top of the commits that left the branch. One ref each, so
/// that nothing thins them out; no push sends them, and Compare lists them.
pub(crate) const DISCARDED: &str = "refs/overtree/discarded";

fn rev(path: &Path, rev: &str) -> Option<String> {
    run_git(git(path).args(["rev-parse", "-q", "--verify", rev])).ok()
}

/// The commits that `with` has and `without` has not, the newest first.
fn commits(path: &Path, with: &str, without: &str) -> Result<Vec<Commit>, String> {
    let list = || {
        let repo = git2::Repository::open(path)?;
        let mut walk = repo.revwalk()?;
        walk.push(git2::Oid::from_str(with)?)?;
        walk.hide(git2::Oid::from_str(without)?)?;
        walk.set_sorting(git2::Sort::TIME)?;
        walk.map(|id| repo.find_commit(id?).map(|c| commit_info(&c))).collect::<Result<Vec<_>, git2::Error>>()
    };
    list().map_err(|e| e.to_string())
}

/// What a sync would bring, as of the last fetch.
#[derive(Serialize, Debug)]
pub(crate) struct Incoming {
    /// The server's side of the branch.
    pub(crate) to: String,
    /// The last commit both sides have: from there to `to` is their work alone, without the user's own taken away.
    pub(crate) base: String,
    pub(crate) commits: Vec<Commit>,
}

/// None where the branch has no counterpart on a server.
#[tauri::command(async)]
pub(crate) fn incoming(path: PathBuf) -> Result<Option<Incoming>, String> {
    let (Some(head), Some(to)) = (rev(&path, "HEAD"), rev(&path, "@{u}")) else { return Ok(None) };
    let base = run_git(git(&path).args(["merge-base", &head, &to])).unwrap_or_else(|_| head.clone());
    Ok(Some(Incoming { commits: commits(&path, &to, &head)?, to, base }))
}

/// What a discard would do. The user agrees to `key`: to these files as they are, this branch and this server's side.
#[derive(Serialize, Debug)]
pub(crate) struct Discard {
    pub(crate) key: String,
    /// The server's side; none: there is none, and only what is not committed goes.
    pub(crate) server: Option<Incoming>,
    /// The user's changes, by file: `removed` from the disk, `back` to what it was, or `returned` after the user deleted it.
    pub(crate) files: Vec<(String, &'static str)>,
    /// The user's commits that leave the branch.
    pub(crate) commits: Vec<Commit>,
    /// Files that are neither kept nor touched: private ones, what TeX built, what the project ignores.
    pub(crate) stay: Vec<String>,
}

/// Whether `f` is in a folder of the user's own that git never gets.
fn private(f: &str) -> bool {
    PRIVATE.iter().any(|d| f.split('/').next().is_some_and(|top| top.eq_ignore_ascii_case(d)))
}

fn names(out: &str) -> impl Iterator<Item = &str> {
    out.split('\0').filter(|f| !f.is_empty())
}

type Files = std::collections::BTreeMap<String, (String, String)>;

/// Refuses if the server has something in the place of a file on the disk that is not among the `kept` ones: it would be
/// lost without a trace. The disk is asked, because it decides which names are one file: letter case, or an accent
/// written with other bytes.
fn nothing_in_the_way(path: &Path, kept: &Files, there: &Files) -> Result<(), String> {
    let refuse = |f: &str| Err(format!("The server has a file where {f} of yours is, which would be written over and is not kept in the history. Move or rename yours first"));
    let real = |f: &str| path.join(f).canonicalize().ok();
    // both are worked out once, and only where something is found in the place of a new name
    let kept_real = std::cell::OnceCell::new();
    // of a link only the link is kept, not the file it leads to
    let kept_real = || kept_real.get_or_init(|| kept.iter().filter(|(_, (m, _))| m != "120000").filter_map(|(k, _)| real(k)).collect::<HashSet<PathBuf>>());
    let lost = std::cell::OnceCell::new();
    let lost = || -> Result<&Vec<(PathBuf, String)>, String> {
        if lost.get().is_none() {
            let disk = run_git(git(path).args(["ls-files", "-z", "--cached", "--others"]))?;
            // of a repository inside only its commit is kept
            let not_kept = names(&disk).filter(|f| kept.get(*f).is_none_or(|(m, _)| m == "160000"));
            let _ = lost.set(not_kept.filter_map(|f| Some((real(f)?, f.trim_end_matches('/').to_string()))).collect());
        }
        Ok(lost.get().unwrap())
    };
    for (f, (mode, _)) in there {
        if kept.get(f).is_some_and(|(m, _)| (m == "160000") == (mode == "160000")) {
            continue; // kept, and no repository of its own that becomes a file
        }
        for (end, _) in f.match_indices('/').chain([(f.len(), "")]) {
            let part = &f[..end];
            let Ok(meta) = path.join(part).symlink_metadata() else { break };
            if meta.is_dir() {
                if path.join(part).join(".git").exists() {
                    return refuse(part);
                }
                if end == f.len() {
                    let dir = real(part);
                    if let Some((_, mine)) = lost()?.iter().find(|(r, _)| dir.as_ref().is_some_and(|d| r.starts_with(d))) {
                        return refuse(mine);
                    }
                }
                continue;
            }
            let is_kept = if meta.is_symlink() { kept.keys().any(|k| k.to_lowercase() == part.to_lowercase()) } else { real(part).is_some_and(|r| kept_real().contains(&r)) };
            if !is_kept {
                let mine = lost()?.iter().find(|(r, _)| Some(r) == real(part).as_ref()).map_or(part, |(_, f)| f);
                return refuse(mine);
            }
            break;
        }
    }
    Ok(())
}

/// Looks at everything and changes nothing. The second value is the tree of the files as they are now.
pub(crate) fn look(path: &Path) -> Result<(Discard, String), String> {
    if merging(path) || !unmerged(path)?.is_empty() {
        return Err("Finish or undo the unfinished merge first".into());
    }
    let branch = run_git(git(path).args(["symbolic-ref", "-q", "HEAD"])).map_err(|_| "no branch is checked out (check one out in a terminal first)")?;
    // git was told not to look at such a file (skip-worktree, assume-unchanged, a sparse checkout): what is kept would
    // hold its old text, and nobody would hear of it
    let flags = run_git(git(path).args(["ls-files", "-v", "-z"]))?;
    if let Some(f) = names(&flags).filter_map(|l| l.split_at_checked(2)).find(|(tag, f)| (tag.starts_with('S') || tag.starts_with(|c: char| c.is_ascii_lowercase())) && path.join(f).symlink_metadata().is_ok()) {
        return Err(format!("Git is told to ignore what changes in {}, so it cannot be kept. Take that flag off in a terminal first (git update-index --no-skip-worktree --no-assume-unchanged)", f.1));
    }
    let head = rev(path, "HEAD").ok_or("There is no commit yet to go back to")?;
    let server = incoming(path.to_path_buf())?;
    let to = server.as_ref().map_or(&head, |s| &s.to);
    // without a common version everything that is not on the server's side is the user's
    let base = run_git(git(path).args(["merge-base", &head, to])).unwrap_or_else(|_| to.clone());
    let tree = files_tree(path)?;
    let (kept, there) = (blobs(path, &tree)?, blobs(path, to)?);
    if let Some(f) = there.keys().find(|f| private(f)) {
        return Err(format!("a co-author published {f}, which is private to each computer and would replace yours. Ask them to delete it from the project"));
    }
    nothing_in_the_way(path, &kept, &there)?;

    let diff = run_git(git(path).args(["diff-tree", "-r", "-z", "--name-status", "--no-renames", &base, &tree]))?;
    let diff: Vec<&str> = names(&diff).collect();
    let files = diff.chunks_exact(2).filter(|c| !private(c[1])).filter_map(|c| match (c[0], there.contains_key(c[1])) {
        ("D", true) => Some((c[1].to_string(), "returned")),
        ("D", false) => None, // they deleted it too
        (_, true) => Some((c[1].to_string(), "back")),
        _ => Some((c[1].to_string(), "removed")),
    });
    let new = run_git(git(path).args(["ls-files", "-z", "--others", "--exclude-standard"]))?;
    let ignored = run_git(git(path).args(["ls-files", "-z", "--others", "--ignored", "--directory", "--exclude-per-directory=.gitignore"]))?;
    let mut stay: Vec<String> = names(&new).filter(|f| !kept.contains_key(*f)).chain(names(&ignored)).filter(|f| !private(f)).map(String::from).collect();
    stay.sort();
    stay.dedup();
    Ok((Discard { key: format!("{branch} {head} {to} {tree}"), files: files.collect(), commits: commits(path, &head, to)?, stay, server }, tree))
}

/// How the error begins if not everything could be put back: the UI stops Auto-sync then.
const HALF: &str = "The discard stopped half-way, and some files could not be put back";

/// Makes the files and the branch what the server has, or what the last commit has where there is no server. Only if
/// everything is as it was when the user agreed (`key`); else the error is `CHANGED`. What was here is kept first, and
/// nothing is sent. Gives the commit it is kept in, and what the next sync would send all the same: a file that could
/// not be removed or changed, one that the user's own .gitignore was hiding, a repository inside that moved on.
pub(crate) fn discard(path: &Path, key: &str) -> Result<(String, Vec<String>), String> {
    let (now, tree) = look(path)?;
    if now.key != key {
        return Err("CHANGED".into());
    }
    let why = |e: String| format!("Nothing was discarded: {}", brief(&e));
    let run = |args: &[&str]| run_git(git(path).args(["-c", "submodule.recurse=false"]).args(args));
    let head = rev(path, "HEAD").ok_or("There is no commit yet to go back to")?;
    let to = now.server.map_or(head.clone(), |s| s.to);
    // what was staged by hand and is neither in the last commit nor on the disk is somebody's text too
    let staged = run(&["write-tree"]).map_err(why)?;
    let mut parents = vec![head.clone()];
    if staged != tree && rev(path, "HEAD^{tree}").as_ref() != Some(&staged) {
        parents.push(keep_tree(path, &staged, "Staged before discarding my changes", &[&head]).map_err(why)?);
    }
    let was = keep_tree(path, &tree, "Before discarding my changes", &parents.iter().map(String::as_str).collect::<Vec<_>>()).map_err(why)?;
    run(&["update-ref", &format!("{DISCARDED}/{was}"), &was]).map_err(why)?;

    // the index as it is, with its flags: the way back
    let index = PathBuf::from(run(&["rev-parse", "--absolute-git-dir"]).map_err(why)?).join("index");
    let saved = index.with_extension("overtree-discard");
    // with its own time, as in `programs::apart`: by that git knows which files to read again
    let keep = || fs::copy(&index, &saved).and_then(|_| fs::File::options().write(true).open(&saved)?.set_modified(fs::metadata(&index)?.modified()?));
    keep().map_err(|e| why(e.to_string()))?;
    let back = |e: String| {
        let _ = fs::rename(&saved, &index);
        why(e)
    };
    // after files were written: whether they are all as they were is looked at, not assumed (the disk may be full)
    let undone = |e: String| {
        let said = back(e);
        let kept = "All you had is in Compare, as “Before discarding my changes”";
        match files_tree(path) {
            Ok(now) if now == tree => format!("{said}. {kept}"),
            _ => format!("{HALF}: {}. {kept}. Look at your files before you sync", said.trim_start_matches("Nothing was discarded: ")),
        }
    };

    // the index gets exactly the files that are kept, new ones too. From there git goes to the server's side as a
    // checkout does: it removes and writes only what differs, and refuses where the disk has something else than the
    // index says, such as a file that another program saved a moment ago
    run(&["read-tree", "-i", "-m", &tree]).map_err(back)?;
    let _ = run(&["update-index", "-q", "--refresh"]); // it fails if a file has changed: the next step says which
    run(&["read-tree", "-n", "-m", "-u", &tree, &to]).map_err(back)?;
    // an ignored file git would write over: one may have come since the list was made
    blobs(path, &tree).and_then(|kept| nothing_in_the_way(path, &kept, &blobs(path, &to)?)).map_err(back)?;
    if let Err(e) = run(&["read-tree", "-m", "-u", &tree, &to]) {
        put_back(path, &tree, &to);
        return Err(undone(e));
    }
    // only from the commit that was looked at: one made in a terminal meanwhile stays on the branch
    if let Err(e) = run(&["update-ref", "-m", "overtree: discard my changes", "HEAD", &to, &head]) {
        if run(&["read-tree", "-m", "-u", &to, &tree]).is_err() {
            let _ = run(&["read-tree", &tree]);
            put_back(path, &tree, &to);
        }
        return Err(undone(e));
    }
    let _ = fs::remove_file(&saved);

    let left = git_bytes(path, &["status", "--porcelain", "-z", "--no-renames", "-uall", "--ignore-submodules=dirty"]);
    let left = left.map_or(vec!["git could not say which files".into()], |s| {
        // "XY name"; of the new files a sync refuses the private-looking ones and repositories inside by itself
        let s = String::from_utf8_lossy(&s).into_owned();
        names(&s).filter_map(|l| l.split_at_checked(3)).filter(|(tag, f)| !private(f) && (*tag != "?? " || !(f.ends_with('/') || not_to_publish(f)))).map(|(_, f)| f.to_string()).collect()
    });
    Ok((was, left))
}

/// After a step from `tree` to `to` that git gave up half-way, with the index at `tree`: what it wrote and what it
/// removed is as before. A file with anything else in it is not touched.
pub(crate) fn put_back(path: &Path, tree: &str, to: &str) {
    let (was, new) = (blobs(path, tree).unwrap_or_default(), blobs(path, to).unwrap_or_default());
    // whether the disk has at `f` what git writes there for `to`
    let written = |f: &str, mode: &str| {
        let at = path.join(f);
        // through a linked folder it would be a file outside the project
        let linked = f.match_indices('/').any(|(i, _)| path.join(&f[..i]).is_symlink());
        match mode {
            _ if linked => false,
            "160000" => false,
            "120000" => fs::read_link(&at).is_ok_and(|l| git_bytes(path, &["cat-file", "blob", &format!("{to}:{f}")]).is_ok_and(|b| l.to_string_lossy().as_bytes() == b)),
            _ => at.symlink_metadata().is_ok_and(|m| m.is_file()) && fs::read(&at).is_ok_and(|d| git_bytes(path, &["cat-file", "--filters", &format!("{to}:{f}")]).is_ok_and(|b| b == d)),
        }
    };
    // the server's new files go first: one may stand in the place of the user's, by another letter case or as a folder
    for (f, (mode, _)) in new.iter().filter(|(f, _)| !was.contains_key(*f)) {
        if written(f, mode) && fs::remove_file(path.join(f)).is_ok() {
            let mut dir = Path::new(f).parent();
            while let Some(d) = dir.filter(|d| !d.as_os_str().is_empty() && fs::remove_dir(path.join(d)).is_ok()) {
                dir = d.parent(); // empty now
            }
        }
    }
    for (f, mine) in &was {
        let theirs = new.get(f);
        let gone = path.join(f).symlink_metadata().is_err();
        if theirs != Some(mine) && mine.0 != "160000" && (gone || theirs.is_some_and(|(mode, _)| written(f, mode))) {
            let _ = run_git(git(path).args(["checkout-index", "-f", "--", f]));
        }
    }
}

#[tauri::command]
pub(crate) async fn discard_look(path: PathBuf) -> Result<Discard, String> {
    plugins::known_project(&path)?;
    tauri::async_runtime::spawn_blocking(move || look(&path).map(|(d, _)| d)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn discard_changes(path: PathBuf, key: String) -> Result<Vec<String>, String> {
    plugins::known_project(&path)?;
    tauri::async_runtime::spawn_blocking(move || discard(&path, &key).map(|(_, left)| left)).await.map_err(|e| e.to_string())?
}

/// What was discarded, to look at and to restore: the files as they were, and the commits that are on no branch now.
pub(crate) fn discarded(repo: &git2::Repository) -> Result<Vec<Commit>, git2::Error> {
    let mut walk = repo.revwalk()?;
    walk.push_glob(&format!("{DISCARDED}/*"))?;
    let _ = walk.hide_head();
    if let Some(up) = upstream(repo) {
        walk.hide(up)?;
    }
    walk.map(|id| repo.find_commit(id?).map(|c| commit_info(&c))).collect()
}
