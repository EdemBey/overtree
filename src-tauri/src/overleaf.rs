//! Overleaf beyond git: signing in, who wrote what in its history, and its versions as commits.
use crate::*;

pub(crate) const OVERLEAF_SESSION: &str = "overleaf-session"; // key in tokens.toml: the www.overleaf.com Cookie header

/// Whether a sign-in is saved here. It can have run out: only Overleaf knows.
#[tauri::command]
pub(crate) fn overleaf_saved() -> bool {
    token_for(OVERLEAF_SESSION).is_some()
}

/// Opens overleaf.com in a window of its own (no access to the app's commands). Once the user is
/// signed in and the project list loads, the site's cookies are saved as `OVERLEAF_SESSION`, the
/// window closes and "overleaf-connected" is emitted. Already signed in: it closes right away.
#[tauri::command]
pub(crate) async fn overleaf_connect(app: tauri::AppHandle) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    if let Some(w) = app.get_webview_window("overleaf") {
        return w.set_focus().map_err(|e| e.to_string());
    }
    let url: url::Url = "https://www.overleaf.com/login".parse().unwrap();
    let w = tauri::WebviewWindowBuilder::new(&app, "overleaf", tauri::WebviewUrl::External(url))
        .title("Sign in to Overleaf — OverTree")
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
pub(crate) async fn overleaf_signout(app: tauri::AppHandle) -> Result<String, String> {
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
pub(crate) fn overleaf_history_people(url: &str, cookie: &str, floor: Option<i64>, since: Option<i64>) -> Result<(Vec<(String, String)>, Option<i64>, Vec<(String, String)>), String> {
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
pub(crate) fn is_http_401(err: &str) -> bool {
    err.contains("error: 401")
}

/// curl to overleaf.com with the saved cookies (handed to curl on stdin, never on its command line); with `to`,
/// the body is written to that file, else returned. 401 or a login page instead of JSON mean the session expired.
pub(crate) fn overleaf_curl(url: &str, cookie: &str, to: Option<&Path>) -> Result<String, String> {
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
    curl_with(c, &format!("url = \"{url}\"\nheader = \"Cookie: {cookie}\"\nheader = \"Accept: application/json\"\n")).map_err(|err| {
        // only 401 (or a login page, see the parsers) means signed out; a 403 is one project we may not read
        if is_http_401(&err) { "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".into() } else { format!("Overleaf: {err}") }
    })
}

/// Runs `c`, a curl that reads its config from stdin (`-K -`), with `cfg` as that config: secrets stay off the
/// command line. Gives the body, or curl's own message.
pub(crate) fn curl_with(mut c: Command, cfg: &str) -> Result<String, String> {
    let mut child = c
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("cannot run curl: {e}"))?;
    std::io::Write::write_all(child.stdin.as_mut().unwrap(), cfg.as_bytes()).map_err(|e| e.to_string())?;
    drop(child.stdin.take());
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// (name, email) of each entry in `{"members": [{first_name, last_name, email, …}]}`.
pub(crate) fn parse_overleaf_members(body: &str) -> Result<Vec<(String, String)>, String> {
    let v: serde_json::Value = serde_json::from_str(body).map_err(|_| "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".to_string())?;
    Ok(v["members"].as_array().into_iter().flatten().filter_map(person).collect())
}

/// An Overleaf user object as (name, email); the name falls back to the email's local part.
pub(crate) fn person(user: &serde_json::Value) -> Option<(String, String)> {
    let name = format!("{} {}", user["first_name"].as_str().unwrap_or(""), user["last_name"].as_str().unwrap_or(""));
    let email = user["email"].as_str().unwrap_or("").to_string();
    let name = if name.trim().is_empty() { email.split('@').next().unwrap_or("").to_string() } else { name.trim().to_string() };
    (!name.is_empty()).then_some((name, email))
}

/// One page of `/project/<id>/updates`, newest edit first.
#[derive(Default, Debug)]
pub(crate) struct HistoryPage {
    /// Everyone on the page, as (name, email).
    pub(crate) people: Vec<(String, String)>,
    /// What the next, older page is asked for with (`nextBeforeTimestamp`; a version number, despite its name).
    pub(crate) next: Option<i64>,
    /// The newest and the oldest edit on the page, in ms.
    pub(crate) newest: Option<i64>,
    pub(crate) oldest: Option<i64>,
    /// Who edited on the site itself after `since`. What came through the git bridge is in git, under its own author.
    pub(crate) fresh: Vec<(String, String)>,
}

/// Reads one page of history; `since` is in unix seconds. A login page instead of JSON means the cookie has expired.
pub(crate) fn parse_overleaf_updates(body: &str, since: i64) -> Result<HistoryPage, String> {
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
pub(crate) struct OlVersion {
    pub(crate) v: i64,
    pub(crate) time: i64,
    pub(crate) authors: Vec<String>,
}

/// Overleaf's own history of a project as versions (newest first): the version number after each
/// group of edits, when, and by whom. Lets Compare reach versions the git bridge never exported.
#[tauri::command]
pub(crate) async fn overleaf_versions(url: String) -> Result<Vec<OlVersion>, String> {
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

pub(crate) fn parse_overleaf_versions(body: &str) -> Result<(Vec<OlVersion>, Option<i64>), String> {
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
pub(crate) fn unzip(zip: &Path, dir: &Path) -> Command {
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
pub(crate) async fn overleaf_version_commit(path: PathBuf, url: String, v: i64, time: i64, authors: Vec<String>) -> Result<String, String> {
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
pub(crate) fn read_overleaf(p: &Project, cookie: &str, force: bool) -> Result<(usize, bool), String> {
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
pub(crate) async fn overleaf_people(force: bool) -> Result<usize, String> {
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
