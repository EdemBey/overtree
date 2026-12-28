//! The project's backlog: `<project>/.overtree/backlog.md`, its history (`backlog-history.jsonl`), and
//! the last text the app knew (`backlog-last.md`). All under `.overtree/`, which is kept out of git.
use crate::{git_exclude, own_file, save_atomic};
use serde::Serialize;
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

/// What `backlog_read` answers: the file's text (empty when missing), whether it exists yet, and the
/// text the app last knew (from `backlog-last.md`, empty when never recorded) so the caller can diff.
#[derive(Serialize, Debug, PartialEq)]
pub struct BacklogText {
    text: String,
    exists: bool,
    last: String,
}

const HISTORY_MAX: usize = 1000;
/// Held across read-modify-write of the history and last-text files.
static LOG_LOCK: Mutex<()> = Mutex::new(());

fn dir_of(path: &Path) -> PathBuf {
    path.join(".overtree")
}
fn backlog_file(path: &Path) -> Result<PathBuf, String> {
    own_file(path, "backlog.md")
}
fn history_file(path: &Path) -> Result<PathBuf, String> {
    own_file(path, "backlog-history.jsonl")
}
fn last_file(path: &Path) -> Result<PathBuf, String> {
    own_file(path, "backlog-last.md")
}

/// Reads the backlog without creating anything; a missing file is `{text: "", exists: false, last}`.
#[tauri::command]
pub fn backlog_read(path: PathBuf) -> Result<BacklogText, String> {
    let last = fs::read_to_string(last_file(&path)?).unwrap_or_default();
    match fs::read_to_string(backlog_file(&path)?) {
        Ok(text) => Ok(BacklogText { text, exists: true, last }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BacklogText { text: String::new(), exists: false, last }),
        Err(e) => Err(e.to_string()),
    }
}

/// Writes the backlog, refusing if the file is no longer `base` (what the app last read or wrote).
/// Creates `.overtree/` on the first write and keeps it out of git.
#[tauri::command]
pub fn backlog_write(path: PathBuf, text: String, base: String) -> Result<(), String> {
    let _lock = LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let file = backlog_file(&path)?;
    let now = match fs::read_to_string(&file) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.to_string()),
    };
    if now != base {
        return Err("CHANGED_ON_DISK: backlog.md was changed by another program".into());
    }
    fs::create_dir_all(dir_of(&path)).map_err(|e| e.to_string())?;
    git_exclude(&path, "/.overtree/");
    save_atomic(&file, &text)
}

/// Every recorded change set, oldest first; a broken line is skipped rather than hiding the rest.
#[tauri::command]
pub fn backlog_history(path: PathBuf) -> Result<Vec<serde_json::Value>, String> {
    let text = match fs::read_to_string(history_file(&path)?) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(e.to_string()),
    };
    Ok(text
        .lines()
        .filter(|l| !l.trim().is_empty())
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect())
}

/// Appends one change set to the history (keeping the newest 1000 lines) and remembers `last` as the
/// text the app knows, so the next reads can tell what someone else changed.
#[tauri::command]
pub fn backlog_log(path: PathBuf, entry: serde_json::Value, last: String) -> Result<(), String> {
    let _lock = LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = dir_of(&path);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    git_exclude(&path, "/.overtree/");
    let hf = history_file(&path)?;
    let mut lines: Vec<String> = match fs::read_to_string(&hf) {
        Ok(s) => s.lines().filter(|l| !l.trim().is_empty()).map(String::from).collect(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
        Err(e) => return Err(e.to_string()),
    };
    lines.push(serde_json::to_string(&entry).map_err(|e| e.to_string())?);
    let keep = if lines.len() > HISTORY_MAX { lines.split_off(lines.len() - HISTORY_MAX) } else { lines };
    save_atomic(&hf, &(keep.join("\n") + "\n"))?;
    save_atomic(&last_file(&path)?, &last)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn scratch(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("overtree-backlog-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    #[test]
    fn read_missing_creates_nothing() {
        let p = scratch("missing");
        let got = backlog_read(p.clone()).unwrap();
        assert_eq!(got, BacklogText { text: String::new(), exists: false, last: String::new() });
        assert!(!p.join(".overtree").exists());
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn write_checks_base_creates_folder_excludes_it_and_leaves_no_temp() {
        let p = scratch("write");
        let text = "# Backlog\n\n## Goals\n- one\n";
        backlog_write(p.clone(), text.into(), String::new()).unwrap();
        let got = backlog_read(p.clone()).unwrap();
        assert_eq!(got, BacklogText { text: text.into(), exists: true, last: String::new() });
        let exclude = fs::read_to_string(p.join(".git/info/exclude")).unwrap();
        assert!(exclude.lines().any(|l| l.trim() == "/.overtree/"));

        let err = backlog_write(p.clone(), "other".into(), "what the app last read".into()).unwrap_err();
        assert!(err.starts_with("CHANGED_ON_DISK"), "{err}");
        assert_eq!(fs::read_to_string(backlog_file(&p).unwrap()).unwrap(), text);

        backlog_write(p.clone(), "two".into(), text.into()).unwrap();
        assert_eq!(fs::read_to_string(backlog_file(&p).unwrap()).unwrap(), "two");
        let names: Vec<String> = fs::read_dir(p.join(".overtree"))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert!(names.iter().all(|n| !n.contains("overtree-tmp")), "{names:?}");
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn write_with_base_on_missing_file_refuses_wrong_base() {
        let p = scratch("create");
        let err = backlog_write(p.clone(), "x".into(), "not empty".into()).unwrap_err();
        assert!(err.starts_with("CHANGED_ON_DISK"));
        assert!(!p.join(".overtree/backlog.md").exists());
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn log_appends_remembers_last_and_keeps_newest_1000_lines() {
        let p = scratch("log");
        let dir = p.join(".overtree");
        fs::create_dir_all(&dir).unwrap();
        let mut seed = String::new();
        for i in 0..1004 {
            seed.push_str(&format!("{{\"time\":{i},\"who\":\"file\",\"changes\":[]}}\n"));
        }
        fs::write(history_file(&p).unwrap(), seed).unwrap();
        fs::write(backlog_file(&p).unwrap(), "# Backlog\n\n## Goals\n- one\n").unwrap();
        let entry = json!({"time": 2000, "who": "you", "changes": [{"kind": "added", "section": "goals", "text": "x"}]});
        backlog_log(p.clone(), entry.clone(), "the new backlog".into()).unwrap();
        assert_eq!(fs::read_to_string(last_file(&p).unwrap()).unwrap(), "the new backlog");
        let got = backlog_history(p.clone()).unwrap();
        assert_eq!(got.len(), 1000);
        assert_eq!(got[0]["time"], json!(5));
        assert_eq!(got[999], entry);
        assert_eq!(backlog_read(p.clone()).unwrap().last, "the new backlog");
        // a later read keeps the file's text and its last-known text apart
        assert_eq!(backlog_read(p.clone()).unwrap().text, "# Backlog\n\n## Goals\n- one\n");

        // a broken line in the file is skipped, not fatal
        let mut raw = fs::read_to_string(history_file(&p).unwrap()).unwrap();
        raw.push_str("not json\n");
        fs::write(history_file(&p).unwrap(), raw).unwrap();
        assert_eq!(backlog_history(p.clone()).unwrap().len(), 1000);
        assert_eq!(backlog_history(p.clone()).unwrap().last().unwrap(), &entry);
        let _ = fs::remove_dir_all(&p);
    }

    #[test]
    fn history_missing_is_empty() {
        let p = scratch("nohist");
        assert!(backlog_history(p.clone()).unwrap().is_empty());
        let _ = fs::remove_dir_all(&p);
    }
}
