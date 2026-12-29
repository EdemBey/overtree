//! Overleaf beyond git: signing in, who wrote what in its history, and its versions as commits.
use crate::*;

pub(crate) const OVERLEAF_SESSION: &str = "overleaf-session"; // key in tokens.toml: the www.overleaf.com Cookie header

/// Whether a sign-in is saved here. It can have run out: only Overleaf knows.
#[tauri::command]
pub(crate) fn overleaf_saved() -> bool {
    token_for(OVERLEAF_SESSION).is_some()
}

/// Whether the account signed in to Overleaf has git for its own projects; none if Overleaf does not say it clearly.
/// Its plan's name would not tell: a university's plan may have it.
#[tauri::command]
pub(crate) async fn overleaf_git() -> Option<bool> {
    let cookie = token_for(OVERLEAF_SESSION)?;
    tauri::async_runtime::spawn_blocking(move || has_git(&overleaf_curl("https://www.overleaf.com/user/features", &cookie, None).ok()?)).await.ok()?
}
pub(crate) fn has_git(features: &str) -> Option<bool> {
    serde_json::from_str::<serde_json::Value>(features).ok()?["gitBridge"].as_bool()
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
/// the body is written to that file, else returned. A login page instead of JSON means the session expired, and so may a 401 or 403 (`signed_out`).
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
    let config = |url: &str| format!("url = \"{url}\"\nheader = \"Cookie: {cookie}\"\nheader = \"Accept: application/json\"\n");
    curl_with(c, &config(url)).map_err(|err| {
        // a project answers 403 to a stranger, signed out or not: a page that is only for the signed in tells which
        let out = signed_out(&err, || {
            let mut c = cmd("curl");
            c.args(["-sS", "--fail", "--max-time", "30", "-K", "-"]);
            curl_with(c, &config("https://www.overleaf.com/user/features"))
        });
        if out { "OVERLEAF_LOGIN: the Overleaf cookie was not accepted (expired?)".into() } else { format!("Overleaf: {err}") }
    })
}

/// Whether curl's error `err` means that the sign-in ran out. `ask` gets a page that answers 401 without one.
pub(crate) fn signed_out(err: &str, ask: impl FnOnce() -> Result<String, String>) -> bool {
    is_http_401(err) || (err.contains("error: 403") && ask().is_err_and(|e| is_http_401(&e)))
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

// ---- a new project on Overleaf, made from this one the official way (https://www.overleaf.com/devs) ----
// The browser sends the files, under the account signed in there; the app's own sign-in is not used. Overleaf then has
// a project with files and a history of its own, so `publish` cannot take it: `join_overleaf` ties the two together.

/// What was last sent to Overleaf: the commit whose files the new project there must have.
const SENT: &str = "refs/overtree/overleaf-sent";
/// The largest zip sent through the form. Overleaf's server takes a form of 2 MB (services/web/app/src/infrastructure/
/// Server.mjs in its source), and base64 in a form makes a zip about 1.4 times larger.
const FORM_MAX: usize = 1_400_000;
/// The largest zip that Overleaf's own upload takes.
const UPLOAD_MAX: usize = 50 * 1024 * 1024;

pub(crate) fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    bytes.chunks(3).fold(String::with_capacity(bytes.len() / 3 * 4 + 4), |mut out, c| {
        let n = (c[0] as usize) << 16 | (*c.get(1).unwrap_or(&0) as usize) << 8 | *c.get(2).unwrap_or(&0) as usize;
        for i in 0..4 {
            out.push(if i <= c.len() { ABC[n >> (18 - 6 * i) & 63] as char } else { '=' });
        }
        out
    })
}

/// The answer of a git command as it is: `run_git` is for text.
pub(crate) fn git_bytes(path: &Path, args: &[&str]) -> Result<Vec<u8>, String> {
    let out = git(path).args(args).output().map_err(|e| format!("cannot run git: {e}"))?;
    if out.status.success() { Ok(out.stdout) } else { Err(brief(&String::from_utf8_lossy(&out.stderr))) }
}

/// Commits what changed, as a sync does and with its rules for private files, and gives that commit and its files as a zip.
pub(crate) fn pack(path: &Path, message: &str) -> Result<(String, Vec<u8>), String> {
    let why = |e: String| if e == NO_IDENTITY { e } else { format!("Not sent: {}", brief(&e)) };
    if merging(path) {
        return Err(why("finish or undo the merge first".into()));
    }
    commit(path, message, &mut vec![]).map_err(why)?;
    let head = run_git(git(path).args(["rev-parse", "HEAD"])).map_err(why)?;
    // autocrlf would send other line ends than the commit has
    let zip = git_bytes(path, &["-c", "core.autocrlf=false", "archive", "--format=zip", &head]).map_err(why)?;
    if zip.len() > UPLOAD_MAX { Err(why("the project is over 50 MB as a zip, more than Overleaf takes".into())) } else { Ok((head, zip)) }
}

/// The page that hands `zip` to Overleaf as soon as the browser shows it.
pub(crate) fn overleaf_page(zip: &[u8], main: &str, engine: &str) -> String {
    let main = main.replace('&', "&amp;").replace('"', "&quot;").replace('<', "&lt;");
    let engine = if engine == "latex" { "latex_dvipdf" } else { engine };
    let engine = if ["latex_dvipdf", "pdflatex", "xelatex", "lualatex"].contains(&engine) { engine } else { "pdflatex" };
    format!(
        "<!DOCTYPE html><meta charset=\"utf-8\"><title>OverTree to Overleaf</title><p>Sending the project to Overleaf…</p>\
        <form method=\"post\" action=\"https://www.overleaf.com/docs\"><input type=\"hidden\" name=\"main_document\" value=\"{main}\">\
        <input type=\"hidden\" name=\"engine\" value=\"{engine}\"><input type=\"hidden\" name=\"snip_uri\" value=\"data:application/zip;base64,{}\">\
        <button>Open in Overleaf</button></form><script>document.forms[0].submit()</script>",
        base64(zip)
    )
}

/// Gives `page` to the first browser that asks for the address returned, then to nobody: the paper is never in a file.
/// Only this computer reaches it, and only with the random name in the address. Given up after five minutes.
pub(crate) fn serve_once(page: String) -> Result<String, String> {
    use std::{hash::{BuildHasher, RandomState}, io::{Read, Write}, time::{Duration, Instant}};
    let err = |e: std::io::Error| e.to_string();
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(err)?;
    listener.set_nonblocking(true).map_err(err)?;
    let name = format!("{:016x}{:016x}", RandomState::new().hash_one(0), RandomState::new().hash_one(1));
    let url = format!("http://{}/{name}", listener.local_addr().map_err(err)?);
    std::thread::spawn(move || {
        let end = Instant::now() + Duration::from_secs(300);
        while Instant::now() < end {
            let Ok((mut s, _)) = listener.accept() else {
                std::thread::sleep(Duration::from_millis(50));
                continue;
            };
            // a browser may open a connection and say nothing on it
            let _ = (s.set_nonblocking(false), s.set_read_timeout(Some(Duration::from_secs(2))), s.set_write_timeout(Some(Duration::from_secs(30))));
            let (mut head, mut buf) = (vec![], [0; 4096]);
            while head.len() < 65536 && !head.windows(4).any(|w| w == b"\r\n\r\n") {
                match s.read(&mut buf) {
                    Ok(n) if n > 0 => head.extend(&buf[..n]),
                    _ => break,
                }
            }
            if !head.starts_with(format!("GET /{name} ").as_bytes()) {
                let _ = s.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                continue;
            }
            let top = format!("HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n", page.len());
            if s.write_all(top.as_bytes()).and_then(|_| s.write_all(page.as_bytes())).is_ok() {
                return;
            }
        }
    });
    Ok(url)
}

/// Opens the browser, where Overleaf makes a new project of this one. `TOO_LARGE`: the form does not take it; called
/// again with `save`, the zip is written there and Overleaf's project list opens, to upload it by hand.
#[tauri::command]
pub(crate) async fn send_to_overleaf(path: PathBuf, message: String, main: String, engine: String, save: Option<PathBuf>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        plugins::known_project(&path)?;
        let (head, zip) = pack(&path, &message)?;
        let page = match save {
            Some(to) => {
                fs::write(&to, zip).map_err(|e| format!("Not sent: {}: {e}", to.display()))?;
                "https://www.overleaf.com/project".to_string()
            }
            None if zip.len() > FORM_MAX => return Err("TOO_LARGE".into()),
            None => serve_once(overleaf_page(&zip, &main, &engine))?,
        };
        run_git(git(&path).args(["update-ref", SENT, &head]))?;
        open_in_browser(&page)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Whether Overleaf leaves `file` out of a project made from a zip (`fileIgnorePattern` in its settings).
fn overleaf_skips(file: &str) -> bool {
    let file = file.to_lowercase();
    let name = file.rsplit('/').next().unwrap_or_default();
    let ext = name.rsplit_once('.').map_or("", |(_, e)| e);
    file.split('/').any(|d| ["__macosx", ".git", ".texpadtmp", ".r", ".venv", "venv"].contains(&d))
        || (name.starts_with('.') && name != ".latexmkrc")
        || ["dvi", "aux", "log", "toc", "out", "pdfsync", "synctex", "synctex(busy)", "fdb_latexmk", "fls", "nlo", "ind", "glo", "gls", "glg", "bbl", "blg", "doc", "docx", "gz", "swp"].contains(&ext)
}

/// Whether `theirs` is `mine` as Overleaf keeps it: it ends the lines of a text its own way, and may put a greeting in
/// comments at the top.
// shortcut: a text in an old encoding, which Overleaf turns into UTF-8, counts as different; compare the decoded text if someone has one
fn same_text(mine: &[u8], theirs: &[u8]) -> bool {
    let text = |b: &[u8]| std::str::from_utf8(b).ok().map(|t| t.replace("\r\n", "\n").replace('\r', "\n"));
    mine == theirs
        || text(mine).zip(text(theirs)).is_some_and(|(a, b)| b.strip_suffix(a.as_str()).is_some_and(|top| top.is_empty() || (top.ends_with('\n') && top.lines().all(|l| l.is_empty() || l.starts_with('%')))))
}

/// The files of the commit `rev`: name, and its mode and blob.
pub(crate) fn blobs(path: &Path, rev: &str) -> Result<std::collections::BTreeMap<String, (String, String)>, String> {
    let out = run_git(git(path).args(["ls-tree", "-r", "-z", rev]))?;
    let file = |l: &str| {
        let (about, f) = l.split_once('\t')?;
        let about: Vec<&str> = about.split(' ').collect();
        Some((f.to_string(), (about.first()?.to_string(), about.last()?.to_string())))
    };
    Ok(out.split('\0').filter_map(file).collect())
}

/// The files that are not the same in `sent` and in `theirs`, what Overleaf has of it.
fn differ(path: &Path, sent: &str, theirs: &str) -> Result<Vec<String>, String> {
    let files = |rev: &str| blobs(path, rev).map(|b| b.into_iter().map(|(f, (_, blob))| (f, blob)).collect::<std::collections::BTreeMap<_, _>>());
    let (mine, there) = (files(sent)?, files(theirs)?);
    let same = |a: &str, b: &str| -> Result<bool, String> { Ok(a == b || same_text(&git_bytes(path, &["cat-file", "blob", a])?, &git_bytes(path, &["cat-file", "blob", b])?)) };
    let mut other = vec![];
    for (f, a) in &mine {
        if !(match there.get(f) { Some(b) => same(a, b)?, None => overleaf_skips(f) }) {
            other.push(f.clone());
        }
    }
    other.extend(there.keys().filter(|f| !mine.contains_key(*f)).cloned());
    Ok(other)
}

/// What a sync would do to the files of an Overleaf project that was not made from this one: the user is asked first.
#[derive(Serialize, Debug, PartialEq)]
pub(crate) struct Overwrite {
    /// The commit that was looked at and what is lost of it: the user's yes is for this alone.
    pub(crate) key: String,
    pub(crate) files: usize,
    /// Files that are not here, and would be gone there.
    pub(crate) gone: Vec<String>,
    /// Files that are other here, and would be replaced there.
    pub(crate) changed: Vec<String>,
    /// More than a template: it may be a paper that someone works on.
    pub(crate) large: bool,
    /// This project was sent to Overleaf once: it may be that one, edited a lot since.
    pub(crate) sent: bool,
}

/// What is lost at `theirs` if the files here take its place; none if nothing is.
fn overwrites(path: &Path, theirs: &str) -> Result<Option<Overwrite>, String> {
    // what a commit would take, as it is on the disk
    let out = run_git(git(path).args(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]))?;
    let here: std::collections::HashSet<&str> = out.split('\0').filter(|f| !f.is_empty() && path.join(f).is_file()).collect();
    let tree = run_git(git(path).args(["ls-tree", "-r", "-l", "-z", theirs]))?;
    let (mut gone, mut changed, mut files, mut tex) = (vec![], vec![], 0, 0);
    for (about, f) in tree.split('\0').filter_map(|l| l.split_once('\t')) {
        let about: Vec<&str> = about.split_whitespace().collect();
        files += 1;
        if f.to_lowercase().ends_with(".tex") {
            tex += about.last().and_then(|n| n.parse::<usize>().ok()).unwrap_or(0);
        }
        if !here.contains(f) {
            gone.push(f.to_string());
        } else if !same_text(&fs::read(path.join(f)).map_err(|e| format!("{f}: {e}"))?, &git_bytes(path, &["cat-file", "blob", about[2]])?) {
            changed.push(f.to_string());
        }
    }
    if gone.is_empty() && changed.is_empty() {
        return Ok(None);
    }
    // Overleaf's own templates have up to three files and a main.tex of a few KB
    let large = files > 3 || tex > 12_000 || count(path, theirs)? > 3;
    Ok(Some(Overwrite { key: format!("{theirs} {gone:?} {changed:?}"), files, gone, changed, large, sent: false }))
}

/// Whether `theirs` looks like `sent` with edits: a fifth of it is gone at most, or ten lines of a short one, and more
/// than half of it is there still. Counted by lines, in whatever file they are now; any other file than a text counts as one.
fn edited_since(path: &Path, sent: &str, theirs: &str) -> Result<bool, String> {
    let there = blobs(path, theirs)?;
    let mut lines = std::collections::HashMap::new();
    for (_, blob) in there.values() {
        if let Ok(text) = String::from_utf8(git_bytes(path, &["cat-file", "blob", blob])?) {
            text.lines().for_each(|l| *lines.entry(l.trim_end().to_string()).or_insert(0) += 1);
        }
    }
    let (mut all, mut gone) = (0, 0);
    for (_, (_, blob)) in blobs(path, sent)?.iter().filter(|(f, _)| !overleaf_skips(f)) {
        let Ok(text) = String::from_utf8(git_bytes(path, &["cat-file", "blob", blob])?) else {
            (all, gone) = (all + 1, gone + usize::from(!there.values().any(|(_, b)| b == blob)));
            continue;
        };
        for l in text.lines().map(str::trim_end).filter(|l| !l.is_empty()) {
            all += 1;
            match lines.get_mut(l).filter(|n| **n > 0) {
                Some(n) => *n -= 1,
                None => gone += 1,
            }
        }
    }
    Ok(gone * 5 <= all || (gone <= 10 && gone * 2 < all))
}

/// A commit with the files of `sent` as Overleaf had them before anyone changed them there: its line ends, and without
/// what it leaves out. With this one between the two, a merge sees what was changed on Overleaf, and only that.
fn as_overleaf_had(path: &Path, sent: &str, theirs: &str) -> Result<String, String> {
    let (mine, there) = (blobs(path, sent)?, blobs(path, theirs)?);
    let tree = programs::apart(path, "overtree-overleaf-index", |on_copy| {
        on_copy(&["read-tree", theirs])?;
        for f in there.keys().filter(|f| !mine.contains_key(*f)) {
            on_copy(&["update-index", "--force-remove", "--", f])?;
        }
        for (f, (mode, blob)) in &mine {
            let same = match there.get(f) {
                Some((_, b)) => b == blob || same_text(&git_bytes(path, &["cat-file", "blob", blob])?, &git_bytes(path, &["cat-file", "blob", b])?),
                None => overleaf_skips(f),
            };
            if !same {
                on_copy(&["update-index", "--add", "--cacheinfo", mode, blob, f])?;
            }
        }
        on_copy(&["write-tree"])
    })?;
    run_git(git(path).args(["commit-tree", &tree, "-m", "As sent to Overleaf"]))
}

/// Ties the project to one on Overleaf: from then on a sync goes there. Nothing on the disk or on Overleaf changes here.
/// - The two have a history in common already: a sync merges them as ever.
/// - Overleaf made it of this project (`send_to_overleaf`): the same, also if it was edited there since.
/// - It has other files: the error is `OVERWRITE:` and an `Overwrite`, and nothing changes until the user agreed to that
///   (`agreed`, its key). Then one commit follows both histories, with the files as they are here, so that the next
///   sync can push, and what was there stays in the history.
pub(crate) fn join_overleaf(path: &Path, url: &str, message: &str, agreed: Option<&str>) -> Result<String, String> {
    let why = |e: String| if ["AUTH_REQUIRED:", "OVERWRITE:"].iter().any(|p| e.starts_with(p)) || e == NO_IDENTITY { e } else { format!("Not connected: {}", brief(&e)) };
    if merging(path) {
        return Err(why("finish or undo the merge first".into()));
    }
    let on = run_git(git(path).args(["symbolic-ref", "-q", "--short", "HEAD"])).map_err(|_| why("no branch is checked out".into()))?;
    let head = git_with(path, url, &["ls-remote", "--symref", url, "HEAD"]).map_err(why)?;
    if head.is_empty() {
        return publish(path, url, message);
    }
    let branch = head.lines().find_map(|l| l.strip_prefix("ref: refs/heads/")?.split('\t').next()).unwrap_or("master").to_string();
    const THERE: &str = "refs/overtree/overleaf-new";
    git_with(path, url, &["fetch", "-q", "--no-tags", url, &format!("+refs/heads/{branch}:{THERE}")]).map_err(why)?;
    let done = (|| {
        let theirs = run_git(git(path).args(["rev-parse", THERE]))?;
        if run_git(git(path).args(["merge-base", "HEAD", &theirs])).is_err() {
            // sent from here, and the history here still follows that
            let sent = run_git(git(path).args(["rev-parse", "-q", "--verify", SENT])).ok().filter(|s| run_git(git(path).args(["merge-base", "--is-ancestor", s, "HEAD"])).is_ok());
            let exact = match &sent {
                Some(sent) => differ(path, sent, &theirs)?.is_empty(),
                None => false,
            };
            // shortcut: edited there more than `edited_since` allows, it counts as another project, and the user is asked
            let edited = match &sent {
                Some(sent) if !exact => edited_since(path, sent, &theirs)?,
                _ => false,
            };
            if !exact && !edited {
                if let Some(mut lost) = overwrites(path, &theirs)?.filter(|l| agreed != Some(l.key.as_str())) {
                    lost.sent = sent.is_some();
                    return Err(format!("OVERWRITE:{}", serde_json::to_string(&lost).map_err(|e| e.to_string())?));
                }
            }
            need_identity(path)?;
            if !exact && !edited {
                commit(path, message, &mut vec![])?; // the files the user was asked about, not those of the last commit
            }
            let base = match &sent {
                Some(sent) if edited => as_overleaf_had(path, sent, &theirs)?,
                _ => theirs.clone(),
            };
            let old = run_git(git(path).args(["rev-parse", "HEAD"]))?;
            let both = run_git(git(path).args(["commit-tree", "HEAD^{tree}", "-p", &old, "-p", &base, "-m", "Connect to the project on Overleaf"]))?;
            if edited {
                // for git on this computer, what Overleaf has follows what was sent: so the merge starts from there
                let before = run_git(git(path).args(["rev-parse", &format!("{theirs}^@")]))?;
                run_git(git(path).args(["replace", "-f", "--graft", &theirs, &base]).args(before.lines()))?;
            }
            run_git(git(path).args(["update-ref", "HEAD", &both, &old]))?; // the same files: nothing on disk is touched
        }
        // the server's branch may have another name than this one, and git's own setting refuses to push then
        run_git(git(path).args(["config", "--local", "push.default", "upstream"]))?;
        let verb = if run_git(git(path).args(["config", "--get", "remote.origin.url"])).is_ok() { "set-url" } else { "add" };
        run_git(git(path).args(["remote", verb, "origin", url]))?;
        drop_push_urls(path);
        run_git(git(path).args(["update-ref", &format!("refs/remotes/origin/{branch}"), &theirs]))?;
        run_git(git(path).args(["config", "--local", &format!("branch.{on}.remote"), "origin"]))?;
        run_git(git(path).args(["config", "--local", &format!("branch.{on}.merge"), &format!("refs/heads/{branch}")]))
    })();
    let _ = run_git(git(path).args(["update-ref", "-d", THERE]));
    done.map_err(why)?;
    Ok("Connected to the project on Overleaf. Press Sync to send your files there".into())
}

// ---- a copy of an Overleaf project whose git is not to be had: the user downloads its zip, the app makes a project of it ----

/// Whether `url` is the source zip of the Overleaf project `id`.
pub(crate) fn is_source_zip(url: &url::Url, id: &str) -> bool {
    let host = url.host_str().unwrap_or_default();
    url.scheme() == "https" && (host == "overleaf.com" || host.ends_with(".overleaf.com")) && url.path().eq_ignore_ascii_case(&format!("/project/{id}/download/zip"))
}

/// The most that a zip may hold, unpacked: far more than an Overleaf project, and a disk is not filled by a trick.
const UNPACKED_MAX: usize = 1 << 30;

/// Writes the files of `zip` into `dir`, a new empty folder. Read here and not by the system's unzip: nothing may land
/// outside the folder, be a link, or bring git settings, which can start programs.
// shortcut: no zip64 (over 4 GB or 65,535 files); Overleaf's limits are far below that
pub(crate) fn unpack(zip: &[u8], dir: &Path) -> Result<(), String> {
    use std::io::{Read, Write};
    let broken = || "the zip is damaged, or is no zip".to_string();
    let num = |at: usize, len: usize| zip.get(at..at + len).map(|b| b.iter().rev().fold(0, |n, x| n << 8 | *x as usize)).ok_or_else(broken);
    let end = (zip.len().saturating_sub(65557)..zip.len().saturating_sub(21)).rev().find(|&i| zip[i..].starts_with(b"PK\x05\x06")).ok_or_else(broken)?;
    let (entries, mut at) = (num(end + 10, 2)?, num(end + 16, 4)?);
    let (mut files, mut total) = (vec![], 0);
    for _ in 0..entries {
        if !zip.get(at..).is_some_and(|z| z.starts_with(b"PK\x01\x02")) {
            return Err(broken());
        }
        let (method, crc, packed, size) = (num(at + 10, 2)?, num(at + 16, 4)?, num(at + 20, 4)?, num(at + 24, 4)?);
        let (name_len, extra, comment, mode, local) = (num(at + 28, 2)?, num(at + 30, 2)?, num(at + 32, 2)?, num(at + 40, 2)?, num(at + 42, 4)?);
        let name = std::str::from_utf8(zip.get(at + 46..at + 46 + name_len).ok_or_else(broken)?).map_err(|_| "a file name in the zip cannot be read")?;
        at += 46 + name_len + extra + comment;
        // what a file system would take for ".git": other case, dots and spaces at the end, letters that are not seen, the short name of Windows
        let plain = |part: &str| part.chars().filter(|c| !matches!(c, '\u{200c}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{206a}'..='\u{206f}' | '\u{feff}')).collect::<String>().trim_end_matches(['.', ' ']).to_lowercase();
        let parts: Vec<&str> = name.strip_suffix('/').unwrap_or(name).split('/').collect();
        if parts.iter().any(|p| ["", ".", ".."].contains(p) || p.contains(['\\', ':', '\0'])) || ![0, 0o100000, 0o040000].contains(&(mode & 0o170000)) {
            return Err(format!("the zip has a path or a link that leads out of the project ({name}): nothing was unpacked"));
        }
        if parts.iter().any(|p| [".git", "git~1"].contains(&plain(p).as_str())) || (parts.len() == 1 && plain(parts[0]) == "head") {
            return Err(format!("the zip has git settings of its own ({name}), which could start programs: nothing was unpacked"));
        }
        total += size;
        if total > UNPACKED_MAX {
            return Err("the zip holds more than 1 GB: nothing was unpacked".into());
        }
        files.push((name, method, crc, packed, size, local));
    }
    if !files.iter().any(|(name, ..)| !name.ends_with('/')) {
        return Err("the zip is empty".into());
    }
    for (name, method, crc, packed, size, local) in files {
        let to = dir.join(name);
        let err = |e: std::io::Error| format!("{name}: {e}");
        if name.ends_with('/') {
            fs::create_dir_all(&to).map_err(err)?;
            continue;
        }
        let from = local + 30 + num(local + 26, 2)? + num(local + 28, 2)?;
        let data = zip.get(from..from + packed).ok_or_else(broken)?;
        let mut text = Vec::new();
        match method {
            0 => text.extend(data),
            // never more than the zip says, however much would come out
            8 => drop(flate2::read::DeflateDecoder::new(data).take(size as u64 + 1).read_to_end(&mut text).map_err(|_| broken())?),
            _ => return Err(broken()),
        }
        let mut sum = flate2::Crc::new();
        sum.update(&text);
        if text.len() != size || sum.sum() as usize != crc {
            return Err(broken());
        }
        fs::create_dir_all(to.parent().unwrap()).map_err(err)?;
        fs::OpenOptions::new().write(true).create_new(true).open(&to).and_then(|mut f| f.write_all(&text)).map_err(err)?; // a second file of the same name is an error
    }
    Ok(())
}

/// Makes a project of the zip: a new folder in `parent`, called `name` or, if there is one, `name 2` and so on.
/// If anything goes wrong the folder is not left behind. Gives the project's name, which is `name` too, and the folder.
pub(crate) fn project_of_zip(zip: &[u8], parent: &Path, name: &str) -> Result<(String, PathBuf), String> {
    let name: String = name.chars().map(|c| if c.is_control() || "/\\:*?\"<>|".contains(c) { ' ' } else { c }).collect();
    let name = match name.trim_matches(['.', ' ']) { "" => "Overleaf project", n => n };
    let mut n = 1;
    let dir = loop {
        let dir = parent.join(if n == 1 { name.to_string() } else { format!("{name} {n}") });
        match fs::create_dir(&dir) {
            Ok(()) => break dir,
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && n < 1000 => n += 1,
            Err(e) => return Err(format!("{}: {e}", dir.display())),
        }
    };
    let has_tex = || if list_tex(dir.clone()).files.iter().any(|f| f.ends_with(".tex")) { Ok(()) } else { Err("the zip has no .tex file in it".to_string()) };
    match unpack(zip, &dir).and_then(|_| has_tex()).and_then(|_| adopt(&dir, true, true)) {
        Ok(_) => Ok((name.to_string(), dir)),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir); // made a moment ago by us
            Err(e)
        }
    }
}

/// A project of a zip the user downloaded in their browser; the zip stays.
#[tauri::command]
pub(crate) async fn add_from_zip(zip: PathBuf, parent: PathBuf) -> Result<Project, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = zip.file_stem().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let bytes = fs::read(&zip).map_err(|e| format!("{}: {e}", zip.display()))?;
        let (title, dir) = project_of_zip(&bytes, &parent, &name)?;
        list_again(title, String::new(), dir, true)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// A new folder that no other user of this computer can look into.
pub(crate) fn private_dir(dir: &Path) -> std::io::Result<()> {
    #[allow(unused_mut)]
    let mut b = fs::DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut b, 0o700);
    b.create(dir)
}

const DOWNLOADS: &str = "overtree-download-"; // the folder in the system's temporary one that a zip comes to

/// Removes the download folders in `dir` that are older than `age`: an app that was killed left them. A younger one may
/// belong to another copy of the app that is waiting for its download.
pub(crate) fn sweep_downloads(dir: &Path, age: std::time::Duration) {
    for f in fs::read_dir(dir).into_iter().flatten().flatten() {
        let old = || f.metadata().ok().filter(|m| m.is_dir())?.modified().ok()?.elapsed().ok();
        if f.file_name().to_string_lossy().starts_with(DOWNLOADS) && old().is_some_and(|t| t >= age) {
            let _ = fs::remove_dir_all(f.path());
        }
    }
}

const DOWNLOAD_TITLE: &str = "Download the source as a zip — OverTree";

/// Whether the download window, now at `url`, has to be taken to the page of the project `id`. It opens at the sign-in,
/// because the project's own page tells a stranger only "Restricted". From there Overleaf goes to the project itself, or
/// to the list of projects, as it does with who is signed in already. Once (`done`): what Overleaf says on the
/// project's page stays on screen, a refusal too.
pub(crate) fn on_to_project(url: &url::Url, id: &str, done: &mut bool) -> bool {
    let path = url.path().trim_end_matches('/');
    if *done || url.host_str() != Some("www.overleaf.com") {
        return false;
    }
    let at_list = path == "/project";
    *done = at_list || path.eq_ignore_ascii_case(&format!("/project/{id}"));
    at_list
}

/// Opens Overleaf in a window of its own (no access to the app's commands), where the user signs in, if need be, and
/// downloads the source from the project's page. That zip becomes a project in `parent`. `CLOSED`: the window was closed before that.
#[tauri::command]
pub(crate) async fn overleaf_download(app: tauri::AppHandle, url: String, parent: PathBuf) -> Result<Project, String> {
    use std::sync::atomic::Ordering::SeqCst;
    use tauri::{webview::DownloadEvent, Manager};
    let (host, id, _) = parse_url(&url)?;
    if host != "git.overleaf.com" || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("not an Overleaf project".into());
    }
    if let Some(w) = app.get_webview_window("overleaf-download") {
        let _ = w.set_focus();
        return Err("the window for the download is open already".into());
    }
    sweep_downloads(&std::env::temp_dir(), std::time::Duration::from_secs(24 * 60 * 60));
    let tmp = std::env::temp_dir().join(format!("{DOWNLOADS}{}-{id}", std::process::id()));
    let _ = fs::remove_dir_all(&tmp);
    private_dir(&tmp).map_err(|e| e.to_string())?;
    let zip = tmp.join("source.zip");
    let (tell, told) = std::sync::mpsc::channel::<Result<(), String>>();
    let name = std::sync::Arc::new(std::sync::Mutex::new(id.clone())); // the zip's own name says what the project is called
    let project: url::Url = format!("https://www.overleaf.com/project/{id}").parse().unwrap();
    let page = format!("https://www.overleaf.com/login?redir=/project/{id}").parse().unwrap();
    let (to, named, done) = (zip.clone(), name.clone(), tell.clone());
    // a second click asks for the same zip again: that one is refused, and its failure is not the download's
    let (taken, refused) = [(); 2].map(|_| std::sync::atomic::AtomicBool::new(false)).into();
    let (wanted, opener, project_id) = (id.clone(), app.clone(), id.clone());
    let window = tauri::WebviewWindowBuilder::new(&app, "overleaf-download", tauri::WebviewUrl::External(page))
        .title(DOWNLOAD_TITLE)
        .inner_size(1100.0, 800.0)
        // on Linux all windows share one list of download handlers, and the main window's, which lets every download go to
        // the Downloads folder, comes first. A private window has a list of its own; the price is signing in each time
        .incognito(cfg!(target_os = "linux"))
        // the site's download link asks for a tab of its own, which this window has none of: it is followed here
        .on_new_window(move |url, _| {
            if !is_source_zip(&url, &wanted) {
                return tauri::webview::NewWindowResponse::Allow;
            }
            if let Some(w) = opener.get_webview_window("overleaf-download") {
                let _ = w.navigate(url);
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(move |_, event| match event {
            DownloadEvent::Requested { url, destination } => {
                let ours = is_source_zip(&url, &id) && !taken.swap(true, SeqCst);
                if !ours && is_source_zip(&url, &id) {
                    refused.store(true, SeqCst);
                }
                if ours {
                    if let Some(n) = destination.file_stem().filter(|_| destination.extension().is_some_and(|x| x.eq_ignore_ascii_case("zip"))) {
                        *named.lock().unwrap_or_else(|e| e.into_inner()) = n.to_string_lossy().into_owned();
                    }
                    *destination = to.clone();
                }
                ours
            }
            DownloadEvent::Finished { url, success, .. } => {
                if is_source_zip(&url, &id) && (success || !refused.swap(false, SeqCst)) {
                    let _ = done.send(if success { Ok(()) } else { Err("the download from Overleaf failed".into()) });
                }
                true
            }
            _ => true,
        })
        .build()
        .map_err(|e| e.to_string())?;
    window.on_window_event(move |e| {
        if matches!(e, tauri::WindowEvent::Destroyed) {
            let _ = tell.send(Err("CLOSED".into()));
        }
    });
    tauri::async_runtime::spawn_blocking(move || {
        let (mut there, mut google) = (false, false);
        // the address is looked at, as in `overleaf_connect`: page events do not come for all of the site's redirects
        let said = loop {
            match told.recv_timeout(std::time::Duration::from_millis(400)) {
                Ok(said) => break said,
                Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break Err("CLOSED".into()),
                Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {}
            }
            let Ok(at) = window.url() else { continue };
            if on_to_project(&at, &project_id, &mut there) {
                let _ = window.navigate(project.clone());
            }
            // Google does not let people sign in inside other programs' windows; its page does not say what to do then
            if google != (at.host_str() == Some("accounts.google.com")) {
                google = !google;
                let _ = window.set_title(if google { "If Google refuses here: close this window and use Open in the browser" } else { DOWNLOAD_TITLE });
            }
        };
        let made = said.and_then(|_| {
            let bytes = fs::read(&zip).map_err(|e| e.to_string())?;
            let name = name.lock().unwrap_or_else(|e| e.into_inner()).clone();
            project_of_zip(&bytes, &parent, &name)
        });
        let _ = window.close();
        let _ = fs::remove_dir_all(&tmp);
        let (title, dir) = made?;
        list_again(title, String::new(), dir, true)
    })
    .await
    .map_err(|e| e.to_string())?
}
