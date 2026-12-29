//! Building PDFs: TeX in its sandbox, what its log says, and the kept PDFs in `builds/`.
use crate::*;

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub(crate) struct TexError {
    pub(crate) file: String,
    pub(crate) line: u32,
    pub(crate) message: String,
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Build {
    /// One engine pass instead of the full latexmk cycle.
    pub(crate) quick: bool,
    pub(crate) pdf: Option<PathBuf>,
    pub(crate) errors: Vec<TexError>,
    pub(crate) cached: bool,
    /// Tail of latexmk output when it failed without a parsable error.
    pub(crate) log: String,
}

/// Picks `file:line: message` lines that `-file-line-error` makes TeX print.
pub(crate) fn parse_log(log: &str) -> Vec<TexError> {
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
pub(crate) fn clean_head(path: &Path) -> Option<String> {
    let repo = git2::Repository::open(path).ok()?;
    let mut so = git2::StatusOptions::new();
    so.include_untracked(true).recurse_untracked_dirs(true);
    if !repo.statuses(Some(&mut so)).ok()?.is_empty() {
        return None;
    }
    Some(repo.head().ok()?.peel_to_commit().ok()?.id().to_string())
}

pub(crate) fn engine_flag(engine: &str) -> Result<&'static str, String> {
    match engine {
        "pdflatex" => Ok("-pdf"),
        "xelatex" => Ok("-xelatex"),
        "lualatex" => Ok("-lualatex"),
        "latex" => Ok("-pdfdvi"), // latex → DVI → dvipdf, like Overleaf's "LaTeX"
        _ => Err(format!("unknown engine {engine}")),
    }
}

/// Longest a TeX run may take: a document that loops (`\def\a{\a}\a`) would lock the project for good.
pub(crate) const TEX_LIMIT: std::time::Duration = std::time::Duration::from_secs(600);

/// Ends `pid` and everything it started: its process group on Unix (TERM, or KILL if `hard`), its process tree on Windows.
pub(crate) fn kill_tree(pid: u32, hard: bool) {
    #[cfg(unix)]
    drop(Command::new("kill").args([if hard { "-KILL" } else { "-TERM" }, "--", &format!("-{pid}")]).status());
    #[cfg(not(unix))]
    drop((hard, cmd("taskkill").args(["/T", "/F", "/PID", &pid.to_string()]).status())); // always forced: there is no gentler signal
}

/// Runs `c` in its own process group (Windows: its process tree is killed) and kills everything it started after
/// `limit`; the flag says it was killed. latexmk leaves its engine running if only latexmk is killed.
pub(crate) fn run_limited(mut c: Command, limit: std::time::Duration) -> std::io::Result<(std::process::Output, bool)> {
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
pub(crate) fn tex_home() -> PathBuf {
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
pub(crate) fn tex_cmd(program: &str, project: &Path, outdir: &Path) -> Command {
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
pub(crate) async fn latexmk(project: PathBuf, src: PathBuf, outdir: PathBuf, flag: &'static str, keep: Option<PathBuf>, keep_failed: bool) -> Result<Build, String> {
    tex_run(project, src, outdir, None, flag, keep, keep_failed).await
}

/// With `single` (an engine and the TeX code it runs before the document) runs that engine once instead of
/// latexmk's full cycle: one pass is several times faster, but references, the TOC and the bibliography may lag
/// one build behind.
pub(crate) async fn tex_run(project: PathBuf, src: PathBuf, outdir: PathBuf, single: Option<(&'static str, String)>, flag: &'static str, keep: Option<PathBuf>, keep_failed: bool) -> Result<Build, String> {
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
    let mut pdf = whole_pdf(&pdf).then_some(pdf);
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

/// Whether TeX finished the file: a run that stops, or prints no page, leaves an empty or a cut one.
pub(crate) fn whole_pdf(pdf: &Path) -> bool {
    use std::io::{Read, Seek, SeekFrom};
    let end = || -> std::io::Result<Vec<u8>> {
        let mut f = fs::File::open(pdf)?;
        let from = f.metadata()?.len().saturating_sub(1024);
        f.seek(SeekFrom::Start(from))?;
        let mut b = vec![];
        f.read_to_end(&mut b)?;
        Ok(b)
    };
    end().is_ok_and(|b| b.windows(5).any(|w| w == b"%%EOF"))
}

/// Where a commit's PDF is kept: `<project>/builds/<date> <sha7> <author> · <main file> · <engine>.pdf`,
/// readable in Finder and git-excluded. Its SyncTeX file sits in `.cache/synctex/` so the folder
/// holds only PDFs. The main file is in the name: one commit has one PDF per document.
pub(crate) fn commit_pdf(path: &Path, sha: &str, main: &str, engine: &str) -> PathBuf {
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
pub(crate) const KEPT_PDFS: usize = 20;

/// Deletes all but the `keep` newest PDFs in `builds/` (by modification time), with their SyncTeX and error
/// files; `spare` is the one about to be read or written and stays. Only the app's own names (` · `, see
/// `commit_pdf`): a project may keep PDFs of its own in a `builds` folder.
pub(crate) fn prune_builds(path: &Path, spare: &Path, keep: usize) {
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
pub(crate) fn under_main(errors: &mut [TexError], main: &str) {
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
pub(crate) fn synctex_for(pdf: &Path) -> PathBuf {
    let project = pdf.parent().and_then(Path::parent).unwrap_or(Path::new("."));
    project.join(".cache/synctex").join(format!("{}.synctex.gz", pdf.file_stem().unwrap_or_default().to_string_lossy()))
}

/// `.cache/synctex/<pdf stem>.errors.json`: the errors of a kept PDF.
pub(crate) fn errors_for(pdf: &Path) -> PathBuf {
    synctex_for(pdf).with_file_name(format!("{}.errors.json", pdf.file_stem().unwrap_or_default().to_string_lossy()))
}

/// PDFs the frontend may read or query: our build output and kept builds only.
pub(crate) fn own_pdf(path: &Path, pdf: &Path) -> Result<(), String> {
    let ok = (pdf.starts_with(path.join(".cache")) || pdf.starts_with(path.join("builds")))
        && !pdf.components().any(|c| c == Component::ParentDir);
    if ok { Ok(()) } else { Err("pdf outside the project's builds".into()) }
}

pub(crate) fn cached(k: &Path, main: &str) -> Option<Build> {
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
pub(crate) fn quick_engine(engine: &str) -> Option<(&'static str, String)> {
    match engine {
        "pdflatex" => Some(("pdflatex", r"\pdfcompresslevel=0 \pdfobjcompresslevel=0 ".into())),
        "xelatex" => Some(("xelatex", String::new())),
        "lualatex" => Some(("lualatex", r"\directlua{pdf.setcompresslevel(0) pdf.setobjcompresslevel(0)}".into())),
        _ => None,
    }
}

/// Whether TeX code can name the file: none of the characters that mean something else there.
pub(crate) fn plain_name(file: &str) -> bool {
    !file.contains(['%', '#', '\\', '{', '}', '$', '&', '^', '~', '"'])
}

pub(crate) fn copy_build(from: &Path, to: &Path) -> std::io::Result<()> {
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
pub(crate) async fn compile_pages(path: PathBuf, main: String, engine: String, pages: u32) -> Result<Option<PathBuf>, String> {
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
    Ok(Some(pdf).filter(|p| whole_pdf(p)))
}

/// `file` as TeX running in `main`'s folder names it; both are from the project root.
pub(crate) fn beside_main(file: &str, main: &str) -> String {
    let (f, m): (Vec<_>, Vec<_>) = (file.split('/').collect(), main.split('/').collect());
    let (f_dirs, m_dirs) = (&f[..f.len() - 1], &m[..m.len() - 1]);
    let same = f_dirs.iter().zip(m_dirs).take_while(|(a, b)| a == b).count();
    "../".repeat(m_dirs.len() - same) + &f[same..].join("/")
}

/// The TikZ pictures a file defines to be used elsewhere: `pics/car/.style={code=…}` and `car/.pic={…}`.
pub(crate) fn pics_in(tex: &str) -> Vec<String> {
    let tex = strip_comments(tex);
    let mut names: Vec<String> = vec![];
    for (i, _) in tex.match_indices("/.") {
        let (key, named) = (&tex[i + 2..], tex[..i].rsplit(['{', '}', ',', '\n']).next().unwrap_or_default().trim());
        let name = match (key.strip_prefix("style"), key.strip_prefix("pic")) {
            (Some(v), _) if v.trim_start().starts_with('=') => named.strip_prefix("pics/"),
            (_, Some(v)) if v.trim_start().starts_with('=') => Some(named),
            _ => None,
        };
        // what TeX reads as it stands, on a command line too
        if let Some(n) = name.filter(|n| !n.is_empty() && n.chars().all(|c| c.is_alphanumeric() || " -_".contains(c)) && !names.iter().any(|m| m == n)) {
            names.push(n.into());
        }
    }
    names
}

/// What the `{…}` that `s` starts with holds, and what follows it.
fn braced(s: &str) -> Option<(&str, &str)> {
    let s = s.trim_start();
    let mut depth = 0;
    let mut it = s.char_indices();
    while let Some((i, c)) = it.next() {
        match c {
            '\\' => drop(it.next()), // \{ and \} are no braces
            '{' => depth += 1,
            '}' => depth -= 1,
            _ => {}
        }
        if depth == 0 {
            return s[..i].strip_prefix('{').filter(|_| c == '}').map(|inner| (inner, &s[i + 1..]));
        }
    }
    None
}

/// The drawings a file defines as commands, `\newcommand{\scene}[1]{\begin{tikzpicture}…}`, each as `texts` call it:
/// `\scene{0}` and `\scene{1}`.
pub(crate) fn drawings_in(tex: &str, texts: &[String]) -> Vec<String> {
    /// `[…]` at the start of `s`, and what follows.
    fn option(s: &str) -> Option<(&str, &str)> {
        s.trim_start().strip_prefix('[')?.split_once(']')
    }
    let tex = strip_comments(tex);
    let mut calls: Vec<String> = vec![];
    for (i, m) in tex.match_indices("command") {
        if !["\\new", "\\renew", "\\provide"].iter().any(|d| tex[..i].ends_with(d)) {
            continue;
        }
        let rest = tex[i + m.len()..].trim_start_matches('*').trim_start();
        let (name, rest) = braced(rest).unwrap_or_else(|| rest.split_at(rest.find(['[', '{']).unwrap_or(rest.len())));
        let name = name.trim();
        let (args, rest) = option(rest).unwrap_or(("0", rest));
        let (default, rest) = option(rest).map_or((false, rest), |(_, r)| (true, r));
        let (Ok(args), Some((body, _))) = (args.trim().parse::<usize>(), braced(rest)) else { continue };
        if !name.starts_with('\\') || !["{tikzpicture}", "\\includegraphics"].iter().any(|d| body.contains(d)) {
            continue;
        }
        for text in texts {
            for (at, _) in text.match_indices(name) {
                let after = &text[at + name.len()..];
                if after.starts_with(|c: char| c.is_alphabetic()) {
                    continue; // a longer name
                }
                let given = if default { option(after).map_or(after, |(_, r)| r) } else { after };
                let Some(end) = (usize::from(default)..args).try_fold(given, |r, _| braced(r).map(|(_, r)| r)) else { continue };
                let call = text[at..text.len() - end.len()].replace('\n', " ");
                if !call.contains('#') && !calls.contains(&call) {
                    calls.push(call);
                }
            }
        }
    }
    calls.truncate(40); // a sheet to look at, and a command line's worth
    calls
}

/// One .tex file on its own: `main` is started as always, with its preamble, and in place of its text comes `part`.
/// Numbers of references come from the last build's files, copied to a folder of their own. A file that is a document
/// itself (`\documentclass`) is built as it is. One that prints nothing but defines drawings is shown as a sheet of
/// them, each with its name.
#[tauri::command]
pub(crate) async fn compile_part(path: PathBuf, main: String, engine: String, part: String) -> Result<Build, String> {
    let flag = engine_flag(&engine)?;
    let (src, file) = (inside(&path, &main)?, inside(&path, &part)?);
    let text = fs::read(&file).map_err(|e| format!("{part}: {e}"))?;
    let cache = prepare_cache(&path)?;
    let out = cache.join("part");
    fs::create_dir_all(&out).map_err(|e| e.to_string())?;
    // before anything is begun: a chapter may quote the line, inside a verbatim or a listing
    let own = String::from_utf8_lossy(&text)
        .lines()
        .map(str::trim_start)
        .take_while(|l| !l.starts_with("\\begin{") || l.starts_with("\\begin{filecontents"))
        .any(|l| l.starts_with("\\documentclass"));
    let root = if own { &part } else { &main };
    let stem = Path::new(root).file_stem().unwrap_or_default().to_string_lossy().into_owned();
    let old = out.join(format!("{stem}.pdf")); // another file's is not this one's
    let mut b = if own {
        let _ = fs::remove_file(old);
        tex_run(path, file, out, None, flag, None, false).await?
    } else {
        let (program, first) = quick_engine(&engine).ok_or("A single file can be shown with pdfLaTeX, XeLaTeX or LuaLaTeX, not with LaTeX")?;
        if !plain_name(&main) || !plain_name(&part) {
            return Err(format!("{part} cannot be shown alone: TeX does not take a file name with % # $ & ^ ~ \\ {{ }} or a quote in it"));
        }
        let _ = fs::remove_file(old);
        let build = cache.join("build");
        if build.join(format!("{stem}.aux")).exists() {
            copy_build(&build, &out).map_err(|e| e.to_string())?;
        }
        let run = |sheet: &str| {
            let again = if sheet.is_empty() { "" } else { r"\let\newcommand\providecommand" };
            let only = format!(r"\AddToHook{{begindocument/end}}{{{again}\input{{{}}}{sheet}\enddocument}}", beside_main(&part, &main));
            tex_run(path.clone(), src.clone(), out.clone(), Some((program, only + &first)), flag, None, false)
        };
        let b = run("").await?;
        let mut sheet = String::new();
        // loaded by the preamble too, its \newcommand finds the names taken
        let twice = b.pdf.is_none() && !b.errors.is_empty() && b.errors.iter().all(|e| e.message.contains("already defined"));
        if no_pages(&b) || twice {
            let text = String::from_utf8_lossy(&text);
            let dir = src.parent().unwrap();
            let mut files = vec![];
            walk_tex(dir, dir, &mut files);
            files.retain(|f| f.ends_with(".tex"));
            files.sort();
            let texts: Vec<_> = files.iter().filter_map(|f| fs::read_to_string(dir.join(f)).ok()).map(|t| strip_comments(&t)).collect();
            for n in pics_in(&text) {
                sheet += &format!(r"\noindent\begin{{tikzpicture}}[baseline]\pic{{{n}}};\end{{tikzpicture}}\qquad\texttt{{\detokenize{{{n}}}}}\par\bigskip ");
            }
            for c in drawings_in(&text, &texts) {
                sheet += &format!(r"\noindent {c}\par\nopagebreak\smallskip\noindent\texttt{{\detokenize{{{c}}}}}\par\bigskip ");
            }
        }
        let drawn = if sheet.is_empty() { None } else { Some(run(&sheet).await?).filter(|d| d.pdf.is_some()) };
        drawn.unwrap_or(b)
    };
    if no_pages(&b) {
        return Err(format!("{part} prints nothing by itself, it may only define commands: show the file that uses them"));
    }
    under_main(&mut b.errors, root);
    Ok(b)
}

/// Whether TeX went through without an error and printed nothing. The log is empty then, unless LuaTeX takes the lack
/// of pages for an error.
fn no_pages(b: &Build) -> bool {
    b.pdf.is_none() && b.errors.is_empty() && (b.log.is_empty() || b.log.to_lowercase().contains("no pages of output"))
}

/// Builds `main` with latexmk into `.cache/build`. On a clean tree the PDF is kept in `builds/`
/// (see `commit_pdf`) and reused next time without running TeX.
#[tauri::command]
pub(crate) async fn compile(path: PathBuf, main: String, engine: String, fast: bool) -> Result<Build, String> {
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
        if f == fp && (fast || !b.quick) && b.pdf.as_deref().is_some_and(whole_pdf) {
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
    let _ = fs::remove_file(&stamp); // from here on the PDF in build/ is no longer the one it describes
    if quick {
        // latexmk's record of its last build: with the edit undone it would call the quick pass's PDF up to date
        let _ = fs::remove_file(cache.join("build").join(format!("{stem}.fdb_latexmk")));
    }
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
pub(crate) fn inputs_hash(root: &Path, seed: &str) -> u64 {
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
pub(crate) async fn build_version(path: PathBuf, sha: String, main: String, engine: String) -> Result<Build, String> {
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
