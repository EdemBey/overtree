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

fn names(out: &str) -> impl Iterator<Item = &str> {
    out.split('\0').filter(|f| !f.is_empty())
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
    let ours = |f: &str| PRIVATE.iter().any(|d| f.split('/').next().is_some_and(|top| top.eq_ignore_ascii_case(d)));
    let list = |rev: &str| run_git(git(path).args(["ls-tree", "-r", "--name-only", "-z", rev]));
    let (kept, there) = (list(&tree)?, list(to)?);
    let (kept, there): (HashSet<&str>, HashSet<&str>) = (names(&kept).collect(), names(&there).collect());

    if let Some(f) = there.iter().find(|f| ours(f)) {
        return Err(format!("a co-author published {f}, which is private to each computer and would replace yours. Ask them to delete it from the project"));
    }
    let in_the_way = |f: &str| Err(format!("The server has a file where {f} of yours is, which would be written over and is not kept in the history. Move or rename yours first"));

    // what is on the disk and not in that tree would be lost without a trace if the server has something in its place.
    // Letter case aside: macOS and Windows take both for one file
    let disk = run_git(git(path).args(["ls-files", "-z", "--cached", "--others"]))?;
    let low: HashSet<String> = there.iter().map(|f| f.to_lowercase()).collect();
    let folders: HashSet<&str> = low.iter().flat_map(|f| f.match_indices('/').map(move |(i, _)| &f[..i])).collect();
    for f in names(&disk).filter(|f| !kept.contains(*f) && path.join(f).symlink_metadata().is_ok()) {
        let l = f.trim_end_matches('/').to_lowercase();
        if low.contains(&l) || folders.contains(l.as_str()) || l.match_indices('/').any(|(i, _)| low.contains(&l[..i])) {
            return in_the_way(f);
        }
    }
    // the same name written with other bytes (an accent composed or not) is one file to macOS: the disk is asked
    for f in there.iter().filter(|f| !kept.contains(*f) && path.join(f).symlink_metadata().is_ok_and(|m| !m.is_dir())) {
        let real = |f: &str| path.join(f).canonicalize().ok();
        if !kept.iter().any(|k| real(k) == real(f)) {
            return in_the_way(f);
        }
    }

    let diff = run_git(git(path).args(["diff-tree", "-r", "-z", "--name-status", "--no-renames", &base, &tree]))?;
    let diff: Vec<&str> = names(&diff).collect();
    let files = diff.chunks_exact(2).filter(|c| !ours(c[1])).filter_map(|c| match (c[0], there.contains(c[1])) {
        ("D", true) => Some((c[1].to_string(), "returned")),
        ("D", false) => None, // they deleted it too
        (_, true) => Some((c[1].to_string(), "back")),
        _ => Some((c[1].to_string(), "removed")),
    });
    let new = run_git(git(path).args(["ls-files", "-z", "--others", "--exclude-standard"]))?;
    let ignored = run_git(git(path).args(["ls-files", "-z", "--others", "--ignored", "--directory", "--exclude-per-directory=.gitignore"]))?;
    let mut stay: Vec<String> = names(&new).filter(|f| !kept.contains(*f)).chain(names(&ignored)).filter(|f| !ours(f)).map(String::from).collect();
    stay.sort();
    stay.dedup();
    Ok((Discard { key: format!("{branch} {head} {to} {tree}"), files: files.collect(), commits: commits(path, &head, to)?, stay, server }, tree))
}

/// Makes the files and the branch what the server has, or what the last commit has where there is no server. Only if
/// everything is as it was when the user agreed (`key`); else the error is `CHANGED`. What was here is kept first, and
/// nothing is sent. Gives the commit it is kept in, and the user's new files that could not be removed: git only warns of
/// those (another program holds them, or the folder is locked), and a sync would send them.
pub(crate) fn discard(path: &Path, key: &str) -> Result<(String, Vec<String>), String> {
    let (now, tree) = look(path)?;
    if now.key != key {
        return Err("CHANGED".into());
    }
    let why = |e: String| format!("Nothing was discarded: {}", brief(&e));
    let run = |args: &[&str]| run_git(git(path).args(["-c", "submodule.recurse=false"]).args(args));
    let to = now.server.map_or("HEAD".to_string(), |s| s.to);
    // what was staged by hand and is neither in the last commit nor on the disk is somebody's text too
    let staged = run(&["write-tree"]).map_err(why)?;
    let mut parents = vec!["HEAD".to_string()];
    if staged != tree && rev(path, "HEAD^{tree}").as_ref() != Some(&staged) {
        parents.push(keep_tree(path, &staged, "Staged before discarding my changes", &["HEAD"]).map_err(why)?);
    }
    let was = keep_tree(path, &tree, "Before discarding my changes", &parents.iter().map(String::as_str).collect::<Vec<_>>()).map_err(why)?;
    run(&["update-ref", &format!("{DISCARDED}/{was}"), &was]).map_err(why)?;

    // the index gets exactly the files that are kept, new ones too. From there git goes to the server's side as a
    // checkout does: it removes and writes only what differs, and refuses where the disk has something else than the
    // index says, such as a file that another program saved a moment ago
    run(&["read-tree", &tree]).map_err(why)?;
    let _ = run(&["update-index", "-q", "--refresh"]); // it fails if a file has changed: the next step says which
    let back = |e: String| {
        let _ = run(&["read-tree", &staged]);
        why(e)
    };
    run(&["read-tree", "-n", "-m", "-u", &tree, &to]).map_err(back)?;
    if let Err(e) = run(&["read-tree", "-m", "-u", &tree, &to]) {
        put_back(path, &tree, &to);
        return Err(format!("{}. All you had is in Compare, as “Before discarding my changes”", back(e)));
    }
    run(&["reset", "-q", "--soft", &to]).map_err(why)?;
    // by git's word: a file of another letter case may be the server's own by now
    let others = run(&["ls-files", "-z", "--others"])?;
    let others: HashSet<&str> = names(&others).collect();
    let left = now.files.into_iter().filter(|(f, what)| *what == "removed" && others.contains(f.as_str())).map(|(f, _)| f);
    Ok((was, left.collect()))
}

/// After a step from `tree` to `to` that git gave up half-way, with the index still at `tree`: what it wrote and what it
/// removed is as before. A file with anything else in it is not touched.
pub(crate) fn put_back(path: &Path, tree: &str, to: &str) {
    let blobs = |rev: &str| blobs(path, rev).unwrap_or_default();
    let (was, new) = (blobs(tree), blobs(to));
    let on_disk = |f: &str| run_git(git(path).args(["hash-object", "--path", f, "--", f])).ok();
    for f in was.keys().chain(new.keys().filter(|f| !was.contains_key(*f))) {
        let (mine, theirs) = (was.get(f), new.get(f));
        if mine == theirs {
            continue;
        }
        let there = path.join(f).symlink_metadata().is_ok();
        if there && (theirs.is_none() || on_disk(f).as_ref() != theirs.map(|(_, blob)| blob)) {
            continue; // not what git wrote
        }
        let _ = match mine {
            Some(_) => run_git(git(path).args(["checkout-index", "-f", "--", f])).map(drop),
            None => fs::remove_file(path.join(f)).map_err(|e| e.to_string()),
        };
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
