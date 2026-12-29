//! GitHub: makes a private repository with the user's own token, for `publish` to fill.
use crate::*;

pub(crate) const GITHUB: &str = "github.com"; // key in tokens.toml: the git token, which the API takes too
pub(crate) const GITHUB_API: &str = "https://api.github.com";

/// GitHub's own program, if it is installed.
pub(crate) fn find_gh() -> Option<PathBuf> {
    programs::find("gh", &tool_path())
}

/// How GitHub is asked: as `gh`, GitHub's own program, which has a sign-in of its own (this app never sees its token),
/// or with the token saved here, at an API address (tests have their own).
pub(crate) enum Way<'a> {
    Gh(&'a Path),
    Token(&'a str, &'a str),
}

/// One request to GitHub's API; with `body` a POST. Gives the HTTP status and the answer.
fn ask(way: &Way, path: &str, body: Option<serde_json::Value>) -> Result<(u16, serde_json::Value), String> {
    let (code, said) = match way {
        Way::Gh(gh) => {
            let mut c = cmd(&gh.to_string_lossy());
            c.current_dir(std::env::temp_dir()).env("GH_PROMPT_DISABLED", "1").env("NO_COLOR", "1");
            c.args(["api", "--hostname", GITHUB, "--include", &path[1..]]);
            for (k, v) in body.iter().flat_map(|b| b.as_object()).flatten() {
                // any field makes it a POST. With -F `true` is a boolean, but so a name of digits would be a number: a text goes with -f
                match v.as_str() {
                    Some(text) => c.args(["-f", &format!("{k}={text}")]),
                    None => c.args(["-F", &format!("{k}={v}")]),
                };
            }
            let out = c.output().map_err(|e| format!("cannot run gh: {e}"))?;
            let out = String::from_utf8_lossy(&out.stdout).replace("\r\n", "\n");
            // not signed in: gh says so without asking anyone, and there is no status line
            let (head, said) = out.split_once("\n\n").ok_or(format!("AUTH_REQUIRED:{GITHUB}:missing"))?;
            (head.split(' ').nth(1).unwrap_or_default().to_string(), said.to_string())
        }
        Way::Token(api, token) => {
            if token.is_empty() || !token.chars().all(|c| c.is_ascii_graphic() && c != '"' && c != '\\') {
                return Err(format!("AUTH_REQUIRED:{GITHUB}:rejected"));
            }
            // the token goes to curl on stdin, never on its command line
            let mut c = cmd("curl");
            c.args(["-sS", "--max-time", "60", "-w", "\n%{http_code}", "-K", "-"]);
            let data = body.map_or(String::new(), |b| format!("data = {}\n", curl_json(&b)));
            let cfg = format!("url = \"{api}{path}\"\nheader = \"Authorization: Bearer {token}\"\nheader = \"Accept: application/vnd.github+json\"\nheader = \"X-GitHub-Api-Version: 2022-11-28\"\n{data}");
            let out = curl_with(c, &cfg).map_err(|e| format!("GitHub: {e}"))?;
            let (said, code) = out.rsplit_once('\n').ok_or("GitHub gave no answer")?;
            (code.to_string(), said.to_string())
        }
    };
    let code = code.trim().parse().map_err(|_| "GitHub gave no answer")?;
    if code == 401 {
        return Err(format!("AUTH_REQUIRED:{GITHUB}:rejected"));
    }
    Ok((code, serde_json::from_str(&said).unwrap_or_default()))
}

/// Whose sign-in it is.
pub(crate) fn login(way: &Way) -> Result<String, String> {
    let (code, v) = ask(way, "/user", None)?;
    v["login"].as_str().filter(|_| code == 200).map(String::from).ok_or(format!("GitHub did not say whose sign-in this is ({code})"))
}

/// Makes the empty private repository `name` in the account of the sign-in and gives its address. One that is there is never touched.
pub(crate) fn create(way: &Way, name: &str) -> Result<String, String> {
    if name.is_empty() || name.len() > 100 || [".", ".."].contains(&name) || !name.chars().all(|c| c.is_ascii_alphanumeric() || "._-".contains(c)) {
        return Err("a repository's name has only the letters a to z, digits, dots, dashes and underscores".into());
    }
    let (code, v) = ask(way, "/user/repos", Some(serde_json::json!({ "name": name, "private": true, "auto_init": false })))?;
    let taken = v["errors"].as_array().into_iter().flatten().any(|e| e["message"].as_str().is_some_and(|m| m.contains("already exists")));
    match code {
        201 => {}
        422 if taken => return Err(format!("you already have a repository called {name}: it was left as it is. Choose another name")),
        403 | 404 if matches!(way, Way::Gh(_)) => return Err("gh's sign-in may not make repositories. In a terminal: gh auth refresh -s repo. Or use a token instead".into()),
        403 | 404 => return Err("this token may not make repositories. It needs All repositories, with Administration and Contents: Read and write. Use another token".into()),
        _ => return Err(format!("GitHub made no repository ({code}): {}", v["message"].as_str().unwrap_or("it did not say why"))),
    }
    let url = v["clone_url"].as_str().and_then(|u| parse_url(u).ok()).filter(|(host, ..)| host == GITHUB).ok_or("GitHub made the repository, but did not say where")?.2;
    if v["private"] != true {
        return Err(format!("GitHub made {url}, but not as a private one: nothing was sent there. Look at it on GitHub"));
    }
    Ok(url)
}

/// The GitHub account a repository would be made in, and whether that is `gh`'s sign-in. The saved token is the second
/// choice, or the only one with `token`.
#[tauri::command]
pub(crate) async fn github_login(token: bool) -> Result<(String, bool), String> {
    tauri::async_runtime::spawn_blocking(move || {
        if let Some(name) = find_gh().filter(|_| !token).and_then(|gh| login(&Way::Gh(&gh)).ok()) {
            return Ok((name, true));
        }
        let saved = token_for(GITHUB).ok_or(format!("AUTH_REQUIRED:{GITHUB}:missing"))?;
        login(&Way::Token(GITHUB_API, &saved)).map(|name| (name, false))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// `gh`: as `github_login` said, so that the repository is made in the account that was shown.
#[tauri::command]
pub(crate) async fn github_create(name: String, gh: bool) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if gh {
            return create(&Way::Gh(&find_gh().ok_or("gh is not there any more")?), &name);
        }
        create(&Way::Token(GITHUB_API, &token_for(GITHUB).ok_or(format!("AUTH_REQUIRED:{GITHUB}:missing"))?), &name)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Git's setting that lets it ask the program `gh` for access, to github.com alone.
pub(crate) fn gh_helper(gh: &Path) -> String {
    format!("credential.https://{GITHUB}.helper=!'{}' auth git-credential", gh.to_string_lossy().replace('\'', "'\\''"))
}
