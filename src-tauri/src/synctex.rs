//! SyncTeX: which source line a place in the PDF comes from, and where source lines are printed.
use crate::*;

/// Source file (relative to the project) and line under point `x,y` (PDF points from the
/// top-left) of `page`, via `synctex edit`.
#[tauri::command]
pub(crate) async fn synctex_edit(path: PathBuf, pdf: PathBuf, page: u32, x: f64, y: f64) -> Result<Option<(String, u32)>, String> {
    own_pdf(&path, &pdf)?;
    has_synctex(&pdf)?;
    let p = path.clone();
    let out = tauri::async_runtime::spawn_blocking(move || {
        let path = p;
        let mut c = cmd("synctex");
        c.arg("edit").arg("-o").arg(format!("{page}:{x}:{y}:{}", pdf.display()));
        synctex_dir(&mut c, &path, &pdf);
        c.output()
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("cannot run synctex: {e}"))?;
    Ok(parse_synctex_edit(&String::from_utf8_lossy(&out.stdout), &path))
}

pub(crate) fn parse_synctex_edit(out: &str, project: &Path) -> Option<(String, u32)> {
    let input = out.lines().find_map(|l| l.strip_prefix("Input:"))?;
    let line = out.lines().find_map(|l| l.strip_prefix("Line:"))?.trim().parse().ok()?;
    let p = Path::new(input.trim());
    let rel = p.strip_prefix(project).unwrap_or(p);
    let mut rel: PathBuf = rel.components().filter(|c| !matches!(c, Component::CurDir)).collect();
    if let Ok(r) = rel.strip_prefix(".cache/wt") {
        rel = r.components().skip(1).collect(); // built by Compare in .cache/wt/<sha>/
    }
    Some((slashed(&rel), line))
}

/// Where the SyncTeX data of `pdf` is: beside it, or in `.cache/synctex/` for a PDF kept in `builds/`.
fn synctex_file(pdf: &Path) -> PathBuf {
    if pdf.parent().and_then(Path::file_name).is_some_and(|d| d == "builds") { synctex_for(pdf) } else { pdf.with_extension("synctex.gz") }
}

/// A build that fails early removes the SyncTeX data and leaves the PDF of an earlier one.
pub(crate) fn has_synctex(pdf: &Path) -> Result<(), String> {
    if synctex_file(pdf).exists() { Ok(()) } else { Err("This PDF is not linked to the source: the last build failed, or one is still running. Compile again without errors first.".into()) }
}

/// Points `synctex` at `.cache/synctex/` for PDFs kept in `builds/`.
pub(crate) fn synctex_dir(c: &mut Command, path: &Path, pdf: &Path) {
    if pdf.parent() == Some(path.join("builds").as_path()) {
        c.arg("-d").arg(path.join(".cache/synctex"));
    }
}

// ---- compare: where changed lines are printed, and under which heading ----

#[derive(Serialize, Debug, PartialEq, Clone)]
pub(crate) struct Span {
    /// Index into the requested files.
    pub(crate) file: usize,
    pub(crate) line: u32,
    pub(crate) page: u32,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) w: f64,
    pub(crate) h: f64,
    /// Left edge of the printed line (or table row) this is part of: where a change bar goes.
    pub(crate) bx: f64,
    /// An image, a rule or an empty box rather than words.
    pub(crate) solid: bool,
    /// The line itself prints nothing; this is where the nearest line that does starts.
    pub(crate) near: bool,
}

/// One SyncTeX record after its type letter: `tag,line:h,v[:W[,H,D]]`, in the file's units.
pub(crate) struct SyncRec {
    pub(crate) at: (i64, i64),
    pub(crate) h: f64,
    pub(crate) v: f64,
    pub(crate) w: f64,
    pub(crate) ht: f64,
    pub(crate) d: f64,
}

pub(crate) fn rec(s: &str, last_v: &mut f64) -> Option<SyncRec> {
    let mut parts = s.split(':');
    let mut link = parts.next()?.split(',');
    let at = (link.next()?.parse().ok()?, link.next()?.parse().ok()?);
    let mut pos = parts.next()?.split(',');
    let h = pos.next()?.parse().ok()?;
    // "=" repeats the previous record's v
    let v = match pos.next()? {
        "=" => *last_v,
        v => v.parse().ok()?,
    };
    *last_v = v;
    let mut size = parts.next().into_iter().flat_map(|s| s.split(',')).map(|n| n.parse().unwrap_or(0.0));
    Some(SyncRec { at, h, v, w: size.next().unwrap_or(0.0), ht: size.next().unwrap_or(0.0), d: size.next().unwrap_or(0.0) })
}

/// A box that is still open while its content is read.
pub(crate) struct OpenBox {
    pub(crate) hbox: bool,
    /// The file and line being read when TeX closed the box. For a line of a paragraph that is
    /// where the paragraph ended, not where its words are.
    pub(crate) own: (i64, i64),
    pub(crate) left: f64,
    pub(crate) right: f64,
    pub(crate) top: f64,
    pub(crate) bottom: f64,
    pub(crate) bx: f64,
    /// Where the words not yet given to a source line start, and how far their ink reaches.
    pub(crate) seg: f64,
    pub(crate) ink: f64,
    /// The source line the last words of the printed line before this one went to.
    pub(crate) carried: Option<(i64, i64)>,
    /// (source line, from, to, has ink) of the words found so far.
    pub(crate) segs: Vec<((i64, i64), f64, f64, bool)>,
    /// Finished boxes inside this one.
    pub(crate) kids: Vec<Span>,
    pub(crate) empty: bool,
}

pub(crate) fn norm_path(p: &str) -> String {
    let mut out: Vec<&str> = vec![];
    for c in p.split('/') {
        match c {
            "." => {}
            ".." => {
                out.pop();
            }
            c => out.push(c),
        }
    }
    out.join("/")
}

/// Where each wanted source line was printed, read from the text of a `.synctex` file: one box
/// per printed line the source line has words in, only as wide as those words. Lines are those
/// of `want`'s files (paths relative to the project); a wanted line that prints nothing gets the
/// start of the nearest line that does, flagged `near`.
///
/// TeX records no words, only the spaces between them (`g`, or `k` when stretched) with the
/// source line each space came from, and where each run of letters ends (`x`). So the words before
/// a space belong to that space's line. This is the same for pdfTeX, XeTeX and LuaTeX, which
/// differ in everything else: `x` and `$` records carry the line of whatever was recorded before
/// them, LuaTeX's font kerns carry no line at all, and XeTeX writes no `x` for text.
pub(crate) fn spans_in(text: &str, want: &[(String, Vec<u32>)]) -> Vec<Span> {
    // source files are named by the path TeX opened them with: /project/./sections/a.tex, or
    // /project/.cache/wt/<sha>/./sections/a.tex for a version built by Compare
    let inputs: Vec<(i64, String)> = text
        .lines()
        .filter_map(|l| l.strip_prefix("Input:")?.split_once(':'))
        .filter_map(|(tag, path)| Some((tag.parse().ok()?, norm_path(path))))
        .collect();
    let mut tags: HashMap<i64, usize> = HashMap::new();
    for (i, (file, _)) in want.iter().enumerate() {
        let rel = norm_path(file);
        let tail = format!("/{rel}");
        let hits = || inputs.iter().filter(|(_, p)| *p == rel || p.ends_with(&tail));
        // main.tex is /project/main.tex, not /project/old/main.tex
        let shortest = hits().map(|(_, p)| p.len()).min();
        for (tag, _) in hits().filter(|(_, p)| Some(p.len()) == shortest) {
            tags.insert(*tag, i);
        }
    }

    let setting = |name: &str| text.lines().take_while(|l| *l != "Content:").find_map(|l| l.strip_prefix(name)?.trim().parse::<f64>().ok());
    let unit = setting("Unit:").filter(|u| *u > 0.0).unwrap_or(1.0);
    // TeX's scaled points to the PDF's points
    let scale = unit * setting("Magnification:").filter(|m| *m > 0.0).unwrap_or(1000.0) / 1000.0 / 65781.76;
    let (ox, oy) = (setting("X Offset:").unwrap_or(0.0) * unit / 65781.76, setting("Y Offset:").unwrap_or(0.0) * unit / 65781.76);
    let pt = 1.0 / scale;
    // with next to no `x` records (XeTeX) a word is taken to end where the space after it begins
    let count = |c: &[u8]| text.lines().filter(|l| l.bytes().next().is_some_and(|b| c.contains(&b))).count();
    let inkless = count(b"x") * 4 < count(b"gk");

    let mut found: BTreeMap<(usize, u32), Vec<Span>> = BTreeMap::new();
    let mut stack: Vec<OpenBox> = vec![];
    let mut page = 0u32; // 0: not on a page
    // where TeX was reading when it shipped the page out: page headers and footers are made then
    let mut shipped: Option<(i64, i64)> = None;
    // the box of the printed line read last and the source line its last words went to
    let mut carry: Option<((i64, i64), (i64, i64))> = None;
    let mut last_v = 0.0;
    for l in text.lines() {
        let Some(kind) = l.bytes().next() else { continue };
        let body = &l[1..];
        match kind {
            b'{' => {
                page = body.trim().parse().unwrap_or(0);
                stack.clear();
                shipped = None;
            }
            b'}' | b'<' | b'>' => {
                page = 0;
                stack.clear();
            }
            _ if page == 0 => {}
            b'[' | b'(' => {
                let Some(r) = rec(body, &mut last_v) else { continue };
                shipped.get_or_insert(r.at);
                let hbox = kind == b'(';
                let mut bx = r.h;
                if let Some(p) = stack.last_mut() {
                    p.empty = false;
                    if p.hbox && hbox {
                        bx = p.bx;
                    }
                }
                let carried = carry.filter(|c| hbox && c.0 == r.at).map(|c| c.1);
                stack.push(OpenBox { hbox, own: r.at, left: r.h, right: r.h + r.w, top: r.v - r.ht, bottom: r.v + r.d, bx, seg: r.h, ink: r.h, carried, segs: vec![], kids: vec![], empty: true });
            }
            b']' | b')' => {
                let Some(mut b) = stack.pop() else { continue };
                let mut done = std::mem::take(&mut b.kids);
                if b.hbox {
                    let real = |s: &&((i64, i64), f64, f64, bool)| s.3 || inkless;
                    // words after the last space
                    if b.ink > b.seg + pt * 0.2 {
                        let owner = b.segs.iter().rfind(real).map(|s| s.0).or(b.carried).unwrap_or(b.own);
                        b.segs.push((owner, b.seg, b.ink, true));
                    }
                    // the space after a printed line's last words is a filler TeX made when it
                    // closed the box, so it names the box's line: those words belong with the
                    // words before them
                    if let Some(i) = b.segs.iter().rposition(|s| s.3 || inkless) {
                        let before = b.segs[..i].iter().rfind(real).map(|s| s.0).or(b.carried);
                        if b.segs[i].0 == b.own {
                            b.segs[i].0 = before.unwrap_or(b.own);
                        }
                        carry = Some((b.own, b.segs[i].0));
                    }
                    let sized = (b.right - b.left) > 2.0 * pt && (b.bottom - b.top) > 2.0 * pt;
                    let me = tags.get(&b.own.0).map(|&f| (f, b.own.1 as u32)).filter(|_| Some(b.own) != shipped);
                    let rect = |file, line, from: f64, to: f64, solid| Span { file, line, page, x: from * scale + ox, y: b.top * scale + oy, w: (to - from) * scale, h: (b.bottom - b.top) * scale, bx: b.bx * scale + ox, solid, near: false };
                    // a scaled image is boxes within boxes, the innermost as big as the unscaled
                    // file: the outermost one made on the same source line is what is printed
                    for k in done.iter_mut().filter(|k| k.solid && sized && Some((k.file, k.line)) == me) {
                        *k = rect(k.file, k.line, b.left, b.right, true);
                    }
                    let mut mine: Vec<Span> = vec![];
                    for &(owner, from, to, _) in b.segs.iter().filter(real) {
                        let Some(&file) = tags.get(&owner.0).filter(|_| !(Some(owner) == shipped && b.own == owner)) else { continue };
                        match mine.iter_mut().find(|m| (m.file, m.line) == (file, owner.1 as u32)) {
                            Some(m) => {
                                let to = (m.x + m.w).max(to * scale + ox);
                                m.x = m.x.min(from * scale + ox);
                                m.w = to - m.x;
                            }
                            None => mine.push(rect(file, owner.1 as u32, from, to, false)),
                        }
                    }
                    mine.retain(|s| s.w >= 0.5 && s.h >= 1.0);
                    // a box with nothing recorded in it, e.g. pdfTeX's \includegraphics
                    if let Some((file, line)) = me.filter(|_| b.empty && sized) {
                        mine.push(rect(file, line, b.left, b.right, true));
                    }
                    // a box inside this printed line (a footnote mark, a formula's parts) adds
                    // nothing where the line's own words of that source line already cover it
                    done.retain(|k| !mine.iter().any(|m| (m.file, m.line) == (k.file, k.line) && m.x <= k.x + k.w / 2.0 && k.x + k.w / 2.0 <= m.x + m.w));
                    done.dedup_by(|a, b| a.solid && a == b);
                    done.extend(mine);
                }
                match stack.last_mut() {
                    Some(p) => p.kids.extend(done),
                    None => done.into_iter().for_each(|s| found.entry((s.file, s.line)).or_default().push(s)),
                }
            }
            b'x' => {
                let (Some(r), Some(b)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                b.empty = false;
                if b.hbox {
                    b.ink = b.ink.max(r.h);
                }
            }
            b'g' | b'k' => {
                let (Some(r), Some(b)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                b.empty = false;
                // LuaTeX's font kerns repeat the position of the last space and name no line
                if !b.hbox || kind == b'k' && r.h < b.ink - pt * 0.01 {
                    continue;
                }
                // the words end where their ink does; with no ink recorded, where this space begins
                let inked = b.ink > b.seg;
                let end = if inked { b.ink.min(r.h) } else { r.h - r.w.max(0.0) };
                if end > b.seg + pt * 0.2 {
                    b.segs.push((r.at, b.seg, end, inked));
                }
                b.seg = b.seg.max(r.h);
                b.ink = b.ink.max(b.seg);
            }
            b'h' | b'v' | b'r' => {
                let (Some(r), Some(p)) = (rec(body, &mut last_v), stack.last_mut()) else { continue };
                p.empty = false;
                // the paragraph indent is not part of the first word
                if p.hbox && kind == b'h' && r.h == p.seg && r.w > 0.0 && p.ink <= p.seg {
                    (p.seg, p.ink) = (r.h + r.w, r.h + r.w);
                }
                // an image or a rule: as tall as itself, as wide as the box it stands in (engines
                // disagree on which end of a rule `h` is)
                let (top, bottom) = (r.v - r.ht, r.v + r.d);
                if r.w > 2.0 * pt && bottom - top > 2.0 * pt && Some(r.at) != shipped {
                    if let Some(&file) = tags.get(&r.at.0) {
                        let (left, right) = if p.right > p.left { (p.left, p.right) } else { (r.h, r.h + r.w) };
                        let bx = if p.hbox { p.bx } else { left };
                        p.kids.push(Span { file, line: r.at.1 as u32, page, x: left * scale + ox, y: top * scale + oy, w: (right - left) * scale, h: (bottom - top) * scale, bx: bx * scale + ox, solid: true, near: false });
                    }
                }
            }
            _ => {}
        }
    }

    let mut out = vec![];
    for (file, (_, lines)) in want.iter().enumerate() {
        for &line in lines {
            if let Some(spans) = found.get(&(file, line)) {
                out.extend(spans.iter().cloned());
                continue;
            }
            // a line that prints nothing (a comment, \label, \begin{figure}): what follows it is
            // what it is about, so look there first
            let after = found.range((file, line)..(file, line.saturating_add(40))).next();
            let before = found.range((file, line.saturating_sub(40))..(file, line)).next_back();
            if let Some(s) = after.or(before).and_then(|(_, spans)| spans.first()) {
                out.push(Span { line, near: true, ..s.clone() });
            }
        }
    }
    out
}

/// Where the given source lines are printed in `pdf` (`want`: a file relative to the project and
/// its line numbers; no file twice), read from the PDF's SyncTeX data in one pass. Boxes are in
/// PDF points from the page's top-left; `file` is the index into `want`.
#[tauri::command]
pub(crate) async fn synctex_spans(path: PathBuf, pdf: PathBuf, want: Vec<(String, Vec<u32>)>) -> Result<Vec<Span>, String> {
    own_pdf(&path, &pdf)?;
    tauri::async_runtime::spawn_blocking(move || {
        let gz = synctex_file(&pdf);
        let mut text = Vec::new();
        fs::File::open(&gz).and_then(|f| std::io::Read::read_to_end(&mut flate2::read::GzDecoder::new(f), &mut text)).map_err(|_| format!("no SyncTeX data for {}", pdf.display()))?;
        Ok(spans_in(&String::from_utf8_lossy(&text), &want))
    })
    .await
    .map_err(|e| e.to_string())?
}

#[derive(Serialize)]
pub(crate) struct Rect {
    /// The source line this box belongs to.
    pub(crate) line: u32,
    pub(crate) page: u32,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) w: f64,
    pub(crate) h: f64,
}

/// Asks SyncTeX where each `line` of source `file` landed in `pdf` (boxes in PDF points from
/// the page's top-left). `pdf` must sit next to its `.synctex.gz`.
#[tauri::command]
pub(crate) async fn synctex_boxes(path: PathBuf, pdf: PathBuf, file: String, lines: Vec<u32>) -> Result<Vec<Rect>, String> {
    own_pdf(&path, &pdf)?;
    has_synctex(&pdf)?;
    tauri::async_runtime::spawn_blocking(move || {
        // shortcut: one synctex process per line (~0.1 s each on a big thesis), run 8 at a time
        // and capped; a native SyncTeX parser would be faster
        let lines: Vec<u32> = lines.into_iter().take(400).collect();
        let chunk = lines.len().div_ceil(8).max(1);
        let parts: Vec<Result<Vec<Rect>, String>> = std::thread::scope(|s| {
            let jobs: Vec<_> = lines
                .chunks(chunk)
                .map(|part| {
                    let (file, pdf, path) = (&file, &pdf, &path);
                    s.spawn(move || {
                        let mut rects = vec![];
                        for &line in part {
                            // TeX recorded names relative to the main file's folder ("./main.tex"), which synctex matches
                            // by their tail: the project-relative name first, then shorter tails for a main file in a
                            // subfolder (shortcut: "a.tex" can then match "b/a.tex"; pass the main file if that bites)
                            let tails = file.match_indices('/').map(|(i, _)| &file[i + 1..]);
                            for name in std::iter::once(file.as_str()).chain(tails) {
                                let mut c = cmd("synctex");
                                c.arg("view").arg("-i").arg(format!("{line}:0:{name}")).arg("-o").arg(pdf);
                                synctex_dir(&mut c, path, pdf);
                                let out = c.output().map_err(|_| "cannot run synctex".to_string())?;
                                let found = parse_synctex(&String::from_utf8_lossy(&out.stdout));
                                if !found.is_empty() {
                                    rects.extend(found.into_iter().map(|r| Rect { line, ..r }));
                                    break;
                                }
                            }
                        }
                        Ok(rects)
                    })
                })
                .collect();
            jobs.into_iter().map(|j| j.join().unwrap_or_else(|_| Err("synctex worker crashed".into()))).collect()
        });
        parts.into_iter().collect::<Result<Vec<_>, _>>().map(|v| v.into_iter().flatten().collect())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Reads the `Page/h/v/W/H` records of `synctex view` output; v is the baseline, so the box
/// spans v-H..v.
pub(crate) fn parse_synctex(out: &str) -> Vec<Rect> {
    let mut rects = vec![];
    let mut cur: Option<Rect> = None;
    for l in out.lines() {
        let Some((k, v)) = l.split_once(':') else { continue };
        let n: f64 = v.trim().parse().unwrap_or(0.0);
        match k {
            "Page" => {
                rects.extend(cur.take());
                cur = Some(Rect { line: 0, page: n as u32, x: 0.0, y: 0.0, w: 0.0, h: 0.0 });
            }
            "h" => cur.iter_mut().for_each(|r| r.x = n),
            "v" => cur.iter_mut().for_each(|r| r.y = n),
            "W" => cur.iter_mut().for_each(|r| r.w = n),
            "H" => cur.iter_mut().for_each(|r| {
                r.h = n;
                r.y -= n;
            }),
            _ => {}
        }
    }
    rects.extend(cur);
    rects.retain(|r| r.w > 0.0 && r.h > 0.0);
    rects
}
