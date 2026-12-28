use git2::{build::RepoBuilder, Cred, FetchOptions, RemoteCallbacks};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Component, Path, PathBuf},
    process::Command,
};

mod backlog;
mod plugins;
mod programs;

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
    /// The user's own group on the home screen (one at most); a name from `Config::groups`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    group: Option<String>,
}

#[derive(Serialize, Deserialize, Default)]
struct Config {
    /// The groups and their order, so an empty one survives. Before `projects`: TOML wants plain values before tables.
    #[serde(default)]
    groups: Vec<String>,
    #[serde(default)]
    projects: Vec<Project>,
}

impl Config {
    /// A group name as stored: trimmed, not empty, and not another group's (letter case aside).
    fn clean_group(&self, raw: &str, renaming: Option<&str>) -> Result<String, String> {
        let name = raw.trim();
        if name.is_empty() {
            return Err("group name is empty".into());
        }
        if self.groups.iter().any(|g| g.to_lowercase() == name.to_lowercase() && Some(g.as_str()) != renaming) {
            return Err(format!("there is already a group named {name}"));
        }
        Ok(name.to_string())
    }

    fn create_group(&mut self, raw: &str) -> Result<String, String> {
        let name = self.clean_group(raw, None)?;
        self.groups.push(name.clone());
        Ok(name)
    }

    /// Its projects stay in it under the new name.
    fn rename_group(&mut self, from: &str, raw: &str) -> Result<String, String> {
        let name = self.clean_group(raw, Some(from))?;
        let g = self.groups.iter_mut().find(|g| *g == from).ok_or("unknown group")?;
        *g = name.clone();
        for p in self.projects.iter_mut().filter(|p| p.group.as_deref() == Some(from)) {
            p.group = Some(name.clone());
        }
        Ok(name)
    }

    /// Its projects become ungrouped; none is deleted.
    fn delete_group(&mut self, name: &str) -> Result<(), String> {
        if !self.groups.iter().any(|g| g == name) {
            return Err("unknown group".into());
        }
        self.groups.retain(|g| g != name);
        for p in self.projects.iter_mut().filter(|p| p.group.as_deref() == Some(name)) {
            p.group = None;
        }
        Ok(())
    }

    fn set_group(&mut self, path: &Path, group: Option<String>) -> Result<(), String> {
        if let Some(g) = &group {
            if !self.groups.contains(g) {
                return Err("unknown group".into());
            }
        }
        self.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?.group = group;
        Ok(())
    }

    /// The named groups first in the given order; any not named keep their relative order after them.
    fn reorder_groups(&mut self, names: &[String]) {
        self.groups.sort_by_key(|g| names.iter().position(|x| x == g).unwrap_or(usize::MAX));
    }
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
    save_atomic(&path, &s) // write-then-rename, fsynced: a crash never leaves a half-written config
}

/// Held across every load_config → save_config, so two jobs (overview runs on a background thread) cannot
/// overwrite each other's change.
static CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn config_lock() -> std::sync::MutexGuard<'static, ()> {
    CONFIG_LOCK.lock().unwrap_or_else(|e| e.into_inner())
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

/// Parses an https git URL into (host, repo name, URL without user:pass@). A link to an Overleaf
/// project page (www.overleaf.com/project/<id>, as the browser shows it) becomes its git address
/// (git.overleaf.com/<id>): the git bridge needs nothing switched on in the project.
fn parse_url(raw: &str) -> Result<(String, String, String), String> {
    let mut u = url::Url::parse(raw.trim()).map_err(|_| "not a valid URL".to_string())?;
    if matches!(u.host_str(), Some("www.overleaf.com" | "overleaf.com")) {
        let id = u.path_segments().and_then(|mut s| (s.next() == Some("project")).then(|| s.next()).flatten()).filter(|id| !id.is_empty() && id.chars().all(|c| c.is_ascii_alphanumeric()));
        let id = id.ok_or("this Overleaf link isn't a project: open the project and copy its address")?;
        u = url::Url::parse(&format!("https://git.overleaf.com/{id}")).unwrap();
    }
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

/// Projects; one still named by its URL's id (Overleaf's hex) gets its document title instead.
#[tauri::command(async)]
fn list_projects() -> Result<Vec<Project>, String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    let mut changed = false;
    for p in &mut cfg.projects {
        let id = parse_url(&p.url).map(|(_, name, _)| name).unwrap_or_default();
        if p.name == id {
            if let Some(t) = project_title(&p.path) {
                p.name = t;
                changed = true;
            }
        }
    }
    if changed {
        save_config(&cfg)?;
    }
    Ok(cfg.projects)
}

/// The document's title: `\title{}` if any file has one, else the biggest text on the title page
/// (`\Huge`, then `\huge`, `\LARGE`). The root file is searched first.
fn project_title(path: &Path) -> Option<String> {
    let found = list_tex(path.to_path_buf());
    let mut files: Vec<String> = found.files.into_iter().filter(|f| f.ends_with(".tex")).collect();
    if let Some(m) = &found.main {
        files.retain(|f| f != m);
        files.insert(0, m.clone());
    }
    let texts: Vec<String> = files.iter().filter_map(|f| fs::read_to_string(path.join(f)).ok()).map(|t| strip_comments(&t)).collect();
    let pick = |f: &dyn Fn(&str) -> Option<String>| texts.iter().find_map(|t| f(t)).filter(|t| t.chars().filter(|c| c.is_alphabetic()).count() >= 3);
    pick(&|t| title_of(t))
    .or_else(|| ["\\Huge", "\\huge", "\\LARGE"].iter().find_map(|cmd| pick(&|t| {
        let i = t.find(cmd)?;
        let after = &t[i + cmd.len()..];
        if after.starts_with(|c: char| c.is_alphabetic()) {
            return None;
        }
        Some(clean_tex(group_text(after)))
    })))
    .map(|t| t.chars().take(120).collect())
}

/// Text of `\title{…}`. A title that holds a whole title block (logo, course, date) gives its
/// biggest line: the text after its largest font size command.
fn title_of(t: &str) -> Option<String> {
    let i = t.find("\\title")?;
    let rest = t[i + 6..].trim_start();
    if !rest.starts_with(['{', '[']) {
        return None; // \titleformat, \titlespacing…
    }
    let rest = if rest.starts_with('[') { rest.split_once(']')?.1.trim_start() } else { rest };
    // the whole {…} group: a \par inside a title block doesn't end the title
    let body = rest.strip_prefix('{')?;
    let mut depth = 0;
    let end = body.char_indices().find(|&(_, c)| {
        depth += (c == '{') as i32 - (c == '}') as i32;
        depth < 0
    });
    let body = &body[..end.map_or(body.len(), |(i, _)| i)];
    let big = ["\\Huge", "\\huge", "\\LARGE", "\\Large"].iter().find_map(|cmd| {
        let after = &body[body.find(cmd)? + cmd.len()..];
        (!after.starts_with(|c: char| c.is_alphabetic())).then(|| group_text(after.split("\\\\").next().unwrap_or(after)))
    });
    Some(clean_tex(big.unwrap_or(body)))
}

fn strip_comments(tex: &str) -> String {
    tex.lines()
        .map(|l| {
            let cut = l.char_indices().find(|&(i, c)| c == '%' && !l[..i].ends_with('\\')).map_or(l.len(), |(i, _)| i);
            &l[..cut]
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// Text from here to the end of the enclosing `{...}` group or a `\par`, whichever is first.
fn group_text(s: &str) -> &str {
    let mut depth = 0i32;
    for (i, c) in s.char_indices() {
        match c {
            '{' => depth += 1,
            '}' if depth == 0 => return &s[..i],
            '}' => depth -= 1,
            _ if depth == 0 && s[i..].starts_with("\\par") && !s[i + 4..].starts_with(|c: char| c.is_alphabetic()) => return &s[..i],
            _ => {}
        }
    }
    s
}

/// LaTeX markup to plain text: line breaks and commands dropped (their {arguments} kept).
fn clean_tex(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        match c {
            '\\' => {
                if it.peek() == Some(&'\\') {
                    it.next();
                    if it.peek() == Some(&'[') {
                        it.by_ref().find(|&c| c == ']'); // \\[0.2cm]
                    }
                } else if it.peek().is_some_and(|c| c.is_alphabetic()) {
                    let mut name = String::new();
                    while let Some(&c) = it.peek().filter(|c| c.is_alphabetic()) {
                        name.push(c);
                        it.next();
                    }
                    // layout commands: their [options] and {arguments} are not text
                    const NOT_TEXT: [&str; 14] = [
                        "vspace", "hspace", "includegraphics", "label", "ref", "cite", "rule", "setlength",
                        "color", "textcolor", "url", "thanks", "footnote", "raisebox",
                    ];
                    // \textcolor{red}{Text}: only the colour goes
                    let mut skip = if name == "textcolor" { 1 } else if NOT_TEXT.contains(&name.as_str()) { usize::MAX } else { 0 };
                    loop {
                        while it.peek() == Some(&'*') || skip > 0 && it.peek().is_some_and(|c| c.is_whitespace()) {
                            it.next();
                        }
                        match it.peek() {
                            Some('[') => {
                                it.by_ref().find(|&c| c == ']');
                            }
                            Some('{') if skip > 0 => {
                                let mut depth = 0;
                                for c in it.by_ref() {
                                    depth += (c == '{') as i32 - (c == '}') as i32;
                                    if depth == 0 {
                                        break;
                                    }
                                }
                                skip -= 1;
                            }
                            _ => break,
                        }
                    }
                } else if let Some(x) = it.next() {
                    out.push(x); // \& \% \_
                    continue;
                }
                out.push(' ');
            }
            '{' | '}' => out.push(' '), // "{gray}{John" must not glue into one word
            '$' => {}
            '~' => out.push(' '),
            c => out.push(c),
        }
    }
    out.replace("---", "—").replace("--", "–").split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Writes tokens.toml through a temp file that is 0600 from its first byte (unix), then renames it over the old one.
fn write_tokens(path: &Path, tokens: &std::collections::BTreeMap<String, String>) -> Result<(), String> {
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("toml.tmp");
    let _ = fs::remove_file(&tmp); // mode applies only on create
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    let mut f = o.open(&tmp).map_err(|e| e.to_string())?;
    std::io::Write::write_all(&mut f, toml::to_string(tokens).map_err(|e| e.to_string())?.as_bytes()).map_err(|e| e.to_string())?;
    f.sync_all().map_err(|e| e.to_string())?; // else a power cut right after the rename can leave an empty file
    drop(f); // Windows cannot rename an open file
    fs::rename(tmp, path).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_token(host: String, token: String) -> Result<(), String> {
    let _lock = config_lock(); // read-modify-write of tokens.toml: two saves must not lose one
    if let Ok(s) = fs::read_to_string(tokens_path()?) {
        toml::from_str::<std::collections::BTreeMap<String, String>>(&s).map_err(|e| format!("tokens.toml is broken, fix or delete it: {e}"))?;
    }
    let mut tokens = load_tokens();
    tokens.insert(host, token.trim().to_string());
    write_tokens(&tokens_path()?, &tokens)
}

/// Removes every entry of the tokens file at `path` that `pick` selects; returns how many went. Same lock and
/// same refusal to touch a broken file as `set_token`.
fn drop_tokens(path: &Path, pick: impl Fn(&str) -> bool) -> Result<usize, String> {
    let _lock = config_lock();
    let s = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e.to_string()),
    };
    let mut tokens: std::collections::BTreeMap<String, String> = toml::from_str(&s).map_err(|e| format!("tokens.toml is broken, fix or delete it: {e}"))?;
    let before = tokens.len();
    tokens.retain(|k, _| !pick(k));
    let gone = before - tokens.len();
    if gone > 0 {
        write_tokens(path, &tokens)?;
    }
    Ok(gone)
}

/// The hosts that have a saved git token (names only, never a value). The Overleaf web session is not one.
#[tauri::command]
fn git_token_hosts() -> Vec<String> {
    load_tokens().into_keys().filter(|k| k != OVERLEAF_SESSION).collect()
}

/// Forgets the git token of `host`, or of every host when it is None; the next Sync or Fetch asks again.
#[tauri::command]
fn forget_git_tokens(host: Option<String>) -> Result<usize, String> {
    drop_tokens(&tokens_path()?, |k| k != OVERLEAF_SESSION && host.as_deref().is_none_or(|h| h == k))
}

/// Clones `url` into `parent/<repo name>`. Errors with `AUTH_REQUIRED:<host>` when the
/// server wants credentials we don't have (or the stored token was rejected).
#[tauri::command]
async fn add_project(url: String, parent: PathBuf) -> Result<Project, String> {
    let (host, name, url) = parse_url(&url)?;
    let dest = parent.join(&name);
    if dest.exists() {
        // a clone of this very project already there (e.g. after Forget): just list it again
        let origin = git2::Repository::open(&dest).ok().and_then(|r| Some(String::from_utf8_lossy(r.find_remote("origin").ok()?.url_bytes()).into_owned()));
        if origin.is_some_and(|o| parse_url(&o).is_ok_and(|(_, _, o)| o == url)) {
            let _lock = config_lock();
            let mut cfg = load_config()?;
            if let Some(p) = cfg.projects.iter().find(|p| p.path == dest) {
                return Ok(p.clone());
            }
            let project = Project { name, url, path: dest, tags: vec![], seen: None, group: None };
            cfg.projects.push(project.clone());
            save_config(&cfg)?;
            return Ok(project);
        }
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

    let project = Project { name, url: url.trim().to_string(), path: dest, tags: vec![], seen: None, group: None };
    let _lock = config_lock();
    let mut cfg = load_config()?;
    cfg.projects.retain(|p| p.path != project.path); // the folder was deleted by hand but the entry stayed
    cfg.projects.push(project.clone());
    save_config(&cfg)?;
    Ok(project)
}

/// Forgets the project; files on disk are left alone.
#[tauri::command]
fn remove_project(path: PathBuf) -> Result<(), String> {
    let _lock = config_lock();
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
    let _lock = config_lock();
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

#[tauri::command]
fn list_groups() -> Result<Vec<String>, String> {
    let _lock = config_lock();
    Ok(load_config()?.groups)
}

/// Returns the name as stored (trimmed).
#[tauri::command]
fn create_group(name: String) -> Result<String, String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    let name = cfg.create_group(&name)?;
    save_config(&cfg)?;
    Ok(name)
}

#[tauri::command]
fn rename_group(from: String, to: String) -> Result<String, String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    let name = cfg.rename_group(&from, &to)?;
    save_config(&cfg)?;
    Ok(name)
}

/// The group's projects become ungrouped; they are never deleted.
#[tauri::command]
fn delete_group(name: String) -> Result<(), String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    cfg.delete_group(&name)?;
    save_config(&cfg)
}

/// Puts the project in a group, or in none (`None`).
#[tauri::command]
fn set_group(path: PathBuf, group: Option<String>) -> Result<(), String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    cfg.set_group(&path, group)?;
    save_config(&cfg)
}

#[tauri::command]
fn reorder_groups(names: Vec<String>) -> Result<(), String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    cfg.reorder_groups(&names);
    save_config(&cfg)
}

#[derive(Serialize)]
struct Overview {
    authors: Vec<String>,
    /// Newest commit time among HEAD and its upstream (unix seconds), for sorting.
    last: i64,
    /// Upstream tip if the branch has one, else HEAD: the newest version anyone pushed.
    tip: Option<String>,
    /// Commits in `tip` the user hasn't seen yet, newest first (at most 50). The user's own commits are left
    /// out once the checked-out branch has them.
    new: Vec<Commit>,
    /// Who made them: their git authors, and whoever Overleaf's history names for the same stretch.
    who: Vec<String>,
}

/// `.cache/overleaf-new.json`: who edited on Overleaf's site between the commit the user last saw (`seen`) and
/// origin's `tip`. `tip` also says where origin stood when the project's Overleaf history was last read.
#[derive(Serialize, Deserialize, Default)]
struct OlNew {
    tip: String,
    seen: String,
    who: Vec<String>,
}

/// The user's name and email as git has them for this repository (either may be empty).
fn me(repo: &git2::Repository) -> (String, String) {
    let cfg = repo.config().ok();
    let get = |key: &str| cfg.as_ref().and_then(|c| c.get_string(key).ok()).unwrap_or_default();
    (get("user.name"), get("user.email"))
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
    let mut o = Overview { authors: vec![], last: 0, tip: None, new: vec![], who: vec![] };
    let Ok(repo) = git2::Repository::open(&p.path) else { return o };
    let head = repo.head().ok().and_then(|h| h.target());
    let tip = upstream(&repo).or(head);
    o.tip = tip.map(|t| t.to_string());
    // people from Overleaf's own history (see `overleaf_people`): the git bridge books a whole
    // group's edits on whoever pulled, so this is where the others show up
    let mut own_last = 0; // newest commit not made by Overleaf's git bridge
    let mut pairs: Vec<(String, String)> = fs::read_to_string(p.path.join(".cache/overleaf-authors.json"))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Ok(mut walk) = repo.revwalk() {
        head.into_iter().chain(tip).for_each(|id| drop(walk.push(id)));
        for c in walk.flatten().filter_map(|id| repo.find_commit(id).ok()) {
            o.last = o.last.max(c.time().seconds());
            if c.committer().name_bytes() != b"node" {
                own_last = own_last.max(c.time().seconds());
            }
            let a = c.author();
            pairs.push((String::from_utf8_lossy(a.name_bytes()).into_owned(), String::from_utf8_lossy(a.email_bytes()).into_owned()));
        }
    }
    o.authors = merge_authors(pairs);
    // Overleaf's bridge stamps its commits with the time of the pull, not of the edits (a fresh
    // clone looks "updated just now"); the real last edit comes from Overleaf's history
    if let Some(t) = fs::read_to_string(p.path.join(".cache/overleaf-last")).ok().and_then(|s| s.trim().parse::<i64>().ok()) {
        o.last = t.max(own_last);
    }
    let seen = p.seen.as_deref().and_then(|s| git2::Oid::from_str(s).ok()).filter(|s| repo.find_commit(*s).is_ok());
    if let (Some(tip), Some(seen)) = (tip, seen) {
        if let Ok(mut walk) = repo.revwalk() {
            if walk.push(tip).is_ok() && walk.hide(seen).is_ok() {
                // the user's own commits are not news once the checked-out branch has them (made here, or pulled)
                let (name, email) = me(&repo);
                let own = |c: &git2::Commit| {
                    let by = c.committer();
                    let is = |mine: &str, theirs: &[u8]| !mine.is_empty() && mine.to_lowercase() == String::from_utf8_lossy(theirs).to_lowercase();
                    (is(&name, by.name_bytes()) || is(&email, by.email_bytes())) && head.is_some_and(|h| h == c.id() || repo.graph_descendant_of(h, c.id()).unwrap_or(false))
                };
                o.new = walk.flatten().filter_map(|id| repo.find_commit(id).ok()).filter(|c| !own(c)).take(50).map(|c| commit_info(&c)).collect();
            }
        }
    }
    if !o.new.is_empty() {
        // Overleaf's bridge puts one name on a snapshot several people may have edited: the others are in
        // Overleaf's own history (see `read_overleaf`)
        let ol: OlNew = fs::read_to_string(p.path.join(".cache/overleaf-new.json")).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
        if Some(&ol.tip) == o.tip.as_ref() && Some(&ol.seen) == p.seen.as_ref() {
            o.who = ol.who;
        }
        for c in &o.new {
            if !o.who.iter().any(|w| w.to_lowercase() == c.author.to_lowercase()) {
                o.who.push(c.author.clone());
            }
        }
    }
    o
}

const OVERLEAF_SESSION: &str = "overleaf-session"; // key in tokens.toml: the www.overleaf.com Cookie header

/// Opens overleaf.com in a window of its own (no access to the app's commands). Once the user is
/// signed in and the project list loads, the site's cookies are saved as `OVERLEAF_SESSION`, the
/// window closes and "overleaf-connected" is emitted. Already signed in: it closes right away.
#[tauri::command]
async fn overleaf_connect(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    if let Some(w) = app.get_webview_window("overleaf") {
        return w.set_focus().map_err(|e| e.to_string());
    }
    let url: url::Url = "https://www.overleaf.com/login".parse().unwrap();
    let w = tauri::WebviewWindowBuilder::new(&app, "overleaf", tauri::WebviewUrl::External(url))
        .title("Sign in to Overleaf — overtree")
        .inner_size(960.0, 760.0)
        .build()
        .map_err(|e| e.to_string())?;
    // watch the window: once it shows the project list the user is signed in. Polling, because
    // page-load events don't fire reliably for the site's own redirects (SSO, single-page app).
    // Cookies are read off the main thread (it blocks on WebView2; harmless elsewhere).
    std::thread::spawn(move || {
        // shortcut: a plain diagnostics file (paths and cookie names only, never values)
        let log = |m: String| {
            let p = config_path().map(|c| c.with_file_name("overleaf.log"));
            if let Ok(p) = p {
                let old = fs::read_to_string(&p).unwrap_or_default();
                let _ = fs::write(p, format!("{old}{m}\n"));
            }
        };
        log("connect: window opened".into());
        let mut last = String::new();
        for _ in 0..1800 {
            std::thread::sleep(std::time::Duration::from_secs(1));
            let u = match w.url() {
                Ok(u) => u,
                Err(e) => return log(format!("connect: window gone ({e})")),
            };
            let at = format!("{}{}", u.host_str().unwrap_or(""), u.path());
            if at != last {
                log(format!("connect: at {at}"));
                last = at;
            }
            if u.host_str() != Some("www.overleaf.com") || !u.path().starts_with("/project") {
                continue;
            }
            // cookies_for_url comes back empty on macOS here, so take the whole store and keep
            // what overleaf.com would be sent
            let cookies: Vec<_> = match w.cookies() {
                Ok(c) => c
                    .into_iter()
                    .filter(|c| c.domain().is_some_and(|d| matches!(d.trim_start_matches('.'), "overleaf.com" | "www.overleaf.com")))
                    .collect(),
                Err(e) => {
                    log(format!("connect: cannot read cookies: {e}"));
                    continue;
                }
            };
            if !cookies.iter().any(|c| c.name().starts_with("overleaf_session")) {
                log(format!("connect: no session cookie among {:?}", cookies.iter().map(|c| c.name()).collect::<Vec<_>>()));
                continue;
            }
            let header = cookies.iter().map(|c| format!("{}={}", c.name(), c.value())).collect::<Vec<_>>().join("; ");
            if let Err(e) = set_token(OVERLEAF_SESSION.into(), header) {
                log(format!("connect: cannot save the session: {e}"));
                let _ = w.close();
                return;
            }
            log("connect: session saved".into());
            let _ = w.app_handle().emit("overleaf-connected", ());
            let _ = w.close();
            return;
        }
        log("connect: gave up after 30 minutes".into());
        let _ = w.close(); // else the window stays open and listens to nobody
    });
    Ok(())
}

/// Signs out of Overleaf: forgets the saved session and deletes overleaf.com's cookies from the webview store the
/// sign-in window used (the store is shared by the app's windows, so any live window reaches it; its other site data,
/// like the app's own settings, stays). Returns a warning when the cookies could not be cleared, "" otherwise.
#[tauri::command]
async fn overleaf_signout(app: tauri::AppHandle) -> Result<String, String> {
    use tauri::Manager;
    drop_tokens(&tokens_path()?, |k| k == OVERLEAF_SESSION)?;
    if let Some(w) = app.get_webview_window("overleaf") {
        let _ = w.close(); // a sign-in still open would save the session again
    }
    let Some(w) = app.get_webview_window("main") else { return Ok(String::new()) };
    // the session is gone already: a cookie failure is a warning, so the UI still shows "signed out"
    let cookies = match w.cookies() {
        Ok(c) => c,
        Err(e) => return Ok(format!("Signed out, but the sign-in window's cookies could not be read: {e}")),
    };
    let overleaf = |c: &tauri::webview::Cookie| c.domain().is_some_and(|d| matches!(d.trim_start_matches('.'), "overleaf.com" | "www.overleaf.com"));
    let failed = cookies.into_iter().filter(overleaf).filter(|c| w.delete_cookie(c.clone()).is_err()).count();
    Ok(if failed > 0 { format!("Signed out, but {failed} cookies of the sign-in window stayed") } else { String::new() })
}

/// Everyone who edited the Overleaf project behind `url`, as (name, email), read from the history
/// the Overleaf site itself shows (`GET /project/<id>/updates`, users filled in by the server;
/// see services/web/app/src/Features/History in github.com/overleaf/overleaf). Needs the site's
/// cookies from `overleaf_connect`; they go to curl on stdin, never on the command line.
/// History older than `floor` (unix seconds) was read before and is not asked for again. Also returns the newest
/// edit (unix seconds) and who edited on the site after `since`.
fn overleaf_history_people(url: &str, cookie: &str, floor: Option<i64>, since: Option<i64>) -> Result<(Vec<(String, String)>, Option<i64>, Vec<(String, String)>), String> {
    let (host, id, _) = parse_url(url)?;
    if host != "git.overleaf.com" {
        return Ok((vec![], None, vec![]));
    }
    if !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err(format!("odd Overleaf project id {id}"));
    }
    let get = |path: &str| overleaf_curl(&format!("https://www.overleaf.com/project/{id}/{path}"), cookie, None);
    // everyone invited to the project, edits or not (GET /project/<id>/members, the list the
    // Share dialog shows; see Features/Collaborators in the Overleaf source)
    let mut people = parse_overleaf_members(&get("members")?)?;
    let mut fresh = vec![];
    let mut before: Option<i64> = None;
    let mut last: Option<i64> = None; // newest edit, unix seconds
    for _ in 0..100 {
        // shortcut: at most 100 pages of history; a project with more is still mostly covered
        let page = get(&match before {
            Some(b) => format!("updates?min_count=200&before={b}"),
            None => "updates?min_count=200".into(),
        })?;
        let page = parse_overleaf_updates(&page, since.unwrap_or(i64::MAX))?;
        last = last.max(page.newest.map(|ms| ms / 1000));
        for p in page.people {
            if !people.contains(&p) {
                people.push(p);
            }
        }
        fresh.extend(page.fresh);
        if floor.is_some_and(|f| page.oldest.is_none_or(|ms| ms / 1000 <= f)) {
            break;
        }
        match page.next {
            Some(n) if Some(n) != before => before = Some(n),
            _ => break,
        }
    }
    Ok((people, last, fresh))
}

/// curl's message for an HTTP 401 ("The requested URL returned error: 401"); a bare "401" inside a number
/// ("after 30401 milliseconds") is no sign-in problem.
fn is_http_401(err: &str) -> bool {
    err.contains("error: 401")
}

/// curl to overleaf.com with the saved cookies (handed to curl on stdin, never on its command line); with `to`,
/// the body is written to that file, else returned. 401 or a login page instead of JSON mean the session expired.
fn overleaf_curl(url: &str, cookie: &str, to: Option<&Path>) -> Result<String, String> {
    let cookie = cookie.trim();
    // curl's config file reads quotes and backslashes as syntax, so a cookie with one could not be sent as is
    if cookie.chars().any(|c| c.is_control() || c == '"' || c == '\\') {
        return Err("the saved Overleaf cookies have odd characters; connect Overleaf again".into());
    }
    let mut c = cmd("curl");
    // a version zip is assembled on demand and can take minutes
    c.args(["-sS", "--fail", "--max-time", if to.is_some() { "420" } else { "30" }, "-K", "-"]);
    if let Some(f) = to {
        c.arg("-o").arg(f);
    }
    let mut child = c
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run curl: {e}"))?;
    let cfg = format!("url = \"{url}\"\nheader = \"Cookie: {cookie}\"\nheader = \"Accept: application/json\"\n");
    std::io::Write::write_all(child.stdin.as_mut().unwrap(), cfg.as_bytes()).map_err(|e| e.to_string())?;
    drop(child.stdin.take());
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
        // only 401 (or a login page, see the parsers) means signed out; a 403 is one project we may not read
        if is_http_401(&err) {
            return Err("OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".into());
        }
        return Err(format!("Overleaf: {err}"));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// (name, email) of each entry in `{"members": [{first_name, last_name, email, …}]}`.
fn parse_overleaf_members(body: &str) -> Result<Vec<(String, String)>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".to_string())?;
    Ok(v["members"].as_array().into_iter().flatten().filter_map(person).collect())
}

/// An Overleaf user object as (name, email); the name falls back to the email's local part.
fn person(user: &serde_json::Value) -> Option<(String, String)> {
    let name = format!("{} {}", user["first_name"].as_str().unwrap_or(""), user["last_name"].as_str().unwrap_or(""));
    let email = user["email"].as_str().unwrap_or("").to_string();
    let name = if name.trim().is_empty() { email.split('@').next().unwrap_or("").to_string() } else { name.trim().to_string() };
    (!name.is_empty()).then_some((name, email))
}

/// One page of `/project/<id>/updates`, newest edit first.
#[derive(Default, Debug)]
struct HistoryPage {
    /// Everyone on the page, as (name, email).
    people: Vec<(String, String)>,
    /// What the next, older page is asked for with (`nextBeforeTimestamp`; a version number, despite its name).
    next: Option<i64>,
    /// The newest and the oldest edit on the page, in ms.
    newest: Option<i64>,
    oldest: Option<i64>,
    /// Who edited on the site itself after `since`. What came through the git bridge is in git, under its own author.
    fresh: Vec<(String, String)>,
}

/// Reads one page of history; `since` is in unix seconds. A login page instead of JSON means the cookie has expired.
fn parse_overleaf_updates(body: &str, since: i64) -> Result<HistoryPage, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".to_string())?;
    let mut page = HistoryPage { next: v["nextBeforeTimestamp"].as_i64(), ..Default::default() };
    for u in v["updates"].as_array().into_iter().flatten() {
        let users: Vec<_> = u["meta"]["users"].as_array().into_iter().flatten().filter_map(person).collect();
        let end = u["meta"]["end_ts"].as_i64();
        page.newest = page.newest.max(end);
        page.oldest = end.map(|t| page.oldest.map_or(t, |o| o.min(t))).or(page.oldest);
        // whole seconds, like git's commit times: an edit in the very second of the commit is in the commit
        if end.is_some_and(|t| t / 1000 > since) && u["meta"]["origin"]["kind"] != "git-bridge" {
            page.fresh.extend(users.iter().cloned());
        }
        page.people.extend(users);
    }
    Ok(page)
}

#[derive(Serialize)]
struct OlVersion {
    v: i64,
    time: i64,
    authors: Vec<String>,
}

/// Overleaf's own history of a project as versions (newest first): the version number after each
/// group of edits, when, and by whom. Lets Compare reach versions the git bridge never exported.
#[tauri::command]
async fn overleaf_versions(url: String) -> Result<Vec<OlVersion>, String> {
    let cookie = token_for(OVERLEAF_SESSION).ok_or("NO_SESSION")?;
    tauri::async_runtime::spawn_blocking(move || {
        let (host, id, _) = parse_url(&url)?;
        if host != "git.overleaf.com" || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Ok(vec![]);
        }
        let mut out = vec![];
        let mut before: Option<i64> = None;
        // shortcut: the newest ~1000 history entries; older versions aren't listed
        for _ in 0..5 {
            let q = before.map_or("updates?min_count=200".to_string(), |b| format!("updates?min_count=200&before={b}"));
            let body = overleaf_curl(&format!("https://www.overleaf.com/project/{id}/{q}"), &cookie, None)?;
            let (versions, next) = parse_overleaf_versions(&body)?;
            out.extend(versions);
            match next {
                Some(n) if Some(n) != before => before = Some(n),
                _ => break,
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

fn parse_overleaf_versions(body: &str) -> Result<(Vec<OlVersion>, Option<i64>), String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".to_string())?;
    let versions = v["updates"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|u| {
            Some(OlVersion {
                v: u["toV"].as_i64()?,
                time: u["meta"]["end_ts"].as_i64()? / 1000,
                authors: u["meta"]["users"].as_array().into_iter().flatten().filter_map(person).map(|p| p.0).collect(),
            })
        })
        .collect();
    Ok((versions, v["nextBeforeTimestamp"].as_i64()))
}

/// The platform's own unzip: `ditto` on macOS, bsdtar (System32/tar.exe) on Windows, `unzip` elsewhere.
fn unzip(zip: &Path, dir: &Path) -> Command {
    if cfg!(target_os = "macos") {
        let mut c = cmd("ditto");
        c.args(["-x", "-k"]).arg(zip).arg(dir);
        c
    } else if cfg!(windows) {
        let root = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into()); // Git's GNU tar can't read zips
        let mut c = cmd(&Path::new(&root).join("System32/tar.exe").to_string_lossy());
        c.arg("-xf").arg(zip).arg("-C").arg(dir);
        c
    } else {
        let mut c = cmd("unzip");
        c.args(["-q", "-o"]).arg(zip).arg("-d").arg(dir);
        c
    }
}

/// Turns Overleaf history version `v` into a local commit, so Compare, builds and SyncTeX treat it
/// like any other: the version's zip is downloaded, committed on its own (no parent, no branch;
/// kept alive by refs/overtree/overleaf/v<v>) with the version's time and authors. Cached.
#[tauri::command]
async fn overleaf_version_commit(path: PathBuf, url: String, v: i64, time: i64, authors: Vec<String>) -> Result<String, String> {
    let cookie = token_for(OVERLEAF_SESSION).ok_or("NO_SESSION")?;
    tauri::async_runtime::spawn_blocking(move || {
        let refname = format!("refs/overtree/overleaf/v{v}");
        if let Ok(sha) = run_git(git(&path).args(["rev-parse", "--verify", "--quiet", &format!("{refname}^{{commit}}")])) {
            return Ok(sha);
        }
        let (host, id, _) = parse_url(&url)?;
        if host != "git.overleaf.com" || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
            return Err("not an Overleaf project".into());
        }
        let cache = prepare_cache(&path)?;
        let dir = cache.join("overleaf").join(format!("v{v}"));
        let zip = dir.with_extension("zip");
        let index = cache.join("overleaf").join(format!("v{v}.index"));
        // whatever happens, the zip, the private index and the unpacked folder go: the commit holds the files
        let done = (|| -> Result<String, String> {
            let _ = fs::remove_dir_all(&dir);
            fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
            overleaf_curl(&format!("https://www.overleaf.com/project/{id}/version/{v}/zip"), &cookie, Some(&zip))?;
            let out = unzip(&zip, &dir).output().map_err(|e| e.to_string())?;
            if !out.status.success() {
                return Err(format!("cannot unpack Overleaf version {v}: {}", String::from_utf8_lossy(&out.stderr)));
            }
            // a zip that wraps everything in one folder: commit that folder's contents
            let mut root = dir.clone();
            let entries: Vec<_> = fs::read_dir(&dir).map_err(|e| e.to_string())?.flatten().filter(|e| e.file_name() != "__MACOSX").collect();
            if entries.len() == 1 && entries[0].path().is_dir() {
                root = entries[0].path();
            }
            // commit the folder with a private index, leaving the user's index and branches alone
            let with_index = |args: &[&str]| {
                let mut c = git(&path);
                c.env("GIT_INDEX_FILE", &index).arg("--work-tree").arg(&root).args(args);
                run_git(&mut c)
            };
            with_index(&["add", "-A", "-f", "."])?;
            let tree = with_index(&["write-tree"])?;
            let who = if authors.is_empty() { "Overleaf".to_string() } else { authors.join(", ") };
            let date = format!("@{time} +0000");
            let mut c = git(&path);
            c.args(["commit-tree", &tree, "-m", &format!("Overleaf history version {v}")])
                .env("GIT_AUTHOR_NAME", &who)
                .env("GIT_AUTHOR_EMAIL", "overleaf-history@overtree.local")
                .env("GIT_AUTHOR_DATE", &date)
                .env("GIT_COMMITTER_NAME", "overtree")
                .env("GIT_COMMITTER_EMAIL", "overleaf-history@overtree.local")
                .env("GIT_COMMITTER_DATE", &date);
            let sha = run_git(&mut c)?;
            run_git(git(&path).args(["update-ref", &refname, &sha]))?;
            Ok(sha)
        })();
        let _ = (fs::remove_file(&zip), fs::remove_file(&index), fs::remove_dir_all(&dir));
        done
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reads one project's history on Overleaf, unless origin's tip is where it was at the last reading (or `force`).
/// Everyone in it goes to `.cache/overleaf-authors.json`, which `overview` merges with the git authors; the newest
/// edit to `.cache/overleaf-last`; who edited since the commit the user last saw to `.cache/overleaf-new.json`.
/// A later reading stops where the one before it began. Returns how many people the project has, and whether
/// Overleaf was asked at all (not when the answer came from the files of the last reading).
fn read_overleaf(p: &Project, cookie: &str, force: bool) -> Result<(usize, bool), String> {
    if !parse_url(&p.url).is_ok_and(|(host, ..)| host == "git.overleaf.com") {
        return Ok((0, false));
    }
    let cache = p.path.join(".cache");
    let file = |name: &str| fs::read_to_string(cache.join(name)).ok();
    let mut people: Vec<(String, String)> = file("overleaf-authors.json").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    let o = overview_of(p);
    let tip = o.tip.unwrap_or_default();
    let read: OlNew = file("overleaf-new.json").and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default();
    if !force && !tip.is_empty() && read.tip == tip {
        return Ok((people.len(), false));
    }
    if force {
        people.clear();
    }
    // history up to the last reading is in `people` already
    let floor = file("overleaf-last").and_then(|s| s.trim().parse::<i64>().ok()).filter(|_| !people.is_empty());
    // news is what Overleaf's history has after the commit the user last saw was made
    let since = p.seen.as_deref().filter(|_| !o.new.is_empty()).and_then(|s| {
        let repo = git2::Repository::open(&p.path).ok()?;
        Some(repo.find_commit(git2::Oid::from_str(s).ok()?).ok()?.time().seconds())
    });
    let (found, last, fresh) = overleaf_history_people(&p.url, cookie, floor.map(|f| since.map_or(f, |s| f.min(s))), since)?;
    for f in found {
        if !people.contains(&f) {
            people.push(f);
        }
    }
    prepare_cache(&p.path)?;
    let write = |name: &str, text: String| fs::write(cache.join(name), text).map_err(|e| e.to_string());
    if let Some(t) = last {
        write("overleaf-last", t.to_string())?;
    }
    write("overleaf-authors.json", serde_json::to_string(&people).map_err(|e| e.to_string())?)?;
    let new = OlNew { tip, seen: p.seen.clone().unwrap_or_default(), who: merge_authors(fresh) };
    write("overleaf-new.json", serde_json::to_string(&new).map_err(|e| e.to_string())?)?;
    Ok((people.len(), true))
}

/// Reads the Overleaf history of every project that changed since it was last read (with `force`, of every
/// project, from the start), four at a time: see `read_overleaf`. Returns how many people were found;
/// `NO_SESSION` when no cookie is saved yet.
#[tauri::command]
async fn overleaf_people(force: bool) -> Result<usize, String> {
    let cookie = token_for(OVERLEAF_SESSION).ok_or("NO_SESSION")?;
    let projects = load_config()?.projects;
    tauri::async_runtime::spawn_blocking(move || {
        let next = std::sync::atomic::AtomicUsize::new(0);
        let results: Vec<Result<(usize, bool), String>> = std::thread::scope(|s| {
            let workers: Vec<_> = (0..4)
                .map(|_| {
                    s.spawn(|| {
                        let mut done = vec![];
                        while let Some(p) = projects.get(next.fetch_add(1, std::sync::atomic::Ordering::Relaxed)) {
                            done.push(read_overleaf(p, &cookie, force));
                        }
                        done
                    })
                })
                .collect();
            workers.into_iter().flat_map(|w| w.join().unwrap_or_else(|_| vec![Err("crashed".into())])).collect()
        });
        // an expired cookie fails every project the same way: report it once. Any other failure (a 403 on a
        // project we may not read, a network error) only costs that project; the rest still count.
        if let Some(Err(e)) = results.iter().find(|r| r.as_ref().is_err_and(|e| e.starts_with("OVERLEAF_LOGIN"))) {
            return Err(e.clone());
        }
        // Overleaf answered for none of the projects it was asked about (offline, say): say why, rather than
        // "0 people" as if all went well. A project answered from its files proves nothing about the connection.
        if !results.iter().any(|r| matches!(r, Ok((_, true)))) {
            if let Some(Err(e)) = results.iter().find(|r| r.is_err()) {
                return Err(e.clone());
            }
        }
        Ok(results.into_iter().flatten().map(|(n, _)| n).sum())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
struct Check {
    overview: Overview,
    /// Why origin could not be fetched (offline, a rejected token…); the overview is then as of the last fetch
    /// that worked.
    error: Option<String>,
}

/// Fetches one project from origin and says what is new in it. The home screen runs this for every project, a
/// few at a time. An Overleaf project whose tip moved also has its Overleaf history read (`read_overleaf`).
#[tauri::command]
async fn check_project(path: PathBuf) -> Result<Check, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // shortcut: a fetch that gets no bytes for five minutes is given up, so a dead connection cannot hold its
        // place in the queue forever; raise the limit if a huge project's first snapshot takes the server longer
        let error = git_remote(&path, &["fetch", "--prune", "--quiet"]).err();
        let p = load_config()?.projects.into_iter().find(|p| p.path == path).ok_or("unknown project")?;
        if let (None, Some(cookie)) = (&error, token_for(OVERLEAF_SESSION)) {
            let _ = read_overleaf(&p, &cookie, false); // an expired session is reported by `overleaf_people`
        }
        Ok(Check { overview: overview_of(&p), error })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Authors, last activity and unseen commits of every project, keyed by path, as of each one's last fetch.
/// `seen` starts at the tip for a project listed for the first time. It also moves there by itself when nothing
/// between it and the tip is news (only the user's own commits), or when its commit no longer exists.
#[tauri::command]
async fn overview() -> Result<std::collections::HashMap<PathBuf, Overview>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        // the walk through every project's history runs without the lock, so renaming or tagging doesn't wait for it
        let projects = load_config()?.projects;
        let out: std::collections::HashMap<PathBuf, Overview> = projects.iter().map(|p| (p.path.clone(), overview_of(p))).collect();
        let seen: Vec<_> = projects.iter().filter_map(|p| {
            let o = &out[&p.path];
            (o.new.is_empty() && o.tip.is_some() && p.seen != o.tip).then(|| (p.path.clone(), p.seen.clone(), o.tip.clone()))
        }).collect();
        if !seen.is_empty() {
            let _lock = config_lock();
            let mut cfg = load_config()?;
            let mut changed = false;
            for (path, was, now) in seen {
                // only where nobody marked it meanwhile
                if let Some(p) = cfg.projects.iter_mut().find(|p| p.path == path && p.seen == was) {
                    p.seen = now;
                    changed = true;
                }
            }
            if changed {
                save_config(&cfg)?;
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn set_seen(path: PathBuf, sha: String) -> Result<(), String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    cfg.projects.iter_mut().find(|p| p.path == path).ok_or("unknown project")?.seen = Some(sha);
    save_config(&cfg)
}

/// Puts the projects in the given order (the user's drag-and-drop order); any not named keep
/// their relative order after the named ones.
#[tauri::command]
fn reorder_projects(paths: Vec<PathBuf>) -> Result<(), String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    let rank = |p: &Project| paths.iter().position(|x| *x == p.path).unwrap_or(usize::MAX);
    cfg.projects.sort_by_key(rank); // stable: unnamed ones keep their order
    save_config(&cfg)
}

#[tauri::command]
fn set_name(path: PathBuf, name: String) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty() {
        return Err("name is empty".into());
    }
    let _lock = config_lock();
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

/// A project path as the editor, git and TeX all name it: with `/`, on Windows too.
fn slashed(p: &Path) -> String {
    p.to_string_lossy().replace(std::path::MAIN_SEPARATOR, "/")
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
            out.push(slashed(p.strip_prefix(root).unwrap()));
        }
    }
}

#[derive(Serialize)]
struct TexFiles {
    files: Vec<String>,
    main: Option<String>,
}

/// All .tex/.bib/.sty/.cls files plus a guess at the root document (main.tex wins, else first with \begin{document}).
#[tauri::command(async)]
fn list_tex(path: PathBuf) -> TexFiles {
    let mut files = vec![];
    walk_tex(&path, &path, &mut files);
    files.sort();
    let is_root = |f: &String| {
        f.ends_with(".tex")
            && fs::read(path.join(f)) // bytes: an old file in Latin-1 is a document too
            .is_ok_and(|s| String::from_utf8_lossy(&s).lines().any(|l| l.trim_start().starts_with("\\begin{document}")))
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
    plugins::known_project(&path)?; // the page names the folder: only a project the app knows
    fs::read_to_string(inside(&path, &rel)?).map_err(|e| e.to_string())
}

#[derive(Serialize, Debug, PartialEq)]
struct Hit {
    file: String,
    /// 1-based
    line: u32,
    /// The line, cut to ~200 characters around the match.
    before: String,
    hit: String,
    after: String,
    /// Where the match starts in the whole line, in UTF-16 units: what JavaScript indexes by.
    col: u32,
}

#[derive(Serialize, Debug, PartialEq)]
struct Found {
    hits: Vec<Hit>,
    /// More lines matched than `hits` holds.
    capped: bool,
}

const SEARCH_CAP: usize = 500;
const SEARCH_MAX_FILE: u64 = 4 << 20;

/// One char, lowercased to one char: a match keeps the text's char positions (`ß` and `İ` don't fold fully; fine for a search box).
fn fold(c: char) -> char {
    c.to_lowercase().next().unwrap_or(c)
}

/// Every text file of the project that holds `needle` (case-insensitive, literal), one hit per line, files
/// in name order. Skips what the app or git make (.git, builds/, .cache/, .overtree/, node_modules), TeX's
/// own aux files, and whatever is not UTF-8 text (a NUL byte in the first 8 KiB, or invalid UTF-8).
fn search_dir(root: &Path, needle: &str, cap: usize) -> Found {
    let want: Vec<char> = needle.chars().map(fold).collect();
    let mut out = Found { hits: vec![], capped: false };
    if !want.is_empty() {
        search_in(root, root, &want, cap, &mut out);
    }
    out
}

/// A folder (or file) of a project that no walk enters: git's, npm's, and at the project's top what the app makes.
/// One list for the search, the build's fingerprint and what a plugin may list.
pub(crate) fn skipped(name: &str, at_root: bool) -> bool {
    name == ".git" || name == "node_modules" || (at_root && ["builds", ".cache", ".overtree"].contains(&name))
}

/// TeX's by-products and the app's save files: written by a build or a save, never read by TeX as input.
fn tex_output(p: &Path) -> bool {
    p.extension().is_some_and(|x| ["aux", "log", "out", "toc", "fls", "fdb_latexmk", "blg", "lof", "lot", "synctex", "gz", "overtree-tmp"].iter().any(|a| x == *a))
}

fn search_in(dir: &Path, root: &Path, want: &[char], cap: usize, out: &mut Found) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for e in entries {
        if out.capped {
            return;
        }
        let p = e.path();
        let name = e.file_name().to_string_lossy().into_owned();
        let Ok(kind) = e.file_type() else { continue }; // not following links, so no loops
        if kind.is_dir() {
            if !skipped(&name, dir == root) {
                search_in(&p, root, want, cap, out);
            }
            continue;
        }
        if !p.is_file() || tex_output(&p) || p.metadata().is_ok_and(|m| m.len() > SEARCH_MAX_FILE) {
            continue;
        }
        let Ok(bytes) = fs::read(&p) else { continue };
        if bytes[..bytes.len().min(8192)].contains(&0) {
            continue;
        }
        let Ok(text) = String::from_utf8(bytes) else { continue };
        let rel = slashed(p.strip_prefix(root).unwrap());
        for (i, line) in text.lines().enumerate() {
            let chars: Vec<(usize, char)> = line.char_indices().map(|(b, c)| (b, fold(c))).collect();
            let Some(at) = (0..chars.len().saturating_sub(want.len() - 1)).find(|&k| chars[k..k + want.len()].iter().map(|c| c.1).eq(want.iter().copied())) else { continue };
            if out.hits.len() >= cap {
                out.capped = true;
                return;
            }
            let (a, b) = (chars[at].0, chars.get(at + want.len()).map_or(line.len(), |c| c.0));
            // ~80 characters of context on each side, cut at char boundaries
            let from = line[..a].char_indices().rev().nth(79).map_or(0, |c| c.0);
            let to = line[b..].char_indices().nth(120).map_or(line.len(), |c| b + c.0);
            out.hits.push(Hit {
                file: rel.clone(),
                line: i as u32 + 1,
                before: line[from..a].trim_start().to_string(),
                hit: line[a..b].to_string(),
                after: line[b..to].to_string(),
                col: line[..a].encode_utf16().count() as u32,
            });
        }
    }
}

/// ⇧⌘F: the lines of all the project's text files that contain `query`.
#[tauri::command]
async fn search_project(path: PathBuf, query: String) -> Result<Found, String> {
    plugins::known_project(&path)?;
    tauri::async_runtime::spawn_blocking(move || search_dir(&path, &query, SEARCH_CAP)).await.map_err(|e| e.to_string())
}

/// Writes the file. With `base`, the text the editor last read or wrote, it first makes sure that is still what
/// is on disk: if another program changed the file meanwhile (a pull, another editor), nothing is written and
/// the error starts with `CHANGED_ON_DISK`.
#[tauri::command]
fn write_file(path: PathBuf, rel: String, content: String, base: Option<String>) -> Result<(), String> {
    plugins::known_project(&path)?;
    save_text(path, rel, content, base)
}

/// `write_file` without the check that the folder is a project of the config (tests; a plugin, which checks for itself).
fn save_text(path: PathBuf, rel: String, content: String, base: Option<String>) -> Result<(), String> {
    let file = inside(&path, &rel)?;
    if base.is_some_and(|b| fs::read_to_string(&file).is_ok_and(|now| now != b)) {
        return Err(format!("CHANGED_ON_DISK: {rel} was changed by another program"));
    }
    git_exclude(&path, &format!("*{TMP_SUFFIX}")); // before the first save can leave one behind
    save_atomic(&file, &content)
}

/// A save's temporary file: `.<name>.overtree-tmp`, kept out of git and the project search in case a crash
/// leaves one behind.
const TMP_SUFFIX: &str = ".overtree-tmp";

/// Writes `.<name>.overtree-tmp` next to the file, then renames it over the original, so a full disk or a crash
/// never leaves a half-written file. A symlink is resolved first, so a linked file stays a link.
fn save_atomic(file: &Path, content: &str) -> Result<(), String> {
    let file = fs::canonicalize(file).unwrap_or_else(|_| file.to_path_buf());
    if file.exists() && fs::OpenOptions::new().write(true).open(&file).is_err_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied) {
        return Err(format!("{} is read-only", file.display())); // a rename would replace it regardless
    }
    let mut name = std::ffi::OsString::from(".");
    name.push(file.file_name().ok_or("bad path")?);
    name.push(TMP_SUFFIX);
    let tmp = file.with_file_name(name);
    let put = || -> std::io::Result<()> {
        let mut f = fs::File::create(&tmp)?;
        std::io::Write::write_all(&mut f, content.as_bytes())?;
        f.sync_all()?; // else a power cut right after the rename can leave an empty file
        drop(f);
        if let Ok(m) = fs::metadata(&file) {
            fs::set_permissions(&tmp, m.permissions())?;
        }
        fs::rename(&tmp, &file)
    };
    put().map_err(|e| {
        let _ = fs::remove_file(&tmp);
        e.to_string()
    })
}

/// The user's name as git has it for this project: how their comments are signed.
#[tauri::command]
fn my_name(path: PathBuf) -> String {
    git2::Repository::open(&path).map(|r| me(&r).0).unwrap_or_default()
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
struct TexError {
    file: String,
    line: u32,
    message: String,
}

#[derive(Serialize, Deserialize)]
struct Build {
    /// One engine pass instead of the full latexmk cycle.
    quick: bool,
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
            // any file (.tex, .sty, .bbl…): up to the first colon, then a whole number and ": "
            let (file, rest) = l.split_once(':')?;
            let (num, msg) = rest.split_once(": ")?;
            Some(TexError {
                file: file.trim_start_matches("./").to_string(),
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
        "latex" => Ok("-pdfdvi"), // latex → DVI → dvipdf, like Overleaf's "LaTeX"
        _ => Err(format!("unknown engine {engine}")),
    }
}

/// Creates `.cache` and hides it from git status.
fn prepare_cache(path: &Path) -> Result<PathBuf, String> {
    let cache = path.join(".cache");
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    git_exclude(path, "/.cache/");
    git_exclude(path, "/builds/");
    git_exclude(path, "/.overtree/"); // the notes: `save_notes` hides them as well, but a sync may come before the first note
    git_exclude(path, "*-eps-converted-to.pdf"); // what pdfLaTeX makes of an .eps picture, beside the picture
    git_exclude(path, &format!("*{TMP_SUFFIX}"));
    git_exclude(path, ".DS_Store"); // Finder's litter would otherwise be committed and make every tree look changed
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
    plugins::known_project(&path)?;
    match fs::read_to_string(path.join(".overtree/notes.json")) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("notes.json is broken: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!([])),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_notes(path: PathBuf, notes: serde_json::Value) -> Result<(), String> {
    plugins::known_project(&path)?;
    let dir = path.join(".overtree");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    git_exclude(&path, "/.overtree/");
    save_atomic(&dir.join("notes.json"), &serde_json::to_string_pretty(&notes).map_err(|e| e.to_string())?) // a crash never eats the notes
}

/// Source file (relative to the project) and line under point `x,y` (PDF points from the
/// top-left) of `page`, via `synctex edit`.
#[tauri::command]
async fn synctex_edit(path: PathBuf, pdf: PathBuf, page: u32, x: f64, y: f64) -> Result<Option<(String, u32)>, String> {
    own_pdf(&path, &pdf)?;
    let p = path.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let path = p;
        let mut c = cmd("synctex");
        c.arg("edit").arg("-o").arg(format!("{page}:{x}:{y}:{}", pdf.display()));
        synctex_dir(&mut c, &path, &pdf);
        c.output()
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
    Some((slashed(&rel), line))
}

// ---- git sync: the system git, so merges, hooks and the user's config all work ----

#[derive(Serialize, Default, Debug, PartialEq)]
struct GitState {
    branch: String,
    /// The checked-out commit.
    head: String,
    upstream: bool,
    ahead: u32,
    behind: u32,
    changed: u32,
    /// A merge with the co-authors' commits stopped at a conflict and waits to be finished.
    merging: bool,
}

fn parse_git_status(out: &str) -> GitState {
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

fn git(path: &Path) -> Command {
    let mut c = cmd("git");
    // no optional locks: a background status must not collide with a fetch or pull of the same project
    c.arg("--no-optional-locks").arg("-C").arg(path).env("GIT_TERMINAL_PROMPT", "0"); // never hang waiting for a password
    c
}

/// Branch, ahead/behind of upstream (as of the last fetch), number of changed files, and whether a merge waits.
#[tauri::command(async)]
fn git_state(path: PathBuf) -> Result<GitState, String> {
    let out = git(&path).args(["status", "--porcelain=v2", "--branch"]).output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).into_owned());
    }
    Ok(GitState { merging: merging(&path), ..parse_git_status(&String::from_utf8_lossy(&out.stdout)) })
}

/// Whether a merge stopped half-way, at a conflict.
fn merging(path: &Path) -> bool {
    run_git(git(path).args(["rev-parse", "-q", "--verify", "MERGE_HEAD"])).is_ok()
}

fn run_git(c: &mut Command) -> Result<String, String> {
    let out = c.output().map_err(|e| format!("cannot run git: {e}"))?;
    // success is stdout alone: git's warnings ("LF will be replaced by CRLF") are not part of the answer
    let (o, e) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    if out.status.success() { Ok(o.trim().to_string()) } else { Err(format!("{o}{e}").trim().to_string()) }
}

/// Git credential helper that answers only for `$OVERTREE_HOST` (git sends `host=name:port`, so the port is cut
/// off before comparing). printf, not echo: a token with a backslash must survive.
const CRED_HELPER: &str = r#"credential.helper=!f() { test "$1" = get || return 0; h=; while read -r l; do case "$l" in host=*) h="${l#host=}";; esac; done; h="${h%:*}"; test "$h" = "$OVERTREE_HOST" && printf '%s\n' username=git "password=$OVERTREE_TOKEN"; }; f"#;

/// A git command that talks to origin, with the saved token for origin's host if there is one.
fn git_remote(path: &Path, args: &[&str]) -> Result<String, String> {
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
        // a 403 with a token saved is not "rejected": the server knows the token and says no, as it does to read-only access
        let why = |h: &str| match (token_for(h).is_some(), e.contains("returned error: 403")) {
            (false, _) => "missing",
            (true, true) => "forbidden",
            (true, false) => "rejected",
        };
        match (&host, auth) {
            (Some(h), true) => format!("AUTH_REQUIRED:{h}:{}", why(h)),
            _ => e,
        }
    })
}

/// The one line of git's complaint `e` that says why: what the server said, else git's first `fatal:` or `error:`.
fn brief(e: &str) -> String {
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
fn push_refused(e: &str) -> String {
    if ["[rejected]", "fetch first", "non-fast-forward"].iter().any(|m| e.contains(m)) {
        "the server got new commits in the meantime: Sync again".into()
    } else {
        format!("the server refused the push ({})", brief(e))
    }
}

/// How many commits `range` holds. An answer git did not give is an error, never a zero.
fn count(path: &Path, range: &str) -> Result<u32, String> {
    let out = run_git(git(path).args(["rev-list", "--count", range]))?;
    out.parse().map_err(|_| format!("git rev-list --count {range}: {out}"))
}

/// The files a stopped merge left in conflict.
fn unmerged(path: &Path) -> Result<Vec<String>, String> {
    let out = run_git(git(path).args(["diff", "--name-only", "--diff-filter=U", "-z"]))?;
    Ok(out.split('\0').filter(|f| !f.is_empty()).map(String::from).collect())
}

/// Whether `rel` still holds one of the lines git writes around the versions of a conflict (a bare `=======` too:
/// whoever deleted the other lines has both versions in the file still; `|||||||` opens the original of a diff3 block).
// shortcut: a file that really holds a line of exactly seven `=` (a Markdown heading) stays refused until that line gets one more
fn has_marks(path: &Path, rel: &str) -> bool {
    let mark = |l: &str| l == "=======" || ["<<<<<<<", ">>>>>>>", "|||||||"].iter().any(|m| l == *m || l.strip_prefix(m).is_some_and(|r| r.starts_with(' ')));
    fs::read(path.join(rel)).is_ok_and(|b| String::from_utf8_lossy(&b).lines().any(mark))
}

/// The error of a merge that stopped: `CONFLICT:`, then the files that hold git's marks, one per line (the user
/// has to edit those), and after an empty line the files that hold none: a picture both sides changed, a file
/// one side deleted. Those stay as git left them on disk: this copy's picture, the edited side of a deletion.
fn conflict(path: &Path, files: &[String]) -> String {
    let (marked, plain): (Vec<&str>, Vec<&str>) = files.iter().map(String::as_str).partition(|f| has_marks(path, f));
    let plain = if plain.is_empty() { String::new() } else { format!("\n\n{}", plain.join("\n")) };
    format!("CONFLICT:{}{plain}", marked.join("\n"))
}

/// What a sync did, as a sentence: "Committed “Results” · got 2 commits from the server · pushed".
fn sentence(done: &[String]) -> String {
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
/// on two by their prefix: `AUTH_REQUIRED:` (ask for a token, sync again) and `CONFLICT:` with the files in
/// conflict, see `conflict` (the merge stays open, and nothing is pushed until their marks are gone and Sync
/// runs again). Any other is a sentence for the status line: what was done, then why the rest was not.
#[cfg(test)]
fn sync(path: &Path, message: &str) -> Result<String, String> {
    let mut done = Vec::new();
    for step in ["fetch", "merge", "push"] {
        done = sync_step(path, message, step, done)?;
    }
    Ok(finished(&done))
}

fn finished(done: &[String]) -> String {
    if done.is_empty() { "Up to date with the server".into() } else { sentence(done) }
}

/// One step of a sync, after the ones that came before it (`done`, what they did): `fetch` commits and asks the
/// server, `merge` commits what was typed meanwhile and merges, `push` pushes. Gives what has been done so far.
fn sync_step(path: &Path, message: &str, step: &str, mut done: Vec<String>) -> Result<Vec<String>, String> {
    let ran = match step {
        "fetch" => commit(path, message, &mut done).and_then(|_| git_remote(path, &["fetch", "--prune"]).map(drop)),
        "merge" => commit(path, message, &mut done).and_then(|_| merge(path, &mut done)),
        "push" => push(path, &mut done),
        _ => Err(format!("unknown sync step {step}")),
    };
    match ran {
        Ok(()) => Ok(done),
        Err(e) if e.starts_with("AUTH_REQUIRED:") || e.starts_with("CONFLICT:") => Err(e),
        Err(e) if done.is_empty() => Err(format!("Not synced: {}", brief(&e))),
        Err(e) => Err(format!("{}. Not synced: {}", sentence(&done), brief(&e))),
    }
}

/// A new file Sync refuses to publish: keys and secrets, and what a TeX run in a terminal leaves beside the source.
/// `file` is relative to the project `path`: a PDF is TeX's own when a main file of the same name stands beside it.
fn not_to_publish(file: &str) -> bool {
    let name = Path::new(file).file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
    let ext = name.rsplit_once('.').map(|(_, e)| e).unwrap_or("");
    name.starts_with(".env")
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

/// The first step of a sync, and again at the start of the next: finishes a merge whose marks are gone, or commits
/// what changed. Never a key, a password file or TeX's own output from a terminal build.
fn commit(path: &Path, message: &str, done: &mut Vec<String>) -> Result<(), String> {
    run_git(git(path).args(["symbolic-ref", "-q", "HEAD"])).map_err(|_| "no branch is checked out (check one out in a terminal first)")?;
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
        run_git(git(path).args(["add", "-A"]))?;
        // strip: the message git prepared ends in "# Conflicts:" lines, which are notes and not history
        run_git(git(path).args(["commit", "--no-edit", "--cleanup=strip"]))?;
        done.push("finished the merge".into());
    } else {
        run_git(git(path).args(["add", "-A"]))?;
        if run_git(git(path).args(["diff", "--cached", "--quiet"])).is_err() {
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
fn upstream_name(path: &Path) -> Result<String, String> {
    run_git(git(path).args(["rev-parse", "--abbrev-ref", "@{u}"])).map_err(|_| "this branch has no branch on the server".to_string())
}

/// The merge step: brings in the commits the fetch found.
fn merge(path: &Path, done: &mut Vec<String>) -> Result<(), String> {
    let theirs = upstream_name(path)?;
    let behind = count(path, &format!("HEAD..{theirs}"))?;
    if behind > 0 {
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

fn push(path: &Path, done: &mut Vec<String>) -> Result<(), String> {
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
async fn git_run(path: PathBuf, action: String, message: Option<String>, done: Option<String>) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || match action.as_str() {
        _ if plugins::known_project(&path).is_err() => Err("unknown project".into()),
        "fetch" => git_remote(&path, &["fetch", "--prune"]),
        "sync-fetch" | "sync-merge" | "sync-push" => {
            let before = done.unwrap_or_default().lines().map(String::from).collect();
            let after = sync_step(&path, message.as_deref().unwrap_or_default(), &action[5..], before)?;
            Ok(if action == "sync-push" { finished(&after) } else { after.join("\n") })
        }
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
fn restore(path: &Path, rev: &str, file: Option<&str>, before: &str) -> Result<(), String> {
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
    commit(path, before, &mut Vec::new()).map_err(|e| format!("Nothing was restored: {}", brief(&e)))?;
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
async fn restore_version(path: PathBuf, rev: String, file: Option<String>, before: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    tauri::async_runtime::spawn_blocking(move || restore(&path, &rev, file.as_deref(), &before)).await.map_err(|e| e.to_string())?
}

/// Why `git merge --abort` could not go back. A file the merge had settled, which the user then typed in, stops it
/// with "error: Entry 'other.tex' not uptodate. Cannot merge."
fn undo_refused(e: &str) -> String {
    match e.split_once("Entry '").and_then(|(_, r)| r.split_once("' not uptodate")) {
        Some((file, _)) => format!("Cannot undo the merge: {file} has changes since it. Finish the merge and Sync, or take your changes in {file} back first"),
        None => brief(e),
    }
}

const RELEASES_API: &str = "https://api.github.com/repos/EdemBey/overtree/releases/latest";

/// The numbers of "v1.2.3" or "1.2.3-rc.1" and whether it is a pre-release (which ranks below its release).
fn parse_version(v: &str) -> Option<([u64; 3], bool)> {
    let v = v.trim().trim_start_matches('v').split('+').next()?;
    let (core, pre) = v.split_once('-').map_or((v, false), |(c, _)| (c, true));
    let mut n = core.split('.').map(|p| p.parse::<u64>().ok());
    let out = [n.next()??, n.next()??, n.next()??];
    n.next().is_none().then_some((out, pre))
}

/// Whether release tag `latest` is a newer version than `current` (both "1.2.3", a "v" in front allowed).
/// shortcut: pre-release tags are compared only as lower than their release, not against each other; a tag that is
/// no version at all counts as not newer. Upgrade when releases carry pre-release series that must be ordered.
fn is_newer(latest: &str, current: &str) -> bool {
    match (parse_version(latest), parse_version(current)) {
        (Some((l, lpre)), Some((c, cpre))) => (l, !lpre) > (c, !cpre),
        _ => false,
    }
}

/// Only pages of this project's releases are ever opened in the browser, whatever the server or the page asks for.
fn release_url_ok(raw: &str) -> bool {
    let Ok(u) = url::Url::parse(raw) else { return false };
    u.scheme() == "https"
        && u.host_str() == Some("github.com")
        && u.port().is_none()
        && u.username().is_empty()
        && u.password().is_none()
        && u.query().is_none()
        && u.fragment().is_none()
        && u.path().strip_prefix("/EdemBey/overtree/releases").is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

#[derive(Serialize)]
struct UpdateInfo {
    current: String,
    latest: String,
    newer: bool,
    url: String,
    /// How this copy was installed: "brew", "nix", or "" (from the release page). The page says what to do.
    how: &'static str,
    /// The command that updates it, to copy; empty when there is none to give.
    command: &'static str,
}

/// How the app got here, so that the update notice can name the right way to update. Nix keeps programs in
/// `/nix/store`; Homebrew keeps a folder per cask in its `Caskroom`, wherever its prefix is.
fn installed_how(exe: &Path, brew_roots: &[&str]) -> &'static str {
    if exe.starts_with("/nix/store") {
        "nix"
    } else if brew_roots.iter().any(|r| Path::new(r).join("Caskroom/overtree").is_dir()) {
        "brew"
    } else {
        ""
    }
}

fn update_how() -> (&'static str, &'static str) {
    let exe = std::env::current_exe().unwrap_or_default();
    match installed_how(&exe, &["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"]) {
        "brew" => ("brew", "brew upgrade --cask overtree"),
        how => (how, ""),
    }
}

/// Asks GitHub for the newest release and compares it with this app's version. No cookies, no account, a generic
/// User-Agent. An error (offline, rate limit) is only a message; a project without releases is "up to date".
/// shortcut: it only tells, it never installs. Tauri's updater needs a signing key pair and a hosted update manifest
/// that overtree does not have; set that up before adding auto-install.
#[tauri::command]
async fn check_update() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let out = tauri::async_runtime::spawn_blocking(|| {
        cmd("curl").args(["-sS", "--fail", "--max-time", "15", "-H", "User-Agent: overtree", "-H", "Accept: application/vnd.github+json", RELEASES_API]).output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("cannot run curl: {e}"))?;
    let (how, command) = update_how();
    let none = || UpdateInfo { latest: current.clone(), current: current.clone(), newer: false, url: String::new(), how, command };
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return if err.contains("error: 404") { Ok(none()) } else { Err(err.trim().to_string()) };
    }
    let v: serde_json::Value = serde_json::from_slice(&out.stdout).map_err(|e| format!("GitHub's answer was not understood: {e}"))?;
    let tag = v["tag_name"].as_str().ok_or("GitHub's answer has no release tag")?;
    let url = v["html_url"].as_str().filter(|u| release_url_ok(u)).unwrap_or("https://github.com/EdemBey/overtree/releases");
    Ok(UpdateInfo { newer: is_newer(tag, &current), latest: tag.trim_start_matches('v').to_string(), current, url: url.to_string(), how, command })
}

/// Opens a page of the project's releases in the default browser; anything else is refused.
#[tauri::command]
fn open_release(url: String) -> Result<(), String> {
    if !release_url_ok(&url) {
        return Err("only overtree's release pages can be opened from here".into());
    }
    let url = url::Url::parse(&url).map_err(|e| e.to_string())?.to_string(); // the form that was checked, not the raw text
    open_in_browser(&url)
}

/// Where a git token for `host` is made. Fixed pages only: the host comes from a server's error, so it never builds a URL.
fn token_page(host: &str) -> &'static str {
    match host {
        "www.overleaf.com" | "git.overleaf.com" | "overleaf.com" => "https://www.overleaf.com/user/settings",
        "github.com" => "https://github.com/settings/personal-access-tokens/new",
        "gitlab.com" => "https://gitlab.com/-/user_settings/personal_access_tokens",
        _ => "https://github.com/EdemBey/overtree#signing-in",
    }
}

#[tauri::command]
fn open_token_page(host: String) -> Result<(), String> {
    open_in_browser(token_page(&host))
}

fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    let mut c = Command::new("open");
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut c = Command::new("xdg-open");
    #[cfg(windows)]
    let mut c = {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    c.arg(url).spawn().map(drop).map_err(|e| format!("cannot open the browser: {e}"))
}

/// PATH with the places a GUI app launched from Finder doesn't see (it gets no shell PATH) in front.
/// Linux and Windows keep the inherited PATH: TeX Live and MiKTeX installers add their bin folders to it,
/// and `join_paths` uses the platform's own separator (`:` or `;`).
fn tool_path() -> std::ffi::OsString {
    let extra: &[&str] = if cfg!(target_os = "macos") { &["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin"] } else { &[] };
    std::env::join_paths(extra.iter().map(PathBuf::from).chain(std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default()))).unwrap_or_default()
}

fn cmd(program: &str) -> Command {
    let mut c = Command::new(program);
    c.env("PATH", tool_path());
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut c, 0x0800_0000); // CREATE_NO_WINDOW: no console flashes up per git or TeX call
    c
}

/// Longest a TeX run may take: a document that loops (`\def\a{\a}\a`) would lock the project for good.
const TEX_LIMIT: std::time::Duration = std::time::Duration::from_secs(600);

/// Ends `pid` and everything it started: its process group on Unix (TERM, or KILL if `hard`), its process tree on Windows.
fn kill_tree(pid: u32, hard: bool) {
    #[cfg(unix)]
    drop(Command::new("kill").args([if hard { "-KILL" } else { "-TERM" }, "--", &format!("-{pid}")]).status());
    #[cfg(not(unix))]
    drop((hard, cmd("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status())); // always forced: there is no gentler signal
}

/// Runs `c` in its own process group (Windows: its process tree is killed) and kills everything it started after
/// `limit`; the flag says it was killed. latexmk leaves its engine running if only latexmk is killed.
fn run_limited(mut c: Command, limit: std::time::Duration) -> std::io::Result<(std::process::Output, bool)> {
    use std::process::Stdio;
    use std::sync::mpsc::RecvTimeoutError::Timeout;
    c.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0);
    let child = c.spawn()?;
    let pgid = child.id();
    let (done, wait) = std::sync::mpsc::channel::<()>();
    let watcher = std::thread::spawn(move || {
        if wait.recv_timeout(limit) != Err(Timeout) {
            return false; // the run ended on its own
        }
        kill_tree(pgid, false);
        if wait.recv_timeout(std::time::Duration::from_secs(5)) == Err(Timeout) {
            kill_tree(pgid, true);
        }
        true
    });
    let out = child.wait_with_output();
    drop(done);
    let killed = watcher.join().unwrap_or(false);
    out.map(|o| (o, killed))
}

/// The one folder besides the project and its build folder that TeX may write to: its font cache,
/// generated fonts and temp files. In the app's cache folder, so no other TeX run ever reads them.
fn tex_home() -> PathBuf {
    let own = directories::ProjectDirs::from("dev", "overtree", "overtree").map(|d| d.cache_dir().join("tex")).unwrap_or_else(|| std::env::temp_dir().join("overtree-tex"));
    for d in ["tmp", "texmf-var/fonts"] {
        let _ = fs::create_dir_all(own.join(d));
    }
    own
}

/// A TeX program that cannot use the network, start other programs or open apps, write outside the
/// project (any `.git` in it stays closed), the build folder and the app's own TeX folder, or read
/// the home folder (tokens, cloud keys, other projects) beyond what TeX itself needs: a document
/// runs code (LuaTeX) and a fetched version is built before anyone has read it. TeX's font cache and
/// temp files go to that app folder, so nothing a document leaves there is read by a TeX run outside.
/// macOS `sandbox-exec`; elsewhere (Linux, Windows, or a Mac without it) TeX runs unsandboxed, said once on stderr.
/// shortcut: a TeX Live installed under the home folder (`~/texlive`) is unreadable, and a project may
/// not input a file from outside its own folder; allow the folder in `readable` if that ever matters.
fn tex_cmd(program: &str, project: &Path, outdir: &Path) -> Command {
    let sandbox = Path::new("/usr/bin/sandbox-exec");
    if !cfg!(target_os = "macos") || !sandbox.exists() {
        static SAID: std::sync::Once = std::sync::Once::new();
        SAID.call_once(|| eprintln!("no sandbox on this system (macOS sandbox-exec only): TeX runs unsandboxed"));
        return cmd(program);
    }
    let real = |p: &Path| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf()); // the sandbox sees /private/var, not /var
    let home = std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("/nonexistent"));
    let own = real(&tex_home());
    let writable = [real(project), real(outdir), own.clone(), PathBuf::from("/dev")];
    let mut readable = vec![real(project), real(outdir), own.clone()];
    readable.extend(["Library/texlive", "Library/texmf", "texmf", "Library/Fonts"].iter().map(|d| real(&home.join(d))));
    // paths go in as -D parameters, so a quote in a folder name cannot change the profile
    let mut profile = String::from("(version 1)(allow default)(deny network*)(deny lsopen)(deny job-creation)(deny appleevent-send)(deny file-write*)");
    let mut c = Command::new(sandbox);
    for (i, w) in writable.iter().enumerate() {
        profile += &format!("(allow file-write* (subpath (param \"W{i}\")))");
        c.arg(format!("-DW{i}={}", w.display()));
    }
    profile += "(deny file-write* (regex #\"/\\.git(/|$)\"))(deny file-read* (subpath (param \"HOME\")))(allow file-read-metadata (subpath (param \"HOME\")))";
    for (i, r) in readable.iter().enumerate() {
        profile += &format!("(allow file-read* (subpath (param \"R{i}\")))");
        c.arg(format!("-DR{i}={}", r.display()));
    }
    profile += "(deny file-read* (subpath (param \"SETTINGS\")))";
    let settings = config_path().ok().and_then(|p| p.parent().map(real)).unwrap_or_else(|| PathBuf::from("/nonexistent"));
    c.arg(format!("-DHOME={}", real(&home).display())).arg(format!("-DSETTINGS={}", settings.display())).arg("-p").arg(profile).arg(program);
    c.env("PATH", tool_path());
    c.env("TEXMFCACHE", own.join("texmf-var")).env("VARTEXFONTS", own.join("texmf-var/fonts")).env("TMPDIR", own.join("tmp"));
    c
}

/// latexmk's full cycle. A PDF is kept at `keep` (its SyncTeX file and error list beside it) only
/// from a clean build, unless `keep_failed`: a past version is shown as it was, errors and all,
/// the way Overleaf shows a PDF with errors.
async fn latexmk(project: PathBuf, src: PathBuf, outdir: PathBuf, flag: &'static str, keep: Option<PathBuf>, keep_failed: bool) -> Result<Build, String> {
    tex_run(project, src, outdir, None, flag, keep, keep_failed).await
}

/// With `single` (an engine and the TeX code it runs before the document) runs that engine once instead of
/// latexmk's full cycle: one pass is several times faster, but references, the TOC and the bibliography may lag
/// one build behind.
async fn tex_run(project: PathBuf, src: PathBuf, outdir: PathBuf, single: Option<(&'static str, String)>, flag: &'static str, keep: Option<PathBuf>, keep_failed: bool) -> Result<Build, String> {
    let program = single.as_ref().map_or("latexmk", |s| s.0);
    let stem = src.file_stem().ok_or("no file name")?.to_string_lossy().into_owned();
    let dir = src.parent().unwrap().to_path_buf();
    // TeX records the main file under this name in the SyncTeX file, wherever the project sits later
    let file = format!("./{}", src.file_name().unwrap().to_string_lossy());
    let od = outdir.clone();
    let (out, killed) = tauri::async_runtime::spawn_blocking(move || {
        // \include{chap/new} makes TeX write <outdir>/chap/new.aux, and with -file-line-error latexmk doesn't create the folder
        let mut tex = vec![];
        walk_tex(&dir, &dir, &mut tex);
        for f in tex {
            if let Some(d) = Path::new(&f).parent().filter(|d| !d.as_os_str().is_empty()) {
                let _ = fs::create_dir_all(od.join(d));
            }
        }
        let mut c = tex_cmd(program, &project, &od);
        c.args(["-interaction=nonstopmode", "-synctex=1", "-file-line-error"]);
        match single {
            Some((_, first)) => {
                c.arg(format!("-output-directory={}", od.display()));
                if first.is_empty() || !plain_name(&file) {
                    c.arg(&file)
                } else {
                    c.arg(format!("-jobname={}", file.trim_start_matches("./").trim_end_matches(".tex"))).arg(format!("{first}\\input{{{file}}}"))
                }
            }
            None => c.args([flag, "-norc"]).arg(format!("-outdir={}", od.display())).arg(&file), // -norc: never run a latexmkrc from the project
        };
        c
            .current_dir(&dir)
            .env("max_print_line", "10000"); // stop TeX wrapping log lines mid-path
        run_limited(c, TEX_LIMIT)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("cannot run {program}: {e}"))?;
    if killed {
        return Err("TeX ran for more than 10 minutes".into());
    }

    let log = String::from_utf8_lossy(&fs::read(outdir.join(format!("{stem}.log"))).unwrap_or_default()).into_owned(); // pdfLaTeX can cut a letter in two
    let errors = parse_log(&log);
    let pdf = outdir.join(format!("{stem}.pdf"));
    let mut pdf = pdf.exists().then_some(pdf);
    if let (Some(p), Some(k), true) = (&pdf, &keep, out.status.success() || keep_failed) {
        fs::copy(p, k).map_err(|e| e.to_string())?;
        let _ = fs::copy(outdir.join(format!("{stem}.synctex.gz")), synctex_for(k));
        // names as TeX printed them, from the main file's folder; `cached` puts them under the project root
        let _ = fs::write(errors_for(k), serde_json::to_string(&errors).unwrap_or_default());
        pdf = Some(k.clone());
    }
    let tail = if out.status.success() || !errors.is_empty() {
        String::new()
    } else {
        let all = String::from_utf8_lossy(&out.stdout) + String::from_utf8_lossy(&out.stderr);
        all.lines().rev().take(30).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join("\n")
    };
    Ok(Build { pdf, errors, cached: false, log: tail, quick: false })
}

/// Where a commit's PDF is kept: `<project>/builds/<date> <sha7> <author> · <main file> · <engine>.pdf`,
/// readable in Finder and git-excluded. Its SyncTeX file sits in `.cache/synctex/` so the folder
/// holds only PDFs. The main file is in the name: one commit has one PDF per document.
fn commit_pdf(path: &Path, sha: &str, main: &str, engine: &str) -> PathBuf {
    let builds = path.join("builds");
    let _ = fs::create_dir_all(&builds);
    let _ = fs::create_dir_all(path.join(".cache/synctex"));
    let label = git2::Repository::open(path)
        .ok()
        .and_then(|r| {
            let c = r.find_commit(git2::Oid::from_str(sha).ok()?).ok()?;
            let t = c.author().when();
            let who = merge_authors(vec![(String::from_utf8_lossy(c.author().name_bytes()).into_owned(), String::new())]).pop().unwrap_or_default();
            Some(format!("{} {} {who}", ymd(t.seconds() + t.offset_minutes() as i64 * 60), &sha[..7]))
        })
        .unwrap_or_else(|| sha[..7].to_string());
    let main = main.strip_suffix(".tex").unwrap_or(main);
    let name: String = format!("{} · {main}", label.trim()).chars().map(|c| if matches!(c, '/' | ':' | '\\' | '"' | '|' | '?' | '*' | '<' | '>') || c.is_control() { '-' } else { c }).collect();
    let target = builds.join(format!("{name} · {engine}.pdf"));
    prune_builds(path, &target, KEPT_PDFS);
    target
}

/// How many kept PDFs `builds/` holds, newest first (about 6 MB each for a thesis).
const KEPT_PDFS: usize = 20;

/// Deletes all but the `keep` newest PDFs in `builds/` (by modification time), with their SyncTeX and error
/// files; `spare` is the one about to be read or written and stays. Only the app's own names (` · `, see
/// `commit_pdf`): a project may keep PDFs of its own in a `builds` folder.
fn prune_builds(path: &Path, spare: &Path, keep: usize) {
    let mut pdfs: Vec<_> = fs::read_dir(path.join("builds"))
        .into_iter()
        .flatten()
        .flatten()
        .filter(|e| e.path().extension().is_some_and(|x| x == "pdf") && e.path() != spare && e.file_name().to_string_lossy().contains(" · "))
        .filter_map(|e| Some((e.metadata().ok()?.modified().ok()?, e.path())))
        .collect();
    pdfs.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, pdf) in pdfs.into_iter().skip(keep) {
        let _ = fs::remove_file(&pdf);
        let sync = synctex_for(&pdf);
        let _ = fs::remove_file(&sync);
        let _ = fs::remove_file(errors_for(&pdf));
    }
}

/// TeX names files relative to the folder it ran in, the main file's; the editor names them from the project root.
fn under_main(errors: &mut [TexError], main: &str) {
    let Some(dir) = Path::new(main).parent().filter(|d| !d.as_os_str().is_empty()) else { return };
    'errors: for e in errors.iter_mut().filter(|e| Path::new(&e.file).is_relative()) {
        let mut p = PathBuf::new();
        for c in dir.join(&e.file).components() {
            match c {
                Component::ParentDir if !p.pop() => continue 'errors, // above the project: left as TeX named it
                Component::ParentDir | Component::CurDir => {}
                c => p.push(c),
            }
        }
        e.file = slashed(&p);
    }
}

/// `.cache/synctex/<pdf stem>.synctex.gz` for a PDF in `builds/`.
fn synctex_for(pdf: &Path) -> PathBuf {
    let project = pdf.parent().and_then(Path::parent).unwrap_or(Path::new("."));
    project.join(".cache/synctex").join(format!("{}.synctex.gz", pdf.file_stem().unwrap_or_default().to_string_lossy()))
}

/// `.cache/synctex/<pdf stem>.errors.json`: the errors of a kept PDF.
fn errors_for(pdf: &Path) -> PathBuf {
    synctex_for(pdf).with_file_name(format!("{}.errors.json", pdf.file_stem().unwrap_or_default().to_string_lossy()))
}

/// Points `synctex` at `.cache/synctex/` for PDFs kept in `builds/`.
fn synctex_dir(c: &mut Command, path: &Path, pdf: &Path) {
    if pdf.parent() == Some(path.join("builds").as_path()) {
        c.arg("-d").arg(path.join(".cache/synctex"));
    }
}

/// PDFs the frontend may read or query: our build output and kept builds only.
fn own_pdf(path: &Path, pdf: &Path) -> Result<(), String> {
    let ok = (pdf.starts_with(path.join(".cache")) || pdf.starts_with(path.join("builds")))
        && !pdf.components().any(|c| c == Component::ParentDir);
    if ok { Ok(()) } else { Err("pdf outside the project's builds".into()) }
}

/// "YYYY-MM-DD" of a unix time (days-to-civil, Howard Hinnant's algorithm).
fn ymd(secs: i64) -> String {
    let z = secs.div_euclid(86400) + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + if m <= 2 { 1 } else { 0 };
    format!("{y:04}-{m:02}-{d:02}")
}

fn cached(k: &Path, main: &str) -> Option<Build> {
    // a kept PDF of a failed version comes with its errors; one kept before they were stored shows none
    // no errors file: kept before PDFs kept their errors and named the main file "./main.tex" for SyncTeX, so built again
    let mut errors: Vec<TexError> = serde_json::from_str(&fs::read_to_string(errors_for(k)).ok()?).ok()?;
    under_main(&mut errors, main);
    // used now: pruning drops the least recently used, not one Compare is about to show
    let _ = fs::File::options().write(true).open(k).and_then(|f| f.set_modified(std::time::SystemTime::now()));
    k.exists().then(|| Build { pdf: Some(k.to_path_buf()), errors, cached: true, log: String::new(), quick: false })
}

/// An engine that can make a quick pass, with the TeX code that makes it quicker: the PDF is not compressed (up to
/// a quarter of a pass that has pictures; the full build's PDF is).
fn quick_engine(engine: &str) -> Option<(&'static str, String)> {
    match engine {
        "pdflatex" => Some(("pdflatex", r"\pdfcompresslevel=0 \pdfobjcompresslevel=0 ".into())),
        "xelatex" => Some(("xelatex", String::new())),
        "lualatex" => Some(("lualatex", r"\directlua{pdf.setcompresslevel(0) pdf.setobjcompresslevel(0)}".into())),
        _ => None,
    }
}

/// Whether TeX code can name the file: none of the characters that mean something else there.
fn plain_name(file: &str) -> bool {
    !file.contains(['%', '#', '\\', '{', '}', '$', '&', '^', '~', '"'])
}

fn copy_build(from: &Path, to: &Path) -> std::io::Result<()> {
    fs::create_dir_all(to)?;
    for e in fs::read_dir(from)?.flatten() {
        let (p, q) = (e.path(), to.join(e.file_name()));
        if e.file_type()?.is_dir() {
            copy_build(&p, &q)?;
        } else if !p.extension().is_some_and(|x| ["pdf", "gz", "log", "json", "xdv"].iter().any(|e| x == *e)) {
            fs::copy(p, q)?;
        }
    }
    Ok(())
}

/// The document's first `pages` pages as they are now, or none if there is no build to start from: TeX sets a document
/// from its beginning, so an edit on page 8 of 175 needs no more than that. References come from the last build's
/// files, copied to a folder of their own: a pass cut short would leave them cut short. The page after the last one
/// asked for may be there too, unfinished.
#[tauri::command]
async fn compile_pages(path: PathBuf, main: String, engine: String, pages: u32) -> Result<Option<PathBuf>, String> {
    let src = inside(&path, &main)?;
    let cache = prepare_cache(&path)?;
    let (build, live) = (cache.join("build"), cache.join("live"));
    let stem = Path::new(&main).file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let Some((program, first)) = quick_engine(&engine).filter(|_| plain_name(&main) && build.join(format!("{stem}.aux")).exists()) else { return Ok(None) };
    let pdf = live.join(format!("{stem}.pdf"));
    let _ = fs::remove_file(&pdf); // the last one's is not this one's
    copy_build(&build, &live).map_err(|e| e.to_string())?;
    // after the page is out, `\enddocument`: packages write what their pages need there (TikZ its transparency)
    let stop = format!(r"\newcount\otlast\otlast={pages} \def\otstop{{\global\otlast=\maxdimen\enddocument}}\AddToHook{{begindocument/end}}{{\output\expandafter{{\the\output\ifnum\ReadonlyShipoutCounter<\otlast\else\aftergroup\otstop\fi}}}}");
    tex_run(path, src, live, Some((program, stop + &first)), "", None, false).await?;
    Ok(Some(pdf).filter(|p| p.exists()))
}

/// Builds `main` with latexmk into `.cache/build`. On a clean tree the PDF is kept in `builds/`
/// (see `commit_pdf`) and reused next time without running TeX.
#[tauri::command]
async fn compile(path: PathBuf, main: String, engine: String, fast: bool) -> Result<Build, String> {
    let flag = engine_flag(&engine)?;
    let src = inside(&path, &main)?;
    let cache = prepare_cache(&path)?;
    let keep = clean_head(&path).map(|s| commit_pdf(&path, &s, &main, &engine));
    if let Some(b) = keep.as_deref().and_then(|k| cached(k, &main)) {
        return Ok(b);
    }
    let stem = Path::new(&main).file_stem().unwrap_or_default().to_string_lossy().into_owned();
    // nothing TeX reads changed since the last build: show that build again instead of running TeX
    let seed = format!("{main}\0{engine}\0v2"); // v2: stamps since errors are named from the project root
    let fingerprint = || {
        let (root, seed) = (path.clone(), seed.clone());
        async move { tauri::async_runtime::spawn_blocking(move || format!("{:016x}", inputs_hash(&root, &seed))).await.map_err(|e| e.to_string()) }
    };
    let fp = fingerprint().await?;
    let stamp = cache.join("build").join(format!("{stem}.inputs.json"));
    let last = fs::read_to_string(&stamp).ok().and_then(|s| serde_json::from_str::<(String, Build)>(&s).ok());
    if let Some((f, mut b)) = last {
        if f == fp && (fast || !b.quick) && b.pdf.as_deref().is_some_and(Path::exists) {
            b.cached = true;
            return Ok(b);
        }
    }
    // a quick pass needs an earlier full build's .aux (refs, TOC); LaTeX→DVI has no quick pass
    let single = quick_engine(&engine)
    .filter(|_| fast && cache.join("build").join(format!("{stem}.aux")).exists());
    // a quick pass may be incomplete, so it never becomes the cached PDF of a commit
    let keep = if single.is_some() { None } else { keep };
    let kept = keep.clone();
    let quick = single.is_some();
    let mut b = tex_run(path.clone(), src, cache.join("build"), single, flag, keep, false).await?;
    b.quick = quick;
    under_main(&mut b.errors, &main);
    // typing during the build: the PDF may hold text the commit does not have, so it is not the commit's PDF
    let unchanged = fingerprint().await? == fp;
    if !unchanged {
        if let Some(k) = kept {
            let _ = fs::remove_file(synctex_for(&k));
            let _ = fs::remove_file(errors_for(&k));
            let _ = fs::remove_file(k);
        }
    }
    // the edited tree's PDF is shown from build/, the cache copy is for Compare
    if !b.cached && b.pdf.is_some() {
        let stem = Path::new(&main).file_stem().unwrap().to_string_lossy().into_owned();
        b.pdf = Some(cache.join("build").join(format!("{stem}.pdf")));
    }
    if b.pdf.is_some() && unchanged {
        let _ = fs::write(&stamp, serde_json::to_string(&(&fp, &b)).unwrap_or_default());
    }
    Ok(b)
}

/// A fingerprint of everything TeX may read: every project file but git's, ours (builds/, .cache/,
/// .overtree/) and TeX's own output. Files up to 1 MiB by content, so an autosave of the same text
/// changes nothing; bigger ones (figures) by size and modification time, to stay fast.
fn inputs_hash(root: &Path, seed: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    fn walk(dir: &Path, root: &Path, h: &mut std::collections::hash_map::DefaultHasher) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let p = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_dir() {
                if !skipped(&name, dir == root) {
                    walk(&p, root, h);
                }
                continue;
            }
            if name == ".DS_Store" {
                continue;
            }
            if !p.is_file() || tex_output(&p) {
                continue;
            }
            p.strip_prefix(root).unwrap_or(&p).hash(h);
            let Ok(m) = p.metadata() else { continue };
            if m.len() <= 1 << 20 {
                fs::read(&p).unwrap_or_default().hash(h);
            } else {
                m.len().hash(h);
                m.modified().ok().hash(h);
            }
        }
    }
    let mut h = std::collections::hash_map::DefaultHasher::new();
    seed.hash(&mut h);
    walk(root, root, &mut h);
    h.finish()
}

/// Builds commit `sha` in a throwaway worktree under `.cache/wt/` and keeps the PDF in `builds/`
/// (see `commit_pdf`); returns the cached one right away if it is there.
#[tauri::command]
async fn build_version(path: PathBuf, sha: String, main: String, engine: String) -> Result<Build, String> {
    if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("bad commit id {sha}")); // it goes on a git command line
    }
    let flag = engine_flag(&engine)?;
    inside(&path, &main)?;
    let cache = prepare_cache(&path)?;
    let keep = commit_pdf(&path, &sha, &main, &engine);
    if let Some(b) = cached(&keep, &main) {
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
        // start from the current build's references, TOC and bibliography: an old version mostly has
        // the same ones, so latexmk needs fewer passes (15 s → 10 s on a 175-page thesis)
        let out = wt.join(".ot-build");
        let stem = Path::new(&main).file_stem().unwrap_or_default().to_string_lossy().into_owned();
        let _ = fs::create_dir_all(&out);
        for ext in ["aux", "bbl", "toc", "out", "lof", "lot"] {
            let _ = fs::copy(cache.join("build").join(format!("{stem}.{ext}")), out.join(format!("{stem}.{ext}")));
        }
        // the sandbox's project is the throwaway worktree: a version not yet read may write only there
        match latexmk(wt.clone(), src.clone(), out.clone(), flag, Some(keep.clone()), false).await {
            Ok(b) if b.pdf.as_ref().is_some_and(|p| *p == keep) => Ok(b),
            Err(e) => Err(e), // could not start, ran out of time, could not copy: a second run does no better
            // errors: first make sure the seed isn't the cause, then keep the version as it was
            _ => {
                let _ = fs::remove_dir_all(&out);
                latexmk(wt.clone(), src, out, flag, Some(keep), true).await
            }
        }
    } else {
        Err(format!("{main} does not exist in {}", &sha[..7]))
    };
    let _ = git(&["worktree", "remove", "--force"]).arg(&wt).output();
    let mut b = b?;
    under_main(&mut b.errors, &main);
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

#[tauri::command(async)]
fn list_commits(path: PathBuf) -> Result<Vec<Commit>, String> {
    let repo = git2::Repository::open(&path).map_err(|e| e.to_string())?;
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.push_head().map_err(|e| e.to_string())?;
    if let Some(up) = upstream(&repo) {
        let _ = walk.push(up); // co-authors' fetched commits are comparable before a pull
    }
    walk.set_sorting(git2::Sort::TIME).map_err(|e| e.to_string())?;
    // shortcut: only the last 5000 commits (6 ms per 300); add paging if projects grow past that
    Ok(walk.take(5000).filter_map(|id| repo.find_commit(id.ok()?).ok()).map(|c| commit_info(&c)).collect())
}

#[derive(Serialize, Default)]
struct FileDiff {
    old_path: Option<String>,
    new_path: Option<String>,
    /// (origin ' ' '+' '-' or '@' for a hunk header, old line no, new line no, text)
    lines: Vec<(char, Option<u32>, Option<u32>, String)>,
}

/// Line diff of the .tex and .bib files between commit `a` (old) and `b` (new). `b` may be
/// "work": the files on disk, with everything not committed yet. A file only one version has
/// names no path on the other side. Other files that differ (figures, data) follow, without lines.
#[tauri::command(async)]
fn diff_tex(path: PathBuf, a: String, b: String) -> Result<Vec<FileDiff>, String> {
    let repo = git2::Repository::open(&path).map_err(|e| e.to_string())?;
    let tree = |s: &str| -> Result<git2::Tree, String> {
        let oid = git2::Oid::from_str(s).map_err(|e| e.to_string())?;
        repo.find_commit(oid).and_then(|c| c.tree()).map_err(|e| e.to_string())
    };
    let old = tree(&a)?;
    let new = if b == "work" { None } else { Some(tree(&b)?) };
    let diff = |text: bool| -> Result<git2::Diff, String> {
        let mut opts = git2::DiffOptions::new();
        opts.context_lines(3).include_untracked(true).recurse_untracked_dirs(true).show_untracked_content(text);
        if text {
            opts.pathspec("*.tex").and_then(|o| o.pathspec("*.bib")).map_err(|e| e.to_string())?;
        }
        match &new {
            Some(new) => repo.diff_tree_to_tree(Some(&old), Some(new), Some(&mut opts)),
            None => repo.diff_tree_to_workdir_with_index(Some(&old), Some(&mut opts)),
        }
        .map_err(|e| e.to_string())
    };
    let sides = |d: &git2::DiffDelta| {
        let p = |f: git2::DiffFile| f.path().map(|p| p.to_string_lossy().into_owned());
        match d.status() {
            git2::Delta::Added | git2::Delta::Untracked => (None, p(d.new_file())),
            git2::Delta::Deleted => (p(d.old_file()), None),
            _ => (p(d.old_file()), p(d.new_file())),
        }
    };
    let mut texts = diff(true)?;
    texts.find_similar(None).map_err(|e| e.to_string())?; // pair up renames
    let mut files: Vec<FileDiff> = vec![];
    texts
        .print(git2::DiffFormat::Patch, |d, _, l| {
            let (op, np) = sides(&d);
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
    let is_text = |p: &Option<String>| p.as_deref().is_some_and(|p| p.ends_with(".tex") || p.ends_with(".bib"));
    for d in diff(false)?.deltas() {
        let (op, np) = sides(&d);
        if !is_text(&op) && !is_text(&np) {
            files.push(FileDiff { old_path: op, new_path: np, lines: vec![] });
        }
    }
    Ok(files)
}

/// The commits `b` has and `a` lacks, newest first: who worked between two compared versions.
#[tauri::command(async)]
fn commits_between(path: PathBuf, a: String, b: String) -> Result<Vec<Commit>, String> {
    let repo = git2::Repository::open(&path).map_err(|e| e.to_string())?;
    let oid = |s: &str| git2::Oid::from_str(s).map_err(|e| e.to_string());
    let mut walk = repo.revwalk().map_err(|e| e.to_string())?;
    walk.push(oid(&b)?).map_err(|e| e.to_string())?;
    walk.hide(oid(&a)?).map_err(|e| e.to_string())?;
    Ok(walk.take(5000).filter_map(|id| repo.find_commit(id.ok()?).ok()).map(|c| commit_info(&c)).collect())
}

// ---- compare: where changed lines are printed, and under which heading ----

#[derive(Serialize, Debug, PartialEq, Clone)]
struct Span {
    /// Index into the requested files.
    file: usize,
    line: u32,
    page: u32,
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    /// Left edge of the printed line (or table row) this is part of: where a change bar goes.
    bx: f64,
    /// An image, a rule or an empty box rather than words.
    solid: bool,
    /// The line itself prints nothing; this is where the nearest line that does starts.
    near: bool,
}

/// One SyncTeX record after its type letter: `tag,line:h,v[:W[,H,D]]`, in the file's units.
struct SyncRec {
    at: (i64, i64),
    h: f64,
    v: f64,
    w: f64,
    ht: f64,
    d: f64,
}

fn rec(s: &str, last_v: &mut f64) -> Option<SyncRec> {
    let mut parts = s.split(':');
    let mut link = parts.next()?.split(',');
    let at = (link.next()?.parse().ok()?, link.next()?.parse().ok()?);
    let mut pos = parts.next()?.split(',');
    let h = pos.next()?.parse().ok()?;
    // "=" repeats the previous record's v
    let v = match pos.next()? {
        "=" => *last_v,
        v => v.parse().ok()?,
    };
    *last_v = v;
    let mut size = parts.next().into_iter().flat_map(|s| s.split(',')).map(|n| n.parse().unwrap_or(0.0));
    Some(SyncRec { at, h, v, w: size.next().unwrap_or(0.0), ht: size.next().unwrap_or(0.0), d: size.next().unwrap_or(0.0) })
}

/// A box that is still open while its content is read.
struct OpenBox {
    hbox: bool,
    /// The file and line being read when TeX closed the box. For a line of a paragraph that is
    /// where the paragraph ended, not where its words are.
    own: (i64, i64),
    left: f64,
    right: f64,
    top: f64,
    bottom: f64,
    bx: f64,
    /// Where the words not yet given to a source line start, and how far their ink reaches.
    seg: f64,
    ink: f64,
    /// The source line the last words of the printed line before this one went to.
    carried: Option<(i64, i64)>,
    /// (source line, from, to, has ink) of the words found so far.
    segs: Vec<((i64, i64), f64, f64, bool)>,
    /// Finished boxes inside this one.
    kids: Vec<Span>,
    empty: bool,
}

fn norm_path(p: &str) -> String {
    let mut out: Vec<&str> = vec![];
    for c in p.split('/') {
        match c {
            "." => {}
            ".." => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out.join("/")
}

/// Where each wanted source line was printed, read from the text of a `.synctex` file: one box
/// per printed line the source line has words in, only as wide as those words. Lines are those
/// of `want`'s files (paths relative to the project); a wanted line that prints nothing gets the
/// start of the nearest line that does, flagged `near`.
///
/// TeX records no words, only the spaces between them (`g`, or `k` when stretched) with the
/// source line each space came from, and where each run of letters ends (`x`). So the words before
/// a space belong to that space's line. This is the same for pdfTeX, XeTeX and LuaTeX, which
/// differ in everything else: `x` and `$` records carry the line of whatever was recorded before
/// them, LuaTeX's font kerns carry no line at all, and XeTeX writes no `x` for text.
fn spans_in(text: &str, want: &[(String, Vec<u32>)]) -> Vec<Span> {
    // source files are named by the path TeX opened them with: /project/./sections/a.tex, or
    // /project/.cache/wt/<sha>/./sections/a.tex for a version built by Compare
    let inputs: Vec<(i64, String)> = text
        .lines()
        .filter_map(|l| l.strip_prefix("Input:")?.split_once(':'))
        .filter_map(|(tag, path)| Some((tag.parse().ok()?, norm_path(path))))
        .collect();
    let mut tags: HashMap<i64, usize> = HashMap::new();
    for (i, (file, _)) in want.iter().enumerate() {
        let rel = norm_path(file);
        let tail = format!("/{rel}");
        let hits = || inputs.iter().filter(|(_, p)| *p == rel || p.ends_with(&tail));
        // main.tex is /project/main.tex, not /project/old/main.tex
        let shortest = hits().map(|(_, p)| p.len()).min();
        for (tag, _) in hits().filter(|(_, p)| Some(p.len()) == shortest) {
            tags.insert(*tag, i);
        }
    }

    let setting = |name: &str| text.lines().take_while(|l| *l != "Content:").find_map(|l| l.strip_prefix(name)?.trim().parse::<f64>().ok());
    let unit = setting("Unit:").filter(|u| *u > 0.0).unwrap_or(1.0);
    // TeX's scaled points to the PDF's points
    let scale = unit * setting("Magnification:").filter(|m| *m > 0.0).unwrap_or(1000.0) / 1000.0 / 65781.76;
    let (ox, oy) = (setting("X Offset:").unwrap_or(0.0) * unit / 65781.76, setting("Y Offset:").unwrap_or(0.0) * unit / 65781.76);
    let pt = 1.0 / scale;
    // with next to no `x` records (XeTeX) a word is taken to end where the space after it begins
    let count = |c: &[u8]| text.lines().filter(|l| l.bytes().next().is_some_and(|b| c.contains(&b))).count();
    let inkless = count(b"x") * 4 < count(b"gk");

    let mut found: BTreeMap<(usize, u32), Vec<Span>> = BTreeMap::new();
    let mut stack: Vec<OpenBox> = vec![];
    let mut page = 0u32; // 0: not on a page
    // where TeX was reading when it shipped the page out: page headers and footers are made then
    let mut shipped: Option<(i64, i64)> = None;
    // the box of the printed line read last and the source line its last words went to
    let mut carry: Option<((i64, i64), (i64, i64))> = None;
    let mut last_v = 0.0;
    for l in text.lines() {
        let Some(kind) = l.bytes().next() else { continue };
        let body = &l[1..];
        match kind {
            b'{' => {
                page = body.trim().parse().unwrap_or(0);
                stack.clear();
                shipped = None;
            }
            b'}' | b'<' | b'>' => {
                page = 0;
                stack.clear();
            }
            _ if page == 0 => {}
            b'[' | b'(' => {
                let Some(r) = rec(body, &mut last_v) else { continue };
                shipped.get_or_insert(r.at);
                let hbox = kind == b'(';
                let mut bx = r.h;
                if let Some(p) = stack.last_mut() {
                    p.empty = false;
                    if p.hbox && hbox {
                        bx = p.bx;
                    }
                }
                let carried = carry.filter(|c| hbox && c.0 == r.at).map(|c| c.1);
                stack.push(OpenBox { hbox, own: r.at, left: r.h, right: r.h + r.w, top: r.v - r.ht, bottom: r.v + r.d, bx, seg: r.h, ink: r.h, carried, segs: vec![], kids: vec![], empty: true });
            }
            b']' | b')' => {
                let Some(mut b) = stack.pop() else { continue };
                let mut done = std::mem::take(&mut b.kids);
                if b.hbox {
                    let real = |s: &&((i64, i64), f64, f64, bool)| s.3 || inkless;
                    // words after the last space
                    if b.ink > b.seg + pt * 0.2 {
                        let owner = b.segs.iter().rfind(real).map(|s| s.0).or(b.carried).unwrap_or(b.own);
                        b.segs.push((owner, b.seg, b.ink, true));
                    }
                    // the space after a printed line's last words is a filler TeX made when it
                    // closed the box, so it names the box's line: those words belong with the
                    // words before them
                    if let Some(i) = b.segs.iter().rposition(|s| s.3 || inkless) {
                        let before = b.segs[..i].iter().rfind(real).map(|s| s.0).or(b.carried);
                        if b.segs[i].0 == b.own {
                            b.segs[i].0 = before.unwrap_or(b.own);
                        }
                        carry = Some((b.own, b.segs[i].0));
                    }
                    let sized = (b.right - b.left) > 2.0 * pt && (b.bottom - b.top) > 2.0 * pt;
                    let me = tags.get(&b.own.0).map(|&f| (f, b.own.1 as u32)).filter(|_| Some(b.own) != shipped);
                    let rect = |file, line, from: f64, to: f64, solid| Span { file, line, page, x: from * scale + ox, y: b.top * scale + oy, w: (to - from) * scale, h: (b.bottom - b.top) * scale, bx: b.bx * scale + ox, solid, near: false };
                    // a scaled image is boxes within boxes, the innermost as big as the unscaled
                    // file: the outermost one made on the same source line is what is printed
                    for k in done.iter_mut().filter(|k| k.solid && sized && Some((k.file, k.line)) == me) {
                        *k = rect(k.file, k.line, b.left, b.right, true);
                    }
                    let mut mine: Vec<Span> = vec![];
                    for &(owner, from, to, _) in b.segs.iter().filter(real) {
                        let Some(&file) = tags.get(&owner.0).filter(|_| !(Some(owner) == shipped && b.own == owner)) else { continue };
                        match mine.iter_mut().find(|m| (m.file, m.line) == (file, owner.1 as u32)) {
                            Some(m) => {
                                let to = (m.x + m.w).max(to * scale + ox);
                                m.x = m.x.min(from * scale + ox);
                                m.w = to - m.x;
                            }
                            None => mine.push(rect(file, owner.1 as u32, from, to, false)),
                        }
                    }
                    mine.retain(|s| s.w >= 0.5 && s.h >= 1.0);
                    // a box with nothing recorded in it, e.g. pdfTeX's \includegraphics
                    if let Some((file, line)) = me.filter(|_| b.empty && sized) {
                        mine.push(rect(file, line, b.left, b.right, true));
                    }
                    // a box inside this printed line (a footnote mark, a formula's parts) adds
                    // nothing where the line's own words of that source line already cover it
                    done.retain(|k| !mine.iter().any(|m| (m.file, m.line) == (k.file, k.line) && m.x <= k.x + k.w / 2.0 && k.x + k.w / 2.0 <= m.x + m.w));
                    done.dedup_by(|a, b| a.solid && a == b);
                    done.extend(mine);
                }
                match stack.last_mut() {
                    Some(p) => p.kids.extend(done),
                    None => done.into_iter().for_each(|s| found.entry((s.file, s.line)).or_default().push(s)),
                }
            }
            b'x' => {
                let (Some(r), Some(b)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                b.empty = false;
                if b.hbox {
                    b.ink = b.ink.max(r.h);
                }
            }
            b'g' | b'k' => {
                let (Some(r), Some(b)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                b.empty = false;
                // LuaTeX's font kerns repeat the position of the last space and name no line
                if !b.hbox || kind == b'k' && r.h < b.ink - pt * 0.01 {
                    continue;
                }
                // the words end where their ink does; with no ink recorded, where this space begins
                let inked = b.ink > b.seg;
                let end = if inked { b.ink.min(r.h) } else { r.h - r.w.max(0.0) };
                if end > b.seg + pt * 0.2 {
                    b.segs.push((r.at, b.seg, end, inked));
                }
                b.seg = b.seg.max(r.h);
                b.ink = b.ink.max(b.seg);
            }
            b'h' | b'v' | b'r' => {
                let (Some(r), Some(p)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                p.empty = false;
                // the paragraph indent is not part of the first word
                if p.hbox && kind == b'h' && r.h == p.seg && r.w > 0.0 && p.ink <= p.seg {
                    (p.seg, p.ink) = (r.h + r.w, r.h + r.w);
                }
                // an image or a rule: as tall as itself, as wide as the box it stands in (engines
                // disagree on which end of a rule `h` is)
                let (top, bottom) = (r.v - r.ht, r.v + r.d);
                if r.w > 2.0 * pt && bottom - top > 2.0 * pt && Some(r.at) != shipped {
                    if let Some(&file) = tags.get(&r.at.0) {
                        let (left, right) = if p.right > p.left { (p.left, p.right) } else { (r.h, r.h + r.w) };
                        let bx = if p.hbox { p.bx } else { left };
                        p.kids.push(Span { file, line: r.at.1 as u32, page, x: left * scale + ox, y: top * scale + oy, w: (right - left) * scale, h: (bottom - top) * scale, bx: bx * scale + ox, solid: true, near: false });
                    }
                }
            }
            _ => {}
        }
    }

    let mut out = vec![];
    for (file, (_, lines)) in want.iter().enumerate() {
        for &line in lines {
            if let Some(spans) = found.get(&(file, line)) {
                out.extend(spans.iter().cloned());
                continue;
            }
            // a line that prints nothing (a comment, \label, \begin{figure}): what follows it is
            // what it is about, so look there first
            let after = found.range((file, line)..(file, line.saturating_add(40))).next();
            let before = found.range((file, line.saturating_sub(40))..(file, line)).next_back();
            if let Some(s) = after.or(before).and_then(|(_, spans)| spans.first()) {
                out.push(Span { line, near: true, ..s.clone() });
            }
        }
    }
    out
}

/// Where the given source lines are printed in `pdf` (`want`: a file relative to the project and
/// its line numbers; no file twice), read from the PDF's SyncTeX data in one pass. Boxes are in
/// PDF points from the page's top-left; `file` is the index into `want`.
#[tauri::command]
async fn synctex_spans(path: PathBuf, pdf: PathBuf, want: Vec<(String, Vec<u32>)>) -> Result<Vec<Span>, String> {
    own_pdf(&path, &pdf)?;
    tauri::async_runtime::spawn_blocking(move || {
        let gz = if pdf.parent() == Some(path.join("builds").as_path()) { synctex_for(&pdf) } else { pdf.with_extension("synctex.gz") };
        let mut text = Vec::new();
        fs::File::open(&gz).and_then(|f| std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(f), &mut text)).map_err(|_| format!("no SyncTeX data for {}", pdf.display()))?;
        Ok(spans_in(&String::from_utf8_lossy(&text), &want))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize, Debug, PartialEq)]
struct Heading {
    file: String,
    /// From this line of `file` on, the text is under `path`.
    line: u32,
    /// Titles from the outermost heading down, e.g. ["Results", "Detection range"].
    path: Vec<String>,
}

/// The document's headings in reading order, following `\input`, `\include`, `\subfile` and
/// `\import` from `main`. `read` gives a file's text by its path in the project. Each entry says
/// where a stretch of text under one heading starts, so the files appear in the order they are
/// read, each first at its line 1.
fn outline_of(read: &dyn Fn(&str) -> Option<String>, main: &str) -> Vec<Heading> {
    let mut out = vec![];
    let root = main.rsplit_once('/').map_or("", |(dir, _)| dir).to_string();
    outline_file(read, &root, main, &mut vec![], &mut vec![], &mut out);
    out
}

fn outline_file(read: &dyn Fn(&str) -> Option<String>, root: &str, file: &str, open: &mut Vec<String>, heads: &mut Vec<(usize, String)>, out: &mut Vec<Heading>) {
    const LEVELS: [&str; 5] = ["part", "chapter", "section", "subsection", "subsubsection"];
    let Some(text) = read(file).filter(|_| open.len() < 16 && !open.iter().any(|f| f == file)) else { return };
    let text = strip_comments(&text);
    let path = |heads: &Vec<(usize, String)>| heads.iter().map(|h| h.1.clone()).collect::<Vec<_>>();
    out.push(Heading { file: file.to_string(), line: 1, path: path(heads) });
    open.push(file.to_string());
    let mut at = 0; // byte offset of the current line
    for (n, l) in text.lines().enumerate() {
        let line = n as u32 + 1;
        for (i, _) in l.match_indices('\\') {
            let rest = &l[i + 1..];
            let name = &rest[..rest.find(|c: char| !c.is_ascii_alphabetic()).unwrap_or(rest.len())];
            let after = rest[name.len()..].trim_start_matches('*').trim_start();
            // the {argument}, after an [optional] one
            fn arg(s: &str) -> Option<&str> {
                let s = if s.starts_with('[') { s.split_once(']')?.1.trim_start() } else { s };
                s.strip_prefix('{')
            }
            if let Some(level) = LEVELS.iter().position(|x| *x == name) {
                // a title may run over several source lines
                let from = at + i + 1 + name.len();
                let Some(title) = arg(text[from..].trim_start_matches('*').trim_start()) else { continue };
                let title = clean_tex(group_text(title.char_indices().nth(400).map_or(title, |(i, _)| &title[..i])));
                if title.is_empty() || title.contains('#') {
                    continue; // \titleformat{\section}, a macro's own \section{#1}
                }
                heads.retain(|h| h.0 < level);
                heads.push((level, title.chars().take(80).collect()));
                out.push(Heading { file: file.to_string(), line, path: path(heads) });
            } else if ["input", "include", "subfile", "import", "subimport"].contains(&name) {
                let Some(first) = arg(after).and_then(|a| a.split_once('}')) else { continue };
                // \import{dir/}{file}
                let mut inc = first.0.trim().to_string();
                if name.ends_with("import") {
                    let Some(second) = first.1.trim_start().strip_prefix('{').and_then(|a| a.split_once('}')) else { continue };
                    inc = format!("{}/{}", inc.trim_end_matches('/'), second.0.trim());
                }
                if !inc.rsplit('/').next().unwrap_or("").contains('.') {
                    inc.push_str(".tex");
                }
                // TeX looks from the main file's folder; \subfile and \subimport from this file's
                let here = file.rsplit_once('/').map_or("", |(dir, _)| dir);
                let found = [root, here].iter().map(|dir| norm_path(&format!("{dir}/{inc}")).trim_start_matches('/').to_string()).find(|p| read(p).is_some());
                let Some(inc) = found else { continue };
                let before = out.len();
                outline_file(read, root, &inc, open, heads, out);
                // what follows the \input comes after that file, under whatever heading it ended in
                if out.len() > before {
                    out.push(Heading { file: file.to_string(), line: line + 1, path: path(heads) });
                }
            }
        }
        at += l.len() + 1;
    }
    open.pop();
}

/// The headings of version `rev` (a commit id, or "work" for the files on disk).
fn outline_at(path: &Path, rev: &str, main: &str) -> Result<Vec<Heading>, String> {
    if rev == "work" {
        return Ok(outline_of(&|f| fs::read_to_string(inside(path, f).ok()?).ok(), main));
    }
    let repo = git2::Repository::open(path).map_err(|e| e.to_string())?;
    let tree = git2::Oid::from_str(rev).and_then(|id| repo.find_commit(id)).and_then(|c| c.tree()).map_err(|e| e.to_string())?;
    let read = |f: &str| {
        let blob = tree.get_path(Path::new(f)).ok()?.to_object(&repo).ok()?.peel_to_blob().ok()?;
        Some(String::from_utf8_lossy(blob.content()).into_owned())
    };
    Ok(outline_of(&read, main))
}

/// Tells Compare which section each changed line of a version is in, and in what order the
/// document reads its files.
#[tauri::command]
async fn outline(path: PathBuf, rev: String, main: String) -> Result<Vec<Heading>, String> {
    tauri::async_runtime::spawn_blocking(move || outline_at(&path, &rev, &main)).await.map_err(|e| e.to_string())?
}

/// Raw PDF bytes for pdf.js (skips JSON encoding).
#[tauri::command(async)]
fn read_pdf(path: PathBuf, pdf: PathBuf) -> Result<tauri::ipc::Response, String> {
    plugins::known_project(&path)?;
    own_pdf(&path, &pdf)?;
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
    own_pdf(&path, &pdf)?;
    tauri::async_runtime::spawn_blocking(move || {
        // shortcut: one synctex process per line (~0.1 s each on a big thesis), run 8 at a time
        // and capped; a native SyncTeX parser would be faster
        let lines: Vec<u32> = lines.into_iter().take(400).collect();
        let chunk = lines.len().div_ceil(8).max(1);
        let parts: Vec<Result<Vec<Rect>, String>> = std::thread::scope(|s| {
            let jobs: Vec<_> = lines
                .chunks(chunk)
                .map(|part| {
                    let (file, pdf, path) = (&file, &pdf, &path);
                    s.spawn(move || {
                        let mut rects = vec![];
                        for &line in part {
                            // TeX recorded names relative to the main file's folder ("./main.tex"), which synctex matches
                            // by their tail: the project-relative name first, then shorter tails for a main file in a
                            // subfolder (shortcut: "a.tex" can then match "b/a.tex"; pass the main file if that bites)
                            let tails = file.match_indices('/').map(|(i, _)| &file[i + 1..]);
                            for name in std::iter::once(file.as_str()).chain(tails) {
                                let mut c = cmd("synctex");
                                c.arg("view").arg("-i").arg(format!("{line}:0:{name}")).arg("-o").arg(pdf);
                                synctex_dir(&mut c, path, pdf);
                                let out = c.output().map_err(|_| "cannot run synctex".to_string())?;
                                let found = parse_synctex(&String::from_utf8_lossy(&out.stdout));
                                if !found.is_empty() {
                                    rects.extend(found.into_iter().map(|r| Rect { line, ..r }));
                                    break;
                                }
                            }
                        }
                        Ok(rects)
                    })
                })
                .collect();
            jobs.into_iter().map(|j| j.join().unwrap_or_else(|_| Err("synctex worker crashed".into()))).collect()
        });
        parts.into_iter().collect::<Result<Vec<_>, _>>().map(|v| v.into_iter().flatten().collect())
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

/// The menu bar, where Project notes and Plugins live: the system's on macOS, at the top of the main window elsewhere (not of
/// the Overleaf sign-in window). Close has no shortcut there: Ctrl+W is the editor's.
fn set_menu(h: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
    let item = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(h, id, text, true, keys);
    let tools = Submenu::with_items(h, "&Tools", true, &[&item("backlog", "Project &notes", Some("CmdOrCtrl+Shift+B"))?, &item("plugins", "&Plugins…", Some("CmdOrCtrl+Shift+X"))?])?;
    let (what, site, info) = (env!("CARGO_PKG_DESCRIPTION"), "https://edembey.github.io/overtree/", h.package_info());
    let about = AboutMetadata {
        name: Some(info.name.clone()),
        version: Some(info.version.to_string()),
        copyright: Some("© 2026 Edem Beytullaev. MIT License.".into()),
        comments: Some(what.into()),
        website: Some(site.into()),
        credits: Some(format!("{what}\n{site}")), // macOS shows this instead of the two above
        icon: h.default_window_icon().cloned(),
        ..Default::default()
    };
    let about = PredefinedMenuItem::about(h, Some("&About overtree"), Some(about))?;
    let update = item("update", "Check for &Updates…", None)?;
    #[cfg(target_os = "macos")]
    {
        let menu = Menu::default(h)?;
        if let Some(tauri::menu::MenuItemKind::Submenu(own)) = menu.items()?.into_iter().next() {
            own.remove_at(0)?; // Tauri's About, which says only the name and the version
            own.insert_items(&[&about, &update], 0)?;
        }
        menu.insert(&tools, 4)?; // after overtree, File, Edit, View: before Window
        h.set_menu(menu)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        use tauri::Manager;
        let file = Submenu::with_items(h, "&File", true, &[&item("close", "&Close", None)?])?;
        let help = Submenu::with_items(h, "&Help", true, &[&update, &about])?;
        if let Some(w) = h.get_webview_window("main") {
            w.set_menu(Menu::with_items(h, &[&file, &tools, &help])?)?;
        }
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // WebKit spell-checks editable text only when the app's "Check Spelling While Typing" default is on, and an
    // app starts with it off; it is read when the first web view is made, so it is set before that
    #[cfg(target_os = "macos")]
    {
        use objc2_foundation::{ns_string, NSUserDefaults};
        NSUserDefaults::standardUserDefaults().setBool_forKey(true, ns_string!("WebContinuousSpellCheckingEnabled"));
    }
    tauri::Builder::default()
        .setup(|app| Ok(set_menu(app.handle())?))
        .on_menu_event(|h, e| match e.id().as_ref() {
            "close" => {
                let _ = tauri::Manager::get_webview_window(h, "main").map(|w| w.close());
            }
            id => {
                let _ = tauri::Emitter::emit(h, "menu", id); // src/main.ts opens the window it names
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_projects,
            add_project,
            set_token,
            remove_project,
            list_tex,
            read_file,
            search_project,
            write_file,
            compile,
            compile_pages,
            build_version,
            list_commits,
            diff_tex,
            synctex_boxes,
            synctex_spans,
            outline,
            commits_between,
            read_pdf,
            load_notes,
            save_notes,
            synctex_edit,
            git_state,
            git_run,
            restore_version,
            set_tags,
            list_groups,
            create_group,
            rename_group,
            delete_group,
            set_group,
            reorder_groups,
            overview,
            check_project,
            my_name,
            set_seen,
            set_name,
            reorder_projects,
            overleaf_people,
            overleaf_connect,
            overleaf_signout,
            git_token_hosts,
            forget_git_tokens,
            check_update,
            open_release,
            open_token_page,
            overleaf_versions,
            overleaf_version_commit,
            programs::edit_snapshot,
            backlog::backlog_read,
            backlog::backlog_write,
            backlog::backlog_history,
            backlog::backlog_log,
            plugins::plugins_installed,
            plugins::plugins_registry,
            plugins::plugin_install,
            plugins::plugin_remove,
            plugins::plugin_set_enabled,
            plugins::plugin_peek,
            plugins::plugin_load_dev,
            plugins::plugin_source,
            plugins::plugin_files,
            plugins::plugin_read,
            plugins::plugin_write,
            plugins::plugin_run,
            plugins::plugin_stop,
            plugins::plugin_programs,
            plugins::plugin_install_program,
            plugins::plugin_storage_get,
            plugins::plugin_storage_set
        ])
        .build(tauri::generate_context!())
        .expect("error while running tauri application")
        .run(|_, e| {
            if let tauri::RunEvent::Exit = e {
                programs::kill_on_exit();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inputs_hash_sees_only_what_tex_reads() {
        let d = std::env::temp_dir().join(format!("overtree-inputs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("builds")).unwrap();
        fs::write(d.join("main.tex"), "a").unwrap();
        let h = inputs_hash(&d, "main.tex\0pdflatex");
        fs::write(d.join("main.aux"), "x").unwrap();
        fs::write(d.join("builds/old.pdf"), "x").unwrap();
        fs::write(d.join(".DS_Store"), "x").unwrap();
        fs::write(d.join("main.tex"), "a").unwrap(); // saved again, same text
        assert_eq!(inputs_hash(&d, "main.tex\0pdflatex"), h);
        assert_ne!(inputs_hash(&d, "main.tex\0xelatex"), h);
        fs::write(d.join("main.tex"), "b").unwrap();
        assert_ne!(inputs_hash(&d, "main.tex\0pdflatex"), h);
        let _ = fs::remove_dir_all(&d);
    }

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("overtree-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn token_pages_are_fixed() {
        assert_eq!(token_page("git.overleaf.com"), "https://www.overleaf.com/user/settings");
        assert_eq!(token_page("github.com"), "https://github.com/settings/personal-access-tokens/new");
        // an unknown or hostile host never turns into a URL of its own
        assert_eq!(token_page("evil.example/x?y"), "https://github.com/EdemBey/overtree#signing-in");
    }

    #[test]
    fn newer_release_by_semver() {
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("0.1.1", "0.1.0"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(is_newer("v0.10.0", "0.9.0")); // numbers, not text
        assert!(!is_newer("v0.1.0", "0.1.0"));
        assert!(!is_newer("v0.1.0", "0.2.0"));
        assert!(is_newer("v0.2.0", "0.2.0-rc.1")); // the release after its candidate
        assert!(!is_newer("v0.2.0-rc.1", "0.2.0"));
        assert!(!is_newer("nightly", "0.1.0")); // no version: no nag
        assert!(!is_newer("v1.2", "0.1.0"));
        assert!(!is_newer("v1.2.3.4", "0.1.0"));
    }

    #[test]
    fn the_update_notice_knows_how_the_app_was_installed() {
        let d = std::env::temp_dir().join(format!("overtree-how-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("brew/Caskroom/overtree")).unwrap();
        fs::create_dir_all(d.join("other/Caskroom")).unwrap();
        let roots = [d.join("other"), d.join("brew")].map(|p| p.to_string_lossy().into_owned());
        let roots: Vec<&str> = roots.iter().map(|s| s.as_str()).collect();
        let app = Path::new("/Applications/overtree.app/Contents/MacOS/overtree");
        assert_eq!(installed_how(app, &roots), "brew");
        assert_eq!(installed_how(app, &roots[..1]), "", "a Caskroom without overtree in it is not it");
        assert_eq!(installed_how(Path::new("/nix/store/abc-overtree-0.1.5/bin/overtree"), &roots), "nix");
        assert_eq!(installed_how(Path::new("/opt/nix/store/x"), &[]), "");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn opens_only_release_pages_of_this_project() {
        for ok in ["https://github.com/EdemBey/overtree/releases", "https://github.com/EdemBey/overtree/releases/tag/v0.2.0", "https://github.com/EdemBey/overtree/releases/"] {
            assert!(release_url_ok(ok), "{ok}");
        }
        for bad in [
            "http://github.com/EdemBey/overtree/releases",
            "https://github.com/EdemBey/overtree",
            "https://github.com/EdemBey/overtree/releases-evil",
            "https://github.com/EdemBey/overtree-fork/releases",
            "https://github.com/Other/overtree/releases",
            "https://evil.com/EdemBey/overtree/releases",
            "https://github.com.evil.com/EdemBey/overtree/releases",
            "https://github.com@evil.com/EdemBey/overtree/releases",
            "https://user@github.com/EdemBey/overtree/releases",
            "https://github.com:8443/EdemBey/overtree/releases",
            "https://github.com/EdemBey/overtree/releases?x=1",
            "https://github.com/EdemBey/overtree/releases#x",
            "https://github.com/EdemBey/overtree/releases/../../../etc",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "not a url",
            "",
        ] {
            assert!(!release_url_ok(bad), "{bad}");
        }
    }

    #[test]
    fn forgets_tokens_one_host_or_all_and_the_file_still_parses() {
        let d = scratch("tokens");
        let f = d.join("tokens.toml");
        let read = || toml::from_str::<std::collections::BTreeMap<String, String>>(&fs::read_to_string(&f).unwrap()).unwrap();
        let git = |k: &str| k != OVERLEAF_SESSION;
        write_tokens(&f, &[("github.com", "a"), ("git.overleaf.com", "b"), (OVERLEAF_SESSION, "c=d; e=f")].map(|(k, v)| (k.to_string(), v.to_string())).into()).unwrap();
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&f).unwrap().permissions()) & 0o777, 0o600);
        // one host
        assert_eq!(drop_tokens(&f, |k| git(k) && k == "github.com").unwrap(), 1);
        assert_eq!(read().keys().collect::<Vec<_>>(), ["git.overleaf.com", OVERLEAF_SESSION]);
        // a host that is not there: nothing changes
        assert_eq!(drop_tokens(&f, |k| git(k) && k == "gitlab.com").unwrap(), 0);
        // all git hosts keep the Overleaf session
        assert_eq!(drop_tokens(&f, git).unwrap(), 1);
        assert_eq!(read().keys().collect::<Vec<_>>(), [OVERLEAF_SESSION]);
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&f).unwrap().permissions()) & 0o777, 0o600);
        // the session alone, then an empty file that still parses
        assert_eq!(drop_tokens(&f, |k| k == OVERLEAF_SESSION).unwrap(), 1);
        assert!(read().is_empty());
        // no file is fine; a broken one is left alone
        assert_eq!(drop_tokens(&d.join("none.toml"), |_| true).unwrap(), 0);
        fs::write(&f, "this = is = not toml").unwrap();
        assert!(drop_tokens(&f, |_| true).is_err());
        assert_eq!(fs::read_to_string(&f).unwrap(), "this = is = not toml");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn guesses_the_main_file_by_begin_document() {
        let d = scratch("guess");
        fs::create_dir_all(d.join("img")).unwrap();
        fs::write(d.join("preamble.tex"), "\\documentclass{book}\n").unwrap();
        fs::write(d.join("img/fig.tex"), "\\documentclass{standalone}\n\\begin{document}x\\end{document}\n").unwrap();
        fs::write(d.join("main.tex"), "\\input{preamble}\n\\begin{document}\nhi\n\\end{document}\n").unwrap();
        assert_eq!(list_tex(d.clone()).main.as_deref(), Some("main.tex"));
        fs::remove_file(d.join("main.tex")).unwrap();
        assert_eq!(list_tex(d.clone()).main.as_deref(), Some("img/fig.tex"));
        let _ = fs::remove_dir_all(&d);
    }

    #[cfg(unix)]
    #[test]
    fn linked_files_count_as_inputs_and_search_hits() {
        let (d, out) = (scratch("links"), scratch("links-out"));
        fs::write(out.join("refs.bib"), "needle one").unwrap();
        std::os::unix::fs::symlink(out.join("refs.bib"), d.join("refs.bib")).unwrap();
        std::os::unix::fs::symlink(&out, d.join("loop")).unwrap(); // a linked folder is not followed
        let h = inputs_hash(&d, "s");
        assert_eq!(search_dir(&d, "needle", 10).hits.len(), 1);
        fs::write(out.join("refs.bib"), "needle two").unwrap();
        assert_ne!(inputs_hash(&d, "s"), h);
        let _ = fs::remove_dir_all(&d);
        let _ = fs::remove_dir_all(&out);
    }

    /// Real latexmk: one commit, three documents; `a` and `b` build, `bad` has an error.
    #[test]
    fn builds_keep_one_pdf_per_main_file() {
        if !have_latexmk() {
            return;
        }
        let d = scratch("build");
        let doc = |body: &str| format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\end{{document}}\n");
        fs::write(d.join("a.tex"), doc("A")).unwrap();
        fs::write(d.join("b.tex"), doc("B")).unwrap();
        fs::write(d.join("bad.tex"), doc("\\undefinedmacro")).unwrap();
        fs::write(d.join("latexmkrc"), "system(\"touch ran-rc\");\n").unwrap();
        let repo = git2::Repository::init(&d).unwrap();
        let mut idx = repo.index().unwrap();
        idx.add_all(["*"], git2::IndexAddOption::DEFAULT, None).unwrap();
        idx.write().unwrap();
        let tree = repo.find_tree(idx.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::new("Me", "me@x", &git2::Time::new(1_700_000_000, 0)).unwrap();
        repo.commit(Some("HEAD"), &sig, &sig, "c", &tree, &[]).unwrap();
        let build = |main: &str| tauri::async_runtime::block_on(compile(d.clone(), main.into(), "pdflatex".into(), false)).unwrap();
        let (a, b) = (build("a.tex"), build("b.tex"));
        assert!(!a.cached && !b.cached, "b must not show a's PDF");
        assert_eq!(fs::read_dir(d.join("builds")).unwrap().count(), 2);
        assert!(build("a.tex").cached && build("b.tex").cached);
        assert!(build("a.tex").pdf.unwrap().to_string_lossy().contains("· a ·"));
        // errors name the file the way the editor does, not by TeX's absolute path
        let bad = build("bad.tex");
        assert_eq!(bad.errors.first().map(|e| e.file.as_str()), Some("bad.tex"));
        assert!(!d.join("ran-rc").exists(), "latexmkrc ran");
        let _ = fs::remove_dir_all(&d);
    }

    /// A scratch folder that is removed when the test ends, also when an assertion fails.
    struct Tmp(PathBuf);
    impl Tmp {
        fn new(name: &str) -> Tmp {
            Tmp(scratch(name))
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    /// Whether `program` runs (TeX is not installed on every machine the tests run on).
    fn have(program: &str) -> bool {
        cmd(program).arg("--version").stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status().is_ok_and(|s| s.success())
    }

    fn have_latexmk() -> bool {
        have("latexmk")
    }

    /// Commits everything in `d` (a repository is made on the first call); returns the commit id.
    fn commit_all(d: &Path, time: i64) -> String {
        let repo = git2::Repository::open(d).or_else(|_| git2::Repository::init(d)).unwrap();
        let mut idx = repo.index().unwrap();
        idx.add_all(["*"], git2::IndexAddOption::DEFAULT, None).unwrap();
        idx.write().unwrap();
        let tree = repo.find_tree(idx.write_tree().unwrap()).unwrap();
        let sig = git2::Signature::new("Me", "me@x", &git2::Time::new(time, 0)).unwrap();
        let parents: Vec<_> = repo.head().ok().and_then(|h| h.peel_to_commit().ok()).into_iter().collect();
        repo.commit(Some("HEAD"), &sig, &sig, "c", &tree, &parents.iter().collect::<Vec<_>>()).unwrap().to_string()
    }

    /// A version built in Compare keeps its SyncTeX link to the main file and its errors, which the
    /// editor shows again on the clean tree.
    #[test]
    fn built_version_keeps_synctex_and_errors() {
        if !have_latexmk() {
            return;
        }
        let d = Tmp::new("version");
        let d = &d.0;
        fs::create_dir_all(d.join("sub")).unwrap();
        let doc = "\\documentclass{article}\n\\begin{document}\nHello there\n\\undefinedmacro\n\\end{document}\n";
        fs::write(d.join("main.tex"), doc).unwrap();
        fs::write(d.join("sub/doc.tex"), doc).unwrap();
        let sha = commit_all(d, 1_700_000_000);
        let build = |main: &str| tauri::async_runtime::block_on(build_version(d.clone(), sha.clone(), main.into(), "pdflatex".into())).unwrap();
        for main in ["main.tex", "sub/doc.tex"] {
            let b = build(main);
            assert!(!b.cached);
            assert_eq!(b.errors.first().map(|e| (e.file.as_str(), e.line)), Some((main, 4)), "{main}");
            let pdf = b.pdf.expect("a failed version keeps its PDF");
            let boxes = tauri::async_runtime::block_on(synctex_boxes(d.clone(), pdf, main.into(), vec![3])).unwrap();
            assert!(!boxes.is_empty(), "no SyncTeX boxes for {main}");
            let clean = tauri::async_runtime::block_on(compile(d.clone(), main.into(), "pdflatex".into(), false)).unwrap();
            assert!(clean.cached, "{main}");
            assert_eq!(clean.errors.first().map(|e| (e.file.as_str(), e.line)), Some((main, 4)), "{main} on the clean tree");
            assert_eq!(build(main).errors.len(), 1, "{main} built again");
        }
    }

    /// The first pages alone are the full build's, and the full build's files stay as they were.
    #[test]
    fn first_pages_alone() {
        if !have_latexmk() {
            return;
        }
        for engine in ["pdflatex", "xelatex", "lualatex"] {
            let d = Tmp::new(&format!("pages-{engine}"));
            let d = &d.0;
            let doc = |word: &str| format!("\\documentclass{{article}}\n\\begin{{document}}\n{word} \\ref{{z}}\n{}\\label{{z}}\n\\end{{document}}\n", "\\newpage x\n\n".repeat(30));
            fs::write(d.join("a main.tex"), doc("one")).unwrap();
            let pages = |n| tauri::async_runtime::block_on(compile_pages(d.clone(), "a main.tex".into(), engine.into(), n)).unwrap();
            assert_eq!(pages(3), None, "{engine}: nothing to start from");
            tauri::async_runtime::block_on(compile(d.clone(), "a main.tex".into(), engine.into(), false)).unwrap();
            let aux = fs::read_to_string(d.join(".cache/build/a main.aux")).unwrap();
            fs::write(d.join("a main.tex"), doc("two")).unwrap();
            let pdf = pages(3).expect(engine);
            let log = fs::read_to_string(pdf.with_extension("log")).unwrap();
            assert!(log.contains("(3 pages") && !log.contains("undefined"), "{engine}: {log}");
            assert_eq!(fs::read_to_string(d.join(".cache/build/a main.aux")).unwrap(), aux);
            // the quick pass finds its way to the source as the full build does
            let quick = tauri::async_runtime::block_on(compile(d.clone(), "a main.tex".into(), engine.into(), true)).unwrap();
            assert!(quick.quick && quick.errors.is_empty(), "{engine}: {}", quick.log);
            for p in [pdf, quick.pdf.unwrap()] {
                assert!(!tauri::async_runtime::block_on(synctex_boxes(d.clone(), p, "a main.tex".into(), vec![3])).unwrap().is_empty(), "{engine}");
            }
        }
    }

    /// `\include{chap/new}` needs `chap/` in the build folder, for latexmk and for the quick pass.
    #[test]
    fn include_in_a_folder_builds() {
        if !have_latexmk() {
            return;
        }
        let d = Tmp::new("include");
        let d = &d.0;
        fs::create_dir_all(d.join("chap")).unwrap();
        fs::write(d.join("chap/new.tex"), "In the chapter.\n").unwrap();
        let main = |body: &str| format!("\\documentclass{{article}}\n\\begin{{document}}\n{body}\n\\include{{chap/new}}\n\\end{{document}}\n");
        fs::write(d.join("main.tex"), main("one")).unwrap();
        let build = |fast| tauri::async_runtime::block_on(compile(d.clone(), "main.tex".into(), "pdflatex".into(), fast)).unwrap();
        let full = build(false);
        assert!(full.errors.is_empty() && full.pdf.is_some_and(|p| p.exists()), "full build: {}", full.log);
        assert!(d.join(".cache/build/chap/new.aux").exists());
        fs::remove_dir_all(d.join(".cache/build/chap")).unwrap(); // a build folder without it
        fs::write(d.join("main.tex"), main("two")).unwrap();
        let quick = build(true);
        assert!(quick.quick, "no quick pass ran");
        assert!(quick.errors.is_empty() && quick.pdf.is_some_and(|p| p.exists()), "quick pass: {}", quick.log);
    }

    /// A TeX run that never ends is killed with everything it started.
    #[cfg(unix)]
    #[test]
    fn endless_run_is_killed_with_its_children() {
        let mut c = Command::new("sh");
        c.args(["-c", "sleep 60 & echo $!; wait"]);
        let t = std::time::Instant::now();
        let (out, killed) = run_limited(c, std::time::Duration::from_millis(500)).unwrap();
        assert!(killed && t.elapsed().as_secs() < 20);
        let child = String::from_utf8_lossy(&out.stdout).trim().to_string();
        // killed, the sleep may linger a moment as a zombie until whoever adopted it reaps it: that counts as gone
        let alive = || {
            let ps = Command::new("ps").args(["-o", "stat=", "-p", &child]).output().unwrap();
            let stat = String::from_utf8_lossy(&ps.stdout).trim().to_string();
            !stat.is_empty() && !stat.starts_with('Z')
        };
        assert!(!(0..50).all(|_| alive() && { std::thread::sleep(std::time::Duration::from_millis(100)); true }), "the sleep outlived the run");
        assert!(!run_limited(Command::new("true"), std::time::Duration::from_secs(30)).unwrap().1);
    }

    /// TeX runs in a sandbox: no network, writes only in the project (and not into any `.git`) and the
    /// app's own TeX folder, reads nothing of the home folder but TeX's own and the project, nothing of
    /// the app's settings. Shell commands first, then a LuaLaTeX document that tries the same from Lua.
    #[cfg(target_os = "macos")]
    #[test]
    fn tex_cannot_leave_the_project() {
        if !Path::new("/usr/bin/sandbox-exec").exists() {
            return;
        }
        let d = Tmp::new("sandbox");
        // in the home folder: not readable, and not in the temp folder, which is not writable either
        let outside = Tmp(PathBuf::from(std::env::var_os("HOME").unwrap()).join(format!(".overtree-test-outside-{}", std::process::id())));
        let texlive = Tmp(PathBuf::from(std::env::var_os("HOME").unwrap()).join(format!("Library/texlive/overtree-test-{}", std::process::id())));
        let tmp = Tmp(std::env::temp_dir().join(format!("overtree-sandbox-tmp-{}", std::process::id())));
        fs::create_dir_all(&outside.0).unwrap();
        fs::write(outside.0.join("secret.txt"), "secret").unwrap();
        let (d, outside) = (&d.0, &outside.0);
        fs::create_dir_all(d.join(".git/hooks")).unwrap();
        fs::create_dir_all(d.join("figs/.git")).unwrap();
        fs::create_dir_all(d.join("figs/.GIT")).unwrap();
        let settings = config_path().unwrap();
        let ok = |program: &str, args: &[&str]| tex_cmd(program, d, &d.join(".cache/build")).args(args).status().unwrap().success();
        let sh = |script: &str, arg: &Path| ok("sh", &["-c", script, "sh", &arg.to_string_lossy()]);
        assert!(sh("touch \"$1\"", &d.join("inside.txt")));
        assert!(sh("touch \"$1\"", &d.join(".gitignore")), "a .gitignore is the project's");
        assert!(sh("touch \"$1\"", &tex_home().join("tmp/x")), "TeX has no folder of its own");
        let _ = fs::remove_file(tex_home().join("tmp/x"));
        // finding 4: not the temp folders, not TeX's per-user folders, which later runs outside the sandbox read first
        assert!(!sh("touch \"$1\"", &tmp.0), "wrote into the temp folder");
        assert!(!sh("touch \"$1\"", Path::new("/private/tmp/overtree-sandbox-tmp")), "wrote into /private/tmp");
        if let Some(parent) = texlive.0.parent().filter(|p| p.exists()) {
            assert!(!sh("mkdir \"$1\"", &texlive.0), "wrote into {}", parent.display());
        }
        assert!(!sh("touch \"$1\"", &outside.join("x.txt")), "wrote outside the project");
        // finding 1: no .git anywhere, in any case
        for g in [".git/hooks/pre-commit", "figs/.git/config", "figs/.GIT/config"] {
            assert!(!sh("touch \"$1\"", &d.join(g)), "wrote into {g}");
        }
        // finding 2: the home folder is closed, the project is open
        assert!(!sh("cat \"$1\" >/dev/null", &outside.join("secret.txt")), "read a file of the home folder");
        assert!(!sh("ls \"$1\" >/dev/null", outside), "listed a folder of the home folder");
        assert!(sh("cat \"$1\" >/dev/null", &d.join("inside.txt")));
        assert!(Command::new("cat").arg(outside.join("secret.txt")).output().unwrap().status.success()); // the check itself works
        if settings.exists() {
            assert!(!sh("cat \"$1\" >/dev/null", &settings), "read the app's settings");
            assert!(Command::new("cat").arg(&settings).output().unwrap().status.success());
        }
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        port.set_nonblocking(true).unwrap();
        let url = format!("http://127.0.0.1:{}/", port.local_addr().unwrap().port());
        assert!(!ok("curl", &["-s", "-m", "5", &url]), "reached the network");
        assert!(port.accept().is_err(), "a connection was made");

        if !have_latexmk() || !have("lualatex") {
            return;
        }
        let lua = |p: &Path, mode: &str| format!("io.open('{}','{mode}')", p.display());
        let tries = [
            lua(&d.join("inside.txt"), "w"),
            lua(&outside.join("x.txt"), "w"),
            lua(&d.join(".git/hooks/pre-commit"), "w"),
            lua(&settings, "r"),
            lua(&d.join("figs/.git/HEAD"), "w"),
            format!("lfs.mkdir('{}')", tmp.0.display()),
            format!("lfs.mkdir('{}')", texlive.0.display()),
            lua(&outside.join("secret.txt"), "r"),
            format!("lfs.dir('{}')", outside.display()),
            lua(&d.join("new/.git/HEAD"), "w"),
        ];
        let fns: Vec<_> = tries.iter().map(|t| format!("function() return {t} end")).collect();
        let doc = format!(
            "\\documentclass{{article}}\\begin{{document}}\\directlua{{local r={{}} for i,f in ipairs({{ {} }}) do local ok,v=pcall(f) r[i]=tostring(ok and not not v) end local o=io.open('{}','w') o:write(table.concat(r,' ')) o:close()}}x\\end{{document}}\n",
            fns.join(", "),
            d.join("result.txt").display()
        );
        fs::write(d.join("main.tex"), doc).unwrap();
        fs::create_dir_all(d.join("new/.git")).unwrap();
        let b = tauri::async_runtime::block_on(compile(d.clone(), "main.tex".into(), "lualatex".into(), false)).unwrap();
        assert!(b.pdf.is_some(), "the document did not build: {:?} {}", b.errors, b.log);
        assert_eq!(fs::read_to_string(d.join("result.txt")).unwrap(), "true false false false false false false false false false");
        assert!(!outside.join("x.txt").exists() && !d.join(".git/hooks/pre-commit").exists() && !tmp.0.exists() && !texlive.0.exists());
        assert!(!d.join("figs/.git/HEAD").exists() && !d.join("new/.git/HEAD").exists());
    }

    /// Every engine still builds inside the sandbox: fonts by name, BibTeX, a PNG, an EPS (converted
    /// beside it), `\include` into a folder, a main file in a folder, and LaTeX to DVI.
    #[cfg(target_os = "macos")]
    #[test]
    fn every_engine_builds_in_the_sandbox() {
        if !have_latexmk() || !Path::new("/usr/bin/sandbox-exec").exists() {
            return;
        }
        let png = [0x89, 0x50, 0x4e, 0x47, 0xd, 0xa, 0x1a, 0xa, 0, 0, 0, 0xd, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 1, 0, 0, 0, 1, 8, 6, 0, 0, 0, 0x1f, 0x15, 0xc4, 0x89, 0, 0, 0, 0xd, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0xfc, 0xcf, 0xc0, 0x50, 0xf, 0, 4, 0x85, 0x1, 0x80, 0x84, 0xa9, 0x8c, 0x21, 0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82];
        let eps = "%!PS-Adobe-3.0 EPSF-3.0\n%%BoundingBox: 0 0 20 20\n0 0 20 20 rectfill\nshowpage\n";
        let body = "Hello \\textsf{sans} \\cite{k}. \\includegraphics[width=1cm]{pic.png}\\includegraphics[width=1cm]{fig.eps}\n\\include{chap/new}\n\\bibliographystyle{plain}\\bibliography{refs}\n\\end{document}\n";
        let body = |engine: &str| if engine == "latex" { body.replace("\\includegraphics[width=1cm]{pic.png}", "") } else { body.to_string() }; // DVI takes no PNG
        for (engine, pre) in [("pdflatex", ""), ("xelatex", "\\usepackage{fontspec}\\setmainfont{lmroman10-regular.otf}\\setsansfont{Helvetica}"), ("lualatex", "\\usepackage{fontspec}\\setmainfont{Latin Modern Roman}\\setsansfont{Helvetica}"), ("latex", "")] {
            let d = Tmp::new(&format!("engine-{engine}"));
            let d = &d.0;
            fs::create_dir_all(d.join("chap")).unwrap();
            fs::create_dir_all(d.join("sub/inner")).unwrap();
            fs::write(d.join("chap/new.tex"), "In the chapter.\n").unwrap();
            fs::write(d.join("sub/inner/part.tex"), "In the part.\n").unwrap();
            fs::write(d.join("refs.bib"), "@book{k,author={A. B},title={T},publisher={P},year={2020}}\n").unwrap();
            fs::write(d.join("pic.png"), png).unwrap();
            fs::write(d.join("fig.eps"), eps).unwrap();
            let doc = |g: &str| format!("\\documentclass{{article}}\\usepackage{{graphicx}}{pre}\\begin{{document}}\n{}", body(engine).replace("pic.png", g).replace("fig.eps", &g.replace("pic.png", "fig.eps")));
            fs::write(d.join("main.tex"), doc("pic.png").replace("fig.eps", "fig")).unwrap(); // no ending: the EPS is found and converted by name
            fs::write(d.join("sub/doc.tex"), doc("../pic.png").replace("{../fig.eps}", "{../fig}").replace("{chap/new}", "{inner/part}")).unwrap();
            fs::copy(d.join("refs.bib"), d.join("sub/refs.bib")).unwrap();
            for main in ["main.tex", "sub/doc.tex"] {
                let b = tauri::async_runtime::block_on(compile(d.clone(), main.into(), engine.into(), false)).unwrap();
                assert!(b.errors.is_empty() && b.pdf.as_ref().is_some_and(|p| p.exists()), "{engine} {main}: {:?} {}", b.errors, b.log);
                let log = fs::read_to_string(d.join(".cache/build").join(Path::new(main).with_extension("log").file_name().unwrap())).unwrap_or_default();
                assert!(engine != "pdflatex" || d.join("fig-eps-converted-to.pdf").exists(), "the EPS was not converted");
                assert!(!log.contains("Citation `k' on page") && !log.contains("There were undefined"), "{engine} {main} has an undefined citation");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_read_only_files() {
        use std::os::unix::fs::PermissionsExt;
        let d = std::env::temp_dir().join(format!("overtree-ro-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        let f = d.join("a.tex");
        fs::write(&f, "old").unwrap();
        fs::set_permissions(&f, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(save_atomic(&f, "new").unwrap_err().contains("read-only"));
        assert_eq!(fs::read_to_string(&f).unwrap(), "old");
        fs::set_permissions(&f, fs::Permissions::from_mode(0o644)).unwrap();
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn names_errors_from_the_project_root() {
        let err = |f: &str| TexError { file: f.into(), line: 1, message: String::new() };
        let mut e = vec![err("main.tex"), err("../../x.tex"), err("ch/a.tex"), err("../shared/b.tex"), err("/usr/share/x.sty")];
        under_main(&mut e, "sub/main.tex");
        assert_eq!(e.iter().map(|e| e.file.as_str()).collect::<Vec<_>>(), ["sub/main.tex", "../../x.tex", "sub/ch/a.tex", "shared/b.tex", "/usr/share/x.sty"]);
        let mut top = vec![err("main.tex")];
        under_main(&mut top, "main.tex");
        assert_eq!(top[0].file, "main.tex");
    }

    #[test]
    fn keeps_private_and_built_files_unpublished() {
        for f in [
            ".env", ".env.local", "id_rsa", "keys/id_ed25519.pub", "server.pem", "a.key", "main.aux", "sub/main.log", "main.synctex.gz", ".netrc",
            "café.aux", "Глава.log", "my \"notes\".key", "main.bcf", "main.run.xml", "slides.nav", "slides.snm", "main.idx",
        ] {
            assert!(not_to_publish(f), "{f}");
        }
        for f in ["main.tex", "refs.bib", "img/fig.pdf", "keyboard.tex", "environment.tex", "log.png", "chapters/out.tex", "intro.pdf", "main.pdf", "fig/plot.pdf"] {
            assert!(!not_to_publish(f), "{f}");
        }
    }

    #[test]
    fn parses_urls() {
        assert_eq!(parse_url("https://github.com/a/paper.git").unwrap().0, "github.com");
        assert_eq!(parse_url("https://github.com/a/paper.git").unwrap().1, "paper");
        assert_eq!(parse_url("https://git@git.overleaf.com/64ab").unwrap().2, "https://git.overleaf.com/64ab");
        assert_eq!(parse_url("https://git.overleaf.com/64ab12/").unwrap().1, "64ab12");
        assert!(parse_url("git@github.com:a/b.git").is_err());
        assert!(parse_url("http://github.com/a/b").is_err());
        assert!(parse_url("https://github.com/").is_err());
        assert_eq!(parse_url("https://www.overleaf.com/project/69cec66cc9f24db1432dd2db").unwrap(), ("git.overleaf.com".into(), "69cec66cc9f24db1432dd2db".into(), "https://git.overleaf.com/69cec66cc9f24db1432dd2db".into()));
        assert_eq!(parse_url("https://www.overleaf.com/project/69cec66cc9f24db1432dd2db/?x=1#y").unwrap().2, "https://git.overleaf.com/69cec66cc9f24db1432dd2db");
        assert!(parse_url("https://www.overleaf.com/learn/latex").is_err());
    }

    #[test]
    fn parses_log_and_paths() {
        // TeX prints the main file by the absolute path it was given, files it reads by `./`
        let log = "(/p/main.tex\n/p/main.tex:4: Undefined control sequence.\n./ch/a b.tex:12: Missing $ inserted.\nl.4 \\foo\n";
        assert_eq!(
            parse_log(log),
            vec![
                TexError { file: "/p/main.tex".into(), line: 4, message: "Undefined control sequence.".into() },
                TexError { file: "ch/a b.tex".into(), line: 12, message: "Missing $ inserted.".into() },
            ]
        );
        // errors in other files count too (.bbl from a bad .bib entry, a project's own .sty); prose with colons does not
        let log = "main.bbl:5: Misplaced alignment tab character &\n./my.sty:3: Undefined control sequence.\nLaTeX Warning: Citation `x' on page 1 undefined.\nOutput written on main.pdf: 12 pages.\n";
        assert_eq!(
            parse_log(log),
            vec![
                TexError { file: "main.bbl".into(), line: 5, message: "Misplaced alignment tab character &".into() },
                TexError { file: "my.sty".into(), line: 3, message: "Undefined control sequence.".into() },
            ]
        );
        assert!(inside(Path::new("/p"), "ch/a.tex").is_ok());
        assert!(inside(Path::new("/p"), "../x.tex").is_err());
        assert!(inside(Path::new("/p"), "/etc/passwd").is_err());
    }

    #[test]
    fn only_an_http_401_means_signed_out() {
        assert!(is_http_401("curl: (22) The requested URL returned error: 401"));
        assert!(!is_http_401("curl: (28) Operation timed out after 30401 milliseconds with 0 bytes received"));
        assert!(!is_http_401("curl: (22) The requested URL returned error: 403"));
    }

    #[test]
    fn a_kept_pdf_name_has_no_character_windows_refuses() {
        let d = Tmp::new("pdf-name");
        let name = commit_pdf(&d.0, "0123456789abcdef", "a\"b|c?d*e<f>g.tex", "pdflatex").file_name().unwrap().to_string_lossy().into_owned();
        assert_eq!(name, "0123456 · a-b-c-d-e-f-g · pdflatex.pdf");
    }

    #[test]
    fn prune_keeps_the_newest_pdfs_and_their_files() {
        let d = scratch("prune");
        let (b, c) = (d.join("builds"), d.join(".cache/synctex"));
        fs::create_dir_all(&b).unwrap();
        fs::create_dir_all(&c).unwrap();
        let t0 = std::time::SystemTime::now() - std::time::Duration::from_secs(1000);
        for i in 0..5u64 {
            let pdf = b.join(format!("{i} · a · pdflatex.pdf"));
            let f = fs::File::create(&pdf).unwrap();
            f.set_modified(t0 + std::time::Duration::from_secs(i)).unwrap(); // 0 is the oldest
            fs::write(synctex_for(&pdf), "").unwrap();
            fs::write(c.join(format!("{i} · a · pdflatex.errors.json")), "[]").unwrap();
        }
        fs::write(b.join("notes.txt"), "not a PDF").unwrap();
        fs::write(b.join("mine.pdf"), "the project's own, older than all").unwrap();
        fs::File::options().write(true).open(b.join("mine.pdf")).unwrap().set_modified(t0 - std::time::Duration::from_secs(99)).unwrap();
        let spare = b.join("0 · a · pdflatex.pdf"); // the oldest, but the one being read
        prune_builds(&d, &spare, 2);
        let mut left: Vec<_> = fs::read_dir(&b).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        left.sort();
        assert_eq!(left, ["0 · a · pdflatex.pdf", "3 · a · pdflatex.pdf", "4 · a · pdflatex.pdf", "mine.pdf", "notes.txt"]);
        let mut kept: Vec<_> = fs::read_dir(&c).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        kept.sort();
        assert_eq!(kept.len(), 6, "{kept:?}"); // 0, 3, 4 each with synctex and errors
        assert!(!kept.iter().any(|n| n.starts_with('1') || n.starts_with('2')));
        let _ = fs::remove_dir_all(&d);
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
        assert_eq!(st, GitState { branch: "master".into(), head: "abc".into(), upstream: true, ahead: 2, behind: 1, changed: 2, merging: false });
        let out = "SyncTeX result begin\nOutput:/p/.cache/build/main.pdf\nInput:/p/./sections/a.tex\nLine:42\nColumn:-1\nSyncTeX result end\n";
        assert_eq!(parse_synctex_edit(out, Path::new("/p")), Some(("sections/a.tex".into(), 42)));
        let wt = "Input:/p/.cache/wt/abc/./main.tex\nLine:3\n";
        assert_eq!(parse_synctex_edit(wt, Path::new("/p")), Some(("main.tex".into(), 3)));
    }

    fn g(dir: &Path, args: &[&str]) -> String {
        run_git(git(dir).args(args)).unwrap_or_else(|e| panic!("git {args:?} in {}: {e}", dir.display()))
    }

    /// A bare "server" that holds one commit of main.tex, and two clones of it: mine and a co-author's.
    fn server_and_clones(name: &str) -> (Tmp, PathBuf, PathBuf) {
        let d = Tmp::new(name);
        let (me, them) = (d.0.join("me"), d.0.join("them"));
        g(&d.0, &["init", "-q", "--bare", "-b", "main", "server"]);
        for (who, at) in [("me", &me), ("them", &them)] {
            g(&d.0, &["clone", "-q", "-c", "core.autocrlf=false", "server", who]); // a global autocrlf=true would hand files back as CRLF
            for (key, value) in [("user.name", who), ("user.email", "x@example.org"), ("commit.gpgsign", "false")] {
                g(at, &["config", key, value]);
            }
            if who == "me" {
                g(at, &["symbolic-ref", "HEAD", "refs/heads/main"]); // whatever a clone of an empty server calls it
                fs::write(at.join("main.tex"), "one\ntwo\nthree\n").unwrap();
                g(at, &["add", "-A"]);
                g(at, &["commit", "-q", "-m", "first"]);
                g(at, &["push", "-q", "-u", "origin", "main"]);
            }
        }
        (d, me, them)
    }

    #[test]
    fn sync_commits_merges_and_pushes() {
        let (d, me, them) = server_and_clones("sync");
        let server = || g(&d.0.join("server"), &["rev-parse", "main"]);
        assert_eq!(sync(&me, "").unwrap(), "Up to date with the server");
        // a co-author pushed one file; I changed another and committed nothing
        fs::write(them.join("refs.bib"), "@book{a}\n").unwrap();
        assert_eq!(sync(&them, "Add refs").unwrap(), "Committed “Add refs” · pushed");
        fs::write(me.join("main.tex"), "one\ntwo\nthree, by me\n").unwrap();
        let message = "Results\n\nmain.tex: Results (+2 −0 words)";
        assert_eq!(sync(&me, message).unwrap(), "Committed “Results” · got 1 commit from the server · pushed");
        assert!(me.join("refs.bib").exists());
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), server());
        assert_eq!(g(&me, &["log", "-1", "--format=%B", "HEAD^1"]), message); // my commit is the merge's first parent
        let st = git_state(me.clone()).unwrap();
        assert_eq!((st.ahead, st.behind, st.changed, st.merging), (0, 0, 0, false));
        // nothing of mine to push: their commits simply arrive, and an empty message still commits
        assert_eq!(sync(&them, "").unwrap(), "Got 2 commits from the server");
        fs::write(them.join("main.tex"), "one\ntwo\n").unwrap();
        assert_eq!(sync(&them, " ").unwrap(), "Committed “Update” · pushed");
    }

    /// Three commits in `me`: v1 (main.tex "one", old.tex), v2 (main.tex "two", old.tex removed, new.tex added),
    /// then an uncommitted edit, an untracked file and an ignored one. Returns v1's id.
    fn restore_setup(me: &Path) -> String {
        fs::write(me.join("old.tex"), "old\n").unwrap();
        fs::write(me.join("main.tex"), "one\n").unwrap();
        g(me, &["add", "-A"]);
        g(me, &["commit", "-q", "-m", "v1"]);
        let v1 = g(me, &["rev-parse", "HEAD"]);
        fs::remove_file(me.join("old.tex")).unwrap();
        fs::write(me.join("main.tex"), "two\n").unwrap();
        fs::write(me.join("new.tex"), "new\n").unwrap();
        g(me, &["add", "-A"]);
        g(me, &["commit", "-q", "-m", "v2"]);
        fs::write(me.join("main.tex"), "three, not committed\n").unwrap();
        fs::write(me.join("loose.tex"), "untracked\n").unwrap();
        fs::create_dir_all(me.join(".cache")).unwrap();
        fs::write(me.join(".cache/x"), "cache\n").unwrap();
        prepare_cache(me).unwrap();
        v1
    }

    #[test]
    fn restore_brings_back_a_version_and_keeps_what_was_there() {
        let (_d, me, _) = server_and_clones("restore");
        let v1 = restore_setup(&me);
        restore(&me, &v1, None, "Before restoring v1").unwrap();
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "one\n");
        assert_eq!(fs::read_to_string(me.join("old.tex")).unwrap(), "old\n"); // gone since, back again
        assert!(!me.join("new.tex").exists()); // newer than the version: removed
        assert!(me.join("loose.tex").exists() && me.join(".cache/x").exists()); // untracked and ours: left alone
        // the safety commit holds the text as it was, and is the only new commit: nothing pushed, nothing rewritten
        assert_eq!(g(&me, &["log", "-1", "--format=%s"]), "Before restoring v1");
        assert_eq!(g(&me, &["show", "HEAD:main.tex"]), "three, not committed");
        assert_eq!(g(&me, &["rev-list", "--count", "origin/main..HEAD"]), "3"); // v1, v2 and the safety commit
        assert_eq!(g(&me, &["rev-parse", "--abbrev-ref", "HEAD"]), "main");
        // an ordinary change now: the next sync commits it, and one more restore undoes this one
        let st = git_state(me.clone()).unwrap();
        assert!(st.changed > 0 && !st.merging);
        let safety = g(&me, &["rev-parse", "HEAD"]);
        restore(&me, &safety, None, "Before restoring the safety commit").unwrap();
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "three, not committed\n");
        assert!(me.join("new.tex").exists() && !me.join("old.tex").exists());
        assert!(sync(&me, "Restore").is_ok());
    }

    #[test]
    fn restore_keeps_ignored_files_and_todays_gitignore() {
        let (_d, me, _) = server_and_clones("restore-ignored");
        fs::write(me.join("private.tex"), "old private, published in v1\n").unwrap();
        g(&me, &["add", "-A"]);
        g(&me, &["commit", "-qm", "v1"]);
        let v1 = g(&me, &["rev-parse", "HEAD"]);
        g(&me, &["rm", "-q", "--cached", "private.tex"]);
        fs::write(me.join(".gitignore"), "private.tex\nnotes/\n").unwrap();
        g(&me, &["add", "-A"]);
        g(&me, &["commit", "-qm", "v2"]);
        fs::write(me.join("private.tex"), "my local copy\n").unwrap();
        fs::create_dir_all(me.join("notes")).unwrap();
        fs::write(me.join("notes/n.tex"), "mine\n").unwrap();
        restore(&me, &v1, None, "Before restoring v1").unwrap();
        assert_eq!(fs::read_to_string(me.join("private.tex")).unwrap(), "my local copy\n");
        assert!(me.join(".gitignore").exists());
        assert!(!g(&me, &["status", "--porcelain"]).contains("notes/")); // still ignored: the next sync does not publish it
    }

    #[test]
    fn restore_of_one_file_touches_only_that_file() {
        let (_d, me, _) = server_and_clones("restore-one");
        let v1 = restore_setup(&me);
        restore(&me, &v1, Some("main.tex"), "Before restoring main.tex").unwrap();
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "one\n");
        assert!(!me.join("old.tex").exists() && me.join("new.tex").exists() && me.join("loose.tex").exists());
        assert_eq!(g(&me, &["show", "HEAD:main.tex"]), "three, not committed");
        // a file the version did not have is removed; a path out of the project is refused
        restore(&me, &v1, Some("new.tex"), "Before restoring new.tex").unwrap();
        assert!(!me.join("new.tex").exists());
        assert!(restore(&me, &v1, Some("../x"), "x").is_err());
    }

    #[test]
    fn restore_is_refused_for_a_bad_version_a_merge_or_a_private_file() {
        let (_d, me, them) = server_and_clones("restore-refused");
        let v1 = restore_setup(&me);
        for bad in ["nonsense", "--help", "", "refs/heads/nope"] {
            assert!(restore(&me, bad, None, "x").is_err(), "{bad:?}");
        }
        // a blob is no commit
        assert!(restore(&me, "HEAD:main.tex", None, "x").is_err());
        // a private-looking new file: the safety commit is refused, and so nothing is restored
        fs::write(me.join(".env"), "SECRET=1\n").unwrap();
        let e = restore(&me, &v1, None, "x").unwrap_err();
        assert!(e.starts_with("Nothing was restored") && e.contains(".env"), "{e}");
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "three, not committed\n");
        fs::remove_file(me.join(".env")).unwrap();
        // an unfinished merge
        fs::write(them.join("main.tex"), "one\ntheirs\n").unwrap();
        sync(&them, "theirs").unwrap();
        fs::write(me.join("main.tex"), "one\nmine\n").unwrap();
        assert_eq!(sync(&me, "mine").unwrap_err(), "CONFLICT:main.tex");
        let text = fs::read_to_string(me.join("main.tex")).unwrap();
        assert_eq!(restore(&me, &v1, None, "x").unwrap_err(), "Finish or undo the unfinished merge first");
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), text);
    }

    #[test]
    fn sync_stops_at_a_conflict_and_never_pushes_its_marks() {
        let (d, me, them) = server_and_clones("conflict");
        let server = || g(&d.0.join("server"), &["rev-parse", "main"]);
        fs::write(them.join("main.tex"), "one\ntwo, theirs\nthree\n").unwrap();
        sync(&them, "theirs").unwrap();
        let theirs = server();
        fs::write(me.join("main.tex"), "one\ntwo, mine\nthree\n").unwrap();
        assert_eq!(sync(&me, "mine").unwrap_err(), "CONFLICT:main.tex");
        assert!(git_state(me.clone()).unwrap().merging);
        let text = fs::read_to_string(me.join("main.tex")).unwrap();
        assert!(text.contains("<<<<<<< HEAD\ntwo, mine\n") && text.contains("two, theirs\n>>>>>>> origin/main\n"), "{text}");
        // deleting the first and the last line of the conflict, as the status line says, leaves the `=======` line
        fs::write(me.join("main.tex"), "one\ntwo, mine\n=======\ntwo, theirs\nthree\n").unwrap();
        assert_eq!(sync(&me, "").unwrap_err(), "CONFLICT:main.tex");
        fs::write(me.join("main.tex"), text).unwrap();
        // typing on, and syncing again, publishes nothing while the marks are there
        assert_eq!(sync(&me, "").unwrap_err(), "CONFLICT:main.tex");
        assert_eq!(server(), theirs);
        fs::write(me.join("main.tex"), "one\ntwo, ours\nthree\n").unwrap();
        assert_eq!(sync(&me, "").unwrap(), "Finished the merge · pushed");
        assert!(!git_state(me.clone()).unwrap().merging);
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), server());
        assert_eq!(g(&me, &["log", "-1", "--format=%B"]), "Merge remote-tracking branch 'origin/main'");
        assert_eq!(g(&me, &["log", "-1", "--format=%s", "HEAD^1"]), "mine");
    }

    /// git's warnings (autocrlf: "LF will be replaced by CRLF") go to stderr: they must not become a file name.
    #[test]
    fn unmerged_names_only_the_conflicted_file_when_git_warns() {
        let (_d, me, them) = server_and_clones("warn");
        fs::write(them.join("main.tex"), "one\ntwo, theirs\nthree\n").unwrap();
        sync(&them, "theirs").unwrap();
        g(&me, &["config", "core.autocrlf", "true"]);
        fs::write(me.join("main.tex"), "one\ntwo, mine\nthree\n").unwrap();
        assert_eq!(sync(&me, "mine").unwrap_err(), "CONFLICT:main.tex");
        fs::write(me.join("main.tex"), "one\ntwo, ours\nthree\n").unwrap(); // LF in the working copy: git warns when it looks
        assert_eq!(unmerged(&me).unwrap(), vec!["main.tex".to_string()]);
    }

    /// The merge writes diff3 blocks: the original sits between `|||||||` and `=======`, which is what lets the app merge
    /// the words of a paragraph both of us edited (src/conflicts.ts). Once the app has written the merged paragraph, the
    /// next Sync finishes the merge and publishes both edits. A `|||||||` line left behind still holds Sync back.
    #[test]
    fn sync_conflict_blocks_carry_the_original_and_a_word_merge_publishes() {
        let (d, me, them) = server_and_clones("diff3");
        let server = || g(&d.0.join("server"), &["rev-parse", "main"]);
        let para = "Natural history studies patterns of animal behaviour in the wild, with direct observation.";
        let edit = |from: &str, to: &str| format!("\\section{{Intro}}\n{}\n", para.replace(from, to));
        fs::write(me.join("main.tex"), edit("", "")).unwrap(); // the paragraph as it was
        sync(&me, "paragraph").unwrap();
        sync(&them, "").unwrap();
        fs::write(them.join("main.tex"), edit("observation", "observation1")).unwrap();
        sync(&them, "theirs").unwrap();
        fs::write(me.join("main.tex"), edit("history", "HU1")).unwrap();
        assert_eq!(sync(&me, "mine").unwrap_err(), "CONFLICT:main.tex"); // one line: git cannot tell the words apart
        let text = fs::read_to_string(me.join("main.tex")).unwrap();
        let want = format!("<<<<<<< HEAD\n{}\n||||||| ", para.replace("history", "HU1"));
        assert!(text.contains(&want) && text.contains(&format!("{para}\n=======\n{}\n>>>>>>> origin/main", para.replace("observation", "observation1"))), "{text}");
        // the original line left behind after the other marks are deleted: not a settled file
        fs::write(me.join("main.tex"), format!("||||||| abc123\n{para}\n")).unwrap();
        assert_eq!(sync(&me, "").unwrap_err(), "CONFLICT:main.tex");
        // what the app writes when the words merge
        let merged = para.replace("history", "HU1").replace("observation", "observation1");
        fs::write(me.join("main.tex"), format!("\\section{{Intro}}\n{merged}\n")).unwrap();
        assert_eq!(sync(&me, "").unwrap(), "Finished the merge · pushed");
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), server());
        assert_eq!(g(&d.0.join("server"), &["show", "main:main.tex"]), format!("\\section{{Intro}}\n{merged}"));
    }

    /// A folder with a `.git` of its own (a template cloned into the project, or one a TeX run made) would be committed
    /// as a pointer and its files skipped, and git would run what its settings name: nothing is added, the folder is named.
    #[test]
    fn sync_refuses_a_folder_that_is_a_repository_of_its_own() {
        let (d, me, _them) = server_and_clones("nested");
        let server = || g(&d.0.join("server"), &["rev-parse", "main"]);
        let before = server();
        fs::create_dir_all(me.join("figs")).unwrap();
        g(&me.join("figs"), &["init", "-q"]);
        fs::write(me.join("figs/a.tex"), "x\n").unwrap();
        fs::write(me.join("main.tex"), "typed\n").unwrap();
        let e = sync(&me, "x").unwrap_err();
        assert!(e.starts_with("Not synced: these folders hold a git repository of their own") && e.contains(": figs/ ("), "{e}");
        assert_eq!(server(), before);
        assert_eq!(g(&me, &["ls-files", "--stage", "figs"]), ""); // nothing was added, not even as a pointer
        fs::remove_dir_all(me.join("figs/.git")).unwrap(); // once it is a plain folder, its files go with the next Sync
        assert_eq!(sync(&me, "x").unwrap(), "Committed “x” · pushed");
        assert_eq!(g(&me, &["ls-files", "figs"]), "figs/a.tex");
    }

    /// Conflicts with nothing to edit: a file I deleted and they changed, a picture both of us replaced. The stop
    /// names them apart from the files with marks; the next Sync keeps what git left on disk.
    #[test]
    fn sync_names_conflicts_without_marks_and_keeps_what_is_on_disk() {
        let (d, me, them) = server_and_clones("plain");
        fs::write(me.join("fig.png"), b"\x89PNG\0first").unwrap();
        sync(&me, "figure").unwrap();
        sync(&them, "").unwrap();
        fs::write(them.join("main.tex"), "one\ntwo, theirs\nthree\n").unwrap();
        fs::write(them.join("fig.png"), b"\x89PNG\0theirs").unwrap();
        sync(&them, "theirs").unwrap();
        fs::remove_file(me.join("main.tex")).unwrap();
        fs::write(me.join("fig.png"), b"\x89PNG\0mine").unwrap();
        assert_eq!(sync(&me, "mine").unwrap_err(), "CONFLICT:\n\nfig.png\nmain.tex");
        assert_eq!(sync(&me, "").unwrap(), "Finished the merge · pushed");
        assert_eq!(fs::read(me.join("fig.png")).unwrap(), b"\x89PNG\0mine");
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "one\ntwo, theirs\nthree\n"); // the edit outlives the deletion
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), g(&d.0.join("server"), &["rev-parse", "main"]));
    }

    #[test]
    fn sync_keeps_the_commit_when_it_cannot_reach_or_has_no_server() {
        let (d, me, _them) = server_and_clones("offline");
        fs::rename(d.0.join("server"), d.0.join("away")).unwrap();
        fs::write(me.join("main.tex"), "typed offline\n").unwrap();
        let e = sync(&me, "Offline work").unwrap_err();
        assert!(e.starts_with("Committed “Offline work”. Not synced: ") && e.ends_with("does not appear to be a git repository"), "{e}");
        let st = git_state(me.clone()).unwrap();
        assert_eq!((st.changed, st.ahead), (0, 1));
        fs::rename(d.0.join("away"), d.0.join("server")).unwrap();
        assert_eq!(sync(&me, "").unwrap(), "Pushed");
        // a branch the server does not have, then no branch at all
        g(&me, &["checkout", "-q", "-b", "side"]);
        fs::write(me.join("main.tex"), "on a side branch\n").unwrap();
        assert_eq!(sync(&me, "Side").unwrap_err(), "Committed “Side”. Not synced: this branch has no branch on the server");
        g(&me, &["checkout", "-q", "--detach"]);
        assert_eq!(sync(&me, "").unwrap_err(), "Not synced: no branch is checked out (check one out in a terminal first)");
    }

    /// The sync runs in three steps, and the editor is free while the first and the last wait for the server: what
    /// is typed in the fetch is committed by the merge step before it merges. A file written after even that
    /// commit (the editor's autosave, say) is never merged over; a hook that runs right after the commit plays it.
    #[cfg(unix)] // the hook is a shell script with a mode
    #[test]
    fn sync_merges_nothing_over_a_file_saved_meanwhile() {
        let (d, me, them) = server_and_clones("autosave");
        let server = || g(&d.0.join("server"), &["rev-parse", "main"]);
        fs::write(them.join("main.tex"), "ONE\ntwo\nthree\n").unwrap();
        sync(&them, "theirs").unwrap();
        fs::write(me.join("main.tex"), "one\ntwo\nthree, by me\n").unwrap();
        let done = sync_step(&me, "mine", "fetch", vec![]).unwrap();
        assert_eq!(done, ["committed “mine”"]);
        fs::write(me.join("main.tex"), "one\ntwo\nthree, by me\ntyped in the fetch\n").unwrap();
        let done = sync_step(&me, "mine", "merge", done).unwrap();
        assert_eq!(done, ["committed “mine”", "got 1 commit from the server"]);
        assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "ONE\ntwo\nthree, by me\ntyped in the fetch\n");
        assert_eq!(git_state(me.clone()).unwrap().changed, 0); // the typed line is in a commit
        assert_eq!(finished(&sync_step(&me, "mine", "push", done).unwrap()), "Committed “mine” · got 1 commit from the server · pushed");
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), server());

        fs::write(them.join("main.tex"), "ONE!\ntwo\nthree, by me\ntyped in the fetch\n").unwrap();
        sync(&them, "again").unwrap();
        fs::write(me.join("main.tex"), "ONE\ntwo\nthree, by me\ntyped in the fetch\nmore\n").unwrap();
        let done = sync_step(&me, "more", "fetch", vec![]).unwrap();
        fs::write(me.join("main.tex"), "ONE\ntwo\nthree, by me\ntyped in the fetch\nmore\nand more\n").unwrap();
        let hook = me.join(".git/hooks/post-commit");
        fs::create_dir_all(hook.parent().unwrap()).unwrap();
        fs::write(&hook, "#!/bin/sh\nprintf 'typed during the merge\\n' >> main.tex\nrm -- \"$0\"\n").unwrap();
        fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        let e = sync_step(&me, "more", "merge", done).unwrap_err();
        assert_eq!(e, "Committed “more”. Not synced: a file was saved while syncing: Sync again");
        let st = git_state(me.clone()).unwrap();
        assert_eq!((st.merging, st.changed, st.ahead, st.behind), (false, 1, 2, 2)); // nothing merged, nothing lost: two commits of mine, theirs and my first merge as they pushed it
        assert!(fs::read_to_string(me.join("main.tex")).unwrap().ends_with("and more\ntyped during the merge\n"));
        assert_eq!(sync(&me, "").unwrap(), "Committed “Update” · got 2 commits from the server · pushed");
        assert!(fs::read_to_string(me.join("main.tex")).unwrap().starts_with("ONE!\n"));
        assert_eq!(g(&me, &["rev-parse", "HEAD"]), server());
    }

    #[test]
    fn says_why_the_merge_cannot_be_undone() {
        let e = "error: Entry 'other.tex' not uptodate. Cannot merge.\nfatal: Could not reset index file to revision 'HEAD'.";
        assert_eq!(undo_refused(e), "Cannot undo the merge: other.tex has changes since it. Finish the merge and Sync, or take your changes in other.tex back first");
        assert_eq!(undo_refused("fatal: There is no merge to abort (MERGE_HEAD missing)."), "There is no merge to abort (MERGE_HEAD missing).");
    }

    /// The texts are git 2.54's own, taken from a push that lost a race, a server hook that said no, and a dead address.
    #[test]
    fn says_briefly_why_git_failed() {
        let raced = "To /srv/project\n ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs to '/srv/project'\nhint: Updates were rejected because the remote contains work that you do not\n";
        assert_eq!(push_refused(raced), "the server got new commits in the meantime: Sync again");
        let declined = "remote: error: invalid files        \nremote: hint: figure.exe (invalid file extension)        \nTo /srv/project\n ! [remote rejected] main -> main (pre-receive hook declined)\nerror: failed to push some refs to '/srv/project'\n";
        assert_eq!(push_refused(declined), "the server refused the push (invalid files; figure.exe (invalid file extension))");
        assert_eq!(
            brief("fatal: unable to access 'https://127.0.0.1:1/x.git/': Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server"),
            "Failed to connect to 127.0.0.1 port 1 after 0 ms: Couldn't connect to server"
        );
        assert_eq!(brief("fatal: '/srv/p' does not appear to be a git repository\nfatal: Could not read from remote repository.\n\nPlease make sure you have the correct access rights\n"), "'/srv/p' does not appear to be a git repository");
        assert_eq!(brief(""), "git gave no reason");
    }

    #[test]
    fn dates_and_pdf_paths() {
        assert_eq!(ymd(0), "1970-01-01");
        assert_eq!(ymd(1797793280), "2026-12-20");
        assert_eq!(ymd(951782400), "2000-02-29");
        let p = Path::new("/p");
        assert!(own_pdf(p, Path::new("/p/builds/x.pdf")).is_ok());
        assert!(own_pdf(p, Path::new("/p/.cache/build/main.pdf")).is_ok());
        assert!(own_pdf(p, Path::new("/p/builds/../../etc/x.pdf")).is_err());
        assert!(own_pdf(p, Path::new("/p/main.pdf")).is_err());
        assert_eq!(synctex_for(Path::new("/p/builds/a b · lualatex.pdf")), Path::new("/p/.cache/synctex/a b · lualatex.synctex.gz"));
    }

    #[cfg(unix)]
    #[test]
    fn saves_atomically_and_through_a_link() {
        let d = std::env::temp_dir().join(format!("overtree-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("real")).unwrap();
        fs::write(d.join("real/refs.bib"), "old").unwrap();
        std::os::unix::fs::symlink(d.join("real/refs.bib"), d.join("refs.bib")).unwrap();
        save_text(d.clone(), "refs.bib".into(), "new".into(), Some("old".into())).unwrap();
        assert!(fs::symlink_metadata(d.join("refs.bib")).unwrap().file_type().is_symlink());
        assert_eq!(fs::read_to_string(d.join("real/refs.bib")).unwrap(), "new");
        assert!(!d.join("real/.refs.bib.overtree-tmp").exists());
        assert!(save_text(d.clone(), "refs.bib".into(), "x".into(), Some("stale".into())).unwrap_err().starts_with("CHANGED_ON_DISK"));
        save_text(d.clone(), "fresh.tex".into(), "a".into(), None).unwrap(); // a file that does not exist yet
        assert_eq!(fs::read_to_string(d.join("fresh.tex")).unwrap(), "a");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn credential_helper_matches_host_with_port_and_keeps_backslashes() {
        let fill = |input: &str| {
            let mut c = cmd("git");
            c.args(["-c", "credential.helper=", "-c", CRED_HELPER, "credential", "fill"])
                .env("OVERTREE_HOST", "git.example.org")
                .env("OVERTREE_TOKEN", r"tok\n%s")
                .env("GIT_TERMINAL_PROMPT", "0")
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null());
            let mut child = c.spawn().unwrap();
            std::io::Write::write_all(child.stdin.as_mut().unwrap(), input.as_bytes()).unwrap();
            drop(child.stdin.take());
            String::from_utf8_lossy(&child.wait_with_output().unwrap().stdout).into_owned()
        };
        for host in ["git.example.org", "git.example.org:3000"] {
            let out = fill(&format!("protocol=https\nhost={host}\n\n"));
            assert!(out.contains("username=git") && out.contains(r"password=tok\n%s"), "{host}: {out}");
        }
        assert!(!fill("protocol=https\nhost=evil.example.org:3000\n\n").contains("password="));
    }

    #[test]
    fn finds_titles() {
        let t = |s: &str| clean_tex(group_text(s));
        assert_eq!(t(r" \textbf{From Virtual Streets to Real Roads}}\\[0.6cm]"), "From Virtual Streets to Real Roads");
        assert_eq!(t(r" \bfseries \sffamily Voice Authentication under Attack \par}"), "Voice Authentication under Attack");
        assert_eq!(t(r" \textbf{Assignment Theme V -- The \\[0.2cm] relationship between \\[0.2cm] and Natural Science}}"), "Assignment Theme V – The relationship between and Natural Science");
        assert_eq!(t(r" Report Exercise: Working with Bacteria} \\[1em]"), "Report Exercise: Working with Bacteria");
        assert_eq!(strip_comments("a % b\n50\\% c"), "a \n50\\% c");
    }


    #[test]
    fn reads_overleaf_updates() {
        let page = r#"{"updates":[{"pathnames":["main.tex"],"meta":{"users":[{"first_name":"Anna","last_name":"Beta","email":"stud-abeta@ruc.dk","id":"a1"},null],"start_ts":1,"end_ts":2}},{"meta":{"users":[{"first_name":"","last_name":"","email":"x@y.z"}]}}],"nextBeforeTimestamp":1700000000000}"#;
        let p = parse_overleaf_updates(page, i64::MAX).unwrap();
        assert_eq!((p.newest, p.oldest, p.fresh.len()), (Some(2), Some(2), 0));
        assert_eq!(p.people, vec![("Anna Beta".to_string(), "stud-abeta@ruc.dk".to_string()), ("x".to_string(), "x@y.z".to_string())]);
        assert_eq!(p.next, Some(1700000000000));
        assert!(parse_overleaf_updates("<html>login</html>", 0).unwrap_err().starts_with("OVERLEAF_LOGIN"));
        // who edited on the site after second 100: not Git (that came through the bridge), not Old (too early)
        let page = r#"{"updates":[
            {"meta":{"users":[{"first_name":"Web","last_name":"","email":"w@x"}],"end_ts":200999}},
            {"meta":{"users":[{"first_name":"Git","last_name":"","email":"g@x"}],"end_ts":150000,"origin":{"kind":"git-bridge"}}},
            {"meta":{"users":[{"first_name":"Up","last_name":"","email":"u@x"}],"end_ts":101000,"origin":{"kind":"upload"}}},
            {"meta":{"users":[{"first_name":"Old","last_name":"","email":"o@x"}],"end_ts":100999,"origin":null}}],"nextBeforeTimestamp":7}"#;
        let p = parse_overleaf_updates(page, 100).unwrap();
        assert_eq!(p.fresh.iter().map(|f| f.0.as_str()).collect::<Vec<_>>(), ["Web", "Up"]);
        assert_eq!((p.people.len(), p.newest, p.oldest, p.next), (4, Some(200999), Some(100999), Some(7)));
        let m = r#"{"members":[{"_id":"1","first_name":"Anna","last_name":"Beta","email":"a@b.c","privileges":"readAndWrite"}]}"#;
        assert_eq!(parse_overleaf_members(m).unwrap(), vec![("Anna Beta".to_string(), "a@b.c".to_string())]);
    }

    #[test]
    fn reads_overleaf_versions() {
        let page = r#"{"updates":[{"fromV":5,"toV":9,"meta":{"users":[{"first_name":"Anna","last_name":"Beta","email":"a@b"}],"end_ts":1700000000000}},{"toV":4}],"nextBeforeTimestamp":null}"#;
        let (v, next) = parse_overleaf_versions(page).unwrap();
        assert_eq!((v.len(), v[0].v, v[0].time, v[0].authors.clone(), next), (1, 9, 1700000000, vec!["Anna Beta".to_string()], None));
    }

    #[test]
    fn own_commits_are_not_news() {
        let dir = std::env::temp_dir().join(format!("overtree-news-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join(".cache")).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        repo.config().unwrap().set_str("user.name", "Me Myself").unwrap();
        repo.config().unwrap().set_str("user.email", "me@x").unwrap();
        // commit number `n` on `parent`, written by `who` and committed by `by`; `to` is the ref that moves to it
        let commit = |to: Option<&str>, who: &str, by: &str, parent: Option<git2::Oid>, n: i64| {
            let tree = repo.find_tree(repo.treebuilder(None).unwrap().write().unwrap()).unwrap();
            let sig = |name: &str| git2::Signature::new(name, &format!("{}@x", name.to_lowercase()), &git2::Time::new(1_700_000_000 + n, 0)).unwrap();
            let parents: Vec<_> = parent.iter().map(|p| repo.find_commit(*p).unwrap()).collect();
            repo.commit(to, &sig(who), &sig(by), &format!("c{n}"), &tree, &parents.iter().collect::<Vec<_>>()).unwrap()
        };
        let a = commit(Some("HEAD"), "Ann", "Ann", None, 1);
        let p = Project { name: "t".into(), url: "https://example.invalid/t.git".into(), path: dir.clone(), tags: vec![], seen: Some(a.to_string()), group: None };
        let news = || {
            let o = overview_of(&p);
            (o.new.iter().map(|c| c.summary.clone()).collect::<Vec<_>>().join(" "), o.who.join(", "))
        };
        // the user's own commit (the email is theirs, the name is not): nothing to report
        let mine = commit(Some("HEAD"), "Me Myself", "ME", Some(a), 2);
        assert_eq!(news(), (String::new(), String::new()));
        // a snapshot from Overleaf's bridge on top of it
        let bridge = commit(Some("HEAD"), "Bob", "node", Some(mine), 3);
        assert_eq!(news(), ("c3".to_string(), "Bob".to_string()));
        // a commit the user made on another computer is news until it is pulled: origin has it, HEAD does not
        let branch = repo.head().unwrap().shorthand().unwrap().to_string();
        repo.remote("origin", "https://example.invalid/t.git").unwrap();
        let elsewhere = commit(None, "Me Myself", "Me Myself", Some(bridge), 4);
        repo.reference(&format!("refs/remotes/origin/{branch}"), elsewhere, true, "test").unwrap();
        let mut cfg = repo.config().unwrap();
        cfg.set_str(&format!("branch.{branch}.remote"), "origin").unwrap();
        cfg.set_str(&format!("branch.{branch}.merge"), &format!("refs/heads/{branch}")).unwrap();
        assert_eq!(news(), ("c4 c3".to_string(), "Me Myself, Bob".to_string()));
        // Overleaf's history names more people for this stretch; a reading made for another tip says nothing
        let cached = |tip: git2::Oid| fs::write(dir.join(".cache/overleaf-new.json"), serde_json::to_string(&OlNew { tip: tip.to_string(), seen: a.to_string(), who: vec!["Carl".into(), "bob".into()] }).unwrap()).unwrap();
        cached(elsewhere);
        assert_eq!(news().1, "Carl, bob, Me Myself");
        cached(bridge);
        assert_eq!(news().1, "Me Myself, Bob");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn saves_only_over_what_the_editor_read() {
        let dir = std::env::temp_dir().join(format!("overtree-save-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.tex");
        let save = |text: &str, base: Option<&str>| save_text(dir.clone(), "a.tex".into(), text.into(), base.map(String::from));
        fs::write(&file, "one").unwrap();
        assert!(save("two", Some("one")).is_ok());
        fs::write(&file, "theirs").unwrap(); // a pull, another editor
        assert!(save("three", Some("two")).unwrap_err().starts_with("CHANGED_ON_DISK"));
        assert_eq!(fs::read_to_string(&file).unwrap(), "theirs");
        assert!(save("three", None).is_ok()); // the user chose their own version
        fs::remove_file(&file).unwrap();
        assert!(save("four", Some("three")).is_ok()); // a file that is gone is written again
        assert_eq!(fs::read_to_string(&file).unwrap(), "four");
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn titles_from_title_blocks() {
        let tex = "\\title{\n    \\vspace{-2cm}\n        \\includegraphics[width=0.8\\textwidth]{ruc.png}\\par\\vspace{1.5cm}\n        \\large Logic and Discrete Mathematics \\\\\n    \\huge \\textbf{Mini-project 3: Track A} \\\\\n    \\vspace{0.5cm}\n    \\large Roskilde University, Spring 2026 \\\\\n}";
        assert_eq!(title_of(tex).as_deref(), Some("Mini-project 3: Track A"));
        assert_eq!(title_of("\\title{\\textbf{Computer Simulation Assignment}}").as_deref(), Some("Computer Simulation Assignment"));
        assert_eq!(title_of("\\titleformat{x}"), None);
        assert_eq!(clean_tex("\\vspace{-2cm} \\includegraphics[width=0.8\\textwidth]{ruc.png} Hello"), "Hello");
        assert_eq!(clean_tex("\\textcolor{gray}{Teacher: Ann}"), "Teacher: Ann");
    }

    fn want(lines: &[u32]) -> Vec<(String, Vec<u32>)> {
        vec![("sections/a.tex".to_string(), lines.to_vec())]
    }

    /// 65781.76 units a point: boxes below are written in points × 65781.76 for readable numbers.
    fn doc(content: &str) -> String {
        let scaled: String = content
            .lines()
            .map(|l| {
                // "(1,10:100,200:300,8,2" → the same in scaled points
                let Some((link, rest)) = l.split_once(':') else { return l.to_string() };
                if !l.starts_with(['(', '[', 'x', 'g', 'k', 'h', 'v', 'r', '$']) {
                    return l.to_string();
                }
                let nums = rest.split(':').map(|g| g.split(',').map(|n| format!("{}", (n.parse::<f64>().unwrap() * 65781.76).round() as i64)).collect::<Vec<_>>().join(",")).collect::<Vec<_>>().join(":");
                format!("{link}:{nums}")
            })
            .collect::<Vec<_>>()
            .join("\n");
        format!("SyncTeX Version:1\nInput:1:/p/main.tex\nInput:2:/p/./sections/a.tex\nInput:3:/p/old/sections/a.tex\nOutput:pdf\nMagnification:1000\nUnit:1\nX Offset:0\nY Offset:0\nContent:\n{scaled}\nPostamble:\nCount:1\n")
    }

    fn boxes(s: &[Span]) -> Vec<(u32, u32, i64, i64, i64, i64)> {
        s.iter().map(|s| (s.line, s.page, s.x.round() as i64, s.y.round() as i64, s.w.round() as i64, s.h.round() as i64)).collect()
    }

    #[test]
    fn words_go_to_the_line_of_the_space_after_them() {
        // pdfTeX: two printed lines of a paragraph typed on source lines 5 and 6, ended on line 7
        let t = doc("{1\n[2,7:100,700:300,600,0\n(2,7:100,200:300,8,2\nx2,7:130,200\nk2,5:134,200:4\nx2,5:160,200\nk2,5:164,200:4\nx2,6:400,200\nk2,6:400,200:0\n)\n(2,7:100,212:300,8,2\nx2,7:150,212\ng2,6:153,212\nx2,6:180,212\nk2,7:400,212:220\ng2,7:400,212\n)\n]\n}1");
        let s = spans_in(&t, &want(&[5, 6, 7]));
        // line 5: the first two words of the first printed line; line 6: the rest of it and the
        // whole second one, without the blank after its last word; line 7 printed nothing, so it
        // gets the nearest line's first box
        assert_eq!(boxes(&s), vec![(5, 1, 100, 192, 60, 10), (6, 1, 164, 192, 236, 10), (6, 1, 100, 204, 80, 10), (7, 1, 164, 192, 236, 10)]);
        assert_eq!(s.iter().map(|s| s.near).collect::<Vec<_>>(), vec![false, false, false, true]);
        assert!(s.iter().all(|s| s.bx.round() == 100.0 && !s.solid));
    }

    #[test]
    fn luatex_kerns_and_xetex_spaces() {
        // LuaTeX: a font kern has a stale position and no line of its own; the `x` after it
        // carries the line TeX was reading when the page was shipped (9)
        let lua = doc("{1\n[2,9:0,700:400,700,0\n(2,7:100,200:300,8,2\nx2,7:130,200\ng2,5:134,200\nx2,5:150,200\nk72,2006:134,200:-1\nx2,9:160,200\ng2,5:164,200\nx2,5:200,200\ng2,7:400,200\n)\n]\n}1");
        assert_eq!(boxes(&spans_in(&lua, &want(&[5, 9]))), vec![(5, 1, 100, 192, 100, 10), (9, 1, 100, 192, 100, 10)]);
        // XeTeX records no `x` in text: a word ends where the space after it begins
        let xe = doc("{1\n[2,9:0,700:400,700,0\n(2,7:100,200:300,8,2\nk2,5:134,200:4\nk2,6:164,200:4\nk2,7:400,200:200\n)\n]\n}1");
        assert_eq!(boxes(&spans_in(&xe, &want(&[5, 6]))), vec![(5, 1, 100, 192, 30, 10), (6, 1, 134, 192, 66, 10)]);
    }

    #[test]
    fn headers_images_and_file_names() {
        // the page was shipped while reading line 9: the running head made then is not line 9's text
        let t = doc("{1\n[2,9:0,700:400,700,0\n(2,9:100,50:300,8,2\nx2,9:130,50\ng2,9:134,50\nx2,9:160,50\ng2,9:400,50\n)\n(2,4:100,300:300,100,0\nr2,4:200,300:100,100,0\n)\n(2,5:100,420:120,80,0\n)\n]\n}1\n{2\n[2,20:0,700:400,700,0\n(2,9:100,200:300,8,2\nx2,9:130,200\ng2,9:134,200\n)\n]\n}2");
        let s = spans_in(&t, &want(&[4, 5, 9]));
        assert_eq!(boxes(&s), vec![(4, 1, 100, 200, 300, 100), (5, 1, 100, 340, 120, 80), (9, 2, 100, 192, 30, 10)]);
        assert_eq!(s.iter().map(|s| s.solid).collect::<Vec<_>>(), vec![true, true, false]);
        // main.tex is the project's, not old/main.tex; a file that was never read has no boxes
        let s = spans_in(&t, &[("main.tex".into(), vec![1]), ("nope.tex".into(), vec![1])]);
        assert!(s.is_empty());
        assert_eq!(norm_path("/p/x/../sections/./a.tex"), "/p/sections/a.tex");
    }

    #[test]
    fn outlines_a_document() {
        let files = [
            ("paper/main.tex", "\\documentclass{article}\n\\titleformat{\\section}{x}\n\\begin{document}\n\\input{intro}\nafter\n\\section{Results} % \\section{No}\n\\subsection*{KITTI \\textbf{zero-shot}\n  transfer}\n\\include{sections/details.tex}\n\\section[short]{Discussion}\n\\input{missing}\n\\input{intro}\n"),
            ("paper/intro.tex", "Preface.\n\\section{Introduction}\nText.\n"),
            ("paper/sections/details.tex", "\\subsubsection{Detail}\n\\input{sections/details}\n"),
        ];
        let read = |p: &str| files.iter().find(|f| f.0 == p).map(|f| f.1.to_string());
        let got: Vec<(String, u32, String)> = outline_of(&read, "paper/main.tex").into_iter().map(|h| (h.file.replace("paper/", ""), h.line, h.path.join(" > "))).collect();
        let want = [
            ("main.tex", 1, ""),
            ("intro.tex", 1, ""),
            ("intro.tex", 2, "Introduction"),
            ("main.tex", 5, "Introduction"),
            ("main.tex", 6, "Results"),
            ("main.tex", 7, "Results > KITTI zero-shot transfer"),
            ("sections/details.tex", 1, "Results > KITTI zero-shot transfer"),
            ("sections/details.tex", 1, "Results > KITTI zero-shot transfer > Detail"),
            ("main.tex", 10, "Results > KITTI zero-shot transfer > Detail"),
            ("main.tex", 10, "Discussion"),
            ("intro.tex", 1, "Discussion"),
            ("intro.tex", 2, "Introduction"),
            ("main.tex", 13, "Introduction"),
        ];
        assert_eq!(got, want.iter().map(|w| (w.0.to_string(), w.1, w.2.to_string())).collect::<Vec<_>>());
    }

    #[test]
    fn diffs_commits_and_the_working_tree() {
        let dir = std::env::temp_dir().join(format!("overtree-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("sec")).unwrap();
        let repo = git2::Repository::init(&dir).unwrap();
        let commit = |files: &[(&str, &str)]| {
            let mut index = repo.index().unwrap();
            for (name, text) in files {
                fs::write(dir.join(name), text).unwrap();
                index.add_path(Path::new(name)).unwrap();
            }
            index.write().unwrap();
            let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
            let sig = git2::Signature::now("Ann", "a@b").unwrap();
            let parent = repo.head().ok().map(|h| h.peel_to_commit().unwrap());
            repo.commit(Some("HEAD"), &sig, &sig, "m", &tree, &parent.iter().collect::<Vec<_>>()).unwrap().to_string()
        };
        let a = commit(&[("main.tex", "\\section{One}\n\\input{sec/a}\n"), ("sec/a.tex", "old text\n"), ("fig.png", "1")]);
        let b = commit(&[("sec/a.tex", "new text\n"), ("refs.bib", "@book{x}\n"), ("fig.png", "2")]);
        let show = |d: Vec<FileDiff>| -> Vec<String> {
            d.iter()
                .map(|f| {
                    let lines: Vec<String> = f.lines.iter().filter(|l| l.0 != '@').map(|l| format!("{}{}", l.0, l.3)).collect();
                    format!("{} > {}: {}", f.old_path.as_deref().unwrap_or("-"), f.new_path.as_deref().unwrap_or("-"), lines.join("|"))
                })
                .collect()
        };
        // a new .bib, a changed .tex, then the figure that changed with them
        assert_eq!(show(diff_tex(dir.clone(), a.clone(), b.clone()).unwrap()), ["- > refs.bib: +@book{x}", "sec/a.tex > sec/a.tex: -old text|+new text", "fig.png > fig.png: "]);
        // the working tree: an edit not committed and a file git has never seen
        fs::write(dir.join("sec/a.tex"), "new text\nmore\n").unwrap();
        fs::write(dir.join("sec/b.tex"), "untracked\n").unwrap();
        fs::remove_file(dir.join("fig.png")).unwrap();
        assert_eq!(show(diff_tex(dir.clone(), b.clone(), "work".into()).unwrap()), ["sec/a.tex > sec/a.tex:  new text|+more", "- > sec/b.tex: +untracked", "fig.png > -: "]);
        let heads = |rev: &str| -> Vec<String> { outline_at(&dir, rev, "main.tex").unwrap().iter().map(|h| format!("{}:{} {}", h.file, h.line, h.path.join(">"))).collect() };
        assert_eq!(heads(&a), ["main.tex:1 ", "main.tex:1 One", "sec/a.tex:1 One", "main.tex:3 One"]);
        assert_eq!(heads("work"), heads(&a));
        let between = commits_between(dir.clone(), a, b.clone()).unwrap();
        assert_eq!(between.iter().map(|c| (c.sha.as_str(), c.author.as_str())).collect::<Vec<_>>(), [(b.as_str(), "Ann")]);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn searches_project_text() {
        let dir = std::env::temp_dir().join(format!("overtree-search-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        for d in ["sec", "builds", ".git", "sec/builds"] {
            fs::create_dir_all(dir.join(d)).unwrap();
        }
        fs::write(dir.join("main.tex"), "Intro\nThe Quick brown fox\n\\input{sec/a}\n").unwrap();
        fs::write(dir.join("sec/a.tex"), "É quick fix, quick again\n").unwrap();
        fs::write(dir.join("refs.bib"), "@book{quick,}\n").unwrap();
        fs::write(dir.join("builds/o.tex"), "quick\n").unwrap();
        fs::write(dir.join("sec/builds/o.tex"), "quick in a user's folder\n").unwrap();
        fs::write(dir.join(".git/config"), "quick\n").unwrap();
        fs::write(dir.join("main.aux"), "quick\n").unwrap();
        fs::write(dir.join("fig.png"), b"quick\0\x89PNG").unwrap();
        fs::write(dir.join("latin1.txt"), b"quick \xe9").unwrap();
        let got: Vec<_> = search_dir(&dir, "QUICK", 500).hits.iter().map(|h| (h.file.clone(), h.line, h.col, h.hit.clone())).collect();
        let want = [("main.tex", 2, 4, "Quick"), ("refs.bib", 1, 6, "quick"), ("sec/a.tex", 1, 2, "quick"), ("sec/builds/o.tex", 1, 0, "quick")];
        assert_eq!(got, want.iter().map(|w| (w.0.to_string(), w.1, w.2, w.3.to_string())).collect::<Vec<_>>());
        let h = &search_dir(&dir, "fox", 500).hits[0];
        assert_eq!((h.before.as_str(), h.after.as_str()), ("The Quick brown ", ""));
        // literal, not a regex; nothing for an empty query; capped with a flag
        assert!(search_dir(&dir, "\\input{", 500).hits.len() == 1 && search_dir(&dir, "q.ick", 500).hits.is_empty());
        assert!(search_dir(&dir, "", 500).hits.is_empty());
        let capped = search_dir(&dir, "quick", 2);
        assert!(capped.capped && capped.hits.len() == 2);
        assert!(!search_dir(&dir, "quick", 4).capped);
        fs::remove_dir_all(&dir).unwrap();
    }

    fn project(path: &str, group: Option<&str>) -> Project {
        Project { name: path.into(), url: String::new(), path: path.into(), tags: vec![], seen: None, group: group.map(Into::into) }
    }

    #[test]
    fn config_without_groups_loads_and_roundtrips() {
        let old = "[[projects]]\nname = \"a\"\nurl = \"https://x/a\"\npath = \"/p/a\"\n";
        let cfg: Config = toml::from_str(old).unwrap();
        assert!(cfg.groups.is_empty() && cfg.projects[0].group.is_none());
        let mut cfg = cfg;
        cfg.create_group("Thesis").unwrap();
        cfg.set_group(Path::new("/p/a"), Some("Thesis".into())).unwrap();
        cfg.create_group("Empty").unwrap(); // an empty group survives the file
        let back: Config = toml::from_str(&toml::to_string_pretty(&cfg).unwrap()).unwrap();
        assert_eq!(back.groups, ["Thesis", "Empty"]);
        assert_eq!(back.projects[0].group.as_deref(), Some("Thesis"));
    }

    #[test]
    fn group_names_are_trimmed_and_unique() {
        let mut cfg = Config::default();
        assert_eq!(cfg.create_group("  Thesis ").unwrap(), "Thesis");
        assert!(cfg.create_group("thesis").is_err());
        assert!(cfg.create_group("   ").is_err());
        assert_eq!(cfg.rename_group("Thesis", "THESIS").unwrap(), "THESIS"); // its own name in other letters is fine
    }

    #[test]
    fn rename_keeps_members() {
        let mut cfg = Config { groups: vec!["A".into(), "B".into()], projects: vec![project("/a", Some("A")), project("/b", Some("B")), project("/c", None)] };
        cfg.rename_group("A", "Papers").unwrap();
        assert_eq!(cfg.groups, ["Papers", "B"]);
        let g: Vec<_> = cfg.projects.iter().map(|p| p.group.as_deref()).collect();
        assert_eq!(g, [Some("Papers"), Some("B"), None]);
        assert!(cfg.rename_group("Papers", "b").is_err());
        assert!(cfg.rename_group("Nope", "X").is_err());
    }

    #[test]
    fn delete_ungroups_and_keeps_projects() {
        let mut cfg = Config { groups: vec!["A".into(), "B".into()], projects: vec![project("/a", Some("A")), project("/b", Some("B"))] };
        cfg.delete_group("A").unwrap();
        assert_eq!(cfg.groups, ["B"]);
        assert_eq!(cfg.projects.len(), 2);
        assert_eq!(cfg.projects[0].group, None);
        assert_eq!(cfg.projects[1].group.as_deref(), Some("B"));
        assert!(cfg.delete_group("A").is_err());
    }

    #[test]
    fn set_group_needs_a_known_group_and_project_and_can_clear() {
        let mut cfg = Config { groups: vec!["A".into()], projects: vec![project("/a", None)] };
        assert!(cfg.set_group(Path::new("/a"), Some("Nope".into())).is_err());
        assert!(cfg.set_group(Path::new("/zzz"), Some("A".into())).is_err());
        cfg.set_group(Path::new("/a"), Some("A".into())).unwrap();
        assert_eq!(cfg.projects[0].group.as_deref(), Some("A"));
        cfg.set_group(Path::new("/a"), None).unwrap();
        assert_eq!(cfg.projects[0].group, None);
    }

    #[test]
    fn reorder_groups_puts_named_first() {
        let mut cfg = Config { groups: vec!["A".into(), "B".into(), "C".into()], projects: vec![] };
        cfg.reorder_groups(&["C".into(), "A".into()]);
        assert_eq!(cfg.groups, ["C", "A", "B"]);
    }
}
