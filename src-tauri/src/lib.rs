use git2::{build::RepoBuilder, Cred, FetchOptions, RemoteCallbacks};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    process::Command,
};
use tauri::Manager;

const KEYRING_SERVICE: &str = "overtree";

#[derive(Serialize, Deserialize, Clone)]
struct Project {
    name: String,
    url: String,
    path: PathBuf,
    #[serde(default)]
    tags: Vec<String>,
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

fn token_for(host: &str) -> Option<String> {
    keyring::Entry::new(KEYRING_SERVICE, host).ok()?.get_password().ok()
}

/// Parses an https git URL into (host, repo name).
fn parse_url(raw: &str) -> Result<(String, String), String> {
    let u = url::Url::parse(raw.trim()).map_err(|_| "not a valid URL".to_string())?;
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
    Ok((host, name))
}

#[tauri::command]
fn list_projects() -> Result<Vec<Project>, String> {
    Ok(load_config()?.projects)
}

#[tauri::command]
fn set_token(host: String, token: String) -> Result<(), String> {
    keyring::Entry::new(KEYRING_SERVICE, &host)
        .and_then(|e| e.set_password(token.trim()))
        .map_err(|e| e.to_string())
}

/// Clones `url` into `parent/<repo name>`. Errors with `AUTH_REQUIRED:<host>` when the
/// server wants credentials we don't have (or the stored token was rejected).
#[tauri::command]
async fn add_project(url: String, parent: PathBuf) -> Result<Project, String> {
    let (host, name) = parse_url(&url)?;
    let dest = parent.join(&name);
    if dest.exists() {
        return Err(format!("{} already exists", dest.display()));
    }
    let token = token_for(&host);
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
        return Err(if auth { format!("AUTH_REQUIRED:{host}") } else { e.message().to_string() });
    }

    let project = Project { name, url: url.trim().to_string(), path: dest, tags: vec![] };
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

/// Commit authors of every project, keyed by path (names deduped case-insensitively).
#[tauri::command]
async fn all_authors() -> Result<std::collections::HashMap<PathBuf, Vec<String>>, String> {
    let projects = load_config()?.projects;
    tauri::async_runtime::spawn_blocking(move || {
        projects
            .into_iter()
            .map(|p| {
                let mut names: Vec<String> = vec![];
                let mut add = |n: String| {
                    let key = n.to_lowercase();
                    if !n.is_empty() && !names.iter().any(|x| x.to_lowercase() == key) {
                        names.push(n);
                    }
                };
                if let Ok(repo) = git2::Repository::open(&p.path) {
                    if let Ok(mut walk) = repo.revwalk() {
                        if walk.push_head().is_ok() {
                            for c in walk.flatten().filter_map(|id| repo.find_commit(id).ok()) {
                                add(String::from_utf8_lossy(c.author().name_bytes()).trim().to_string());
                            }
                        }
                    }
                }
                (p.path, names)
            })
            .collect()
    })
    .await
    .map_err(|e| e.to_string())
}

fn walk_tex(dir: &Path, root: &Path, out: &mut Vec<String>) {
    let Ok(rd) = fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        let p = e.path();
        let name = e.file_name();
        if name.to_string_lossy().starts_with('.') {
            continue; // .git, .cache
        }
        if p.is_dir() {
            walk_tex(&p, root, out);
        } else if p.extension().is_some_and(|x| x == "tex") {
            out.push(p.strip_prefix(root).unwrap().to_string_lossy().into_owned());
        }
    }
}

#[derive(Serialize)]
struct TexFiles {
    files: Vec<String>,
    main: Option<String>,
}

/// All .tex files plus a guess at the root document (main.tex wins, else first with \documentclass).
#[tauri::command]
fn list_tex(path: PathBuf) -> TexFiles {
    let mut files = vec![];
    walk_tex(&path, &path, &mut files);
    files.sort();
    let is_root = |f: &String| {
        fs::read_to_string(path.join(f))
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

/// Creates `.cache`, hides it from git status, and lets the webview load files from it.
fn prepare_cache(app: &tauri::AppHandle, path: &Path) -> Result<PathBuf, String> {
    let cache = path.join(".cache");
    fs::create_dir_all(&cache).map_err(|e| e.to_string())?;
    // keep .cache out of `git status` without touching the repo's own .gitignore
    let exclude = path.join(".git/info/exclude");
    let ex = fs::read_to_string(&exclude).unwrap_or_default();
    if !ex.lines().any(|l| l.trim() == "/.cache/") {
        let _ = fs::create_dir_all(exclude.parent().unwrap());
        let sep = if ex.is_empty() || ex.ends_with('\n') { "" } else { "\n" };
        let _ = fs::write(&exclude, format!("{ex}{sep}/.cache/\n"));
    }
    app.asset_protocol_scope().allow_directory(&cache, true).map_err(|e| e.to_string())?;
    Ok(cache)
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
async fn compile(app: tauri::AppHandle, path: PathBuf, main: String, engine: String) -> Result<Build, String> {
    let flag = engine_flag(&engine)?;
    let src = inside(&path, &main)?;
    let cache = prepare_cache(&app, &path)?;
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
async fn build_version(app: tauri::AppHandle, path: PathBuf, sha: String, main: String, engine: String) -> Result<Build, String> {
    if sha.len() != 40 || !sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(format!("bad commit id {sha}")); // it goes on a git command line
    }
    let flag = engine_flag(&engine)?;
    inside(&path, &main)?;
    let cache = prepare_cache(&app, &path)?;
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
    // shortcut: only the last 300 commits of HEAD's history; add paging if projects grow past that
    Ok(walk
        .take(300)
        .filter_map(|id| repo.find_commit(id.ok()?).ok())
        .map(|c| Commit {
            sha: c.id().to_string(),
            summary: String::from_utf8_lossy(c.summary_bytes().unwrap_or_default()).into_owned(),
            author: String::from_utf8_lossy(c.author().name_bytes()).into_owned(),
            time: c.time().seconds(),
        })
        .collect())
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
            rects.extend(parse_synctex(&String::from_utf8_lossy(&out.stdout)));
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
                cur = Some(Rect { page: n as u32, x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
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
            set_tags,
            all_authors
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_urls() {
        assert_eq!(parse_url("https://github.com/a/paper.git").unwrap(), ("github.com".into(), "paper".into()));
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
}
