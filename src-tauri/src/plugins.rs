//! Plugins: a folder with a `plugin.json` and a script, installed under the user's config folder (the same on every
//! system, and writable where the app itself is not: Homebrew, a .deb, Nix's read-only store).
//!
//! The plugin's code never runs here: `src/pluginHost.ts` puts it in a sandboxed frame. What this module does is what
//! the page cannot be trusted with: it fetches and checks the files of the registry, keeps what the user has allowed,
//! and checks every call that touches the project or starts a program against that, a second time after the page.
use crate::programs::{agent_path, can_install_opencode, find, guard, home, install_opencode, on_nixos, run_lines, stop_run, OPENCODE_NIX};
use crate::{cmd, config_path, inputs_hash, load_config, save_atomic, save_text};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    process::Command,
    sync::{Mutex, MutexGuard},
};

/// Where the registry is: `index.json` and, beside it, one folder per plugin. Merged pull requests show up here.
const REGISTRY: &str = "https://raw.githubusercontent.com/EdemBey/overtree/master/plugins";
const MAX_FILES: usize = 40;
const MAX_TOTAL: u64 = 5 << 20;
const MAX_INDEX: u64 = 2 << 20;
const MAX_STORAGE: usize = 1 << 20;
const MAX_TEXT: u64 = 4 << 20; // a project file read or written for a plugin
const MAX_LISTED: usize = 5000;
const API: u32 = 2; // the newest; the ones before are spoken too

/// Held while the plugins' files or state are changed, so two installs cannot meet halfway.
static LOCK: Mutex<()> = Mutex::new(());
fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}
/// The plugin whose program runs now. Only it can stop it: there is one run at a time in all of overtree.
static RUNNER: Mutex<Option<String>> = Mutex::new(None);

// ---- manifest ----

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Manifest {
    pub id: String,
    pub name: String,
    pub version: String,
    pub api: u32,
    pub description: String,
    pub author: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
    pub main: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    /// `bar`: a row over the editor. Without it the plugin has a pane.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub place: Option<String>,
    #[serde(default)]
    pub permissions: Vec<String>,
    /// Names of environment variables the plugin may set on the programs it starts.
    #[serde(default)]
    pub env: Vec<String>,
}

fn id_ok(id: &str) -> bool {
    let b = id.as_bytes();
    (2..=41).contains(&b.len()) && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit()) && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

fn semver_ok(v: &str) -> bool {
    if !v.bytes().all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c)) {
        return false;
    }
    let v = v.split('+').next().unwrap_or("");
    let (core, pre) = v.split_once('-').map_or((v, None), |(c, p)| (c, Some(p)));
    let nums: Vec<&str> = core.split('.').collect();
    nums.len() == 3
        && nums.iter().all(|n| !n.is_empty() && n.len() <= 9 && n.bytes().all(|c| c.is_ascii_digit()) && (*n == "0" || !n.starts_with('0')))
        && pre.is_none_or(|p| p.split('.').all(|i| !i.is_empty()))
}

/// Names Windows will not make a file of, with any extension (`con.js` is the console too).
fn reserved_name(s: &str) -> bool {
    let stem = s.split('.').next().unwrap_or("").to_ascii_uppercase();
    ["CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"].contains(&stem.as_str()) || (stem.len() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem.as_bytes()[3].is_ascii_digit())
}

/// A path inside a plugin's folder: plain names, no `..`, nothing absolute, no backslash, no `:` (a drive letter, or
/// a stream name on Windows), no dotfile, no name Windows reserves. The same rules on every system: a plugin that
/// installs on one installs on all.
fn safe_rel(p: &str) -> bool {
    !p.is_empty()
        && p.len() <= 200
        && p.split('/').all(|s| {
            !s.is_empty() && !s.starts_with('.') && !s.ends_with('.') && !reserved_name(s) && s.bytes().all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c))
        })
}

/// A program as a bare name: found on the PATH, never a path.
fn program_ok(p: &str) -> bool {
    let b = p.as_bytes();
    !b.is_empty() && b.len() <= 64 && b[0].is_ascii_alphanumeric() && b.iter().all(|c| c.is_ascii_alphanumeric() || b"._+-".contains(c)) && !p.contains("..")
}

/// An environment variable a plugin may name: upper case, and none that changes which program or library is loaded.
fn env_ok(n: &str) -> bool {
    let b = n.as_bytes();
    (1..=64).contains(&b.len()) && b[0].is_ascii_uppercase() && b.iter().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || *c == b'_') && n != "PATH" && !n.starts_with("LD_") && !n.starts_with("DYLD_")
}

fn permission_ok(p: &str) -> Result<(), String> {
    match p {
        "project:read" | "project:write" => Ok(()),
        "network" => Err("network is not offered in this version".into()),
        _ => match p.strip_prefix("run:") {
            Some(prog) if program_ok(prog) => Ok(()),
            Some(prog) => Err(format!("run:{prog}: a bare program name is needed, no path")),
            None => Err(format!("unknown permission: {p}")),
        },
    }
}

/// What the manifest asks for, in one list: its permissions and the environment variables it wants to set.
pub fn capabilities(m: &Manifest) -> Vec<String> {
    let all: BTreeSet<String> = m.permissions.iter().cloned().chain(m.env.iter().map(|e| format!("env:{e}"))).collect();
    all.into_iter().collect()
}

pub fn validate(m: &Manifest) -> Result<(), String> {
    if !id_ok(&m.id) {
        return Err(format!("bad id {:?}: lower-case letters, digits and dashes, 2 to 41 characters", m.id));
    }
    if !(1..=API).contains(&m.api) {
        return Err(format!("{}: this OverTree speaks plugin api {API}, the plugin wants {}", m.id, m.api));
    }
    if m.place.as_deref().is_some_and(|p| p != "bar" || m.api < 2) {
        return Err(format!("{}: place can only be bar, with api 2", m.id));
    }
    if !semver_ok(&m.version) {
        return Err(format!("{}: {:?} is not a version like 1.2.3", m.id, m.version));
    }
    for (what, text, max) in [("name", &m.name, 60), ("author", &m.author, 80), ("description", &m.description, 400)] {
        if text.trim().is_empty() || text.chars().count() > max || text.chars().any(|c| c.is_control()) {
            return Err(format!("{}: {what} is empty, too long or has control characters", m.id));
        }
    }
    if m.homepage.as_deref().is_some_and(|h| !h.starts_with("https://") || h.len() > 200 || h.chars().any(|c| c.is_whitespace() || c.is_control())) {
        return Err(format!("{}: homepage must be an https:// link", m.id));
    }
    for (what, p) in [("main", Some(&m.main)), ("style", m.style.as_ref())] {
        if p.is_some_and(|p| !safe_rel(p)) {
            return Err(format!("{}: {what} is not a safe path inside the plugin", m.id));
        }
    }
    let mut seen = BTreeSet::new();
    for p in &m.permissions {
        permission_ok(p)?;
        if !seen.insert(p) {
            return Err(format!("{}: permission {p} is listed twice", m.id));
        }
    }
    if m.env.len() > 16 || m.env.iter().any(|e| !env_ok(e)) {
        return Err(format!("{}: env names are upper case, at most 16, never PATH, LD_* or DYLD_*", m.id));
    }
    Ok(())
}

// ---- the registry ----

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct FileEntry {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Entry {
    #[serde(flatten)]
    pub manifest: Manifest,
    pub files: Vec<FileEntry>,
}

#[derive(Deserialize)]
struct Index {
    plugins: Vec<Entry>,
}

fn validate_entry(e: &Entry) -> Result<(), String> {
    validate(&e.manifest)?;
    let id = &e.manifest.id;
    if e.files.is_empty() || e.files.len() > MAX_FILES {
        return Err(format!("{id}: {} files (1 to {MAX_FILES} are allowed)", e.files.len()));
    }
    let (mut paths, mut folded) = (BTreeSet::new(), BTreeSet::new());
    for f in &e.files {
        let hex = f.sha256.len() == 64 && f.sha256.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c));
        // letter case aside: macOS and Windows would put two such files into one
        if !safe_rel(&f.path) || !hex || !paths.insert(f.path.as_str()) || !folded.insert(f.path.to_ascii_lowercase()) {
            return Err(format!("{id}: bad file entry {}", f.path));
        }
    }
    if e.files.iter().map(|f| f.size).sum::<u64>() > MAX_TOTAL {
        return Err(format!("{id}: more than {} MB", MAX_TOTAL >> 20));
    }
    for need in ["plugin.json", e.manifest.main.as_str()].into_iter().chain(e.manifest.style.as_deref()) {
        if !paths.contains(need) {
            return Err(format!("{id}: {need} is not among the files"));
        }
    }
    Ok(())
}

/// The registry's list; an entry that does not pass is left out, not trusted halfway.
fn registry(get: &dyn Fn(&str, u64) -> Result<Vec<u8>, String>) -> Result<Vec<Entry>, String> {
    let bytes = get(&format!("{REGISTRY}/index.json"), MAX_INDEX)?;
    let index: Index = serde_json::from_slice(&bytes).map_err(|e| format!("the plugin list was not understood: {e}"))?;
    Ok(index.plugins.into_iter().filter(|e| validate_entry(e).is_ok()).collect())
}

/// One file over HTTPS with curl, like the update check: a generic User-Agent, no cookies, a time and a size limit.
fn curl(url: &str, max: u64) -> Result<Vec<u8>, String> {
    let out = cmd("curl")
        .args(["-sS", "--fail", "--proto", "=https", "--max-time", "30", "--max-filesize", &max.to_string(), "-H", "User-Agent: overtree", url])
        .output()
        .map_err(|e| format!("cannot run curl: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    if out.stdout.len() as u64 > max {
        return Err("the file is bigger than the list said".into());
    }
    Ok(out.stdout)
}

fn sha_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

// ---- what is installed, and what the user allowed ----

#[derive(Serialize, Deserialize, Default)]
struct State {
    #[serde(default)]
    enabled: BTreeMap<String, bool>,
    /// What the user said yes to, per plugin: the permissions and `env:NAME`s of `capabilities`.
    #[serde(default)]
    granted: BTreeMap<String, Vec<String>>,
    /// Plugins loaded from a folder of the developer's own, by id.
    #[serde(default)]
    dev: BTreeMap<String, PathBuf>,
}

fn state_file(base: &Path) -> PathBuf {
    base.join("plugins-state.json") // a file of its own: config.toml stays the project list
}
fn load_state(base: &Path) -> State {
    fs::read_to_string(state_file(base)).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or_default()
}
fn save_state(base: &Path, st: &State) -> Result<(), String> {
    fs::create_dir_all(base).map_err(|e| e.to_string())?;
    save_atomic(&state_file(base), &serde_json::to_string_pretty(st).map_err(|e| e.to_string())?)
}
fn plugins_dir(base: &Path) -> PathBuf {
    base.join("plugins")
}

/// `plugin.json` of a folder, checked.
fn read_manifest(dir: &Path) -> Result<Manifest, String> {
    let file = dir.join("plugin.json");
    if fs::metadata(&file).map_err(|e| format!("no plugin.json: {e}"))?.len() > 64 << 10 {
        return Err("plugin.json is too big".into());
    }
    let m: Manifest = serde_json::from_str(&fs::read_to_string(&file).map_err(|e| e.to_string())?).map_err(|e| format!("plugin.json: {e}"))?;
    validate(&m)?;
    Ok(m)
}

/// Where plugin `id`'s files are: its own folder, or the developer's.
fn dir_of(base: &Path, st: &State, id: &str) -> Result<PathBuf, String> {
    if !id_ok(id) {
        return Err(format!("bad id {id:?}"));
    }
    match st.dev.get(id) {
        Some(d) => Ok(d.clone()),
        None => Ok(plugins_dir(base).join(id)),
    }
}

#[derive(Serialize, Debug)]
pub struct Installed {
    id: String,
    manifest: Option<Manifest>,
    enabled: bool,
    granted: Vec<String>,
    /// Loaded from the developer's own folder: nobody reviewed it.
    dev: bool,
    path: Option<String>,
    error: Option<String>,
}

fn installed_one(st: &State, id: &str, dir: &Path, dev: bool) -> Installed {
    let (manifest, error) = match read_manifest(dir) {
        Ok(m) if m.id == id => (Some(m), None),
        Ok(m) => (None, Some(format!("its folder is called {id}, its plugin.json says {}", m.id))),
        Err(e) => (None, Some(e)),
    };
    Installed {
        id: id.into(),
        manifest,
        enabled: st.enabled.get(id).copied().unwrap_or(false) && error.is_none(),
        granted: st.granted.get(id).cloned().unwrap_or_default(),
        dev,
        path: dev.then(|| dir.display().to_string().trim_start_matches(r"\\?\").to_string()), // Windows' long form is noise to read
        error,
    }
}

fn list_installed(base: &Path) -> Vec<Installed> {
    let st = load_state(base);
    let mut out: Vec<Installed> = vec![];
    let names = fs::read_dir(plugins_dir(base)).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir()));
    for e in names {
        let id = e.file_name().to_string_lossy().into_owned();
        if id_ok(&id) && !st.dev.contains_key(&id) {
            out.push(installed_one(&st, &id, &e.path(), false)); // a dot folder is a half-made install: not listed
        }
    }
    out.extend(st.dev.iter().map(|(id, d)| installed_one(&st, id, d, true)));
    out.sort_by(|a, b| a.id.cmp(&b.id));
    out
}

/// The user must have said yes to everything the plugin asks for: before (`granted`) or now (`accept`).
fn consent(wanted: &[String], granted: &[String], accept: &[String]) -> Result<(), String> {
    let missing: Vec<&str> = wanted.iter().filter(|c| !granted.contains(c) && !accept.contains(c)).map(|s| s.as_str()).collect();
    if missing.is_empty() { Ok(()) } else { Err(format!("CONSENT: {}", missing.join(", "))) }
}

/// Downloads, checks and puts in place the plugin of `entry`. Everything is fetched into a folder beside the target
/// and checked before anything of the old version is touched: a failure leaves the old version as it was.
fn install(base: &Path, entry: &Entry, accept: &[String], get: &dyn Fn(&str, u64) -> Result<Vec<u8>, String>) -> Result<Installed, String> {
    validate_entry(entry)?;
    let _lock = lock();
    let id = &entry.manifest.id;
    let mut st = load_state(base);
    if st.dev.contains_key(id) {
        return Err(format!("{id} is loaded from a folder of your own: remove that first"));
    }
    let wanted = capabilities(&entry.manifest);
    consent(&wanted, st.granted.get(id).map_or(&[][..], |g| g), accept)?;

    let root = plugins_dir(base);
    fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    let (tmp, target, old) = (root.join(format!(".new-{id}")), root.join(id), root.join(format!(".old-{id}")));
    let _ = fs::remove_dir_all(&tmp);
    let fetched = (|| -> Result<(), String> {
        for f in &entry.files {
            let bytes = get(&format!("{REGISTRY}/{id}/{}", f.path), f.size)?;
            if bytes.len() as u64 != f.size || sha_hex(&bytes) != f.sha256 {
                return Err(format!("{} does not match the list (size or checksum): not installed", f.path));
            }
            let to = tmp.join(&f.path);
            fs::create_dir_all(to.parent().unwrap()).map_err(|e| e.to_string())?;
            fs::write(&to, bytes).map_err(|e| e.to_string())?;
        }
        // the manifest the code will be held to is the one in the files, and it must be the one the list showed
        if read_manifest(&tmp)? != entry.manifest {
            return Err("plugin.json does not say what the list says: not installed".into());
        }
        Ok(())
    })();
    if let Err(e) = fetched {
        let _ = fs::remove_dir_all(&tmp);
        return Err(e);
    }
    let _ = fs::remove_dir_all(&old);
    let had = target.exists();
    if had {
        fs::rename(&target, &old).map_err(|e| e.to_string())?;
    }
    if let Err(e) = fs::rename(&tmp, &target) {
        if had {
            let _ = fs::rename(&old, &target);
        }
        let _ = fs::remove_dir_all(&tmp);
        return Err(e.to_string());
    }
    let _ = fs::remove_dir_all(&old);
    st.granted.insert(id.clone(), wanted);
    st.enabled.entry(id.clone()).or_insert(true);
    save_state(base, &st)?;
    Ok(installed_one(&st, id, &target, false))
}

fn remove(base: &Path, id: &str) -> Result<(), String> {
    let _lock = lock();
    let mut st = load_state(base);
    let dir = dir_of(base, &st, id)?;
    if st.dev.remove(id).is_none() {
        fs::remove_dir_all(&dir).or_else(|e| if e.kind() == std::io::ErrorKind::NotFound { Ok(()) } else { Err(e) }).map_err(|e| e.to_string())?;
    }
    st.enabled.remove(id);
    st.granted.remove(id);
    save_state(base, &st)?;
    let _ = fs::remove_file(base.join("plugin-data").join(format!("{id}.json")));
    Ok(())
}

/// A developer's folder, looked at: what it asks for, before anything is allowed.
fn peek(dir: &Path) -> Result<Manifest, String> {
    let m = read_manifest(dir)?;
    let root = fs::canonicalize(dir).map_err(|e| e.to_string())?;
    let mut total = 0;
    for rel in [Some(&m.main), m.style.as_ref()].into_iter().flatten() {
        let real = fs::canonicalize(dir.join(rel)).map_err(|e| format!("{rel}: {e}"))?;
        if !real.starts_with(&root) || !real.is_file() {
            return Err(format!("{rel} is not a file inside the plugin's folder"));
        }
        total += fs::metadata(&real).map_err(|e| e.to_string())?.len();
    }
    if total > MAX_TOTAL {
        return Err(format!("more than {} MB", MAX_TOTAL >> 20));
    }
    Ok(m)
}

fn load_dev(base: &Path, dir: &Path, accept: &[String]) -> Result<Installed, String> {
    let _lock = lock();
    let m = peek(dir)?;
    let mut st = load_state(base);
    if plugins_dir(base).join(&m.id).exists() {
        return Err(format!("{} is installed from the list: remove it first", m.id));
    }
    let wanted = capabilities(&m);
    consent(&wanted, st.granted.get(&m.id).map_or(&[][..], |g| g), accept)?;
    let dir = fs::canonicalize(dir).map_err(|e| e.to_string())?;
    st.dev.insert(m.id.clone(), dir.clone());
    st.granted.insert(m.id.clone(), wanted);
    st.enabled.entry(m.id.clone()).or_insert(true);
    save_state(base, &st)?;
    Ok(installed_one(&st, &m.id, &dir, true))
}

#[derive(Serialize)]
pub struct Source {
    manifest: Manifest,
    main: String,
    style: Option<String>,
}

/// The code and style of an enabled plugin, as they are on disk now (a developer's plugin is read again at each call).
fn source(base: &Path, id: &str) -> Result<Source, String> {
    let st = load_state(base);
    if !st.enabled.get(id).copied().unwrap_or(false) {
        return Err(format!("{id} is off"));
    }
    let dir = dir_of(base, &st, id)?;
    let manifest = peek(&dir)?;
    let read = |rel: &str| fs::read_to_string(dir.join(rel)).map_err(|e| format!("{rel}: {e}"));
    Ok(Source { main: read(&manifest.main)?, style: manifest.style.as_deref().map(read).transpose()?, manifest })
}

/// The manifest of an enabled plugin, if the user allowed `need` and the manifest still asks for it. The host page
/// checks this too; this is the check that does not depend on the page being right.
fn authorize(base: &Path, id: &str, need: &str) -> Result<Manifest, String> {
    let st = load_state(base);
    if !st.enabled.get(id).copied().unwrap_or(false) {
        return Err(format!("{id} is off"));
    }
    let m = read_manifest(&dir_of(base, &st, id)?)?;
    if m.id == id && capabilities(&m).iter().any(|c| c == need) && st.granted.get(id).is_some_and(|g| g.iter().any(|c| c == need)) {
        Ok(m)
    } else {
        Err(format!("{id} was not allowed to {need}"))
    }
}

// ---- the project's files, as far as a plugin may see them ----

/// Names a plugin never reaches, however it asks: git's own, and what overtree makes.
fn hidden(rel: &Path) -> bool {
    let mut parts = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned());
    parts.clone().any(|p| p == ".git") || parts.next().is_some_and(|p| [".overtree", ".cache", "builds"].contains(&p.as_str()))
}

/// `rel` inside `project`, with links followed and the answer checked again: a link in a project cannot lead a
/// plugin out of it, or into what is hidden.
fn resolve(project: &Path, rel: &str, must_exist: bool) -> Result<PathBuf, String> {
    let r = Path::new(rel);
    if rel.is_empty() || rel.contains('\0') || !r.components().all(|c| matches!(c, std::path::Component::Normal(_))) || hidden(r) {
        return Err(format!("bad path: {rel}"));
    }
    let root = fs::canonicalize(project).map_err(|e| e.to_string())?;
    let file = project.join(r);
    let real = match fs::canonicalize(&file) {
        Ok(p) => p,
        Err(_) if !must_exist => {
            let parent = fs::canonicalize(file.parent().ok_or("bad path")?).map_err(|_| format!("no such folder for {rel}"))?;
            parent.join(file.file_name().ok_or("bad path")?)
        }
        Err(e) => return Err(format!("{rel}: {e}")),
    };
    match real.strip_prefix(&root) {
        Ok(inner) if !hidden(inner) => Ok(real),
        _ => Err(format!("bad path: {rel}")),
    }
}

fn list_files(project: &Path) -> Vec<String> {
    fn walk(dir: &Path, root: &Path, out: &mut Vec<String>) {
        let Ok(rd) = fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let Ok(kind) = e.file_type() else { continue }; // links are not followed: no loops, no way out
            let rel = e.path().strip_prefix(root).unwrap().to_path_buf();
            if out.len() >= MAX_LISTED || crate::skipped(&e.file_name().to_string_lossy(), dir == root) {
                continue;
            }
            if kind.is_dir() {
                walk(&e.path(), root, out);
            } else if kind.is_file() {
                out.push(rel.to_string_lossy().replace('\\', "/"));
            }
        }
    }
    let mut out = vec![];
    walk(project, project, &mut out);
    out
}

fn read_text(project: &Path, rel: &str) -> Result<String, String> {
    let real = resolve(project, rel, true)?;
    if fs::metadata(&real).map_err(|e| e.to_string())?.len() > MAX_TEXT {
        return Err(format!("{rel} is bigger than {} MB", MAX_TEXT >> 20));
    }
    fs::read_to_string(real).map_err(|e| format!("{rel}: {e}"))
}

fn read_picture(project: &Path, rel: &str) -> Result<Vec<u8>, String> {
    let real = resolve(project, rel, true)?;
    if !real.extension().is_some_and(|x| ["png", "jpg", "jpeg", "gif", "webp", "svg"].iter().any(|p| x.eq_ignore_ascii_case(p))) {
        return Err(format!("{rel} is not a picture"));
    }
    if fs::metadata(&real).map_err(|e| e.to_string())?.len() > 20 << 20 {
        return Err(format!("{rel} is bigger than 20 MB"));
    }
    fs::read(real).map_err(|e| format!("{rel}: {e}"))
}

fn write_text(project: &Path, rel: &str, text: String) -> Result<(), String> {
    if text.len() as u64 > MAX_TEXT {
        return Err(format!("more than {} MB", MAX_TEXT >> 20));
    }
    resolve(project, rel, false)?;
    save_text(project.to_path_buf(), rel.to_string(), text, None) // the same write as the editor's: atomic, git-aware
}

/// Only a project the app knows: the page names the folder, and a plugin must not widen that.
pub(crate) fn known_project(path: &Path) -> Result<(), String> {
    if load_config()?.projects.iter().any(|p| p.path == path) { Ok(()) } else { Err("unknown project".into()) }
}

// ---- running a program ----

/// The command to start for `program` in `project` (and the one allowed), or why not.
fn prepare(base: &Path, id: &str, project: &Path, program: &str, args: &[String], env: &BTreeMap<String, String>) -> Result<Command, String> {
    if !program_ok(program) {
        return Err(format!("{program}: a bare program name is needed, no path"));
    }
    let m = authorize(base, id, &format!("run:{program}"))?;
    if args.len() > 1000 || args.iter().any(|a| a.len() > 1 << 16 || a.contains('\0')) {
        return Err("too many or too long arguments".into());
    }
    for (k, v) in env {
        if !env_ok(k) || !m.env.contains(k) || !st_granted(base, id, &format!("env:{k}")) {
            return Err(format!("{id} may not set {k}"));
        }
        if v.len() > 8192 || v.contains('\0') {
            return Err(format!("the value of {k} is too long"));
        }
    }
    let path = agent_path();
    let exe = find(program, &path).ok_or_else(|| format!("{program} is not installed (or not on the PATH)"))?;
    let mut c = cmd(exe.to_str().ok_or("bad path")?);
    c.args(args).current_dir(project).env("PATH", path).envs(env);
    guard(program, project, &mut c)?; // after the plugin's own settings: these stand
    Ok(c)
}
fn st_granted(base: &Path, id: &str, cap: &str) -> bool {
    load_state(base).granted.get(id).is_some_and(|g| g.iter().any(|c| c == cap))
}

#[derive(Serialize)]
pub struct RunResult {
    /// 0 when the program ended well; 1 when it ended with an error (its exact exit code is not passed on).
    code: i32,
    stderr: String,
    stopped: bool,
    /// For a run that edits: whether the project's files are not what they were before it (the user's typing meanwhile counts too).
    changed: bool,
}

/// One of the programs a plugin may start, as it is on this computer.
#[derive(Serialize)]
pub struct Program {
    name: String,
    /// Where it is; none if it is not installed.
    path: Option<String>,
    /// overtree can install it (`plugin_install_program`).
    installable: bool,
    /// What the user can type to install it, where overtree cannot.
    command: Option<&'static str>,
}

// ---- storage ----

fn storage_file(base: &Path, id: &str) -> Result<PathBuf, String> {
    if !id_ok(id) {
        return Err(format!("bad id {id:?}"));
    }
    Ok(base.join("plugin-data").join(format!("{id}.json")))
}
fn storage_get(base: &Path, id: &str) -> Result<String, String> {
    Ok(fs::read_to_string(storage_file(base, id)?).unwrap_or_else(|_| "{}".into()))
}
fn storage_set(base: &Path, id: &str, json: &str) -> Result<(), String> {
    if json.len() > MAX_STORAGE {
        return Err(format!("a plugin may keep {} MB at most", MAX_STORAGE >> 20));
    }
    if !serde_json::from_str::<serde_json::Value>(json).is_ok_and(|v| v.is_object()) {
        return Err("storage is one JSON object".into());
    }
    let file = storage_file(base, id)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e| e.to_string())?;
    save_atomic(&file, json)
}

// ---- the commands ----

fn base() -> Result<PathBuf, String> {
    Ok(config_path()?.parent().ok_or("no config folder")?.to_path_buf())
}

#[tauri::command]
pub fn plugins_installed() -> Result<Vec<Installed>, String> {
    Ok(list_installed(&base()?))
}

/// The registry's list. An error is "offline" or a broken list; the page then shows only what is installed.
#[tauri::command]
pub async fn plugins_registry() -> Result<Vec<Entry>, String> {
    tauri::async_runtime::spawn_blocking(|| registry(&curl)).await.map_err(|e| e.to_string())?
}

/// Installs or updates `id` from the registry. `accept`: what the user said yes to now; anything the plugin asks for
/// beyond what was allowed before and is not in it stops the install with an error that starts with `CONSENT:`.
#[tauri::command]
pub async fn plugin_install(id: String, accept: Vec<String>) -> Result<Installed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let entry = registry(&curl)?.into_iter().find(|e| e.manifest.id == id).ok_or_else(|| format!("{id} is not in the list"))?; // the list is read again: the page's copy is not trusted
        install(&base()?, &entry, &accept, &curl)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn plugin_remove(id: String) -> Result<(), String> {
    remove(&base()?, &id)
}

#[tauri::command]
pub fn plugin_set_enabled(id: String, enabled: bool) -> Result<(), String> {
    let _lock = lock();
    let base = base()?;
    let mut st = load_state(&base);
    if !st.granted.contains_key(&id) {
        return Err(format!("{id} is not installed"));
    }
    st.enabled.insert(id, enabled);
    save_state(&base, &st)
}

/// What the folder at `path` asks for, before it is loaded.
#[tauri::command]
pub fn plugin_peek(path: PathBuf) -> Result<Manifest, String> {
    peek(&path)
}

#[tauri::command]
pub fn plugin_load_dev(path: PathBuf, accept: Vec<String>) -> Result<Installed, String> {
    load_dev(&base()?, &path, &accept)
}

#[tauri::command]
pub fn plugin_source(id: String) -> Result<Source, String> {
    source(&base()?, &id)
}

/// The SHA-256 of a text, for the policy of a plugin's page: not every web view gives the page `crypto.subtle`.
#[tauri::command]
pub fn sha256_hex(text: String) -> String {
    sha_hex(text.as_bytes())
}

#[tauri::command(async)]
pub fn plugin_files(id: String, path: PathBuf) -> Result<Vec<String>, String> {
    authorize(&base()?, &id, "project:read")?;
    known_project(&path)?;
    Ok(list_files(&path))
}

#[tauri::command]
pub fn plugin_read(id: String, path: PathBuf, rel: String) -> Result<String, String> {
    authorize(&base()?, &id, "project:read")?;
    known_project(&path)?;
    read_text(&path, &rel)
}

/// A picture of the project, for the plugin's own page. The page shows it in an `<img>`, where an SVG runs nothing.
#[tauri::command(async)]
pub fn plugin_picture(id: String, path: PathBuf, rel: String) -> Result<tauri::ipc::Response, String> {
    authorize(&base()?, &id, "project:read")?;
    known_project(&path)?;
    read_picture(&path, &rel).map(tauri::ipc::Response::new)
}

#[tauri::command]
pub fn plugin_write(id: String, path: PathBuf, rel: String, text: String) -> Result<(), String> {
    authorize(&base()?, &id, "project:write")?;
    known_project(&path)?;
    write_text(&path, &rel, text)
}

/// Starts `program` in the project's folder, giving each line it prints to `on_line`. `edits`: it is there to change the
/// project's files, and the answer says whether it did.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn plugin_run(id: String, path: PathBuf, program: String, args: Vec<String>, stdin: String, env: BTreeMap<String, String>, edits: bool, on_line: tauri::ipc::Channel<String>) -> Result<RunResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let base = base()?;
        known_project(&path)?;
        if stdin.len() > 4 << 20 {
            return Err("too much input".into());
        }
        if edits {
            authorize(&base, &id, "project:write")?;
        }
        let c = prepare(&base, &id, &path, &program, &args, &env)?;
        {
            let mut now = RUNNER.lock().unwrap_or_else(|e| e.into_inner());
            if now.is_some() {
                return Err("A plugin is already running a program".into());
            }
            *now = Some(id);
        }
        let before = edits.then(|| inputs_hash(&path, ""));
        let end = run_lines(c, stdin, |l| drop(on_line.send(l)));
        *RUNNER.lock().unwrap_or_else(|e| e.into_inner()) = None;
        let changed = before.is_some_and(|b| b != inputs_hash(&path, ""));
        Ok(match end {
            Ok(()) => RunResult { code: 0, stderr: String::new(), stopped: false, changed },
            Err(e) if e == "Stopped" => RunResult { code: 1, stderr: String::new(), stopped: true, changed },
            Err(e) => RunResult { code: 1, stderr: e, stopped: false, changed },
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ends the program this plugin started; another plugin's is not its to end.
#[tauri::command]
pub fn plugin_stop(id: String) {
    if RUNNER.lock().unwrap_or_else(|e| e.into_inner()).as_deref() == Some(id.as_str()) {
        stop_run();
    }
}

/// The programs this plugin was allowed to start, and which are here.
#[tauri::command]
pub fn plugin_programs(id: String) -> Result<Vec<Program>, String> {
    let base = base()?;
    let m = read_manifest(&dir_of(&base, &load_state(&base), &id)?)?;
    let path = agent_path();
    let names = m.permissions.iter().filter(|p| authorize(&base, &id, p).is_ok()).filter_map(|p| p.strip_prefix("run:"));
    Ok(names
        .map(|n| {
            let (at, opencode) = (find(n, &path).map(|p| p.display().to_string()), n == "opencode");
            Program { name: n.into(), installable: at.is_none() && opencode && can_install_opencode(), command: (at.is_none() && opencode && on_nixos()).then_some(OPENCODE_NIX), path: at }
        })
        .collect())
}

/// Installs a program the plugin may start; the page has asked the user. Returns where it is.
#[tauri::command]
pub async fn plugin_install_program(id: String, program: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        authorize(&base()?, &id, &format!("run:{program}"))?;
        match program.as_str() {
            "opencode" => install_opencode(&home().ok_or("no home folder")?).map(|p| p.display().to_string()),
            _ => Err(format!("OverTree cannot install {program}")),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn plugin_storage_get(id: String) -> Result<String, String> {
    storage_get(&base()?, &id)
}

#[tauri::command]
pub fn plugin_storage_set(id: String, json: String) -> Result<(), String> {
    storage_set(&base()?, &id, &json)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(id: &str, version: &str, permissions: &[&str]) -> Manifest {
        Manifest {
            id: id.into(),
            name: "Words".into(),
            version: version.into(),
            api: 1,
            description: "Counts".into(),
            author: "A. Person".into(),
            homepage: None,
            main: "main.js".into(),
            style: None,
            place: None,
            permissions: permissions.iter().map(|s| s.to_string()).collect(),
            env: vec![],
        }
    }

    /// A temporary folder of its own per test.
    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("overtree-plugins-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    /// An entry for `m` and a stand-in for the network that serves its files.
    fn entry(m: &Manifest, main: &str) -> (Entry, BTreeMap<String, Vec<u8>>) {
        let json = serde_json::to_vec(m).unwrap();
        let served: BTreeMap<String, Vec<u8>> = [("plugin.json".to_string(), json), ("main.js".to_string(), main.as_bytes().to_vec())].into();
        let files = served.iter().map(|(p, b)| FileEntry { path: p.clone(), size: b.len() as u64, sha256: sha_hex(b) }).collect();
        (Entry { manifest: m.clone(), files }, served)
    }
    fn serve(served: &BTreeMap<String, Vec<u8>>) -> impl Fn(&str, u64) -> Result<Vec<u8>, String> + '_ {
        move |url, _| served.get(url.rsplit('/').next().unwrap()).cloned().ok_or_else(|| "404".to_string())
    }

    #[test]
    fn paths_inside_a_plugin_are_plain() {
        for ok in ["main.js", "a/b.css", "dist/main-1.0.js"] {
            assert!(safe_rel(ok), "{ok}");
        }
        for bad in ["", "../x", "a/../x", "/etc/passwd", "a\\b", ".hidden", "a/.env", "C:/x", "a//b", "a/", "a.", "sp ace", "ä.js", "./a", "main.js:stream", "CON", "con.js", "a/Nul.txt", "com1.js", "LPT9", "x/aux"] {
            assert!(!safe_rel(bad), "{bad}");
        }
        assert!(safe_rel("console.js") && safe_rel("com10.js") && safe_rel("a/com.js"), "only the exact reserved names");
        assert!(program_ok("latexmk") && program_ok("python3.12") && !program_ok("/bin/sh") && !program_ok("..") && !program_ok("a b") && !program_ok("-x") && !program_ok(""));
        assert!(env_ok("ANTHROPIC_API_KEY") && !env_ok("PATH") && !env_ok("LD_PRELOAD") && !env_ok("DYLD_INSERT_LIBRARIES") && !env_ok("lower"));
    }

    #[test]
    fn a_manifest_that_asks_too_much_or_wrongly_is_refused() {
        assert!(validate(&manifest("word-count", "1.0.0", &["project:read", "run:latexmk"])).is_ok());
        let bad = |f: &dyn Fn(&mut Manifest)| {
            let mut m = manifest("word-count", "1.0.0", &["project:read"]);
            f(&mut m);
            assert!(validate(&m).is_err(), "{m:?}");
        };
        bad(&|m| m.id = "Word".into());
        bad(&|m| m.id = "-a".into());
        bad(&|m| m.id = "a".into());
        bad(&|m| m.version = "1.0".into());
        bad(&|m| m.version = "01.0.0".into());
        bad(&|m| m.api = 0);
        bad(&|m| m.api = 3);
        bad(&|m| m.place = Some("bar".into())); // of api 2, and this is 1
        bad(&|m| (m.api, m.place) = (2, Some("top".into())));
        bad(&|m| m.main = "../main.js".into());
        bad(&|m| m.style = Some("/x.css".into()));
        bad(&|m| m.permissions.push("network".into()));
        bad(&|m| m.permissions.push("run:/bin/sh".into()));
        bad(&|m| m.permissions.push("run:".into()));
        bad(&|m| m.permissions.push("project:read".into()));
        bad(&|m| m.permissions.push("root".into()));
        bad(&|m| m.env = vec!["PATH".into()]);
        bad(&|m| m.env = vec!["LD_PRELOAD".into()]);
        bad(&|m| m.homepage = Some("http://x.example".into()));
        bad(&|m| m.name = " ".into());
        assert!(semver_ok("1.2.3-beta.1+build5") && !semver_ok("1.2.3.4") && !semver_ok("v1.2.3") && !semver_ok("1.2.3-"));
    }

    #[test]
    fn a_list_entry_is_checked_before_it_is_trusted() {
        let (mut e, _) = entry(&manifest("word-count", "1.0.0", &[]), "x");
        assert!(validate_entry(&e).is_ok());
        let good = e.clone();
        e.files[0].path = "../x".into();
        assert!(validate_entry(&e).is_err());
        let mut e = good.clone();
        e.files[0].sha256 = "ABC".into();
        assert!(validate_entry(&e).is_err());
        let mut e = good.clone();
        e.files.pop(); // main.js is not among the files
        assert!(validate_entry(&e).is_err());
        let mut e = good.clone();
        e.files = (0..41).map(|i| FileEntry { path: format!("f{i}.js"), size: 1, sha256: "0".repeat(64) }).collect();
        assert!(validate_entry(&e).is_err());
        let mut e = good;
        e.files[0].size = MAX_TOTAL;
        e.files[1].size = 1;
        assert!(validate_entry(&e).is_err());
    }

    #[test]
    fn a_failed_update_leaves_the_old_version_working() {
        let base = scratch("update");
        let old = manifest("word-count", "1.0.0", &["project:read"]);
        let (e1, served1) = entry(&old, "console.log(1)");
        let got = install(&base, &e1, &["project:read".into()], &serve(&served1)).unwrap();
        assert!(got.enabled && got.granted == ["project:read"]);

        // the file on the server is not the one the list vouches for
        let new = manifest("word-count", "1.1.0", &["project:read"]);
        let (e2, mut served2) = entry(&new, "console.log(2)");
        served2.insert("main.js".into(), b"console.log('evil')".to_vec());
        let err = install(&base, &e2, &[], &serve(&served2)).unwrap_err();
        assert!(err.contains("checksum"), "{err}");
        assert_eq!(read_manifest(&plugins_dir(&base).join("word-count")).unwrap().version, "1.0.0");
        assert_eq!(fs::read_to_string(plugins_dir(&base).join("word-count/main.js")).unwrap(), "console.log(1)");
        let leftovers: Vec<_> = fs::read_dir(plugins_dir(&base)).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(leftovers, ["word-count"], "no half-made folder is left");

        // a file that is too short, and a plugin.json that asks for more than the list showed
        let (e2, mut short) = entry(&new, "console.log(2)");
        short.insert("main.js".into(), b"console".to_vec());
        assert!(install(&base, &e2, &[], &serve(&short)).is_err());
        let (e2, mut sneaky) = entry(&new, "console.log(2)");
        let greedy = manifest("word-count", "1.1.0", &["project:read", "project:write"]);
        let json = serde_json::to_vec(&greedy).unwrap();
        sneaky.insert("plugin.json".into(), json.clone());
        let mut e2 = e2;
        e2.files[0] = FileEntry { path: "plugin.json".into(), size: json.len() as u64, sha256: sha_hex(&json) };
        assert!(install(&base, &e2, &[], &serve(&sneaky)).unwrap_err().contains("plugin.json"));
        assert_eq!(read_manifest(&plugins_dir(&base).join("word-count")).unwrap().version, "1.0.0");

        // the good update goes through, and keeps the switch as the user left it
        plugin_off(&base, "word-count");
        let (e2, served2) = entry(&new, "console.log(2)");
        let got = install(&base, &e2, &[], &serve(&served2)).unwrap();
        assert_eq!(got.manifest.unwrap().version, "1.1.0");
        assert!(!got.enabled);
        let _ = fs::remove_dir_all(&base);
    }

    fn plugin_off(base: &Path, id: &str) {
        let mut st = load_state(base);
        st.enabled.insert(id.into(), false);
        save_state(base, &st).unwrap();
    }

    #[test]
    fn an_update_that_wants_more_is_asked_about() {
        let base = scratch("consent");
        let (e1, s1) = entry(&manifest("word-count", "1.0.0", &["project:read"]), "a");
        assert!(install(&base, &e1, &[], &serve(&s1)).unwrap_err().starts_with("CONSENT: project:read"));
        assert!(!plugins_dir(&base).join("word-count").exists());
        install(&base, &e1, &["project:read".into()], &serve(&s1)).unwrap();

        let (e2, s2) = entry(&manifest("word-count", "2.0.0", &["project:read", "project:write", "run:latexmk"]), "b");
        let err = install(&base, &e2, &[], &serve(&s2)).unwrap_err();
        assert_eq!(err, "CONSENT: project:write, run:latexmk");
        assert_eq!(read_manifest(&plugins_dir(&base).join("word-count")).unwrap().version, "1.0.0");
        // answering for one of two is not enough
        assert!(install(&base, &e2, &["project:write".into()], &serve(&s2)).is_err());
        install(&base, &e2, &["project:write".into(), "run:latexmk".into()], &serve(&s2)).unwrap();
        assert_eq!(load_state(&base).granted["word-count"], ["project:read", "project:write", "run:latexmk"]);
        // an update that asks for less takes the rest away
        let (e3, s3) = entry(&manifest("word-count", "2.1.0", &["project:read"]), "c");
        install(&base, &e3, &[], &serve(&s3)).unwrap();
        assert_eq!(load_state(&base).granted["word-count"], ["project:read"]);
        remove(&base, "word-count").unwrap();
        assert!(list_installed(&base).is_empty() && load_state(&base).granted.is_empty());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn only_what_was_allowed_is_allowed() {
        let base = scratch("auth");
        let mut m = manifest("runner", "1.0.0", &["project:read", "run:latexmk"]);
        m.env = vec!["MY_KEY".into()];
        let (e, s) = entry(&m, "x");
        install(&base, &e, &["project:read".into(), "run:latexmk".into(), "env:MY_KEY".into()], &serve(&s)).unwrap();
        assert!(authorize(&base, "runner", "project:read").is_ok());
        assert!(authorize(&base, "runner", "run:latexmk").is_ok());
        assert!(authorize(&base, "runner", "project:write").is_err(), "not asked for");
        assert!(authorize(&base, "runner", "run:sh").is_err());
        assert!(authorize(&base, "other", "project:read").is_err(), "not installed");
        assert!(authorize(&base, "../x", "project:read").is_err());

        // the manifest on disk is changed to ask for more: it is not granted by that
        let mut greedy = m.clone();
        greedy.permissions.push("project:write".into());
        fs::write(plugins_dir(&base).join("runner/plugin.json"), serde_json::to_vec(&greedy).unwrap()).unwrap();
        assert!(authorize(&base, "runner", "project:write").is_err());

        // programs: a path, a program not allowed, an env name the manifest does not declare
        let proj = scratch("auth-project");
        let none = BTreeMap::new();
        let bad = |program: &str, env: &BTreeMap<String, String>| prepare(&base, "runner", &proj, program, &[], env).is_err();
        assert!(bad("/bin/sh", &none) && bad("sh", &none) && bad("../latexmk", &none));
        assert!(bad("latexmk", &[("OTHER".to_string(), "1".to_string())].into()));
        assert!(bad("latexmk", &[("PATH".to_string(), "/tmp".to_string())].into()));
        // switched off, nothing is allowed
        plugin_off(&base, "runner");
        assert!(authorize(&base, "runner", "project:read").is_err());
        assert!(source(&base, "runner").is_err());
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&proj);
    }

    #[test]
    fn a_plugin_sees_the_project_but_not_git_or_what_links_lead_to() {
        let p = scratch("project");
        for d in [".git", ".cache", ".overtree", "builds", "sections", "node_modules"] {
            fs::create_dir_all(p.join(d)).unwrap();
            fs::write(p.join(d).join("f.tex"), "hidden").unwrap();
        }
        fs::write(p.join("main.tex"), "main").unwrap();
        fs::write(p.join("sections/a.tex"), "a").unwrap();
        assert_eq!(list_files(&p), ["main.tex", "sections/a.tex", "sections/f.tex"]);
        assert_eq!(read_text(&p, "sections/a.tex").unwrap(), "a");
        for bad in [".git/config", ".git/f.tex", ".cache/f.tex", ".overtree/f.tex", "builds/f.tex", "../x", "/etc/hosts", "", "sections/../.git/f.tex", "sections/nope.tex"] {
            assert!(read_text(&p, bad).is_err(), "{bad}");
        }
        fs::write(p.join("sections/fig.PNG"), [137, 80]).unwrap();
        fs::write(p.join("builds/fig.png"), "hidden").unwrap();
        assert_eq!(read_picture(&p, "sections/fig.PNG").unwrap(), [137, 80]);
        for bad in ["main.tex", "builds/fig.png", "../fig.png", "sections/none.png"] {
            assert!(read_picture(&p, bad).is_err(), "{bad}");
        }
        fs::remove_file(p.join("sections/fig.PNG")).unwrap();
        for bad in [".git/config", "builds/x.pdf", ".overtree/n.json", "../out.tex", "nofolder/x.tex"] {
            assert!(write_text(&p, bad, "x".into()).is_err(), "{bad}");
        }
        write_text(&p, "sections/new.tex", "new".into()).unwrap();
        write_text(&p, "main.tex", "changed".into()).unwrap();
        assert_eq!((read_text(&p, "sections/new.tex").unwrap(), read_text(&p, "main.tex").unwrap()), ("new".into(), "changed".into()));
        assert!(write_text(&p, "big.tex", "x".repeat(MAX_TEXT as usize + 1)).is_err());
        #[cfg(unix)]
        {
            let outside = scratch("outside");
            fs::write(outside.join("secret.txt"), "secret").unwrap();
            std::os::unix::fs::symlink(&outside, p.join("link")).unwrap();
            std::os::unix::fs::symlink(outside.join("secret.txt"), p.join("secret.tex")).unwrap();
            std::os::unix::fs::symlink(p.join(".git"), p.join("g")).unwrap();
            for bad in ["link/secret.txt", "secret.tex", "g/f.tex"] {
                assert!(read_text(&p, bad).is_err(), "{bad}");
                assert!(write_text(&p, bad, "x".into()).is_err(), "{bad}");
            }
            assert!(write_text(&p, "link/new.txt", "x".into()).is_err());
            assert_eq!(fs::read_to_string(outside.join("secret.txt")).unwrap(), "secret");
            assert_eq!(list_files(&p), ["main.tex", "sections/a.tex", "sections/f.tex", "sections/new.tex"], "links are not followed");
            let _ = fs::remove_dir_all(&outside);
        }
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn a_developers_folder_is_checked_and_asks_like_any_other() {
        let (base, dir) = (scratch("dev"), scratch("dev-src"));
        let m = manifest("mine", "0.1.0", &["project:read"]);
        fs::write(dir.join("plugin.json"), serde_json::to_vec(&m).unwrap()).unwrap();
        assert!(peek(&dir).is_err(), "no main.js yet");
        fs::write(dir.join("main.js"), "1").unwrap();
        assert_eq!(peek(&dir).unwrap(), m);
        assert!(load_dev(&base, &dir, &[]).unwrap_err().starts_with("CONSENT"));
        let got = load_dev(&base, &dir, &["project:read".into()]).unwrap();
        assert!(got.dev && got.enabled);
        assert_eq!(source(&base, "mine").unwrap().main, "1");
        fs::write(dir.join("main.js"), "2").unwrap(); // read again at each call: the Reload button
        assert_eq!(source(&base, "mine").unwrap().main, "2");
        // reloading with a manifest that wants more asks again
        fs::write(dir.join("plugin.json"), serde_json::to_vec(&manifest("mine", "0.2.0", &["project:read", "project:write"])).unwrap()).unwrap();
        assert!(load_dev(&base, &dir, &[]).unwrap_err().contains("project:write"));
        // a main.js that is a link out of the folder
        #[cfg(unix)]
        {
            fs::remove_file(dir.join("main.js")).unwrap();
            std::os::unix::fs::symlink("/etc/hosts", dir.join("main.js")).unwrap();
            assert!(peek(&dir).is_err());
        }
        // removing it forgets the folder and leaves the folder
        remove(&base, "mine").unwrap();
        assert!(dir.join("plugin.json").exists() && list_installed(&base).is_empty());
        let _ = fs::remove_dir_all(&base);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_plugins_storage_is_one_object_and_small() {
        let base = scratch("storage");
        assert_eq!(storage_get(&base, "a-b").unwrap(), "{}");
        storage_set(&base, "a-b", r#"{"k":[1,2]}"#).unwrap();
        assert_eq!(storage_get(&base, "a-b").unwrap(), r#"{"k":[1,2]}"#);
        assert!(storage_set(&base, "a-b", "[1]").is_err() && storage_set(&base, "a-b", "{").is_err());
        assert!(storage_set(&base, "a-b", &format!(r#"{{"k":"{}"}}"#, "x".repeat(MAX_STORAGE))).is_err());
        assert!(storage_get(&base, "../x").is_err() && storage_set(&base, "../x", "{}").is_err());
        let _ = fs::remove_dir_all(&base);
    }

    /// The list in this repository is read by `registry` as it stands: every entry passes the app's own checks, and
    /// every file is what its checksum says (the same bytes GitHub serves). `plugins/build-index.mjs` writes it.
    #[test]
    fn the_lists_own_plugins_pass_the_apps_checks() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins");
        let Ok(text) = fs::read_to_string(dir.join("index.json")) else { return }; // a source tree without the registry
        let index: Index = serde_json::from_str(&text).unwrap();
        assert!(!index.plugins.is_empty());
        for e in &index.plugins {
            validate_entry(e).unwrap();
            for f in &e.files {
                let bytes = fs::read(dir.join(&e.manifest.id).join(&f.path)).unwrap();
                assert_eq!((bytes.len() as u64, sha_hex(&bytes)), (f.size, f.sha256.clone()), "{}/{}", e.manifest.id, f.path);
            }
            assert_eq!(read_manifest(&dir.join(&e.manifest.id)).unwrap(), e.manifest);
        }
    }

    /// A page that is not the app's own (a plugin's frame) is refused by Tauri because no capability names a remote
    /// origin; this fails if someone adds one.
    #[test]
    fn no_capability_lets_a_foreign_page_call_the_backend() {
        let v: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(v["windows"], serde_json::json!(["main"]));
        assert!(v.get("remote").is_none() && v.get("webviews").is_none());
    }
}
