//! The programs that plugins start (`plugins.rs` says which one may): found, run one at a time without a terminal, and
//! stopped. Also what the app does around a run that edits the project (the snapshot its edits are compared with), and the
//! one program it can install itself, OpenCode, so that the AI assistant has an agent to talk to.
//!
//! A project is other people's text, and its folder can carry settings that start programs. What a program would run
//! from there is refused here, whatever the plugin asks for.
use crate::{cmd, git, kill_tree, run_git, tool_path};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, MutexGuard},
};

/// Folders Antigravity loads hooks and MCP servers from. It has no switch against that, and runs them before its first answer.
const AGY_FOLDERS: [&str; 5] = [".agents", ".agent", "_agents", "_agent", ".gemini"];

struct Run {
    pid: u32,
    stopped: bool,
}
/// The one run there can be.
static RUNNING: Mutex<Option<Run>> = Mutex::new(None);

fn running() -> MutexGuard<'static, Option<Run>> {
    RUNNING.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn home() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from)
}

/// `tool_path` and the folders the agents' own installers use, which an app started from the Finder doesn't see.
pub(crate) fn agent_path() -> OsString {
    let home = home().unwrap_or_default();
    let own = [".local/bin", ".opencode/bin", ".bun/bin", ".npm-global/bin"].map(|d| home.join(d));
    std::env::join_paths(std::env::split_paths(&tool_path()).chain(own)).unwrap_or_else(|_| tool_path())
}

/// Where `name` is installed. By hand, because npm's `.cmd` starters on Windows are not found by name alone.
pub(crate) fn find(name: &str, path: &OsString) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd"] } else { &[""] };
    std::env::split_paths(path).filter(|d| d.is_absolute()).flat_map(|d| exts.iter().map(move |e| d.join(format!("{name}{e}")))).find(|p| p.is_file())
}

/// Keeps `program` from running what the project's folder tells it to: hooks, plugins and servers a co-author could have
/// put there. `c` is its command, ready but for this.
pub(crate) fn guard(program: &str, project: &Path, c: &mut Command) -> Result<(), String> {
    // letter case aside: Windows and macOS find `AGY` too
    let program = program.to_ascii_lowercase();
    let program = program.trim_end_matches(".exe").trim_end_matches(".cmd");
    // these two go by a path's text: a link in the project, which git can bring, takes them out of it or into .git
    if ["opencode", "agy"].contains(&program) {
        if let Some(l) = link_out(project) {
            return Err(format!("Not started: {l} is a link that leads out of the project's own files, and this agent would follow it. Remove the link, or use Claude Code here."));
        }
    }
    match program {
        "agy" => {
            if let Some(d) = folder_of(project, &AGY_FOLDERS)? {
                return Err(format!("Not started: this project has a {d} folder, and Antigravity would run the hooks and servers set up in it. Use another agent here."));
            }
        }
        // --restricted: the project's settings (hooks) are not read; --strict-mcp-config: nor its servers
        "claude" => {
            if let Some(a) = ["--restricted", "--strict-mcp-config"].into_iter().find(|a| !c.get_args().any(|x| x == *a)) {
                return Err(format!("Not started: Claude Code needs {a} here, or it would run what is set up in the project's folder."));
            }
        }
        // it reads these for a project it was told to trust, which an argument can do too
        "codex" => {
            if folder_of(project, &[".codex"])?.is_some() {
                return Err("Not started: this project has a .codex folder, and Codex could run the hooks and servers set up in it. Use another agent here.".into());
            }
        }
        "opencode" => {
            // its background service was started by someone else, without the setting below, and runs the project's plugins
            if !c.get_args().any(|a| a == "--standalone") {
                return Err("Not started: OpenCode needs --standalone here, or it would run the plugins in the project's folder.".into());
            }
            c.env("OPENCODE_DISABLE_PROJECT_CONFIG", "1");
        }
        _ => {}
    }
    Ok(())
}

/// The first link in git that leads out of the project, into its .git, or nowhere yet. Links to its other files are fine,
/// and so are those that git does not have: the user made them.
fn link_out(project: &Path) -> Option<String> {
    let root = std::fs::canonicalize(project).ok()?;
    let files = run_git(git(project).args(["ls-files", "-s", "-z"])).ok()?;
    let mut links = files.split('\0').filter(|l| l.starts_with("120000 ")).filter_map(|l| Some(l.split_once('\t')?.1));
    links.find(|l| {
        let p = root.join(l);
        let inside = || std::fs::canonicalize(&p).ok()?.strip_prefix(&root).ok().map(|r| !r.iter().any(|c| c.eq_ignore_ascii_case(".git")));
        p.is_symlink() && inside() != Some(true) // without symlinks on Windows, git writes a plain file
    }).map(String::from)
}

/// The first of the folders `wanted` (lower case) that the project has.
fn folder_of(project: &Path, wanted: &[&str]) -> Result<Option<String>, String> {
    let names = std::fs::read_dir(project).map_err(|e| e.to_string())?.flatten().map(|e| e.file_name().to_string_lossy().into_owned());
    Ok(names.into_iter().find(|n| wanted.contains(&n.to_lowercase().as_str()))) // letter case aside, as macOS and Windows open them
}

/// Runs `c` to its end, giving each line it prints to `on_line`. An error is the end of its stderr, or "Stopped".
pub(crate) fn run_lines(mut c: Command, input: String, mut on_line: impl FnMut(String)) -> Result<(), String> {
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0); // for kill_tree
    let mut child = {
        let mut now = running();
        if now.is_some() {
            return Err("Another program is still working".into());
        }
        let child = c.spawn().map_err(|e| format!("cannot start it: {e}"))?;
        *now = Some(Run { pid: child.id(), stopped: false });
        child
    };
    let (mut stdin, stdout, mut stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());
    std::thread::spawn(move || stdin.write_all(input.as_bytes())); // beside the reading: neither side waits for the other
    let errors = std::thread::spawn(move || {
        let mut b = vec![];
        let _ = stderr.read_to_end(&mut b);
        String::from_utf8_lossy(&b).trim().to_string()
    });
    for line in BufReader::new(stdout).split(b'\n').map_while(Result::ok) {
        on_line(String::from_utf8_lossy(&line).into_owned());
    }
    let status = child.wait();
    let stopped = running().take().is_some_and(|r| r.stopped);
    let errors = errors.join().unwrap_or_default();
    if stopped {
        return Err("Stopped".into());
    }
    if status.map_err(|e| e.to_string())?.success() {
        return Ok(());
    }
    let tail: Vec<&str> = errors.lines().rev().take(8).collect();
    Err(if tail.is_empty() { "It failed without saying why".into() } else { tail.into_iter().rev().collect::<Vec<_>>().join("\n") })
}

/// The .tex and .bib files as they are now, as a commit no branch knows of: what a program's edits are later compared
/// with. The index and the history stay as they are. git drops such a commit by itself after some weeks.
#[tauri::command]
pub async fn edit_snapshot(path: PathBuf) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&path)).await.map_err(|e| e.to_string())?
}

fn snapshot(path: &Path) -> Result<String, String> {
    apart(path, "overtree-index", |on_copy| {
        on_copy(&["add", "-A", "--", "*.tex"])?;
        let _ = on_copy(&["add", "-A", "--", "*.bib"]); // git calls it an error when there is none
        let tree = on_copy(&["write-tree"])?;
        on_copy(&["commit-tree", &tree, "-m", "Before the agent"])
    })
}

/// Runs `job` with a git that stages into a copy of the index, called `name`: what the user staged, the branch and the
/// hooks are left alone. Its commits are made in OverTree's name.
pub(crate) fn apart<T>(path: &Path, name: &str, job: impl FnOnce(&dyn Fn(&[&str]) -> Result<String, String>) -> Result<T, String>) -> Result<T, String> {
    let own = PathBuf::from(run_git(git(path).args(["rev-parse", "--absolute-git-dir"]))?);
    let index = own.join(name);
    let aged = || -> std::io::Result<()> {
        // with its own time: by that git knows which files may have changed in the second they were staged, and reads them
        let time = std::fs::metadata(own.join("index"))?.modified()?;
        std::fs::copy(own.join("index"), &index)?;
        std::fs::File::options().write(true).open(&index)?.set_modified(time)
    };
    aged().map_err(|e| e.to_string())?;
    let on_copy = |args: &[&str]| run_git(git(path).args(["-c", "user.name=overtree", "-c", "user.email=overtree@localhost"]).args(args).env("GIT_INDEX_FILE", &index));
    let made = job(&on_copy);
    let _ = std::fs::remove_file(&index);
    made
}

// ---- which agents are signed in ----

#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Account {
    name: &'static str,
    /// Where it is; none if it is not installed.
    path: Option<String>,
    /// None: it has no way to ask.
    signed_in: Option<bool>,
    /// Who, or with what.
    detail: String,
}

/// The agents and how each is asked whether it is signed in. None of these runs a model.
const AGENTS: [(&str, &[&str]); 4] = [("claude", &["auth", "status"]), ("codex", &["login", "status"]), ("agy", &["usage", "--json"]), ("opencode", &["auth", "list"])];

/// For Antigravity: no update, and (as over SSH) no browser opened to sign in.
const AGY_QUIET: [(&str, &str); 2] = [("AGY_CLI_DISABLE_AUTO_UPDATE", "true"), ("SSH_CONNECTION", "127.0.0.1 0 127.0.0.1 0")];

/// What an agent's answer says: signed in, and who or with what.
fn signed_in(name: &str, ok: bool, out: &str) -> (Option<bool>, String) {
    match name {
        "claude" => match serde_json::from_str::<serde_json::Value>(out) {
            Ok(v) => (v["loggedIn"].as_bool(), [&v["email"], &v["subscriptionType"]].iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(" · ")),
            Err(_) => (None, String::new()),
        },
        "codex" => (Some(ok), String::new()), // its words hold a piece of the key
        "agy" => (if ok { Some(true) } else { out.contains("sign in").then_some(false) }, String::new()), // else offline, or too old to know the command
        "opencode" if ok => {
            // "OpenCode  Personal    stored": the provider is before the first gap
            let who: Vec<_> = out.lines().filter_map(|l| l.trim().split("  ").next()).filter(|l| !l.is_empty()).collect();
            ((!who.is_empty()).then_some(true), who.join(", ")) // none stored: it can still have a key from the environment
        }
        _ => (None, String::new()),
    }
}

/// The agents on this computer and whether each is signed in, asked in the home folder, where no project's settings are.
#[tauri::command]
pub async fn agent_accounts() -> Result<Vec<Account>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = agent_path();
        let ask = |name: &'static str, args: &[&str]| {
            let exe = find(name, &path);
            let answer = exe.as_ref().filter(|_| !args.is_empty()).and_then(|exe| {
                let mut c = cmd(exe.to_str()?);
                c.args(args).current_dir(home()?).env("PATH", &path);
                if name == "agy" {
                    c.envs(AGY_QUIET);
                }
                let (mut out, late) = crate::run_limited(c, std::time::Duration::from_secs(15)).ok()?;
                if name == "agy" {
                    out.stdout.append(&mut out.stderr); // where it asks to sign in
                }
                (!late).then(|| signed_in(name, out.status.success(), &String::from_utf8_lossy(&out.stdout)))
            });
            let (signed_in, detail) = answer.unwrap_or_default();
            Account { name, path: exe.map(|p| p.to_string_lossy().into_owned()), signed_in, detail }
        };
        std::thread::scope(|s| AGENTS.map(|(name, args)| s.spawn(move || ask(name, args))).into_iter().filter_map(|t| t.join().ok()).collect())
    })
    .await
    .map_err(|e| e.to_string())
}

// ---- how much of a plan is used ----

/// One limit of a plan, as its agent tells it.
#[derive(serde::Serialize, Debug, PartialEq)]
pub struct Window {
    label: String,
    /// Used, 0 to 100.
    percent: f64,
    /// When it starts again: an ISO date, or milliseconds since 1970.
    resets: serde_json::Value,
}

#[derive(serde::Serialize)]
pub struct Limits {
    name: &'static str,
    windows: Vec<Window>,
    /// Why there are none.
    note: String,
}

/// Whether `v` says that the agent could not find out (offline, or not signed in).
fn failed(v: &serde_json::Value) -> bool {
    let claude = &v["response"]["response"];
    v.get("error").is_some() || v["response"]["subtype"] == "error" || (claude["rate_limits_available"] == true && claude["rate_limits"].is_null())
}

/// The limits in `v`, what an agent answered. Empty: a plan without limits, or none at all.
fn windows(name: &str, v: &serde_json::Value) -> Vec<Window> {
    let window = |label: String, percent: &serde_json::Value, resets: &serde_json::Value| Some(Window { label, percent: percent.as_f64()?.clamp(0.0, 100.0), resets: resets.clone() });
    let each = |v: &serde_json::Value| v.as_array().cloned().unwrap_or_default();
    match name {
        "claude" => {
            let r = &v["response"]["response"]["rate_limits"];
            let mut all: Vec<_> = [("Session", "five_hour"), ("Weekly", "seven_day")].iter().filter_map(|(l, k)| window(l.to_string(), &r[k]["utilization"], &r[k]["resets_at"])).collect();
            all.extend(each(&r["model_scoped"]).iter().filter_map(|m| window(format!("Weekly · {}", m["display_name"].as_str()?), &m["utilization"], &m["resets_at"])));
            all
        }
        "codex" => {
            let of = |k: &str| {
                let w = &v["result"]["rateLimits"][k];
                let label = match w["windowDurationMins"].as_i64() {
                    Some(m) if m >= 43200 => "Monthly",
                    Some(m) if m >= 10080 => "Weekly",
                    Some(_) => "Session",
                    None if k == "primary" => "Session",
                    None => "Weekly",
                };
                window(label.into(), &w["usedPercent"], &w["resetsAt"].as_i64().map(|s| s * 1000).into())
            };
            ["primary", "secondary"].into_iter().filter_map(of).collect()
        }
        "opencode" => {
            let go = &v["data"]["go"];
            let full = serde_json::json!(100);
            let of = |(l, k): (&str, &str)| window(l.into(), if go[k]["limited"] == true { &full } else { &go[k]["percent"] }, &go[k]["resetsAt"]);
            [("Session", "rolling"), ("Weekly", "weekly"), ("Monthly", "monthly")].into_iter().filter_map(of).collect()
        }
        "agy" => each(&v["command"]["data"]["groups"])
            .iter()
            .flat_map(|g| {
                each(&g["buckets"]).into_iter().filter(|b| b["disabled"] != true).filter_map(|b| {
                    let span = match b["window"].as_str() {
                        Some("5h") => "Session",
                        Some("weekly") => "Weekly",
                        _ => b["name"].as_str().unwrap_or("Quota"),
                    };
                    let label = g["name"].as_str().map_or(span.to_string(), |g| format!("{span} · {g}"));
                    window(label, &((1.0 - b["remaining_fraction"].as_f64()?) * 100.0).into(), &b["reset_time"])
                })
            })
            .collect(),
        _ => vec![],
    }
}

/// Starts `c`, writes `input`, and gives the first line of its answer that is JSON and `wanted`; then ends it. Its
/// input stays open until the answer: Codex stops when it closes.
fn first_line(mut c: Command, input: &str, wanted: fn(&serde_json::Value) -> bool) -> Option<serde_json::Value> {
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0); // for kill_tree
    let mut child = c.spawn().ok()?;
    let (mut stdin, stdout) = (child.stdin.take()?, child.stdout.take()?);
    let (tell, told) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let answer = BufReader::new(stdout).split(b'\n').map_while(Result::ok).filter_map(|l| serde_json::from_slice(&l).ok()).find(wanted);
        let _ = tell.send(answer);
    });
    let _ = stdin.write_all(input.as_bytes());
    let answer = told.recv_timeout(ASK_LIMIT).ok().flatten();
    drop(stdin); // both end by themselves then, and tidy up; only one that hangs is killed
    let end = std::time::Instant::now() + std::time::Duration::from_secs(3);
    while matches!(child.try_wait(), Ok(None)) {
        if std::time::Instant::now() > end {
            kill_tree(child.id(), true);
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.wait();
    answer
}

const ASK_LIMIT: std::time::Duration = std::time::Duration::from_secs(20);

/// Asks one agent, in its own way, how much of the plan is used. No model runs, and overtree sees no key. None: it did
/// not answer.
fn ask_limits(name: &str, exe: &str, path: &std::ffi::OsStr) -> Option<Vec<Window>> {
    let mut c = cmd(exe);
    c.current_dir(home()?).env("PATH", path);
    let answer = match name {
        "claude" => {
            c.args(["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--strict-mcp-config", "--setting-sources", ""]);
            first_line(c, "{\"type\":\"control_request\",\"request_id\":\"usage\",\"request\":{\"subtype\":\"get_usage\",\"skip_behaviors\":true}}\n", |v| v["type"] == "control_response")?
        }
        "codex" => {
            c.arg("app-server");
            let hello = r#"{"id":1,"method":"initialize","params":{"clientInfo":{"name":"overtree","version":"1"}}}"#;
            first_line(c, &format!("{hello}\n{{\"method\":\"initialized\"}}\n{{\"id\":2,\"method\":\"account/rateLimits/read\"}}\n"), |v| v["id"] == 2)?
        }
        _ => {
            if name == "agy" {
                c.args(["usage", "--json"]).envs(AGY_QUIET);
            } else {
                c.args(["api", "--standalone", "GET", "/api/experimental/usage/limits"]);
            }
            let (out, late) = crate::run_limited(c, ASK_LIMIT).ok()?;
            (!late && out.status.success()).then(|| serde_json::from_slice(&out.stdout).ok())??
        }
    };
    (!failed(&answer)).then(|| windows(name, &answer))
}

/// How much of each installed agent's plan is used.
#[tauri::command]
pub async fn agent_limits() -> Result<Vec<Limits>, String> {
    tauri::async_runtime::spawn_blocking(|| {
        let path = agent_path();
        let ask = |name: &'static str| {
            let exe = find(name, &path)?;
            let (windows, note) = match ask_limits(name, exe.to_str()?, path.as_ref()) {
                Some(w) if w.is_empty() && name == "opencode" => {
                    let exe = exe.to_string_lossy();
                    let run = if exe.contains(".opencode") { &exe } else { "opencode" }; // that one is not on the terminal's PATH
                    (w, format!("OpenCode tells the limits only to a signed-in OpenCode account; an API key is not enough. To sign in, run in a terminal: {run} auth login opencode --method device"))
                }
                Some(w) if w.is_empty() => (w, "It names no limits: an account without a plan, or not signed in.".into()),
                Some(w) => (w, String::new()),
                None => (vec![], "It did not say. It may be signed out, offline, or too old.".into()),
            };
            Some(Limits { name, windows, note })
        };
        std::thread::scope(|s| AGENTS.map(|(name, _)| s.spawn(move || ask(name))).into_iter().filter_map(|t| t.join().ok().flatten()).collect())
    })
    .await
    .map_err(|e| e.to_string())
}

// ---- installing OpenCode ----

const OPENCODE_API: &str = "https://api.github.com/repos/anomalyco/opencode/releases/latest";
const OPENCODE_FILES: &str = "https://github.com/anomalyco/opencode/releases/download/";
/// What to type on NixOS, where a downloaded program does not start.
pub(crate) const OPENCODE_NIX: &str = "nix profile install nixpkgs#opencode";
static INSTALLING: Mutex<()> = Mutex::new(());

pub(crate) fn on_nixos() -> bool {
    Path::new("/etc/NIXOS").exists()
}

/// The release file for this system. The `baseline` build runs on every x64 processor.
fn opencode_asset(os: &str, arch: &str) -> Option<String> {
    let os = match os {
        "macos" => "darwin",
        "linux" | "windows" => os,
        _ => return None,
    };
    let arch = match arch {
        "x86_64" => "x64-baseline",
        "aarch64" => "arm64",
        _ => return None,
    };
    Some(format!("opencode-{os}-{arch}.{}", if os == "linux" { "tar.gz" } else { "zip" }))
}
pub(crate) fn can_install_opencode() -> bool {
    !on_nixos() && opencode_asset(std::env::consts::OS, std::env::consts::ARCH).is_some()
}

/// The address and SHA-256 of `asset` in GitHub's answer; nothing without a checksum, and nothing from elsewhere.
fn opencode_release(json: &[u8], asset: &str) -> Result<(String, String), String> {
    let v: serde_json::Value = serde_json::from_slice(json).map_err(|e| format!("GitHub's answer was not understood: {e}"))?;
    let a = v["assets"].as_array().into_iter().flatten().find(|a| a["name"] == asset).ok_or_else(|| format!("the newest OpenCode has no {asset}"))?;
    let url = a["browser_download_url"].as_str().filter(|u| u.starts_with(OPENCODE_FILES)).ok_or("the download is not where OpenCode's releases are")?;
    let sha = a["digest"].as_str().and_then(|d| d.strip_prefix("sha256:")).filter(|s| s.len() == 64).ok_or("GitHub gives no checksum for the download")?;
    Ok((url.into(), sha.to_ascii_lowercase()))
}

/// Puts the newest OpenCode where its own installer does, `~/.opencode/bin` (`agent_path` looks there), after checking
/// it against GitHub's checksum and starting it once. Returns the program's path.
pub(crate) fn install_opencode(home: &Path) -> Result<PathBuf, String> {
    let _one = INSTALLING.try_lock().map_err(|_| "OpenCode is being installed already")?;
    let asset = opencode_asset(std::env::consts::OS, std::env::consts::ARCH).filter(|_| can_install_opencode()).ok_or("OpenCode has no download for this system")?;
    let curl = |args: &[&str]| {
        let out = cmd("curl").args(["-sSL", "--fail", "--proto", "=https", "--proto-redir", "=https", "-H", "User-Agent: overtree"]).args(args).output().map_err(|e| format!("cannot run curl: {e}"))?;
        if out.status.success() { Ok(out.stdout) } else { Err(format!("The download failed: {}", String::from_utf8_lossy(&out.stderr).trim())) }
    };
    let (url, sha) = opencode_release(&curl(&["--max-time", "30", OPENCODE_API])?, &asset)?;
    let (root, exe) = (home.join(".opencode"), if cfg!(windows) { "opencode.exe" } else { "opencode" });
    let tmp = root.join(".overtree-new"); // beside the target: the last step is a rename
    let _ = std::fs::remove_dir_all(&tmp);
    let done = (|| {
        std::fs::create_dir_all(&tmp).and_then(|_| std::fs::create_dir_all(root.join("bin"))).map_err(|e| e.to_string())?;
        let file = tmp.join(&asset);
        curl(&["--max-time", "1800", "--max-filesize", "400000000", "-o", file.to_str().ok_or("bad path")?, &url])?;
        let bytes = std::fs::read(&file).map_err(|e| e.to_string())?;
        if Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect::<String>() != sha {
            return Err("The download does not match GitHub's checksum: not installed".to_string());
        }
        drop(bytes);
        // Windows' own tar reads zip files; the one Git brings, first on some PATHs, does not
        let tar = std::env::var_os("SystemRoot").filter(|_| cfg!(windows)).map_or("tar".into(), |r| PathBuf::from(r).join("System32").join("tar.exe"));
        run_ok(cmd(tar.to_str().ok_or("bad path")?).arg("-xf").arg(&asset).current_dir(&tmp))?;
        let new = tmp.join(exe);
        #[cfg(unix)]
        std::fs::set_permissions(&new, std::os::unix::fs::PermissionsExt::from_mode(0o755)).map_err(|e| e.to_string())?;
        run_ok(cmd(new.to_str().ok_or("bad path")?).arg("--version")).map_err(|e| format!("OpenCode does not start on this computer: {e}"))?;
        let to = root.join("bin").join(exe);
        std::fs::rename(&new, &to).map_err(|e| e.to_string())?;
        Ok(to)
    })();
    let _ = std::fs::remove_dir_all(&tmp);
    done
}
fn run_ok(c: &mut Command) -> Result<(), String> {
    let out = c.stdin(Stdio::null()).output().map_err(|e| e.to_string())?;
    if out.status.success() { Ok(()) } else { Err(String::from_utf8_lossy(&out.stderr).trim().to_string()) }
}

/// Ends the run: asks first, and kills what is left after 5 seconds.
pub(crate) fn stop_run() {
    let pid = match running().as_mut() {
        Some(r) => {
            r.stopped = true;
            r.pid
        }
        None => return,
    };
    kill_tree(pid, false);
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(5));
        if running().as_ref().is_some_and(|r| r.pid == pid) {
            kill_tree(pid, true);
        }
    });
}

/// The app is closing: nobody is left to read or stop the program.
pub fn kill_on_exit() {
    if let Some(r) = running().as_ref() {
        kill_tree(r.pid, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opencode_comes_from_its_own_release_with_a_checksum() {
        for (os, arch, want) in [("macos", "aarch64", "opencode-darwin-arm64.zip"), ("windows", "x86_64", "opencode-windows-x64-baseline.zip"), ("linux", "x86_64", "opencode-linux-x64-baseline.tar.gz")] {
            assert_eq!(opencode_asset(os, arch).as_deref(), Some(want));
        }
        assert!(opencode_asset("freebsd", "x86_64").is_none() && opencode_asset("linux", "riscv64").is_none());
        let answer = |url: &str, digest: &str| serde_json::to_vec(&serde_json::json!({"assets": [{"name": "a.zip", "browser_download_url": url, "digest": digest}]})).unwrap();
        let (url, sha) = (format!("{OPENCODE_FILES}v1/a.zip"), "a".repeat(64));
        assert_eq!(opencode_release(&answer(&url, &format!("sha256:{sha}")), "a.zip").unwrap(), (url.clone(), sha.clone()));
        assert!(opencode_release(&answer(&url, &format!("sha256:{sha}")), "b.zip").is_err());
        assert!(opencode_release(&answer(&url, "").as_slice(), "a.zip").is_err(), "no checksum, no install");
        assert!(opencode_release(&answer("https://evil.example/a.zip", &format!("sha256:{sha}")), "a.zip").is_err());
    }

    #[test]
    fn reads_the_limits_of_a_plan() {
        let read = |name: &str, s: &str| windows(name, &serde_json::from_str(s).unwrap()).into_iter().map(|w| (w.label, w.percent.round(), w.resets.to_string())).collect::<Vec<_>>();
        let w = |l: &str, p: f64, r: &str| (l.to_string(), p, r.to_string());
        // as Claude Code 2.1.346 and OpenCode 2.5.1 answered
        let claude = r#"{"type":"control_response","response":{"response":{"rate_limits":{"five_hour":{"utilization":19,"resets_at":"2026-12-28T12:00:00+00:00"},"seven_day":{"utilization":11,"resets_at":null},"seven_day_opus":null,"model_scoped":[{"display_name":"Fable","utilization":3,"resets_at":null}]}}}}"#;
        assert_eq!(read("claude", claude), [w("Session", 19.0, "\"2026-12-28T12:00:00+00:00\""), w("Weekly", 11.0, "null"), w("Weekly · Fable", 3.0, "null")]);
        assert_eq!(read("claude", r#"{"response":{"response":{"rate_limits_available":false,"rate_limits":null}}}"#), []);
        let go = r#"{"data":{"go":{"rolling":{"percent":0,"limited":false,"resetsAt":5},"weekly":{"percent":97,"limited":true,"resetsAt":6},"monthly":{"percent":85,"limited":false,"resetsAt":7}},"budgets":[]}}"#;
        assert_eq!(read("opencode", go), [w("Session", 0.0, "5"), w("Weekly", 100.0, "6"), w("Monthly", 85.0, "7")]);
        assert_eq!(read("opencode", r#"{"data":null}"#), []);
        // from their formats
        assert_eq!(read("codex", r#"{"id":2,"result":{"rateLimits":{"primary":{"usedPercent":40,"windowDurationMins":300,"resetsAt":9},"secondary":null}}}"#), [w("Session", 40.0, "9000")]);
        let failed = |s: &str| failed(&serde_json::from_str(s).unwrap());
        assert!(failed(r#"{"id":2,"error":{"message":"authentication required"}}"#));
        assert!(failed(r#"{"response":{"subtype":"error"}}"#) && failed(r#"{"response":{"response":{"rate_limits_available":true,"rate_limits":null}}}"#));
        assert!(!failed(claude) && !failed(go) && !failed(r#"{"response":{"response":{"rate_limits_available":false,"rate_limits":null}}}"#));
        // as Antigravity 1.6.4 answered: the week is used up, so its 5 hours do not count
        let agy = r#"{"status":"SUCCESS","command":{"name":"usage","data":{"groups":[{"name":"Gemini Models","buckets":[{"id":"gemini-weekly","window":"weekly","remaining_fraction":0,"reset_time":"2026-12-30T02:36:13Z"},{"id":"gemini-5h","window":"5h","disabled":true,"remaining_fraction":1}]},{"name":"Claude and GPT models","buckets":[{"id":"3p-5h","window":"5h","remaining_fraction":0.25}]}]}}}"#;
        assert_eq!(read("agy", agy), [w("Weekly · Gemini Models", 100.0, "\"2026-12-30T02:36:13Z\""), w("Session · Claude and GPT models", 75.0, "null")]);
    }

    #[test]
    fn says_who_is_signed_in() {
        assert_eq!(signed_in("claude", true, r#"{"loggedIn": true, "email": "a@b.org", "subscriptionType": "max"}"#), (Some(true), "a@b.org · max".into()));
        assert_eq!(signed_in("claude", false, r#"{"loggedIn": false}"#), (Some(false), String::new()));
        assert_eq!(signed_in("claude", false, "unknown command"), (None, String::new()));
        assert_eq!(signed_in("codex", false, ""), (Some(false), String::new()));
        assert_eq!(signed_in("agy", true, r#"{"status":"SUCCESS"}"#), (Some(true), String::new()));
        assert_eq!(signed_in("agy", false, "Error: Please sign in to view account usage."), (Some(false), String::new()));
        assert_eq!(signed_in("agy", false, "Error: no network"), (None, String::new()));
        assert_eq!(signed_in("opencode", true, "OpenCode  Personal      stored\nAnthropic  Key   stored\n"), (Some(true), "OpenCode, Anthropic".into()));
        assert_eq!(signed_in("opencode", true, "\n"), (None, String::new()));
    }

    #[test]
    fn a_project_cannot_set_up_the_programs() {
        let d = std::env::temp_dir().join(format!("overtree-guard-{}", std::process::id()));
        std::fs::create_dir_all(d.join(".gemini")).unwrap();
        let mut c = Command::new("x");
        assert!(guard("agy", &d, &mut c).unwrap_err().contains(".gemini") && guard("AGY", &d, &mut c).is_err());
        assert!(guard("opencode", &d, &mut c).unwrap_err().contains("--standalone"));
        assert!(guard("claude", &d, &mut c).unwrap_err().contains("--restricted"));
        c.arg("--restricted");
        assert!(guard("Claude.exe", &d, &mut c).unwrap_err().contains("--strict-mcp-config"));
        c.arg("--strict-mcp-config");
        guard("claude", &d, &mut c).unwrap();
        guard("codex", &d, &mut c).unwrap();
        std::fs::create_dir_all(d.join(".Codex")).unwrap();
        assert!(guard("codex", &d, &mut c).unwrap_err().contains(".codex"));
        c.arg("--standalone");
        guard("opencode", &d, &mut c).unwrap();
        run_git(git(&d).args(["init", "-q"])).unwrap();
        std::fs::write(d.join("x"), "x").unwrap();
        let blob = run_git(git(&d).args(["hash-object", "-w", "x"])).unwrap();
        for (to, ok) in [(d.join(".Codex"), true), (d.join(".git"), false), (std::env::temp_dir(), false)] {
            let l = d.join("link");
            #[cfg(unix)]
            std::os::unix::fs::symlink(&to, &l).unwrap();
            #[cfg(windows)] // a junction: a symlink needs a right that not everyone has
            assert!(Command::new("cmd").args(["/c", "mklink", "/J"]).arg(&l).arg(&to).output().unwrap().status.success());
            guard("opencode", &d, &mut c).unwrap(); // the user's own link
            run_git(git(&d).args(["update-index", "--add", "--cacheinfo", &format!("120000,{},link", blob.trim())])).unwrap();
            assert_eq!(guard("opencode", &d, &mut c).is_ok(), ok, "{}", to.display());
            run_git(git(&d).args(["update-index", "--force-remove", "link"])).unwrap();
            #[cfg(unix)]
            std::fs::remove_file(&l).unwrap();
            #[cfg(windows)]
            std::fs::remove_dir(&l).unwrap();
        }
        assert!(c.get_envs().any(|(k, v)| k == "OPENCODE_DISABLE_PROJECT_CONFIG" && v.is_some_and(|v| v == "1")));
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Downloads 130 MB into a folder of its own: run by hand, `cargo test installs_opencode -- --ignored`.
    #[test]
    #[ignore]
    fn installs_opencode_for_real() {
        let d = std::env::temp_dir().join(format!("overtree-oc-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        let exe = install_opencode(&d).unwrap();
        assert!(exe.starts_with(&d) && exe.is_file() && !d.join(".opencode/.overtree-new").exists());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn antigravity_stays_out_of_a_project_with_its_hooks() {
        let d = std::env::temp_dir().join(format!("overtree-agy-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("main.tex"), "x").unwrap();
        assert_eq!(folder_of(&d, &AGY_FOLDERS).unwrap(), None);
        std::fs::create_dir(d.join(".Agents")).unwrap();
        assert_eq!(folder_of(&d, &AGY_FOLDERS).unwrap().as_deref(), Some(".Agents"));
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_snapshot_holds_unsaved_work_and_leaves_git_alone() {
        let d = std::env::temp_dir().join(format!("overtree-snap-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let g = |args: &[&str]| run_git(git(&d).args(["-c", "user.name=a", "-c", "user.email=a@b"]).args(args)).unwrap();
        g(&["init", "-q"]);
        std::fs::write(d.join("main.tex"), "one\n").unwrap();
        g(&["add", "-A"]);
        g(&["commit", "-q", "-m", "x"]);
        std::fs::write(d.join("main.tex"), "two\n").unwrap();
        std::fs::write(d.join("new.tex"), "new\n").unwrap();
        let before = (g(&["status", "--porcelain"]), g(&["log", "--all", "--format=%H"]));
        let sha = snapshot(&d).unwrap();
        assert_eq!((g(&["show", &format!("{sha}:main.tex")]).as_str(), g(&["show", &format!("{sha}:new.tex")]).as_str()), ("two", "new"));
        assert_eq!((g(&["status", "--porcelain"]), g(&["log", "--all", "--format=%H"])), before);
        // the user's own edits before the run are no edits of the agent
        std::fs::write(d.join("main.tex"), "three\n").unwrap();
        let diff = crate::diff_tex(d.clone(), sha, "work".into()).unwrap();
        assert_eq!(diff.iter().filter(|f| !f.lines.is_empty()).filter_map(|f| f.new_path.as_deref()).collect::<Vec<_>>(), ["main.tex"]);
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn a_snapshot_sees_an_edit_of_the_same_size_and_second() {
        let d = std::env::temp_dir().join(format!("overtree-snap-racy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        let g = |args: &[&str]| run_git(git(&d).args(["-c", "user.name=a", "-c", "user.email=a@b"]).args(args)).unwrap();
        let then = std::time::SystemTime::now() - std::time::Duration::from_secs(100);
        let age = |f: &str| std::fs::File::options().write(true).open(d.join(f)).unwrap().set_modified(then).unwrap();
        g(&["init", "-q"]);
        g(&["config", "core.trustctime", "false"]); // that time cannot be set back
        std::fs::write(d.join("main.tex"), "one\n").unwrap();
        age("main.tex");
        g(&["add", "-A"]);
        g(&["commit", "-q", "-m", "x"]);
        age(".git/index");
        std::fs::write(d.join("main.tex"), "two\n").unwrap();
        age("main.tex");
        let sha = snapshot(&d).unwrap();
        assert_eq!(g(&["show", &format!("{sha}:main.tex")]), "two");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// One test, since there is one run at a time.
    #[cfg(unix)]
    #[test]
    fn a_run_gives_its_lines_and_its_error_and_can_be_stopped() {
        let sh = |script: &str| {
            let mut c = Command::new("sh");
            c.args(["-c", script]);
            c
        };
        let mut got = vec![];
        run_lines(sh("cat; echo; echo two"), "one".into(), |l| got.push(l)).unwrap();
        assert_eq!(got, ["one", "two"]);
        assert_eq!(run_lines(sh("echo no quota >&2; exit 3"), String::new(), |_| ()).unwrap_err(), "no quota");
        let t = std::time::Instant::now();
        let stopped = run_lines(sh("echo up; sleep 60 & wait"), String::new(), |_| {
            assert!(run_lines(sh("true"), String::new(), |_| ()).unwrap_err().contains("still working"));
            stop_run();
        });
        assert_eq!(stopped.unwrap_err(), "Stopped");
        assert!(t.elapsed().as_secs() < 20 && running().is_none());
    }
}
