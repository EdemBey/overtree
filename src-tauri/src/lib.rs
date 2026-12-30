use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Component, Path, PathBuf},
    process::Command,
};

mod backlog;
mod discard;
mod files;
mod github;
mod overleaf;
mod plugins;
mod programs;
mod sync;
mod synctex;
mod tex;
mod zotero;
#[cfg(test)]
mod tests;

use {discard::*, github::*, overleaf::*, sync::*, synctex::*, tex::*, zotero::*};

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
    // not \titleformat, \titlespacing…, which often stand before it
    let rest = t.match_indices("\\title").map(|(i, m)| t[i + m.len()..].trim_start()).find(|r| r.starts_with(['{', '[']))?;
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

/// Whether `k` in the tokens file names a git host: the Overleaf web session and the Zotero key do not.
fn is_git_host(k: &str) -> bool {
    k != OVERLEAF_SESSION && k != ZOTERO
}

/// The hosts that have a saved git token (names only, never a value).
#[tauri::command]
fn git_token_hosts() -> Vec<String> {
    load_tokens().into_keys().filter(|k| is_git_host(k)).collect()
}

/// Forgets the git token of `host`, or of every host when it is None; the next Sync or Fetch asks again.
#[tauri::command]
fn forget_git_tokens(host: Option<String>) -> Result<usize, String> {
    drop_tokens(&tokens_path()?, |k| is_git_host(k) && host.as_deref().is_none_or(|h| h == k))
}

/// Puts `project` in the list. `fresh`: its folder was made just now, so an entry of the same path is of a folder that
/// is gone. Else that entry keeps its name, group and tags, unless it is of a project with another address.
fn relist(projects: &mut Vec<Project>, project: Project, fresh: bool) -> Project {
    if let Some(p) = projects.iter_mut().find(|p| p.path == project.path) {
        if !fresh && (p.url == project.url || p.url.is_empty() || project.url.is_empty()) {
            p.url = project.url;
            return p.clone();
        }
    }
    projects.retain(|p| p.path != project.path);
    projects.push(project.clone());
    project
}

/// `relist` in the saved list.
fn list_again(name: String, url: String, path: PathBuf, fresh: bool) -> Result<Project, String> {
    let _lock = config_lock();
    let mut cfg = load_config()?;
    let project = relist(&mut cfg.projects, Project { name, url, path, tags: vec![], seen: None, group: None }, fresh);
    save_config(&cfg)?;
    Ok(project)
}

/// Plain text as LaTeX source that prints it.
fn tex_escape(s: &str) -> String {
    s.chars().fold(String::new(), |out, c| match c {
        '&' | '%' | '$' | '#' | '_' | '{' | '}' => out + "\\" + &c.to_string(),
        '\\' => out + "\\textbackslash{}",
        '~' => out + "\\textasciitilde{}",
        '^' => out + "\\textasciicircum{}",
        c => out + &c.to_string(),
    })
}

/// The first main.tex of a project: its title is the folder's name.
fn first_tex(path: &Path) -> String {
    let title = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let author = git2::Repository::open(path).map(|r| me(&r).0).unwrap_or_default();
    // pdfLaTeX prints Cyrillic only in this encoding; other titles don't need the fonts it brings
    let cyrillic = format!("{title}{author}").chars().any(|c| ('\u{400}'..='\u{4ff}').contains(&c));
    let fonts = if cyrillic { "\\usepackage[T2A]{fontenc}\n" } else { "" };
    format!(
        "\\documentclass{{article}}\n{fonts}\n\\title{{{}}}\n\\author{{{}}}\n\\date{{\\today}}\n\n\\begin{{document}}\n\\maketitle\n\n\\section{{Introduction}}\n\n\\end{{document}}\n",
        tex_escape(&title),
        tex_escape(&author)
    )
}

/// Makes the folder `path` a project where it is. An empty one gets a main.tex; one without a git history gets one, whose
/// first commit is what is in the folder. Gives the project's name and its server's address, if it has one. The error
/// `HAS_FILES`: there are files in it, and the user was not asked yet (`sure`). Its .tex files may be in subfolders alone
/// only if they are known to be a document (`document`): any folder of downloads has some somewhere.
fn adopt(path: &Path, sure: bool, document: bool) -> Result<(String, String), String> {
    let inside: Vec<PathBuf> = fs::read_dir(path).map_err(|e| format!("{}: {e}", path.display()))?.flatten().map(|e| e.path()).collect();
    let empty = inside.iter().all(|f| f.file_name().is_some_and(|n| n == ".git" || n == ".DS_Store" || n == "desktop.ini"));
    // a project already, such as one that was taken off the list: it has a history, and .tex files somewhere
    let known = || path.join(".git").exists() && run_git(git(path).args(["rev-parse", "-q", "--verify", "HEAD"])).is_ok() && list_tex(path.to_path_buf()).files.iter().any(|f| f.ends_with(".tex"));
    if !empty && !document && !inside.iter().any(|f| f.extension().is_some_and(|x| x == "tex")) && !known() {
        return Err(format!("{} has other files in it and no .tex file: choose an empty folder, or the one your main .tex file is in", path.display()));
    }
    if !empty && !sure {
        return Err("HAS_FILES".into());
    }
    let fresh = !path.join(".git").exists();
    if empty && !fresh && run_git(git(path).args(["rev-list", "-n", "1", "--all"])).is_ok_and(|c| !c.is_empty()) && !run_git(git(path).args(["ls-tree", "HEAD"])).is_ok_and(|f| f.is_empty()) {
        // a template there would look like everything else was deleted, and a sync would send that
        return Err(format!("{} has a git history, but the files of it are gone: bring them back first (git restore .), or choose another folder", path.display()));
    }
    if fresh {
        if run_git(git(path).args(["ls-files"])).is_ok_and(|f| !f.is_empty()) {
            return Err(format!("{} is a part of a larger git repository: choose that one's folder", path.display()));
        }
        run_git(git(path).args(["init", "-q", "-b", "main"]))?;
    }
    if empty {
        fs::write(path.join("main.tex"), first_tex(path)).map_err(|e| e.to_string())?;
    }
    if fresh {
        // a folder TeX ran in has these, and a commit refuses them. Under an ending that data may have too, only the
        // ones called as a .tex file: a commit names the others to the user
        const DATA_TOO: [&str; 3] = ["log", "out", "idx"];
        for x in TEX_BUILT.iter().filter(|x| !DATA_TOO.contains(x)) {
            git_exclude(path, &format!("*.{x}"));
        }
        for f in ["texput.log", "missfont.log"] {
            git_exclude(path, f); // TeX's own, whatever the document is called
        }
        for f in list_tex(path.to_path_buf()).files.iter().filter_map(|f| f.strip_suffix(".tex")) {
            let stem: String = f.rsplit('/').next().unwrap_or(f).chars().flat_map(|c| if "\\*?[]!# ".contains(c) { vec!['\\', c] } else { vec![c] }).collect();
            for x in DATA_TOO {
                git_exclude(path, &format!("{stem}.{x}"));
            }
        }
    }
    if fresh {
        // no name for git yet, or a private-looking file: the project opens all the same, and the next commit says why
        let _ = commit(path, "First version", &mut vec![]);
    }
    let url = run_git(git(path).args(["remote", "get-url", "origin"])).ok().and_then(|u| parse_url(&u).ok()).map(|(_, _, u)| u);
    let folder = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    Ok((project_title(path).unwrap_or(folder), url.unwrap_or_default()))
}

#[tauri::command]
async fn open_folder(path: PathBuf, sure: bool) -> Result<Project, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let fresh = !path.join(".git").exists();
        let (name, url) = adopt(&path, sure, false)?;
        list_again(name, url, path, fresh)
    })
    .await
    .map_err(|e| e.to_string())?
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
            return list_again(name, url, dest, false);
        }
        return Err(format!("{} already exists", dest.display()));
    }
    tauri::async_runtime::spawn_blocking(move || {
        clone_into(&parent, &url, &dest).map_err(|e| clone_refused(&host, e, token_for(&host).is_some()))?;
        list_again(name, url, dest, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Clones `url` to `dest`, a folder in `parent` that is not there yet, with the sign-ins a sync has (`git_with`).
fn clone_into(parent: &Path, url: &str, dest: &Path) -> Result<(), String> {
    fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    git_with(parent, url, &["clone", "-q", "--", url, &dest.to_string_lossy()]).map(drop).inspect_err(|_| {
        let _ = fs::remove_dir_all(dest); // it did not exist before, so this is only our partial clone
    })
}

/// Why git could not clone from `host`. A server that does not know who asks, or knows them as someone else, says that a
/// private project is not there: a token may open it. If one is saved (`token`), it is more likely the address that is
/// wrong, and a form for another token would only lose a good one.
fn clone_refused(host: &str, e: String, token: bool) -> String {
    match e.starts_with("AUTH_REQUIRED:") {
        true => e,
        false if not_found(&e) && token => format!("{host} has no such repository, or the saved token does not reach it. Check the address first; if it is right, replace the token in Settings → Accounts"),
        false if not_found(&e) => format!("AUTH_REQUIRED:{host}:notfound"),
        false => brief(&e),
    }
}

/// Why a server refused us, as the UI words it. A 403 with a token saved is not "rejected": the server knows the
/// token and says no, as it does to read-only access.
fn refused(had_token: bool, is_403: bool) -> &'static str {
    match (had_token, is_403) {
        (false, _) => "missing",
        (true, true) => "forbidden",
        (true, false) => "rejected",
    }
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
        let error = if local_only(&path) { None } else { git_remote(&path, &["fetch", "--prune", "--quiet"]).err() };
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

const ASSETS: [&str; 9] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "pdf", "csv", "tsv"];
fn is_asset(p: &Path) -> bool {
    p.extension().is_some_and(|x| ASSETS.iter().any(|a| x.eq_ignore_ascii_case(a)))
}

/// Every other file of the project (`list_tex` has TeX's own), and every folder, as `name/`; hidden ones, our builds and TeX's by-products left out.
#[tauri::command(async)]
fn list_others(path: PathBuf) -> Result<Vec<String>, String> {
    plugins::known_project(&path)?;
    Ok(others(&path))
}
fn others(path: &Path) -> Vec<String> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
        for e in fs::read_dir(dir).into_iter().flatten().flatten() {
            let name = e.file_name().to_string_lossy().into_owned();
            // shortcut: a project with more than 5000 of them shows the first ones found
            if name.starts_with('.') || skipped(&name, dir == root) || out.len() >= 5000 {
                continue;
            }
            let p = e.path();
            match e.file_type() {
                Ok(t) if t.is_dir() => {
                    out.push(slashed(p.strip_prefix(root).unwrap()) + "/"); // an empty one is in no file's path
                    walk(&p, root, out); // not through a link
                }
                Ok(t) if t.is_file() && !tex_output(&p) && !["tex", "bib", "sty", "cls"].iter().any(|e| p.extension().is_some_and(|x| x == *e)) => out.push(slashed(p.strip_prefix(root).unwrap())),
                _ => {}
            }
        }
    }
    let mut out = vec![];
    walk(path, path, &mut out);
    out.sort();
    out
}

/// A picture, a PDF or a table of data. A co-author's link that leads out of the project is not followed.
#[tauri::command(async)]
fn read_asset(path: PathBuf, rel: String) -> Result<tauri::ipc::Response, String> {
    plugins::known_project(&path)?;
    asset(&path, &rel).map(tauri::ipc::Response::new)
}
fn asset(path: &Path, rel: &str) -> Result<Vec<u8>, String> {
    let file = fs::canonicalize(inside(path, rel)?).map_err(|e| e.to_string())?;
    if !is_asset(&file) || !file.starts_with(fs::canonicalize(path).map_err(|e| e.to_string())?) {
        return Err(format!("{rel} is not a picture, a PDF or a table of this project"));
    }
    if fs::metadata(&file).map_err(|e| e.to_string())?.len() > 100 << 20 {
        return Err(format!("{rel} is bigger than 100 MB: open it in another program"));
    }
    fs::read(file).map_err(|e| e.to_string())
}

#[tauri::command]
fn read_file(path: PathBuf, rel: String) -> Result<String, String> {
    plugins::known_project(&path)?; // the page names the folder: only a project the app knows
    let file = inside(&path, &rel)?;
    if fs::metadata(&file).is_ok_and(|m| m.len() > 20 << 20) {
        return Err(format!("{rel} is bigger than 20 MB: open it in another program"));
    }
    fs::read_to_string(file).map_err(|e| e.to_string())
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
    if rel.starts_with(".overtree/") {
        fs::create_dir_all(path.join(".overtree")).map_err(|e| e.to_string())?;
        git_exclude(&path, "/.overtree/");
    }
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

/// Creates `.cache`, hidden from git status.
fn prepare_cache(path: &Path) -> Result<PathBuf, String> {
    let cache = path.join(".cache");
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    hide_ours(path);
    Ok(cache)
}

/// Hides from git, on this computer only, what is not the paper: the app's own folders, TeX's leftovers, the agents' files.
fn hide_ours(path: &Path) {
    git_exclude(path, "/.cache/");
    git_exclude(path, "/builds/");
    git_exclude(path, "/.overtree/"); // the notes: `save_notes` hides them as well, but a sync may come before the first note
    git_exclude(path, "*-eps-converted-to.pdf"); // what pdfLaTeX makes of an .eps picture, beside the picture
    git_exclude(path, &format!("*{TMP_SUFFIX}"));
    // what coding agents leave in a project is the user's, not the paper's; what is in git already stays there
    for d in sync::AGENT_FOLDERS {
        git_exclude(path, &format!("{d}/"));
    }
    for f in sync::AGENT_FILES {
        git_exclude(path, f);
    }
    git_exclude(path, ".DS_Store"); // Finder's litter would otherwise be committed and make every tree look changed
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

/// The project's file `.overtree/<name>`. Not through a link: git can bring one, and it would lead anywhere.
fn own_file(path: &Path, name: &str) -> Result<PathBuf, String> {
    let dir = path.join(".overtree");
    let file = dir.join(name);
    if let Some(l) = [&dir, &file].into_iter().find(|p| p.is_symlink()) {
        return Err(format!("{} is a link: remove it", l.display()));
    }
    Ok(file)
}

#[tauri::command]
fn load_notes(path: PathBuf) -> Result<serde_json::Value, String> {
    plugins::known_project(&path)?;
    match fs::read_to_string(own_file(&path, "notes.json")?) {
        Ok(s) => serde_json::from_str(&s).map_err(|e| format!("notes.json is broken: {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(serde_json::json!([])),
        Err(e) => Err(e.to_string()),
    }
}

#[tauri::command]
fn save_notes(path: PathBuf, notes: serde_json::Value) -> Result<(), String> {
    plugins::known_project(&path)?;
    let file = own_file(&path, "notes.json")?;
    fs::create_dir_all(path.join(".overtree")).map_err(|e| e.to_string())?;
    git_exclude(&path, "/.overtree/");
    save_atomic(&file, &serde_json::to_string_pretty(&notes).map_err(|e| e.to_string())?) // a crash never eats the notes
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
        return Err("only OverTree's release pages can be opened from here".into());
    }
    let url = url::Url::parse(&url).map_err(|e| e.to_string())?.to_string(); // the form that was checked, not the raw text
    open_in_browser(&url)
}

/// Where a git token for `host` is made. Fixed pages only: the host comes from a server's error, so it never builds a URL.
fn token_page(host: &str) -> &'static str {
    match host {
        "www.overleaf.com" | "git.overleaf.com" | "overleaf.com" => "https://www.overleaf.com/user/settings",
        GITHUB => "https://github.com/settings/personal-access-tokens/new?name=OverTree&description=Sync+LaTeX+projects&expires_in=90&contents=write",
        // for `github_create`: a repository is made with Administration, and filled with Contents
        "github.com/create" => "https://github.com/settings/personal-access-tokens/new?name=OverTree&description=Create+private+repositories+and+sync+LaTeX+projects&expires_in=90&contents=write&administration=write",
        "gitlab.com" => "https://gitlab.com/-/user_settings/personal_access_tokens?name=OverTree&description=Sync+LaTeX+projects&scopes=read_repository,write_repository",
        ZOTERO => "https://www.zotero.org/settings/keys/new",
        _ => "https://github.com/EdemBey/overtree#signing-in",
    }
}

#[tauri::command]
fn open_token_page(host: String) -> Result<(), String> {
    open_in_browser(token_page(&host))
}

/// A web page a plugin asks for; the window has asked the user. Nothing but http and https: no file, no other program's scheme.
#[tauri::command]
fn open_link(url: String) -> Result<(), String> {
    open_in_browser(&web_link(&url)?)
}
fn web_link(raw: &str) -> Result<String, String> {
    let u = url::Url::parse(raw).map_err(|e| e.to_string())?;
    let ok = matches!(u.scheme(), "http" | "https") && u.username().is_empty() && u.password().is_none(); // https://bank.com@evil.com reads as the bank's
    if ok { Ok(u.to_string()) } else { Err("only http and https links can be opened".into()) } // the form that was checked, not the raw text
}

/// Opens the page where GitHub or GitLab makes a repository, private unless the user says otherwise.
#[tauri::command]
fn open_new_repo(gitlab: bool) -> Result<(), String> {
    open_in_browser(if gitlab { "https://gitlab.com/projects/new#blank_project" } else { "https://github.com/new?visibility=private" })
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

#[derive(Serialize, Debug)]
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

/// The last autosaves, the newest first (`sync::autosave`), then what was discarded; a project may have none.
#[tauri::command(async)]
fn list_autosaves(path: PathBuf) -> Vec<Commit> {
    let list = || {
        let repo = git2::Repository::open(&path).ok()?;
        let mut walk = repo.revwalk().ok()?;
        walk.push_ref(AUTOSAVES).ok()?;
        Some(walk.take(200).filter_map(|id| repo.find_commit(id.ok()?).ok()).map(|c| commit_info(&c)).collect::<Vec<_>>())
    };
    let before = git2::Repository::open(&path).and_then(|r| discarded(&r)).unwrap_or_default();
    list().unwrap_or_default().into_iter().chain(before).collect()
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

/// The menu bar, where Project notes and Plugins live: the system's on macOS, at the top of the main window elsewhere (not of
/// the Overleaf sign-in window). Close has no shortcut there: Ctrl+W is the editor's.
fn set_menu(h: &tauri::AppHandle) -> tauri::Result<()> {
    use tauri::{menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu}, Manager};
    let item = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(h, id, text, true, keys);
    let notes = MenuItem::with_id(h, "backlog", "Project &notes", false, Some("CmdOrCtrl+Shift+B"))?; // grey until a project is open
    let tools = Submenu::with_items(h, "&Tools", true, &[&notes, &item("plugins", "&Plugins…", Some("CmdOrCtrl+Shift+X"))?])?;
    let (what, site, info) = (env!("CARGO_PKG_DESCRIPTION"), "https://edembey.github.io/overtree/", h.package_info());
    let about = AboutMetadata {
        name: Some("OverTree".into()),
        version: Some(info.version.to_string()),
        copyright: Some("© 2026 Edem Beytullaev. MIT License.".into()),
        comments: Some(what.into()),
        website: Some(site.into()),
        credits: Some(format!("{what}\n{site}")), // macOS shows this instead of the two above
        icon: h.default_window_icon().cloned(),
        ..Default::default()
    };
    let about = PredefinedMenuItem::about(h, Some("&About OverTree"), Some(about))?;
    let update = item("update", "Check for &Updates…", None)?;
    // what a project's history is kept with, grey until one is open
    let ours = |id: &str, text: &str, keys: Option<&str>| MenuItem::with_id(h, id, text, false, keys);
    let commit = ours("commit", "Save and &Commit", Some("CmdOrCtrl+S"))?;
    let message = ours("commitform", "Commit with a &Message…", None)?;
    let sync = ours("sync", "S&ync with the Server", Some("CmdOrCtrl+Shift+S"))?;
    let server = ours("publish", "Publish to a Ser&ver…", None)?;
    let drop = ours("discard", "&Discard My Changes…", None)?;
    let reveal = ours("reveal", if cfg!(target_os = "macos") { "Show in Finder" } else if cfg!(windows) { "Show in &Explorer" } else { "Show in the File Mana&ger" }, None)?;
    let when = item("gitsettings", "Co&mmit and Sync by Itself…", None)?;
    let line = PredefinedMenuItem::separator(h)?;
    let settings = item("settings", "&Settings…", Some("CmdOrCtrl+,"))?;
    #[cfg(target_os = "macos")]
    {
        let menu = Menu::default(h)?;
        if let Some(tauri::menu::MenuItemKind::Submenu(own)) = menu.items()?.into_iter().next() {
            own.remove_at(0)?; // Tauri's About, which says only the name and the version
            own.insert_items(&[&about, &update, &PredefinedMenuItem::separator(h)?, &settings], 0)?;
        }
        if let Some(tauri::menu::MenuItemKind::Submenu(file)) = menu.items()?.into_iter().nth(1) {
            file.insert_items(&[&commit, &message, &sync, &server, &drop, &when, &line, &reveal, &PredefinedMenuItem::separator(h)?], 0)?;
        }
        menu.insert(&tools, 4)?; // after overtree, File, Edit, View: before Window
        h.set_menu(menu)?;
    }
    #[cfg(not(target_os = "macos"))]
    {
        let file = Submenu::with_items(h, "&File", true, &[&commit, &message, &sync, &server, &drop, &when, &line, &reveal, &settings, &item("close", "&Close", None)?])?;
        let help = Submenu::with_items(h, "&Help", true, &[&update, &about])?;
        if let Some(w) = h.get_webview_window("main") {
            w.set_menu(Menu::with_items(h, &[&file, &tools, &help])?)?;
        }
    }
    h.manage(Tools { of_project: vec![notes, commit, message, sync, server, drop, reveal], menu: tools });
    Ok(())
}

/// The Tools menu, and the items of the menu bar that need a project.
struct Tools {
    of_project: Vec<tauri::menu::MenuItem<tauri::Wry>>,
    menu: tauri::menu::Submenu<tauri::Wry>,
}

/// Fits the menu bar to the page: `plugins` (id and name) are listed in Tools after Project notes, and what needs a
/// project is grey while none is `open`.
#[tauri::command]
fn menu_project(open: bool, plugins: Vec<(String, String)>, app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{menu::MenuItem, Manager};
    // the page may ask before the menu is made: it asks again when a project opens
    let Some(tools) = app.try_state::<Tools>() else { return Ok(()) };
    let fit = || -> tauri::Result<()> {
        for i in &tools.of_project {
            i.set_enabled(open)?;
        }
        for old in tools.menu.items()?.iter().filter(|i| i.id().as_ref().starts_with("plugin:")) {
            tools.menu.remove(old)?;
        }
        for (n, (id, name)) in plugins.iter().enumerate() {
            let name = name.replace('&', "&&"); // one & marks the letter to press
            tools.menu.insert(&MenuItem::with_id(&app, format!("plugin:{id}"), name, open, None::<&str>)?, n + 1)?;
        }
        Ok(())
    };
    fit().map_err(|e| e.to_string())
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
        .on_window_event(|_, e| {
            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = e {
                files::dropped(paths);
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            list_projects,
            add_project,
            open_folder,
            publish_project,
            send_to_overleaf,
            overleaf_download,
            add_from_zip,
            overleaf_git,
            github_login,
            incoming,
            discard_look,
            discard_changes,
            github_create,
            open_new_repo,
            set_token,
            remove_project,
            list_tex,
            list_others,
            read_asset,
            read_file,
            search_project,
            write_file,
            files::create_entry,
            files::add_dropped,
            files::show_entry,
            files::file_times,
            files::rename_entry,
            files::delete_entry,
            compile,
            compile_pages,
            compile_part,
            build_version,
            list_commits,
            list_autosaves,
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
            set_identity,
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
            menu_project,
            overleaf_versions,
            overleaf_version_commit,
            zotero_connected,
            zotero_disconnect,
            zotero_get,
            zotero_write,
            doi_lookup,
            programs::edit_snapshot,
            programs::agent_accounts,
            programs::agent_limits,
            overleaf_saved,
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
            plugins::sha256_hex,
            plugins::plugin_files,
            plugins::plugin_read,
            plugins::plugin_picture,
            open_link,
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
