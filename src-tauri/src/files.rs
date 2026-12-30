//! Creating, renaming and deleting the files and folders of a project, as the tree on the left asks for it.
use crate::{git, inside, merging, plugins, run_git, skipped, slashed, tex_output};
use std::{
    fs,
    path::{Component, Path, PathBuf},
    process::Command,
    sync::Mutex,
};

/// What a new name may not be: a project is shared, and a name that Windows refuses stops a co-author's checkout there.
fn bad_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_lowercase();
    let device = ["con", "prn", "aux", "nul"].contains(&stem.as_str())
        || (stem.len() == 4 && ["com", "lpt"].iter().any(|d| stem.starts_with(d)) && stem.as_bytes()[3].is_ascii_digit());
    device || name.ends_with(['.', ' ']) || name.starts_with(' ') || name.contains(|c: char| c.is_control() || r#"\:*?"<>|"#.contains(c))
}

/// Where `rel` lies. Links in its folders are followed and must stay in the project; one at its end is not: it is
/// the link that is renamed or deleted. Never what the tree hides (dot names) or the app's builds.
fn place(project: &Path, rel: &str, new: bool) -> Result<PathBuf, String> {
    let parts: Vec<String> = Path::new(rel).components().map(|c| match c {
        Component::Normal(n) => Ok(n.to_string_lossy().into_owned()),
        _ => Err(format!("bad path: {rel}")),
    }).collect::<Result<_, _>>()?;
    let hidden = |parts: &[String]| parts.iter().any(|p| p.starts_with('.')) || parts.first().is_some_and(|p| p.eq_ignore_ascii_case("builds"));
    let Some(name) = parts.last() else { return Err(format!("bad path: {rel}")) };
    if new && rel.contains('\\') {
        return Err(format!("{rel}: a name has no \\ in it")); // on Windows it would be a folder's, and the app would not know
    }
    if new && (skipped(name, parts.len() == 1) || tex_output(Path::new(name))) {
        return Err(format!("“{name}” would not be seen in this list: it leaves out what TeX makes on the side, such as .log and .out"));
    }
    if hidden(&parts) {
        return Err(format!("{rel}: names that start with a dot, and the folder builds, are not for this list"));
    }
    if (new || cfg!(windows)) && bad_name(name) {
        return Err(format!("“{name}” is not a name every system can hold: avoid \\ : * ? \" < > |, a dot or a space at the end, and names like aux or con"));
    }
    let file: PathBuf = project.iter().map(|p| p.to_os_string()).chain(parts.iter().map(Into::into)).collect(); // the system's own separators
    let real = |p: &Path| fs::canonicalize(p).map_err(|e| format!("{rel}: {e}"));
    let folder = real(file.parent().ok_or("bad path")?)?;
    let inner = folder.strip_prefix(real(project)?).map_err(|_| format!("{rel} is outside the project"))?;
    if hidden(&inner.iter().map(|p| p.to_string_lossy().into_owned()).collect::<Vec<_>>()) {
        return Err(format!("bad path: {rel}"));
    }
    Ok(file)
}

/// A new empty file or folder. Never over one that is there.
#[tauri::command(async)]
pub(crate) fn create_entry(path: PathBuf, rel: String, folder: bool) -> Result<(), String> {
    plugins::known_project(&path)?;
    create(&path, &rel, folder)
}
pub(crate) fn create(project: &Path, rel: &str, folder: bool) -> Result<(), String> {
    let at = place(project, rel, true)?;
    if folder { fs::create_dir(at) } else { fs::File::create_new(at).map(|_| ()) }.map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("{rel} is already there"),
        _ => format!("{rel}: {e}"),
    })
}

/// What was dropped on the window from another program: the page may name these files of the
/// computer and no others.
static DROPPED: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());
pub(crate) fn dropped(paths: &[PathBuf]) {
    *DROPPED.lock().unwrap() = paths.to_vec();
}
pub(crate) fn was_dropped(from: &Path) -> Result<(), String> {
    if DROPPED.lock().unwrap().iter().any(|f| f == from) { Ok(()) } else { Err(format!("{} was not dropped here", from.display())) }
}

/// Copies a dropped file into the project, as `to`. Says how the project calls it.
#[tauri::command(async)]
pub(crate) fn add_dropped(path: PathBuf, from: PathBuf, to: String) -> Result<String, String> {
    plugins::known_project(&path)?;
    was_dropped(&from)?;
    copy_in(&path, &from, &to)
}
/// Never over a file that is there. One that is the project's already is not copied: it goes by the name it has.
pub(crate) fn copy_in(project: &Path, from: &Path, to: &str) -> Result<String, String> {
    let fails = |e: std::io::Error| format!("{to}: {e}");
    let real = fs::canonicalize(from).map_err(fails)?;
    if let Ok(inner) = real.strip_prefix(fs::canonicalize(project).map_err(fails)?) {
        let rel = slashed(inner);
        return place(project, &rel, false).map(|_| rel);
    }
    let meta = fs::metadata(&real).map_err(fails)?;
    if !meta.is_file() {
        return Err(format!("{to} is a folder: make it with New folder, and drop the files on it"));
    }
    if meta.len() > 100 << 20 {
        return Err(format!("{to} is bigger than 100 MB, more than GitHub takes"));
    }
    let at = place(project, to, true)?;
    let mut source = fs::File::open(&real).map_err(fails)?;
    let mut copy = fs::File::create_new(&at).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => format!("{to} is already there"),
        _ => fails(e),
    })?;
    if let Err(e) = std::io::copy(&mut source, &mut copy) {
        drop(copy);
        let _ = fs::remove_file(&at); // half a file is none
        return Err(fails(e));
    }
    Ok(to.to_string())
}

/// When each of `files` changed last, in milliseconds; 0 for one that is not there.
#[tauri::command(async)]
pub(crate) fn file_times(path: PathBuf, files: Vec<String>) -> Result<Vec<u64>, String> {
    plugins::known_project(&path)?;
    Ok(files.iter().map(|f| changed(&path, f).unwrap_or(0)).collect())
}
pub(crate) fn changed(project: &Path, rel: &str) -> Option<u64> {
    let time = fs::symlink_metadata(inside(project, rel).ok()?).ok()?.modified().ok()?;
    Some(time.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as u64)
}

/// Shows a file or a folder of the project in the system's file manager; by "", the project's own folder.
#[tauri::command(async)]
pub(crate) fn show_entry(path: PathBuf, rel: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    let at = if rel.is_empty() { path } else { place(&path, &rel, false)? };
    if fs::symlink_metadata(&at).is_err() {
        return Err(format!("{} is not there any more", at.display()));
    }
    show(&at, rel.is_empty()).map_err(|e| format!("cannot open the file manager: {e}"))
}
/// `inside`: opens the folder itself, instead of the one it lies in with it selected.
#[cfg(target_os = "macos")]
fn show(at: &Path, inside: bool) -> std::io::Result<()> {
    let mut c = Command::new("open");
    if !inside {
        c.arg("-R");
    }
    c.arg(at).spawn().map(drop)
}
#[cfg(windows)]
fn show(at: &Path, inside: bool) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // Explorer reads its line by itself: the quotes stand around the path alone, and no path has one in it
    let at = at.display().to_string().replace('/', "\\");
    Command::new("explorer").raw_arg(if inside { format!("\"{at}\"") } else { format!("/select,\"{at}\"") }).spawn().map(drop)
}
#[cfg(all(unix, not(target_os = "macos")))]
fn show(at: &Path, inside: bool) -> std::io::Result<()> {
    // the desktop's own file manager selects the file; where none answers, the folder is opened
    if let Some(url) = url::Url::from_file_path(at).ok().filter(|_| !inside) {
        let item = format!("array:string:{}", url.as_str().replace(',', "%2C")); // a comma would begin the next item
        let asked = Command::new("dbus-send")
            .args(["--session", "--print-reply", "--reply-timeout=3000", "--dest=org.freedesktop.FileManager1", "/org/freedesktop/FileManager1", "org.freedesktop.FileManager1.ShowItems", &item, "string:"])
            .output();
        if asked.is_ok_and(|o| o.status.success()) {
            return Ok(());
        }
    }
    let folder = if inside { at } else { at.parent().unwrap_or(at) };
    Command::new("xdg-open").arg(folder).spawn().map(drop)
}

/// A conflicted file that is gone from its place counts as settled: the next sync would publish its marks under the new name.
fn not_merging(project: &Path) -> Result<(), String> {
    if merging(project) { Err("nothing was changed: finish or undo the merge first".into()) } else { Ok(()) }
}

/// Renames a file or a folder. Never over one that is there.
#[tauri::command(async)]
pub(crate) fn rename_entry(path: PathBuf, from: String, to: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    rename(&path, &from, &to)
}
pub(crate) fn rename(project: &Path, from: &str, to: &str) -> Result<(), String> {
    not_merging(project)?;
    let (a, b) = (place(project, from, false)?, place(project, to, true)?);
    // on a disk that ignores case Intro.tex "is there" when intro.tex becomes it; the folder's list tells the two apart
    let case_only = a.parent() == b.parent() && from.to_lowercase() == to.to_lowercase();
    let listed = || fs::read_dir(b.parent().unwrap()).is_ok_and(|d| d.flatten().any(|e| Some(e.file_name().as_os_str()) == b.file_name()));
    if if case_only { listed() } else { fs::symlink_metadata(&b).is_ok() } {
        return Err(format!("{to} is already there"));
    }
    // shortcut: a file made under that name between the check and the rename is replaced; use renameat2 and its kin if that ever bites
    fs::rename(&a, &b).map_err(|e| format!("{from}: {e}"))?;
    if case_only {
        // there git keeps the old name for ever, and Overleaf, which does not ignore case, would not find the new one
        let _ = run_git(git(project).args(["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", from]));
    }
    Ok(())
}

/// Moves a file or a folder to the system's Trash. Where there is none nothing is deleted, and the error says so.
#[tauri::command(async)]
pub(crate) fn delete_entry(path: PathBuf, rel: String) -> Result<(), String> {
    plugins::known_project(&path)?;
    delete(&path, &rel)
}
pub(crate) fn delete(project: &Path, rel: &str) -> Result<(), String> {
    not_merging(project)?;
    let at = place(project, rel, false)?;
    fs::symlink_metadata(&at).map_err(|e| format!("{rel}: {e}"))?;
    trash(&at).map_err(|e| format!("{rel} was not deleted, it could not be moved to the Trash: {e}"))
}

#[cfg(target_os = "macos")]
fn trash(at: &Path) -> Result<(), String> {
    use objc2_foundation::{NSFileManager, NSString, NSURL};
    let url = NSURL::fileURLWithPath(&NSString::from_str(at.to_str().ok_or("its name is not text")?));
    NSFileManager::defaultManager().trashItemAtURL_resultingItemURL_error(&url, None).map_err(|e| e.localizedDescription().to_string())
}

#[cfg(target_os = "linux")]
fn trash(at: &Path) -> Result<(), String> {
    use gio::prelude::FileExt;
    gio::File::for_path(at).trash(gio::Cancellable::NONE).map_err(|e| e.to_string())
}

/// `RecycleItem`, for it only recycles: the better known `IFileOperation::DeleteItem` deletes for good, without a
/// word, what the Recycle Bin cannot take (a network drive has none).
#[cfg(windows)]
fn trash(at: &Path) -> Result<(), String> {
    use windows::{core::HSTRING, Win32::{System::Com::*, UI::Shell::*}};
    let name = HSTRING::from(at.as_os_str());
    let work = move || unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let done = (|| {
            let bin: IShellItem = SHGetKnownFolderItem(&FOLDERID_RecycleBinFolder, KF_FLAG_DEFAULT, None)?;
            let item: IShellItem = SHCreateItemFromParsingName(&name, None)?;
            let source: ITransferSource = item.GetParent()?.BindToHandler(None, &BHID_Transfer)?;
            source.RecycleItem(&item, &bin, TSF_NORMAL.0 as u32).map(|_| ())
        })();
        CoUninitialize();
        done
    };
    // a thread of its own: the shell wants COM set up its way, which the pool's threads must not keep
    std::thread::spawn(work).join().map_err(|_| "the shell failed".to_string())?.map_err(|e: windows::core::Error| e.to_string())
}
