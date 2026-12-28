//! Zotero: its web API, with the user's own key.
use crate::*;

pub(crate) const ZOTERO: &str = "zotero"; // key in tokens.toml: a Zotero API key
pub(crate) const ZOTERO_412: &str = "This source was changed in Zotero meanwhile, so nothing was saved: open it again";

#[tauri::command]
pub(crate) fn zotero_connected() -> bool {
    token_for(ZOTERO).is_some()
}

#[tauri::command]
pub(crate) fn zotero_disconnect() -> Result<(), String> {
    drop_tokens(&tokens_path()?, |k| k == ZOTERO).map(drop)
}

/// One request to Zotero's web API with the saved key; `more` is further lines of curl's config (a write has some).
pub(crate) fn zotero_curl(path: &str, query: &str, more: &str) -> Result<String, String> {
    let key = token_for(ZOTERO).ok_or("ZOTERO_KEY: Zotero is not connected")?;
    if !key.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("ZOTERO_KEY: this is not a Zotero API key (letters and digits only)".into());
    }
    if !path.chars().all(|c| c.is_ascii_alphanumeric() || c == '/') {
        return Err(format!("bad path: {path}"));
    }
    let mut c = cmd("curl");
    c.args(["-sS", "--fail", "--max-time", "60", "-K", "-"]);
    let cfg = format!("url = \"https://api.zotero.org/{path}?{query}\"\nheader = \"Zotero-API-Key: {key}\"\nheader = \"Zotero-API-Version: 3\"\n{more}");
    curl_with(c, &cfg).map_err(|e| {
        if e.contains("error: 403") && more.is_empty() {
            "ZOTERO_KEY: Zotero refused the key, or the key may not read this library".into()
        } else if e.contains("error: 403") {
            "ZOTERO_KEY: nothing was saved, this key may not write to this library. Make one with write access to change sources from here".into()
        } else if e.contains("error: 404") {
            "Zotero has no such collection or source any more".into()
        } else if e.contains("error: 412") {
            ZOTERO_412.into()
        } else {
            format!("Zotero: {e}")
        }
    })
}

/// `body` as a quoted value of curl's config file, in ASCII: how curl reads other letters there depends on the system.
pub(crate) fn curl_json(body: &serde_json::Value) -> String {
    let mut out = String::from("\"");
    for c in body.to_string().chars() {
        match c {
            '"' | '\\' => out.extend(['\\', c]),
            c if c.is_ascii() => out.push(c),
            c => c.encode_utf16(&mut [0; 2]).iter().for_each(|u| out.push_str(&format!("\\\\u{u:04x}"))),
        }
    }
    out + "\""
}

/// Makes the items in `body` at `path`, once per `token` however often it is asked; or, given the `version` that was read, changes the one item there: only the
/// fields in `body`, and Zotero refuses if the item changed since.
#[tauri::command]
pub(crate) async fn zotero_write(path: String, body: serde_json::Value, version: Option<u64>, token: Option<String>) -> Result<serde_json::Value, String> {
    let how = match (version, token) {
        (Some(v), _) => format!("request = \"PATCH\"\nheader = \"If-Unmodified-Since-Version: {v}\"\n"),
        (None, Some(t)) if t.chars().all(|c| c.is_ascii_alphanumeric()) => format!("header = \"Zotero-Write-Token: {t}\"\n"),
        _ => return Err("a new source needs a write token".into()),
    };
    match zotero_curl(&path, "", &format!("{how}header = \"Content-Type: application/json\"\ndata-binary = {}\n", curl_json(&body))) {
        Ok(answer) => Ok(serde_json::from_str(&answer).unwrap_or_default()), // a PATCH answers with nothing
        Err(e) if e == ZOTERO_412 && version.is_none() => Ok(serde_json::Value::Null), // the token was used: Zotero took it the first time
        Err(e) => Err(e),
    }
}

/// What doi.org knows of a paper, as CSL JSON.
#[tauri::command]
pub(crate) async fn doi_lookup(doi: String) -> Result<serde_json::Value, String> {
    if !doi.starts_with("10.") {
        return Err(format!("not a DOI: {doi}"));
    }
    let mut url = url::Url::parse("https://doi.org/").unwrap();
    url.set_path(&doi);
    let out = cmd("curl")
        .args(["-sS", "-L", "-g", "--fail", "--max-time", "30", "--proto", "=https", "--proto-redir", "=https", "-H", "Accept: application/vnd.citationstyles.csl+json", url.as_str()])
        .output()
        .map_err(|e| format!("cannot run curl: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(if err.contains("error: 404") { format!("doi.org knows no {doi}") } else { format!("doi.org: {}", err.trim()) });
    }
    serde_json::from_slice(&out.stdout).map_err(|_| format!("doi.org has no details of {doi}: add the source by hand"))
}

/// GET `path` ("users/1/collections/AB/items") from Zotero's web API: a list comes whole, all its pages, or with a
/// `query` just what that asks for. Items of a whole list carry their BibTeX entry, and an attached file that is on
/// this computer its path, as `file`.
#[tauri::command]
pub(crate) async fn zotero_get(path: String, query: Option<BTreeMap<String, String>>) -> Result<serde_json::Value, String> {
    let asked = query.map(|q| url::form_urlencoded::Serializer::new(String::new()).extend_pairs(q).finish());
    // highlights in PDFs and notes are items too, and a tagged highlight even has a BibTeX entry, an empty one. The "-" is for both
    let include = if path.ends_with("/items") { "&include=bibtex,data&itemType=-annotation%20%7C%7C%20note" } else { "" };
    let mut all = vec![];
    loop {
        let page = format!("limit=100&start={}{include}", all.len());
        let body = zotero_curl(&path, asked.as_deref().unwrap_or(&page), "")?;
        match serde_json::from_str(&body).map_err(|e| format!("Zotero's answer was not understood: {e}"))? {
            serde_json::Value::Array(page) => {
                let last = asked.is_some() || page.len() < 100;
                all.extend(page);
                if last {
                    break;
                }
            }
            mut one => {
                if let Some(o) = one.as_object_mut() {
                    o.remove("key"); // keys/current repeats the secret: it stays out of the web view
                }
                return Ok(one);
            }
        }
    }
    if let Some(storage) = directories::UserDirs::new().map(|d| d.home_dir().join("Zotero/storage")) {
        for item in &mut all {
            if let Some(f) = zotero_file(&storage, &item["data"]) {
                item["file"] = f.to_string_lossy().into();
            }
        }
    }
    Ok(all.into())
}

/// The file of an attachment, if Zotero keeps it on this computer.
/// shortcut: Zotero's default data folder only; read its prefs.js once someone has moved theirs
pub(crate) fn zotero_file(storage: &Path, data: &serde_json::Value) -> Option<PathBuf> {
    let f = inside(&inside(storage, data["key"].as_str()?).ok()?, data["filename"].as_str()?).ok()?;
    f.is_file().then_some(f)
}
