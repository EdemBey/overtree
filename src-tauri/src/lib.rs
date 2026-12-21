use git2::{build::RepoBuilder, Cred, FetchOptions, RemoteCallbacks};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    process::Command,
};


#[derive(Serialize, Deserialize, Clone)]
struct Project {
    name: String,
    url: String,
    path: PathBuf,
    #[serde(default)]
    tags: Vec<String>,
    /// Newest commit the user has looked at; "what's new" counts from here.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    seen: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Config {
    #[serde(default)]
    projects: Vec<Project>,
}

fn config_path() -> Result<PathBuf, String> {
    let dirs = directories::ProjectDirs::from("dev", "overtree", "overtree")
        .ok_or("no home directory")?;
    Ok(dirs.config_dir().join("config.toml"))
}

fn load_config() -> Result<Config, String> {
    match fs::read_to_string(config_path()?) {
        Ok(s) => toml::from_str(&s).map_err(|e| format!("config.toml is broken: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Config::default()),
        Err(e) => Err(e.to_string()),
    }
}

fn save_config(cfg: &Config) -> Result<(), String> {
    let path = config_path()?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let s = toml::to_string_pretty(cfg).map_err(|e| e.to_string())?;
    // write-then-rename so a crash never leaves a half-written config
    let tmp = path.with_extension("toml.tmp");
    fs::write(&tmp, s).map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

/// Tokens live in `tokens.toml` next to the config, readable only by the user (0600).
fn tokens_path() -> Result<PathBuf, String> {
    Ok(config_path()?.with_file_name("tokens.toml"))
}

fn load_tokens() -> std::collections::BTreeMap<String, String> {
    tokens_path()
        .ok()
        .and_then(|p| fs::read_to_string(p).ok())
        .and_then(|s| toml::from_str(&s).ok())
        .unwrap_or_default()
}

fn token_for(host: &str) -> Option<String> {
    load_tokens().remove(host)
}

/// Parses an https git URL into (host, repo name, URL without user:pass@).
fn parse_url(raw: &str) -> Result<(String, String, String), String> {
    let mut u = url::Url::parse(raw.trim()).map_err(|_| "not a valid URL".to_string())?;
    if u.scheme() != "https" {
        return Err("only https:// git URLs are supported".into());
    }
    let host = u.host_str().ok_or("URL has no host")?.to_string();
    let name = u
        .path_segments()
        .and_then(|s| s.filter(|p| !p.is_empty()).last())
        .map(|p| p.trim_end_matches(".git").to_string())
        .filter(|n| !n.is_empty() && n != "." && n != "..")
        .ok_or("cannot get repo name from URL")?;
    // libgit2 never asks for the token when the URL already names a user (Overleaf's "git@")
    let _ = u.set_username("");
    let _ = u.set_password(None);
    Ok((host, name, u.to_string()))
}

#[tauri::command]
fn list_projects() -> Result<Vec<Project>, String> {
    Ok(load_config()?.projects)
}

#[tauri::command]
fn set_token(host: String, token: String) -> Result<(), String> {
    use std::os::unix::fs::OpenOptionsExt;
    if let Ok(s) = fs::read_to_string(tokens_path()?) {
        toml::from_str::<std::collections::BTreeMap<String, String>>(&s).map_err(|e| format!("tokens.toml is broken, fix or delete it: {e}"))?;
    }
    let mut tokens = load_tokens();
    tokens.insert(host, token.trim().to_string());
    let path = tokens_path()?;
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("toml.tmp");
    let _ = fs::remove_file(&tmp); // mode applies only on create
    let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut f, toml::to_string(&tokens).map_err(|e| e.to_string())?.as_bytes()).map_err(|e| e.to_string())?;
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

/// Clones `url` into `parent/<repo name>`. Errors with `AUTH_REQUIRED:<host>` when the
/// server wants credentials we don't have (or the stored token was rejected).
#[tauri::command]
async fn add_project(url: String, parent: PathBuf) -> Result<Project, String> {
    let (host, name, url) = parse_url(&url)?;
    let dest = parent.join(&name);
    if dest.exists() {
        return Err(format!("{} already exists", dest.display()));
    }
    let token = token_for(&host);
    let had_token = token.is_some();
    let (u, d) = (url.trim().to_string(), dest.clone());
    let res = tauri::async_runtime::spawn_blocking(move || {
        let mut tried = false;
        let mut cb = RemoteCallbacks::new();
        cb.credentials(move |_, _, _| {
            // libgit2 retries forever on 401; give the token exactly one chance
            match (&token, tried) {
                (Some(t), false) => {
                    tried = true;
                    // "git" works as username for GitHub, GitLab and Overleaf tokens
                    Cred::userpass_plaintext("git", t)
                }
                _ => Err(git2::Error::from_str("auth")),
            }
        });
        let mut fo = FetchOptions::new();
        fo.remote_callbacks(cb);
        RepoBuilder::new().fetch_options(fo).clone(&u, &d).map(|_| ())
    })
    .await
    .map_err(|e| e.to_string())?;

    if let Err(e) = res {
        let _ = fs::remove_dir_all(&dest); // dest did not exist before, so this is only our partial clone
        let auth = e.code() == git2::ErrorCode::Auth
            || e.message().contains("auth")
            || e.message().contains("401")
            || e.message().contains("403");
        eprintln!("clone failed (token found: {had_token}): {}", e.message());
        // the UI says "token rejected" vs "token needed" based on the extra flag
        return Err(if auth { format!("AUTH_REQUIRED:{host}:{}", if had_token { "rejected" } else { "missing" }) } else { e.message().to_string() });
    }

    let project = Project { name, url: url.trim().to_string(), path: dest, tags: vec![], seen: None };
    let mut cfg = load_config()?;
    cfg.projects.push(project.clone());
    save_config(&cfg)?;
    Ok(project)
}

/// Forgets the project; files on disk are left alone.
#[tauri::command]
fn remove_project(path: PathBuf) -> Result<(), String> {
    let mut cfg = load_config()?;
    cfg.projects.retain(|p| p.path != path);
    save_config(&cfg)
}

/// Joins a frontend-supplied relative path onto the project, refusing anything that escapes it.
fn inside(project: &Path, rel: &str) -> Result<PathBuf, String> {
    let r = Path::new(rel);
    if rel.is_empty() || !r.components().all(|c| matches!(c, Component::Normal(_))) {
        return Err(format!("bad path: {rel}"));
    }
    Ok(project.join(r))
}

#[tauri::command]
fn set_tags(path: PathBuf, tags: Vec<String>) -> Result<(), String> {
    let mut cfg = load_config()?;
    let p = cfg.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?;
    p.tags.clear();
    for t in tags.into_iter().map(|t| t.trim().to_string()) {
        if !t.is_empty() && !p.tags.contains(&t) {
            p.tags.push(t);
        }
    }
    save_config(&cfg)
}

#[derive(Serialize)]
struct Overview {
    authors: Vec<String>,
    /// Newest commit time among HEAD and its upstream (unix seconds), for sorting.
    last: i64,
    /// Upstream tip if the branch has one, else HEAD: the newest version anyone pushed.
    tip: Option<String>,
    /// Commits in `tip` the user hasn't seen yet, newest first (at most 50).
    new: Vec<Commit>,
}

fn commit_info(c: &git2::Commit) -> Commit {
    Commit {
        sha: c.id().to_string(),
        summary: String::from_utf8_lossy(c.summary_bytes().unwrap_or_default()).into_owned(),
        author: merge_authors(vec![(String::from_utf8_lossy(c.author().name_bytes()).into_owned(), String::new())])
            .pop()
            .unwrap_or_default(),
        time: c.time().seconds(),
    }
}

/// Upstream tip of the checked-out branch, if it has one.
fn upstream(repo: &git2::Repository) -> Option<git2::Oid> {
    let head = repo.head().ok()?;
    git2::Branch::wrap(head).upstream().ok()?.get().target()
}

fn overview_of(p: &Project) -> Overview {
    let mut o = Overview { authors: vec![], last: 0, tip: None, new: vec![] };
    let Ok(repo) = git2::Repository::open(&p.path) else { return o };
    let head = repo.head().ok().and_then(|h| h.target());
    let tip = upstream(&repo).or(head);
    o.tip = tip.map(|t| t.to_string());
    let mut pairs = vec![];
    if let Ok(mut walk) = repo.revwalk() {
        head.into_iter().chain(tip).for_each(|id| drop(walk.push(id)));
        for c in walk.flatten().filter_map(|id| repo.find_commit(id).ok()) {
            o.last = o.last.max(c.time().seconds());
            let a = c.author();
            pairs.push((String::from_utf8_lossy(a.name_bytes()).into_owned(), String::from_utf8_lossy(a.email_bytes()).into_owned()));
        }
    }
    o.authors = merge_authors(pairs);
    let seen = p.seen.as_deref().and_then(|s| git2::Oid::from_str(s).ok()).filter(|s| repo.find_commit(*s).is_ok());
    if let (Some(tip), Some(seen)) = (tip, seen) {
        if let Ok(mut walk) = repo.revwalk() {
            if walk.push(tip).is_ok() && walk.hide(seen).is_ok() {
                o.new = walk.flatten().take(50).filter_map(|id| repo.find_commit(id).ok()).map(|c| commit_info(&c)).collect();
            }
        }
    }
    o
}

/// Authors, last activity and unseen commits of every project, keyed by path. With `fetch`,
/// every project fetches from origin first (in parallel; offline ones just stay as they were).
/// A project seen for the first time starts with nothing new.
#[tauri::command]
async fn overview(fetch: bool) -> Result<std::collections::HashMap<PathBuf, Overview>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if fetch {
            let projects = load_config()?.projects;
            std::thread::scope(|s| {
                for p in &projects {
                    s.spawn(|| git_remote(&p.path, &["fetch", "--prune", "--quiet"]));
                }
            });
        }
        let mut cfg = load_config()?; // read after the fetch, so edits made meanwhile survive
        let mut changed = false;
        let out = cfg
            .projects
            .iter_mut()
            .map(|p| {
                let o = overview_of(p);
                if p.seen.is_none() && o.tip.is_some() {
                    p.seen = o.tip.clone();
                    changed = true;
                }
                (p.path.clone(), o)
            })
            .collect();
        if changed {
            save_config(&cfg)?;
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_seen(path: PathBuf, sha: String) -> Result<(), String> {
    let mut cfg = load_config()?;
    cfg.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?.seen = Some(sha);
    save_config(&cfg)
}

#[tauri::command]
fn set_name(path: PathBuf, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("name is empty".into());
    }
    let mut cfg = load_config()?;
    cfg.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?.name = name.to_string();
    save_config(&cfg)
}

/// One name per person: commits sharing an email get the longest name seen for it
/// ("Edem" + "Edem Beytullaev" → "Edem Beytullaev"), then equal names merge case-insensitively.
/// Overleaf writes a missing last name as "undefined"; that word is dropped.
fn merge_authors(pairs: Vec<(String, String)>) -> Vec<String> {
    let clean = |n: &str| n.trim().trim_end_matches(" undefined").trim().to_string();
    let mut best: std::collections::HashMap<String, String> = Default::default();
    for (n, e) in &pairs {
        let n = clean(n);
        let b = best.entry(e.to_lowercase()).or_default();
        if n.len() > b.len() {
            *b = n;
        }
    }
    let mut names: Vec<String> = vec![];
    for (_, e) in &pairs {
        let n = &best[&e.to_lowercase()];
        if !n.is_empty() && !names.iter().any(|x| x.to_lowercase() == n.to_lowercase()) {
            names.push(n.clone());
        }
    }
    names
}

fn walk_tex(dir: &Path, root: &Path, out: &mut Vec<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue; // .git, .cache
        }
        if e.file_type().is_ok_and(|t| t.is_dir()) {
            // file_type doesn't follow symlinks, so a link loop can't recurse forever
            walk_tex(&p, root, out);
        } else if p.extension().is_some_and(|x| ["tex", "bib", "sty", "cls"].iter().any(|e| x == *e)) {
            out.push(p.strip_prefix(root).unwrap().to_string_lossy().into_owned());
        }
    }
}

#[derive(Serialize)]
struct TexFiles {
    files: Vec<String>,
    main: Option<String>,
}

/// All .tex/.bib/.sty/.cls files plus a guess at the root document (main.tex wins, else first with \documentclass).
#[tauri::command]
fn list_tex(path: PathBuf) -> TexFiles {
    let mut files = vec![];
    walk_tex(&path, &path, &mut files);
    files.sort();
    let is_root = |f: &String| {
        f.ends_with(".tex")
            && fs::read_to_string(path.join(f))
            .is_ok_and(|s| s.lines().any(|l| l.trim_start().starts_with("\\documentclass")))
    };
    let main = files
        .iter()
        .find(|f| f.as_str() == "main.tex" && is_root(f))
        .or_else(|| files.iter().find(|f| is_root(f)))
        .cloned();
    TexFiles { files, main }
}

#[tauri::command]
fn read_file(path: PathBuf, rel: String) -> Result<String, String> {
    fs::read_to_string(inside(&path, &rel)?).map_err(|e| e.to_string())
}

#[tauri::command]
fn write_file(path: PathBuf, rel: String, content: String) -> Result<(), String> {
    fs::write(inside(&path, &rel)?, content).map_err(|e| e.to_string())
}

#[derive(Serialize, Debug, PartialEq)]
struct TexError {
    file: String,
    line: u32,
    message: String,
}

#[derive(Serialize)]
struct Build {
    pdf: Option<PathBuf>,
    errors: Vec<TexError>,
    cached: bool,
    /// Tail of latexmk output when it failed without a parsable error.
    log: String,
}

/// Picks `file:line: message` lines that `-file-line-error` makes TeX print.
fn parse_log(log: &str) -> Vec<TexError> {
    log.lines()
        .filter_map(|l| {
            let i = l.find(".tex:")?;
            let (num, msg) = l[i + 5..].split_once(": ")?;
            Some(TexError {
                file: l[..i + 4].trim_start_matches("./").to_string(),
                line: num.parse().ok()?,
                message: msg.to_string(),
            })
        })
        .collect()
}

/// HEAD sha if the working tree has no changes (tracked or untracked), else None.
fn clean_head(path: &Path) -> Option<String> {
    let repo = git2::Repository::open(path).ok()?;
    let mut so = git2::StatusOptions::new();
    so.include_untracked(true).recurse_untracked_dirs(true);
    if !repo.statuses(Some(&mut so)).ok()?.is_empty() {
        return None;
    }
    Some(repo.head().ok()?.peel_to_commit().ok()?.id().to_string())
}

fn engine_flag(engine: &str) -> Result<&'static str, String> {
    match engine {
        "pdflatex" => Ok("-pdf"),
        "xelatex" => Ok("-xelatex"),
        "lualatex" => Ok("-lualatex"),
        _ => Err(format!("unknown engine {engine}")),
    }
}

/// Creates `.cache` and hides it from git status.
fn prepare_cache(path: &Path) -> Result<PathBuf, String> {
    let cache = path.join(".cache");
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    git_exclude(path, "/.cache/");
    Ok(cache)
}

/// Keeps our own folders out of `git status` without touching the repo's .gitignore.
fn git_exclude(path: &Path, pattern: &str) {
    let exclude = path.join(".git/info/exclude");
    let ex = fs::read_to_string(&exclude).unwrap_or_default();
    if !ex.lines().any(|l| l.trim() == pattern) {
        let _ = fs::create_dir_all(exclude.parent().unwrap());
        let sep = if ex.is_empty() || ex.ends_with('\n') { "" } else { "\n" };
        let _ = fs::write(&exclude, format!("{ex}{sep}{pattern}\n"));
    }
}

// ---- personal PDF notes: <project>/.overtree/notes.json, never committed ----

#[tauri::command]
fn load_notes(path: PathBuf) -> Result<serde_json::Value, String> {
    match fs::read_to_string(path.join(".overtree/notes.json")) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("notes.json is broken: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!([])),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_notes(path: PathBuf, notes: serde_json::Value) -> Result<(), String> {
    let dir = path.join(".overtree");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    git_exclude(&path, "/.overtree/");
    let tmp = dir.join("notes.json.tmp"); // write-then-rename: a crash never eats the notes
    fs::write(&tmp, serde_json::to_string_pretty(&notes).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    fs::rename(tmp, dir.join("notes.json")).map_err(|e| e.to_string())
}

/// Source file (relative to the project) and line under point `x,y` (PDF points from the
/// top-left) of `page`, via `synctex edit`.
#[tauri::command]
async fn synctex_edit(path: PathBuf, pdf: PathBuf, page: u32, x: f64, y: f64) -> Result<Option<(String, u32)>, String> {
    if !pdf.starts_with(path.join(".cache")) || pdf.components().any(|c| c == Component::ParentDir) {
        return Err("pdf outside project cache".into());
    }
    let out = tauri::async_runtime::spawn_blocking(move || {
        cmd("synctex").arg("edit").arg("-o").arg(format!("{page}:{x}:{y}:{}", pdf.display())).output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("cannot run synctex: {e}"))?;
    Ok(parse_synctex_edit(&String::from_utf8_lossy(&out.stdout), &path))
}

fn parse_synctex_edit(out: &str, project: &Path) -> Option<(String, u32)> {
    let input = out.lines().find_map(|l| l.strip_prefix("Input:"))?;
    let line = out.lines().find_map(|l| l.strip_prefix("Line:"))?.trim().parse().ok()?;
    let p = Path::new(input.trim());
    let rel = p.strip_prefix(project).unwrap_or(p);
    let mut rel: PathBuf = rel.components().filter(|c| !matches!(c, Component::CurDir)).collect();
    if let Ok(r) = rel.strip_prefix(".cache/wt") {
        rel = r.components().skip(1).collect(); // built by Compare in .cache/wt/<sha>/
    }
    Some((rel.to_string_lossy().into_owned(), line))
}

// ---- git sync: the system git, so merges, hooks and the user's config all work ----

#[derive(Serialize, Default, Debug, PartialEq)]
struct GitState {
    branch: String,
    upstream: bool,
    ahead: u32,
    behind: u32,
    changed: u32,
}

fn parse_git_status(out: &str) -> GitState {
    let mut st = GitState::default();
    for l in out.lines() {
        if let Some(b) = l.strip_prefix("# branch.head ") {
            st.branch = b.to_string();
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

fn git(path: &Path) -> Command {
    let mut c = cmd("git");
    c.arg("-C").arg(path).env("GIT_TERMINAL_PROMPT", "0"); // never hang waiting for a password
    c
}

/// Branch, ahead/behind of upstream (as of the last fetch) and number of changed files.
#[tauri::command]
fn git_state(path: PathBuf) -> Result<GitState, String> {
    let out = git(&path).args(["status", "--porcelain=v2", "--branch"]).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(parse_git_status(&String::from_utf8_lossy(&out.stdout)))
}

fn run_git(c: &mut Command) -> Result<String, String> {
    let out = c.output().map_err(|e| format!("cannot run git: {e}"))?;
    let text = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(text.trim().to_string()) } else { Err(text.trim().to_string()) }
}

/// A git command that talks to origin, with the saved token for origin's host if there is one.
fn git_remote(path: &Path, args: &[&str]) -> Result<String, String> {
    let mut c = git(path);
    let url = run_git(git(path).args(["remote", "get-url", "origin"])).unwrap_or_default();
    let host = parse_url(&url).ok().map(|(host, ..)| host);
    if let Some((host, token)) = host.as_ref().and_then(|h| Some((h, token_for(h)?))) {
        // the token reaches git through the environment, never the command line, and only
        // for origin's host: another remote or a submodule elsewhere never sees it
        c.env("OVERTREE_TOKEN", token).env("OVERTREE_HOST", host).args([
            "-c",
            "credential.helper=",
            "-c",
            "credential.helper=!f() { test \"$1\" = get || return 0; h=; while read -r l; do case \"$l\" in host=*) h=\"${l#host=}\";; esac; done; test \"$h\" = \"$OVERTREE_HOST\" && echo username=git && echo \"password=$OVERTREE_TOKEN\"; }; f",
        ]);
    }
    run_git(c.args(args)).map_err(|e| {
        // the UI asks for a new token on this prefix (same as a failed clone)
        let auth = ["Authentication failed", "could not read Username", "returned error: 403", "returned error: 401"].iter().any(|m| e.contains(m));
        match (&host, auth) {
            (Some(h), true) => format!("AUTH_REQUIRED:{h}:{}", if token_for(h).is_some() { "rejected" } else { "missing" }),
            _ => e,
        }
    })
}

/// Runs fetch / pull / push (with the saved token for origin's host) or commit (`git add -A`
/// then commit with `message`). Returns git's output; a failure is an Err with it.
#[tauri::command]
async fn git_run(path: PathBuf, action: String, message: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let remote = |args: &[&str]| git_remote(&path, args);
        match action.as_str() {
            "fetch" => remote(&["fetch", "--prune"]),
            "pull" => remote(&["pull", "--no-rebase", "--no-edit"]),
            "push" => remote(&["push"]),
            "commit" => {
                let msg = message.as_deref().map(str::trim).filter(|m| !m.is_empty()).ok_or("empty commit message")?;
                run_git(git(&path).args(["add", "-A"]))?;
                run_git(git(&path).args(["commit", "-m", msg]))
            }
            _ => Err(format!("unknown git action {action}")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

fn cmd(program: &str) -> Command {
    let mut c = Command::new(program);
    // GUI apps launched from Finder don't get the shell PATH
    c.env("PATH", format!("/Library/TeX/texbin:/opt/homebrew/bin:/usr/local/bin:{}", std::env::var("PATH").unwrap_or_default()));
    c
}

/// Runs latexmk on `src` into `outdir`. If it succeeds and `keep` is given, the PDF and its
/// SyncTeX file are copied there (`<keep>.pdf`, `<keep>.synctex.gz`).
async fn latexmk(src: PathBuf, outdir: PathBuf, flag: &'static str, keep: Option<PathBuf>) -> Result<Build, String> {
    let stem = src.file_stem().ok_or("no file name")?.to_string_lossy().into_owned();
    let dir = src.parent().unwrap().to_path_buf();
    let od = outdir.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        cmd("latexmk")
            .args([flag, "-interaction=nonstopmode", "-synctex=1", "-file-line-error"])
            .arg(format!("-outdir={}", od.display()))
            .arg(&src)
            .current_dir(&dir)
            .env("max_print_line", "10000") // stop TeX wrapping log lines mid-path
            .output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("cannot run latexmk: {e}"))?;

    let log = fs::read_to_string(outdir.join(format!("{stem}.log"))).unwrap_or_default();
    let errors = parse_log(&log);
    let pdf = outdir.join(format!("{stem}.pdf"));
    let mut pdf = pdf.exists().then_some(pdf);
    if let (Some(p), Some(k), true) = (&pdf, &keep, out.status.success()) {
        fs::copy(p, k).map_err(|e| e.to_string())?;
        let _ = fs::copy(outdir.join(format!("{stem}.synctex.gz")), k.with_extension("synctex.gz"));
        pdf = Some(k.clone());
    }
    let tail = if out.status.success() || !errors.is_empty() {
        String::new()
    } else {
        let all = String::from_utf8_lossy(&out.stdout) + String::from_utf8_lossy(&out.stderr);
        all.lines().rev().take(30).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
    };
    Ok(Build { pdf, errors, cached: false, log: tail })
}

fn cached(k: &Path) -> Option<Build> {
    // shortcut: cached builds don't remember their errors; store the log too if that matters
    k.exists().then(|| Build { pdf: Some(k.to_path_buf()), errors: vec![], cached: true, log: String::new() })
}

/// Builds `main` with latexmk into `.cache/build`. On a clean tree the PDF is kept as
/// `.cache/<sha>-<engine>.pdf` and reused next time without running TeX.
#[tauri::command]
async fn compile(path: PathBuf, main: String, engine: String) -> Result<Build, String> {
    let flag = engine_flag(&engine)?;
    let src = inside(&path, &main)?;
    let cache = prepare_cache(&path)?;
    let keep = clean_head(&path).map(|s| cache.join(format!("{s}-{engine}.pdf")));
    if let Some(b) = keep.as_deref().and_then(cached) {
        return Ok(b);
    }
    let mut b = latexmk(src, cache.join("build"), flag, keep).await?;
    // the edited tree's PDF is shown from build/, the cache copy is for Compare
    if !b.cached && b.pdf.is_some() {
        let stem = Path::new(&main).file_stem().unwrap().to_string_lossy().into_owned();
        b.pdf = Some(cache.join("build").join(format!("{stem}.pdf")));
    }
    Ok(b)
}

/// Builds commit `sha` in a throwaway worktree under `.cache/wt/` and caches the PDF as
/// `.cache/<sha>-<engine>.pdf`; returns the cached one right away if it is there.
#[tauri::command]
async fn build_version(path: PathBuf, sha: String, main: String, engine: String) -> Result<Build, String> {
    if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("bad commit id {sha}")); // it goes on a git command line
    }
    let flag = engine_flag(&engine)?;
    inside(&path, &main)?;
    let cache = prepare_cache(&path)?;
    let keep = cache.join(format!("{sha}-{engine}.pdf"));
    if let Some(b) = cached(&keep) {
        return Ok(b);
    }
    let wt = cache.join("wt").join(&sha);
    let git = |args: &[&str]| {
        let mut c = cmd("git");
        c.arg("-C").arg(&path).args(args);
        c
    };
    if wt.exists() {
        let _ = fs::remove_dir_all(&wt); // left over from a crashed build
    }
    let _ = git(&["worktree", "prune"]).output();
    let out = git(&["worktree", "add", "--detach"]).arg(&wt).arg(&sha).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    let src = wt.join(&main);
    let b = if src.exists() {
        latexmk(src, wt.join(".ot-build"), flag, Some(keep)).await
    } else {
        Err(format!("{main} does not exist in {}", &sha[..7]))
    };
    let _ = git(&["worktree", "remove", "--force"]).arg(&wt).output();
    let mut b = b?;
    if b.pdf.as_ref().is_some_and(|p| p.starts_with(&wt)) {
        b.pdf = None; // failed build: its PDF was in the worktree we just removed
    }
    Ok(b)
}

#[derive(Serialize)]
struct Commit {
    sha: String,
    summary: String,
    author: String,
    time: i64,
}

#[tauri::command]
fn list_commits(path: PathBuf) -> Result<Vec<Commit>, String> {
    let repo = git2::Repository::open(&path).map_err(|e| e.to_string())?;
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.push_head().map_err(|e| e.to_string())?;
    if let Some(up) = upstream(&repo) {
        let _ = walk.push(up); // co-authors' fetched commits are comparable before a pull
    }
    walk.set_sorting(git2::Sort::TIME).map_err(|e| e.to_string())?;
    // shortcut: only the last 300 commits; add paging if projects grow past that
    Ok(walk.take(300).filter_map(|id| repo.find_commit(id.ok()?).ok()).map(|c| commit_info(&c)).collect())
}

#[derive(Serialize, Default)]
struct FileDiff {
    old_path: Option<String>,
    new_path: Option<String>,
    /// (origin ' ' '+' '-' or '@' for a hunk header, old line no, new line no, text)
    lines: Vec<(char, Option<u32>, Option<u32>, String)>,
}

/// Line diff of all .tex files between commits `a` (old) and `b` (new).
#[tauri::command]
fn diff_tex(path: PathBuf, a: String, b: String) -> Result<Vec<FileDiff>, String> {
    let repo = git2::Repository::open(&path).map_err(|e| e.to_string())?;
    let tree = |s: &str| -> Result<git2::Tree, String> {
        let oid = git2::Oid::from_str(s).map_err(|e| e.to_string())?;
        repo.find_commit(oid).and_then(|c| c.tree()).map_err(|e| e.to_string())
    };
    let mut opts = git2::DiffOptions::new();
    opts.pathspec("*.tex").map_err(|e| e.to_string())?.context_lines(3);
    let mut diff = repo.diff_tree_to_tree(Some(&tree(&a)?), Some(&tree(&b)?), Some(&mut opts)).map_err(|e| e.to_string())?;
    diff.find_similar(None).map_err(|e| e.to_string())?; // pair up renames
    let mut files: Vec<FileDiff> = vec![];
    let p = |f: git2::DiffFile| f.path().map(|p| p.to_string_lossy().into_owned());
    diff.print(git2::DiffFormat::Patch, |d, _, l| {
        let (op, np) = (p(d.old_file()), p(d.new_file()));
        if files.last().is_none_or(|f| f.old_path != op || f.new_path != np) {
            files.push(FileDiff { old_path: op, new_path: np, ..Default::default() });
        }
        let text = String::from_utf8_lossy(l.content()).trim_end_matches(['\n', '\r']).to_string();
        let origin = match l.origin() {
            o @ (' ' | '+' | '-') => o,
            'H' => '@',
            _ => return true, // file headers, "no newline" markers
        };
        files.last_mut().unwrap().lines.push((origin, l.old_lineno(), l.new_lineno(), text));
        true
    })
    .map_err(|e| e.to_string())?;
    Ok(files)
}

/// Raw PDF bytes for pdf.js (skips JSON encoding).
#[tauri::command]
fn read_pdf(path: PathBuf, pdf: PathBuf) -> Result<tauri::ipc::Response, String> {
    if !pdf.starts_with(path.join(".cache")) || pdf.components().any(|c| c == Component::ParentDir) {
        return Err("pdf outside project cache".into());
    }
    fs::read(pdf).map(tauri::ipc::Response::new).map_err(|e| e.to_string())
}

#[derive(Serialize)]
struct Rect {
    /// The source line this box belongs to.
    line: u32,
    page: u32,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

/// Asks SyncTeX where each `line` of source `file` landed in `pdf` (boxes in PDF points from
/// the page's top-left). `pdf` must sit next to its `.synctex.gz`.
#[tauri::command]
async fn synctex_boxes(path: PathBuf, pdf: PathBuf, file: String, lines: Vec<u32>) -> Result<Vec<Rect>, String> {
    if !pdf.starts_with(path.join(".cache")) || pdf.components().any(|c| c == Component::ParentDir) {
        return Err("pdf outside project cache".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let mut rects = vec![];
        // shortcut: one synctex process per line, capped; a native SyncTeX parser would be faster
        for line in lines.into_iter().take(400) {
            let Ok(out) = cmd("synctex").arg("view").arg("-i").arg(format!("{line}:0:{file}")).arg("-o").arg(&pdf).output()
            else {
                return Err("cannot run synctex".to_string());
            };
            rects.extend(parse_synctex(&String::from_utf8_lossy(&out.stdout)).into_iter().map(|r| Rect { line, ..r }));
        }
        Ok(rects)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reads the `Page/h/v/W/H` records of `synctex view` output; v is the baseline, so the box
/// spans v-H..v.
fn parse_synctex(out: &str) -> Vec<Rect> {
    let mut rects = vec![];
    let mut cur: Option<Rect> = None;
    for l in out.lines() {
        let Some((k, v)) = l.split_once(':') else { continue };
        let n: f64 = v.trim().parse().unwrap_or(0.0);
        match k {
            "Page" => {
                rects.extend(cur.take());
                cur = Some(Rect { line: 0, page: n as u32, x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
            }
            "h" => cur.iter_mut().for_each(|r| r.x = n),
            "v" => cur.iter_mut().for_each(|r| r.y = n),
            "W" => cur.iter_mut().for_each(|r| r.w = n),
            "H" => cur.iter_mut().for_each(|r| {
                r.h = n;
                r.y -= n;
            }),
            _ => {}
        }
    }
    rects.extend(cur);
    rects.retain(|r| r.w > 0.0 && r.h > 0.0);
    rects
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            list_projects,
            add_project,
            set_token,
            remove_project,
            list_tex,
            read_file,
            write_file,
            compile,
            build_version,
            list_commits,
            diff_tex,
            synctex_boxes,
            read_pdf,
            load_notes,
            save_notes,
            synctex_edit,
            git_state,
            git_run,
            set_tags,
            overview,
            set_seen,
            set_name
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls() {
        assert_eq!(parse_url("https://github.com/a/paper.git").unwrap().0, "github.com");
        assert_eq!(parse_url("https://github.com/a/paper.git").unwrap().1, "paper");
        assert_eq!(parse_url("https://git@git.overleaf.com/64ab").unwrap().2, "https://git.overleaf.com/64ab");
        assert_eq!(parse_url("https://git.overleaf.com/64ab12/").unwrap().1, "64ab12");
        assert!(parse_url("git@github.com:a/b.git").is_err());
        assert!(parse_url("http://github.com/a/b").is_err());
        assert!(parse_url("https://github.com/").is_err());
    }

    #[test]
    fn parses_log_and_paths() {
        let log = "(./main.tex\n./main.tex:4: Undefined control sequence.\n./ch/a b.tex:12: Missing $ inserted.\nl.4 \\foo\n";
        assert_eq!(
            parse_log(log),
            vec![
                TexError { file: "main.tex".into(), line: 4, message: "Undefined control sequence.".into() },
                TexError { file: "ch/a b.tex".into(), line: 12, message: "Missing $ inserted.".into() },
            ]
        );
        assert!(inside(Path::new("/p"), "ch/a.tex").is_ok());
        assert!(inside(Path::new("/p"), "../x.tex").is_err());
        assert!(inside(Path::new("/p"), "/etc/passwd").is_err());
    }

    #[test]
    fn parses_synctex() {
        let out = "SyncTeX result begin\nOutput:a.pdf\nPage:1\nx:1\ny:2\nh:133.5\nv:148.5\nW:343.7\nH:8.5\nbefore:\nPage:2\nh:1\nv:1\nW:0\nH:0\nSyncTeX result end\n";
        let r = parse_synctex(out);
        assert_eq!(r.len(), 1); // zero-size box dropped
        assert_eq!((r[0].page, r[0].x, r[0].y, r[0].w, r[0].h), (1, 133.5, 140.0, 343.7, 8.5));
    }

    #[test]
    fn merges_authors() {
        let p = |n: &str, e: &str| (n.to_string(), e.to_string());
        let pairs = vec![
            p("Edem Beytullaev", "gh@noreply"),
            p("Edem", "edem@ruc.dk"),
            p("Edem Beytullaev", "edem@ruc.dk"),
            p("MaxNorm undefined", "max@x"),
        ];
        assert_eq!(merge_authors(pairs), vec!["Edem Beytullaev", "MaxNorm"]);
    }

    #[test]
    fn parses_git_status_and_synctex_edit() {
        let st = parse_git_status("# branch.oid abc\n# branch.head master\n# branch.upstream origin/master\n# branch.ab +2 -1\n1 .M N... 100644 100644 100644 a b main.tex\n? new.tex\n");
        assert_eq!(st, GitState { branch: "master".into(), upstream: true, ahead: 2, behind: 1, changed: 2 });
        let out = "SyncTeX result begin\nOutput:/p/.cache/build/main.pdf\nInput:/p/./sections/a.tex\nLine:42\nColumn:-1\nSyncTeX result end\n";
        assert_eq!(parse_synctex_edit(out, Path::new("/p")), Some(("sections/a.tex".into(), 42)));
        let wt = "Input:/p/.cache/wt/abc/./main.tex\nLine:3\n";
        assert_eq!(parse_synctex_edit(wt, Path::new("/p")), Some(("main.tex".into(), 3)));
    }
}
