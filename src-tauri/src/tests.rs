//! Tests of the crate root and of `overleaf`, `sync`, `synctex` and `tex`.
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
fn zotero_key_is_no_git_token_and_files_stay_in_its_storage() {
    assert!(!is_git_host(ZOTERO) && !is_git_host(OVERLEAF_SESSION) && is_git_host("github.com"));
    let d = scratch("zotero");
    fs::create_dir_all(d.join("AB12")).unwrap();
    fs::write(d.join("AB12/a.pdf"), "x").unwrap();
    fs::write(d.join("out.pdf"), "x").unwrap();
    let at = |f: &str| zotero_file(&d, &serde_json::json!({ "key": "AB12", "filename": f }));
    assert_eq!(at("a.pdf"), Some(d.join("AB12").join("a.pdf")));
    assert_eq!(at("../out.pdf"), None);
    assert_eq!(at("gone.pdf"), None);
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn json_goes_to_curl_quoted_and_in_ascii() {
    assert_eq!(curl_json(&serde_json::json!({ "t": "a\"b\nй😀" })), r#""{\"t\":\"a\\\"b\\n\\u0439\\ud83d\\ude00\"}""#);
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

#[test]
fn only_web_links_open() {
    assert_eq!(web_link("https://doi.org/10.1/x?a=1#b").unwrap(), "https://doi.org/10.1/x?a=1#b");
    for bad in ["file:///etc/passwd", "javascript:alert(1)", "https://bank.com@evil.com/", "-a Calculator", "/etc/passwd", "ms-settings:x"] {
        assert!(web_link(bad).is_err(), "{bad}");
    }
}

#[test]
fn a_file_is_named_from_the_main_files_folder() {
    for (file, main, name) in [("a.tex", "main.tex", "a.tex"), ("ch/a.tex", "main.tex", "ch/a.tex"), ("p/ch/a.tex", "p/main.tex", "ch/a.tex"), ("tab/a.tex", "p/q/main.tex", "../../tab/a.tex"), ("p/a.tex", "p/q/main.tex", "../a.tex")] {
        assert_eq!(beside_main(file, main), name);
    }
}

#[test]
fn pictures_a_file_defines() {
    let tex = "\\tikzset{\n  dim/.style={thin},\n  % pics/old/.style={code={}},\n  pics/car top/.style={code={\n    \\fill (0,0) circle (1);}},\n  pics/car top/.default=red,\n  bird/.pic={\\draw (0,0) -- (1,1);}, #1/.pic={}, pics/two/.style 2 args={code={}}}";
    assert_eq!(pics_in(tex), ["car top", "bird"]);
}

#[test]
fn drawings_a_file_defines_as_commands() {
    let tex = "% \\newcommand{\\old}{\\begin{tikzpicture}\\end{tikzpicture}}\n\\providecommand{\\scene}[1]{%\n\\begin{tikzpicture}\\ifnum#1=1 \\{\\fi\\end{tikzpicture}}\n\\newcommand\\logo{\\includegraphics{a}}\\newcommand{\\car}[2][red]{\\begin{tikzpicture}\\end{tikzpicture}}\\newcommand{\\R}{\\mathbb{R}}";
    let texts = ["\\scene{1} \\scene{0} \\scene{1} \\scenery{2} \\R \\old", "\\newcommand{\\two}[1]{\\scene{#1}} \\logo \\car[blue]{a} \\car{b\n{c}} \\scene"].map(String::from);
    assert_eq!(drawings_in(tex, &texts), ["\\scene{1}", "\\scene{0}", "\\logo", "\\car[blue]{a}", "\\car{b {c}}"]);
}

/// A file that only defines drawings, as TikZ pictures or as commands, is shown as a sheet of them.
#[test]
fn defined_pictures_alone() {
    if !have_latexmk() {
        return;
    }
    for engine in ["pdflatex", "xelatex", "lualatex"] {
        let d = Tmp::new(&format!("pics-{engine}"));
        fs::write(d.0.join("main.tex"), "\\documentclass{article}\n\\usepackage{tikz}\n\\input{pics}\n\\begin{document}\nText\n\\end{document}\n").unwrap();
        fs::write(d.0.join("pics.tex"), "\\tikzset{pics/car_top/.style={code={\\fill[#1] (0,0) circle (1);\\typeout{DRAWN}}}, pics/car_top/.default=red}\n").unwrap();
        let b = tauri::async_runtime::block_on(compile_part(d.0.clone(), "main.tex".into(), engine.into(), "pics.tex".into())).unwrap();
        let log = fs::read_to_string(b.pdf.expect(engine).with_extension("log")).unwrap();
        assert!(b.errors.is_empty() && log.contains("DRAWN") && log.contains("(1 page"), "{engine}: {log}");
        fs::write(d.0.join("scene.tex"), "\\providecommand{\\scene}[1]{\\begin{tikzpicture}\\fill (0,0) circle (1);\\end{tikzpicture}\\typeout{SCENE #1}}%\n").unwrap();
        fs::write(d.0.join("ch.tex"), "\\input{scene}\\scene{7}\n").unwrap();
        let b = tauri::async_runtime::block_on(compile_part(d.0.clone(), "main.tex".into(), engine.into(), "scene.tex".into())).unwrap();
        assert!(b.errors.is_empty() && fs::read_to_string(b.pdf.expect(engine).with_extension("log")).unwrap().contains("SCENE 7"), "{engine}");
        // by \newcommand, and loaded by the preamble already
        fs::write(d.0.join("pics.tex"), "\\newcommand{\\scene}[1]{\\begin{tikzpicture}\\fill (0,0) circle (1);\\end{tikzpicture}\\typeout{NEW #1}}\n").unwrap();
        let b = tauri::async_runtime::block_on(compile_part(d.0.clone(), "main.tex".into(), engine.into(), "pics.tex".into())).unwrap();
        assert!(b.errors.is_empty() && fs::read_to_string(b.pdf.expect(engine).with_extension("log")).unwrap().contains("NEW 7"), "{engine}");
    }
}

/// A quick pass, then its edit undone: latexmk knows that source as built, and the .aux is the same, but the PDF is the quick pass's.
#[test]
fn a_full_build_replaces_an_undone_quick_one() {
    if !have_latexmk() {
        return;
    }
    let d = Tmp::new("undone-quick");
    let build = |text: &str, fast: bool| {
        fs::write(d.0.join("main.tex"), format!("\\documentclass{{article}}\n\\begin{{document}}\n{text}\n\\end{{document}}\n")).unwrap();
        tauri::async_runtime::block_on(compile(d.0.clone(), "main.tex".into(), "pdflatex".into(), fast)).unwrap().pdf.unwrap();
        fs::read_to_string(d.0.join(".cache/build/main.log")).unwrap().contains("EDITED")
    };
    assert!(!build("One", false));
    assert!(build("Two\\typeout{EDITED}", true));
    assert!(!build("One", false), "the full build kept the quick one's PDF");
}

/// One file alone has the project's preamble and the last build's numbers, and leaves that build as it was.
#[test]
fn one_file_alone() {
    if !have_latexmk() {
        return;
    }
    for engine in ["pdflatex", "xelatex", "lualatex"] {
        let d = Tmp::new(&format!("part-{engine}"));
        let d = &d.0;
        fs::create_dir_all(d.join("doc/tab")).unwrap();
        fs::write(d.join("doc/main.tex"), "\\documentclass{article}\n\\newcommand\\mine{Ours}\n\\begin{document}\nBefore\\newpage\n\\section{S}\\label{s}\n\\input{tab/one}\n\\end{document}\n").unwrap();
        fs::write(d.join("doc/tab/one.tex"), "\\mine\nSee \\ref{s}.\n").unwrap();
        fs::write(d.join("alone.tex"), "\\documentclass{article}\n\\begin{document}\nAlone\n\\end{document}\n").unwrap();
        let part = |f: &str| tauri::async_runtime::block_on(compile_part(d.clone(), "doc/main.tex".into(), engine.into(), f.into())).unwrap();
        let first = part("doc/tab/one.tex"); // no build yet: the reference is unknown, the page is there
        assert!(first.errors.is_empty() && first.pdf.is_some(), "{engine}: {}", first.log);
        tauri::async_runtime::block_on(compile(d.clone(), "doc/main.tex".into(), engine.into(), false)).unwrap();
        let aux = fs::read_to_string(d.join(".cache/build/main.aux")).unwrap();
        let b = part("doc/tab/one.tex");
        let pdf = b.pdf.expect(engine);
        let log = fs::read_to_string(pdf.with_extension("log")).unwrap();
        assert!(b.errors.is_empty() && log.contains("(1 page") && !log.contains("undefined"), "{engine}: {log}");
        assert!(!tauri::async_runtime::block_on(synctex_boxes(d.clone(), pdf, "doc/tab/one.tex".into(), vec![2])).unwrap().is_empty(), "{engine}: no way to the source");
        assert_eq!(fs::read_to_string(d.join(".cache/build/main.aux")).unwrap(), aux);
        fs::write(d.join("doc/tab/one.tex"), "\\mine\n\\nosuch\n").unwrap();
        assert_eq!(part("doc/tab/one.tex").errors.first().map(|e| (e.file.as_str(), e.line)), Some(("doc/tab/one.tex", 2)), "{engine}");
        fs::write(d.join("doc/tab/macro.tex"), "\\newcommand\\later[1]{\\ifnum#1=1 One\\fi}\n").unwrap();
        let nothing = tauri::async_runtime::block_on(compile_part(d.clone(), "doc/main.tex".into(), engine.into(), "doc/tab/macro.tex".into()));
        assert!(nothing.is_err_and(|e| e.contains("macro.tex prints nothing by itself")), "{engine}");
        let own = part("alone.tex");
        assert!(own.errors.is_empty() && own.pdf.is_some_and(|p| p.ends_with("alone.pdf")), "{engine}: {}", own.log);
    }
}

#[test]
fn a_pdf_that_was_cut_is_none() {
    let d = Tmp::new("cut-pdf");
    let f = d.0.join("a.pdf");
    assert!(!whole_pdf(&f));
    for (text, whole) in [("", false), ("%PDF-1.5\n1 0 obj", false), ("%PDF-1.5\ntrailer\n%%EOF\n", true)] {
        fs::write(&f, text).unwrap();
        assert_eq!(whole_pdf(&f), whole, "{text}");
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
        ".claude/settings.json", "sub/.Codex/config.toml", "café.aux", "Глава.log", "my \"notes\".key", "main.bcf", "main.run.xml", "slides.nav", "slides.snm", "main.idx",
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

#[test]
fn autosaves_keep_the_files_and_leave_git_alone() {
    let (d, me, _) = server_and_clones("autosave");
    let state = || (g(&me, &["rev-parse", "HEAD"]), g(&me, &["status", "--porcelain"]), g(&me, &["diff", "--cached"]));
    let kept = |file: &str| run_git(git(&me).args(["show", &format!("{AUTOSAVES}:{file}")])).ok();
    assert!(!autosave(&me).unwrap(), "all is committed");
    // staged by hand, edited on, a new file, one that is private, and a repository inside
    fs::write(me.join("main.tex"), "staged\n").unwrap();
    g(&me, &["add", "main.tex"]);
    fs::write(me.join("main.tex"), "typed\n").unwrap();
    fs::write(me.join("new é.tex"), "new\n").unwrap();
    fs::write(me.join("id_rsa"), "key\n").unwrap();
    fs::write(me.join("main.aux"), "aux\n").unwrap();
    fs::create_dir_all(me.join(".overtree")).unwrap();
    fs::write(me.join(".overtree/notes.json"), "[]").unwrap();
    g(&me, &["init", "-q", "inner"]);
    fs::write(me.join("inner/x.tex"), "x\n").unwrap();
    for hook in ["pre-commit", "prepare-commit-msg", "post-commit"] {
        fs::write(me.join(".git/hooks").join(hook), "#!/bin/sh\ntouch hook-ran\nexit 1\n").unwrap();
        #[cfg(unix)]
        fs::set_permissions(me.join(".git/hooks").join(hook), std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    }
    let before = state();
    assert!(autosave(&me).unwrap());
    assert_eq!(state(), before);
    assert!(!me.join("hook-ran").exists());
    assert_eq!([kept("main.tex").as_deref(), kept("new é.tex").as_deref()], [Some("typed"), Some("new")]);
    for not in ["id_rsa", "main.aux", ".overtree/notes.json", "inner", "inner/x.tex"] {
        assert!(kept(not).is_none(), "{not}");
    }
    assert!(!autosave(&me).unwrap(), "nothing new");
    fs::write(me.join("main.tex"), "typed on\n").unwrap();
    assert!(autosave(&me).unwrap());
    assert_eq!(list_autosaves(me.clone()).len(), 2);
    // neither a push of the user's own nor a sync sends them, and a commit leaves them there
    for f in ["id_rsa", "main.aux"] {
        fs::remove_file(me.join(f)).unwrap();
    }
    fs::remove_dir_all(me.join("inner")).unwrap();
    fs::remove_dir_all(me.join(".git/hooks")).unwrap();
    g(&me, &["push", "-q"]);
    assert_eq!(sync(&me, "Intro").unwrap(), "Committed “Intro” · pushed");
    assert_eq!(g(&d.0.join("server"), &["for-each-ref", "--format=%(refname)"]), "refs/heads/main");
    assert_eq!(list_autosaves(me.clone()).len(), 2);
    assert!(!autosave(&me).unwrap(), "all is committed again");
    // one of them can be restored, and a file it lacks but the user made since stays
    let first = list_autosaves(me.clone())[1].sha.clone();
    fs::write(me.join("later.tex"), "later\n").unwrap();
    autosave(&me).unwrap();
    restore(&me, &first, None, "Before").unwrap();
    assert_eq!(fs::read_to_string(me.join("main.tex")).unwrap(), "typed\n");
    assert!(me.join("later.tex").exists());
}

#[test]
fn autosave_before_the_first_commit_and_conflict_marks_outside_a_merge() {
    let d = Tmp::new("autosave-first");
    g(&d.0, &["init", "-q", "-b", "main"]);
    for (key, value) in [("user.name", "me"), ("user.email", "x@example.org"), ("commit.gpgsign", "false")] {
        g(&d.0, &["config", key, value]);
    }
    fs::write(d.0.join("main.tex"), "one\n").unwrap();
    let _ = autosave(&d.0); // there may be no index to copy yet
    assert!(run_git(git(&d.0).args(["rev-parse", "-q", "--verify", "HEAD"])).is_err(), "the user has not committed");
    commit(&d.0, "one", &mut vec![]).unwrap();
    fs::write(d.0.join("main.tex"), "two\n").unwrap();
    g(&d.0, &["stash", "-q"]);
    fs::write(d.0.join("main.tex"), "three\n").unwrap();
    commit(&d.0, "three", &mut vec![]).unwrap();
    assert!(run_git(git(&d.0).args(["stash", "pop"])).is_err());
    assert!(commit(&d.0, "x", &mut vec![]).unwrap_err().contains("conflict marks"));
    assert_eq!(g(&d.0, &["log", "-1", "--format=%s"]), "three");
}

#[test]
fn sync_asks_for_a_name_and_email_when_git_has_none() {
    let (_d, me, them) = server_and_clones("identity");
    let forget = || for key in ["user.name", "user.email"] {
        g(&me, &["config", "--unset", key]);
    };
    forget();
    g(&me, &["config", "user.useConfigOnly", "true"]); // git guesses nothing from the machine's name
    fs::write(me.join("main.tex"), "typed\n").unwrap();
    // the machine that runs the tests may have an identity of its own
    if need_identity(&me).is_err() {
        assert_eq!(sync(&me, "mine").unwrap_err(), NO_IDENTITY);
        assert_eq!(restore(&me, "HEAD", None, "x").unwrap_err(), NO_IDENTITY);
    }
    assert!(save_identity(&me, " ", "a@b.c").is_err());
    save_identity(&me, "Ann Lee", "a@b.c").unwrap();
    assert_eq!(sync(&me, "mine").unwrap(), "Committed “mine” · pushed");
    assert_eq!(g(&me, &["log", "-1", "--format=%an <%ae>"]), "Ann Lee <a@b.c>");
    // nothing to commit, but both sides have commits: the merge needs a name too
    fs::write(them.join("refs.bib"), "@book{a}\n").unwrap();
    sync(&them, "refs").unwrap();
    fs::write(me.join("main.tex"), "more\n").unwrap();
    g(&me, &["commit", "-qam", "by hand"]);
    forget();
    if need_identity(&me).is_err() {
        assert_eq!(sync(&me, "").unwrap_err(), NO_IDENTITY);
    }
}

#[test]
fn notes_are_never_published_nor_replaced() {
    let (_d, me, them) = server_and_clones("private");
    fs::create_dir_all(me.join(".overtree")).unwrap();
    fs::write(me.join(".overtree/backlog.md"), "mine\n").unwrap();
    fs::create_dir_all(me.join(".cache")).unwrap();
    fs::write(me.join("CLAUDE.md"), "x\n").unwrap();
    // a co-author's .gitignore undoes the exclude
    fs::write(them.join(".gitignore"), "!/.overtree/\n!/.cache/\n").unwrap();
    sync(&them, "").unwrap();
    fs::write(me.join(".cache/x"), "x\n").unwrap();
    sync(&me, "").unwrap();
    fs::write(me.join("main.tex"), "changed\n").unwrap();
    sync(&me, "").unwrap();
    let files = g(&me, &["ls-tree", "-r", "--name-only", "@{u}"]);
    assert!(files.contains(".gitignore") && !files.contains("overtree") && !files.contains(".cache") && !files.contains("CLAUDE"), "{files}");
    // and one who publishes theirs does not replace mine
    sync(&them, "").unwrap();
    fs::create_dir_all(them.join(".overtree")).unwrap();
    fs::write(them.join(".overtree/backlog.md"), "theirs\n").unwrap();
    g(&them, &["add", "-f", ".overtree"]);
    g(&them, &["commit", "-q", "-m", "x"]);
    g(&them, &["push", "-q"]);
    assert!(sync(&me, "").unwrap_err().contains("private to each computer"));
    assert_eq!(fs::read_to_string(me.join(".overtree/backlog.md")).unwrap(), "mine\n");
    sync(&them, "").unwrap(); // their next sync takes it out again, and leaves it on their disk
    assert_eq!(fs::read_to_string(them.join(".overtree/backlog.md")).unwrap(), "theirs\n");
    sync(&me, "").unwrap();
    assert_eq!(fs::read_to_string(me.join(".overtree/backlog.md")).unwrap(), "mine\n");
    assert_eq!(git_state(me.clone()).unwrap().changed, 0, "what is never published is no change either");
    // git would write over my own CLAUDE.md, because it is ignored
    fs::write(them.join("CLAUDE.md"), "theirs\n").unwrap();
    g(&them, &["add", "-f", "CLAUDE.md"]);
    g(&them, &["commit", "-q", "-m", "z"]);
    g(&them, &["push", "-q"]);
    assert!(sync(&me, "").unwrap_err().contains("move yours away"));
    assert_eq!(fs::read_to_string(me.join("CLAUDE.md")).unwrap(), "x\n");
    fs::remove_file(me.join("CLAUDE.md")).unwrap();
    sync(&me, "").unwrap();
    assert_eq!(fs::read_to_string(me.join("CLAUDE.md")).unwrap(), "theirs\n");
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
    assert!(has_synctex(&std::env::temp_dir().join("overtree-no-such.pdf")).unwrap_err().contains("last build failed"));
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
    assert_eq!(title_of("\\titleformat{\\chapter}{\\Huge}\n\\title{My Thesis}").as_deref(), Some("My Thesis"));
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

#[test]
fn assets_are_the_projects_own() {
    let d = std::env::temp_dir().join(format!("overtree-assets-{}", std::process::id()));
    let _ = fs::remove_dir_all(&d);
    let p = d.join("p");
    fs::create_dir_all(p.join("img")).unwrap();
    fs::write(p.join("img/Logo.PNG"), "x").unwrap();
    fs::write(p.join("main.tex"), "x").unwrap();
    fs::write(d.join("out.png"), "secret").unwrap();
    assert_eq!(asset(&p, "img/Logo.PNG").unwrap(), b"x");
    assert!(asset(&p, "main.tex").is_err() && asset(&p, "../out.png").is_err() && asset(&p, "no.png").is_err());
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(d.join("out.png"), p.join("img/link.png")).unwrap();
        assert!(asset(&p, "img/link.png").is_err());
    }
    let _ = fs::remove_dir_all(&d);
}

#[test]
fn the_tree_makes_and_renames_files_but_never_over_another() {
    let t = Tmp::new("tree-files");
    let p = t.0.join("p");
    fs::create_dir_all(p.join("builds")).unwrap();
    fs::write(t.0.join("out.tex"), "theirs").unwrap();
    files::create(&p, "parts", true).unwrap();
    assert_eq!(others(&p), ["parts/"]); // seen while it is empty
    files::create(&p, "parts/a.tex", false).unwrap();
    fs::write(p.join("parts/a.tex"), "text").unwrap();
    assert!(files::create(&p, "parts/a.tex", false).unwrap_err().contains("already there"));
    files::create(&p, "parts/b.tex", false).unwrap();
    assert!(files::rename(&p, "parts/a.tex", "parts/b.tex").unwrap_err().contains("already there"));
    files::rename(&p, "parts", "chapters").unwrap();
    assert_eq!(fs::read_to_string(p.join("chapters/a.tex")).unwrap(), "text");
    for bad in ["", "../out.tex", ".git", ".git/x", "builds/x", "Builds", "chapters/.x", "a:b.tex", "aux.tex", "COM1", "x.", "x ", "no/x.tex", "/x", "chapters\\x.tex", "x.log", "node_modules"] {
        assert!(files::create(&p, bad, false).is_err(), "{bad}");
        assert!(files::rename(&p, "chapters/a.tex", bad).is_err(), "{bad}");
        assert!(bad == "a:b.tex" || files::delete(&p, bad).is_err(), "{bad}");
    }
    // a merge that stopped: a renamed file would lose its conflict, and its marks would be published
    g(&p, &["init", "-q"]);
    fs::write(p.join(".git/MERGE_HEAD"), format!("{}\n", "0".repeat(40))).unwrap();
    assert!(files::rename(&p, "chapters/a.tex", "chapters/c.tex").unwrap_err().contains("merge") && files::delete(&p, "chapters").is_err());
    fs::remove_dir_all(p.join(".git")).unwrap();
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(&t.0, p.join("up")).unwrap();
        assert!(files::delete(&p, "up/out.tex").is_err() && files::rename(&p, "up/out.tex", "mine.tex").is_err());
    }
    assert_eq!(fs::read_to_string(t.0.join("out.tex")).unwrap(), "theirs");
}

/// Git on a disk that ignores case misses a rename of case alone, and Overleaf would never get it.
#[test]
fn a_rename_of_case_alone_reaches_git() {
    let t = Tmp::new("tree-case");
    fs::write(t.0.join("Intro.tex"), "text").unwrap();
    commit_all(&t.0, 1);
    files::rename(&t.0, "Intro.tex", "intro.tex").unwrap();
    stage(&t.0).unwrap();
    assert_eq!(run_git(git(&t.0).args(["ls-files"])).unwrap().trim(), "intro.tex");
    #[cfg(target_os = "linux")]
    {
        fs::write(t.0.join("Intro.tex"), "another").unwrap();
        assert!(files::rename(&t.0, "Intro.tex", "intro.tex").is_err());
    }
}

/// Only on GitHub's machines (or with CI set): it leaves a file in the real Trash.
#[test]
fn a_deleted_folder_goes_to_the_trash() {
    if std::env::var_os("CI").is_none() {
        return;
    }
    let t = Tmp::new("tree-trash");
    fs::create_dir_all(t.0.join("overtree test")).unwrap();
    fs::write(t.0.join("overtree test/a.tex"), "text").unwrap();
    match files::delete(&t.0, "overtree test") {
        Ok(()) => assert!(!t.0.join("overtree test").exists()),
        Err(e) => assert!(t.0.join("overtree test/a.tex").exists() && cfg!(target_os = "linux"), "{e}"), // /tmp may have no Trash there
    }
}
