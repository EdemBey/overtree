//! Coding agents in the project: the CLIs the user already has (Claude Code, Codex, Antigravity, OpenCode), run
//! without a terminal, with their own sign-in. Each prints JSON lines, which go to the window as they come;
//! `src/agentEvents.ts` reads them.
//!
//! A project is other people's text: a sentence in it can talk an agent into things, and its folder can carry agent
//! settings that start programs. So an agent gets no shell (Codex: its own sandbox), and the project's own hooks,
//! plugins and MCP servers are not loaded.
use crate::{cmd, git, inputs_hash, kill_tree, run_git, tool_path};
use serde::Serialize;
use std::{
    ffi::OsString,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, MutexGuard},
};

const AGENTS: [&str; 4] = ["claude", "codex", "agy", "opencode"];

/// OpenCode's rules: read, search and edit in the project, nothing else. Both `*` and the tools by name: the user's own
/// config is merged under this, and a rule it names would otherwise stand.
const OPENCODE_RULES: &str = r#"{"permission":{"*":"deny","read":"allow","glob":"allow","grep":"allow","list":"allow","edit":{"*":"allow",".git/**":"deny","**/.git/**":"deny"},"bash":"deny","webfetch":"deny","websearch":"deny","task":"deny","external_directory":"deny"}}"#;
/// The same without edits, for a plan.
const OPENCODE_READS: &str = r#"{"permission":{"*":"deny","read":"allow","glob":"allow","grep":"allow","list":"allow","edit":"deny","write":"deny","bash":"deny","webfetch":"deny","websearch":"deny","task":"deny","external_directory":"deny"}}"#;
const AGY_RULES: &str = r#"{"permissions":{"deny":["command(*)","mcp(*)","read_url(*)"]}}"#;
const AGY_READS: &str = r#"{"permissions":{"deny":["command(*)","mcp(*)","read_url(*)","write_file(*)"]}}"#;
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

/// `tool_path` and the folders the agents' own installers use, which an app started from the Finder doesn't see.
pub(crate) fn agent_path() -> OsString {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).unwrap_or_default();
    let own = [".local/bin", ".opencode/bin", ".bun/bin", ".npm-global/bin"].map(|d| home.join(d));
    std::env::join_paths(std::env::split_paths(&tool_path()).chain(own)).unwrap_or_else(|_| tool_path())
}

/// Where `name` is installed. By hand, because npm's `.cmd` starters on Windows are not found by name alone.
pub(crate) fn find(name: &str, path: &OsString) -> Option<PathBuf> {
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd"] } else { &[""] };
    std::env::split_paths(path).filter(|d| d.is_absolute()).flat_map(|d| exts.iter().map(move |e| d.join(format!("{name}{e}")))).find(|p| p.is_file())
}

/// The agent's arguments and what it reads on stdin. The message never is an argument, so it cannot be read as an option.
/// With `plan` it has nothing to change a file with, whatever it is told.
fn invocation(agent: &str, plan: bool, model: Option<&str>, session: Option<&str>, prompt: &str) -> Result<(Vec<String>, String), String> {
    if [model, session].into_iter().flatten().any(|v| v.starts_with('-')) {
        return Err("a model's name cannot start with a dash".into());
    }
    let (fixed, model_flag, session_flag): (&[&str], _, _) = match agent {
        // --restricted: file tools stay in the project, and its settings (hooks) are not read
        "claude" => (&["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", "acceptEdits", "--restricted", "--strict-mcp-config", if plan { "--tools=Read,Glob,Grep" } else { "--tools=Read,Edit,Write,Glob,Grep" }], "--model", "--resume"),
        // its sandbox: writes only in the project (not .git), no network; it skips the settings of a project it was not told to trust
        "codex" => (&["exec", "--json", "--sandbox", if plan { "read-only" } else { "workspace-write" }], "-m", "resume"),
        "agy" => (&["--input-format", "stream-json", "--output-format", "stream-json", "--mode", if plan { "plan" } else { "accept-edits" }, "--sandbox", "--settings", if plan { AGY_READS } else { AGY_RULES }], "--model", "--conversation"),
        "opencode" => (&["run", "--standalone", "--format", "json"], "-m", "-s"),
        _ => return Err(format!("unknown agent: {agent}")),
    };
    let mut args: Vec<String> = fixed.iter().map(|s| s.to_string()).collect();
    for (flag, value) in [(model_flag, model), (session_flag, session)] {
        args.extend(value.into_iter().flat_map(|v| [flag.to_string(), v.to_string()])); // the session last: Codex's is a subcommand
    }
    if agent == "codex" {
        args.push("-".into());
    }
    let stdin = if agent == "agy" { format!("{}\n", serde_json::json!({"event": "user", "message": {"content": prompt}})) } else { prompt.to_string() };
    Ok((args, stdin))
}

/// The folder in the project that Antigravity would run programs from, if there is one.
fn agy_folder(project: &Path) -> Result<Option<String>, String> {
    let names = std::fs::read_dir(project).map_err(|e| e.to_string())?.flatten().map(|e| e.file_name().to_string_lossy().into_owned());
    Ok(names.into_iter().find(|n| AGY_FOLDERS.contains(&n.to_lowercase().as_str()))) // letter case aside, as macOS and Windows open them
}

/// Runs `c` to its end, giving each line it prints to `on_line`. An error is the end of its stderr, or "Stopped".
pub(crate) fn run_lines(mut c: Command, input: String, mut on_line: impl FnMut(String)) -> Result<(), String> {
    c.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut c, 0); // for kill_tree
    let mut child = {
        let mut now = running();
        if now.is_some() {
            return Err("An agent is already working".into());
        }
        let child = c.spawn().map_err(|e| format!("cannot run the agent: {e}"))?;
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
    Err(if tail.is_empty() { "The agent failed without saying why".into() } else { tail.into_iter().rev().collect::<Vec<_>>().join("\n") })
}

#[derive(Serialize)]
pub struct Outcome {
    /// Whether the project's files are not what they were before the run (the user's typing meanwhile counts too).
    changed: bool,
    error: Option<String>,
}

/// The agents installed here.
#[tauri::command]
pub fn agent_list() -> Vec<&'static str> {
    let path = agent_path();
    AGENTS.into_iter().filter(|a| find(a, &path).is_some()).collect()
}

/// The .tex and .bib files as they are now, as a commit no branch knows of: what an agent's edits are later compared
/// with. The index and the history stay as they are. git drops such a commit by itself after some weeks.
#[tauri::command]
pub async fn agent_snapshot(path: PathBuf) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || snapshot(&path)).await.map_err(|e| e.to_string())?
}

fn snapshot(path: &Path) -> Result<String, String> {
    let own = PathBuf::from(run_git(git(path).args(["rev-parse", "--absolute-git-dir"]))?);
    let index = own.join("overtree-index"); // a copy to stage in
    std::fs::copy(own.join("index"), &index).map_err(|e| e.to_string())?;
    let on_copy = |args: &[&str]| run_git(git(path).args(["-c", "user.name=overtree", "-c", "user.email=overtree@localhost"]).args(args).env("GIT_INDEX_FILE", &index));
    let made = (|| {
        on_copy(&["add", "-A", "--", "*.tex"])?;
        let _ = on_copy(&["add", "-A", "--", "*.bib"]); // git calls it an error when there is none
        let tree = on_copy(&["write-tree"])?;
        on_copy(&["commit-tree", &tree, "-m", "Before the agent"])
    })();
    let _ = std::fs::remove_file(&index);
    made
}

/// One turn: `prompt` to `agent` in the project, in the conversation `session` if there is one.
#[tauri::command]
pub async fn agent_run(path: PathBuf, agent: String, plan: bool, model: Option<String>, session: Option<String>, prompt: String, on_line: tauri::ipc::Channel<String>) -> Result<Outcome, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let (args, input) = invocation(&agent, plan, model.as_deref(), session.as_deref(), &prompt)?;
        if agent == "agy" {
            if let Some(d) = agy_folder(&path)? {
                return Err(format!("Not started: this project has a {d} folder, and Antigravity would run the hooks and servers set up in it. Use another agent here."));
            }
        }
        let env = agent_path();
        let mut c = cmd(find(&agent, &env).ok_or_else(|| format!("{agent} is not installed"))?.to_str().ok_or("bad path")?);
        c.args(args).current_dir(&path).env("PATH", env);
        if agent == "opencode" {
            c.env("OPENCODE_DISABLE_PROJECT_CONFIG", "1").env("OPENCODE_CONFIG_CONTENT", if plan { OPENCODE_READS } else { OPENCODE_RULES });
        }
        let before = inputs_hash(&path, "");
        let error = run_lines(c, input, |l| drop(on_line.send(l))).err();
        Ok(Outcome { changed: inputs_hash(&path, "") != before, error })
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Ends the run: asks first, and kills what is left after 5 seconds.
#[tauri::command]
pub fn agent_stop() {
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

/// The app is closing: nobody is left to read or stop the agent.
pub fn kill_on_exit() {
    if let Some(r) = running().as_ref() {
        kill_tree(r.pid, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_is_never_an_argument() {
        for a in AGENTS {
            let (args, input) = invocation(a, false, Some("m1"), Some("s1"), "--help \"me\"").unwrap();
            assert!(!args.iter().any(|x| x.contains("--help")), "{a}");
            assert!(input.contains("--help"), "{a}");
            assert!(args.contains(&"m1".to_string()) && args.contains(&"s1".to_string()), "{a}");
            assert!(invocation(a, false, Some("--yolo"), None, "x").is_err() && invocation(a, false, None, Some("-x"), "x").is_err());
        }
        assert!(invocation("codex", false, None, Some("s1"), "x").unwrap().0.ends_with(&["resume".into(), "s1".into(), "-".into()]));
        assert!(invocation("sh", false, None, None, "x").is_err());
        for rules in [OPENCODE_RULES, OPENCODE_READS, AGY_RULES, AGY_READS] {
            serde_json::from_str::<serde_json::Value>(rules).unwrap();
        }
    }

    #[test]
    fn a_plan_has_nothing_to_write_with() {
        let args = |a| invocation(a, true, None, None, "x").unwrap().0.join(" ");
        assert!(args("claude").contains("--tools=Read,Glob,Grep") && !args("claude").contains("Edit,"));
        assert!(args("codex").contains("--sandbox read-only") && args("agy").contains("write_file(*)"));
    }

    #[test]
    fn antigravity_stays_out_of_a_project_with_its_hooks() {
        let d = std::env::temp_dir().join(format!("overtree-agy-{}", std::process::id()));
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("main.tex"), "x").unwrap();
        assert_eq!(agy_folder(&d).unwrap(), None);
        std::fs::create_dir(d.join(".Agents")).unwrap();
        assert_eq!(agy_folder(&d).unwrap().as_deref(), Some(".Agents"));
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
            assert!(run_lines(sh("true"), String::new(), |_| ()).unwrap_err().contains("already"));
            agent_stop();
        });
        assert_eq!(stopped.unwrap_err(), "Stopped");
        assert!(t.elapsed().as_secs() < 20 && running().is_none());
    }
}
