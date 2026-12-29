// A stand-in for overtree's Rust backend (src-tauri/src/), for the screenshot script only.
// It answers the commands the UI invokes, with real git, real latexmk and real SyncTeX on a demo
// project, plus fictional records for the other projects on the home screen. Nothing here touches
// the owner's projects: every path lives under the scratch folder `world.root`.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative } from "node:path";
import { gunzipSync } from "node:zlib";
import { ACCOUNTS, LIMITS, library } from "./fixtures.mjs";

/** The paths the UI sees; the real ones are under the scratch folder. */
export const VIRTUAL = "/Users/demo/Documents/overleaf";
export const ME = "Elena Vasquez";
const TEX_ENV = { ...process.env, PATH: ["/Library/TeX/texbin", "/opt/homebrew/bin", "/usr/local/bin", process.env.PATH].join(delimiter) };
const slashed = (p) => p.replaceAll("\\", "/"); // this script may run on Windows
const sh = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: "utf8", env: TEX_ENV, maxBuffer: 1 << 28, ...opts });
const git = (cwd, ...args) => {
  const r = sh("git", ["-C", cwd, ...args]);
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
};
const gitIn = (cwd, env, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...env } });

// ---- the demo project's history, from docs/screenshots/make/demo/rev1..3 ----
const DAY = 86400;
const PEOPLE = {
  elena: [ME, "elena.vasquez@example.org"],
  marcus: ["Marcus Lindqvist", "marcus.lindqvist@example.org"],
  priya: ["Priya Raman", "priya.raman@example.org"],
  tomas: ["Tomás Ibarra", "tomas.ibarra@example.org"],
};

function commit(repo, who, when, message) {
  const [name, email] = PEOPLE[who];
  const date = new Date(when * 1000).toISOString();
  const env = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  gitIn(repo, env, "add", "-A");
  gitIn(repo, env, "commit", "-q", "-m", message);
  return git(repo, "rev-parse", "HEAD").trim();
}
function lay(repo, demo, rev, files) {
  for (const f of files) {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    // written anew, not copied: a copy keeps its time on Windows, and git goes by it. The text as git holds it, without CR
    const data = readFileSync(join(demo, rev, f));
    writeFileSync(join(repo, f), f.endsWith(".png") ? data : data.toString().replaceAll("\r\n", "\n"));
  }
}

/**
 * The demo paper: an origin that holds five commits, and a clone that has the first three (what
 * the user has seen). Fetching it brings the other two, by two co-authors.
 * Returns the clone's path and the commits' ids.
 */
export function makePaper(root, demo, now) {
  const dir = join(root, "paper-src");
  const origin = join(root, "origin", "sparse-array-beamforming.git");
  const clone = join(root, "overleaf", "Sparse-arrays");
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  mkdirSync(dirname(origin), { recursive: true });
  mkdirSync(dirname(clone), { recursive: true });
  git(dir, "init", "-q", "-b", "master");
  const all = ["main.tex", "refs.bib", "data/sinr-vs-offset.csv", "figures/beampattern.png", "sections/intro.tex", "sections/method.tex", "sections/results.tex", "sections/conclusion.tex"];
  lay(dir, demo, "rev1", all);
  const c1 = commit(dir, "elena", now - 21 * DAY, "Initial draft");
  lay(dir, demo, "rev2", ["main.tex", "sections/intro.tex"]);
  const c2 = commit(dir, "marcus", now - 9 * DAY, "Tighten the introduction and cite Vorobyov");
  lay(dir, demo, "rev2", ["sections/results.tex"]);
  const c3 = commit(dir, "elena", now - 3 * DAY, "Results: update the SINR table");
  sh("git", ["clone", "-q", "--bare", dir, origin]);
  sh("git", ["clone", "-q", origin, clone]);
  git(clone, "config", "user.name", PEOPLE.elena[0]);
  git(clone, "config", "user.email", PEOPLE.elena[1]);
  // the co-authors' work, pushed to origin only
  lay(dir, demo, "rev3", ["main.tex", "sections/results.tex", "sections/method.tex"]);
  const c4 = commit(dir, "priya", now - 14 * 3600, "Rerun the simulations: 5 dB SNR, offsets up to 0.1 lambda");
  lay(dir, demo, "rev3", all.slice(0, 2).concat(all.slice(4)));
  const c5 = commit(dir, "tomas", now - 5 * 3600, "Related work on self-calibration, longer discussion");
  git(dir, "push", "-q", origin, "master:master");
  mkdirSync(join(clone, ".git", "info"), { recursive: true });
  writeFileSync(join(clone, ".git", "info", "exclude"), ".cache/\nbuilds/\n.overtree/\n");
  return { path: clone, origin, work: dir, commits: { c1, c2, c3, c4, c5 } };
}

// ---- LaTeX and SyncTeX, on real files ----
const hashDir = (dir, extra = "") => {
  const h = createHash("sha1").update(extra);
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if ([".git", ".cache", "builds", ".overtree"].includes(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(tex|bib|sty|cls|png|pdf|csv)$/.test(e.name)) h.update(slashed(relative(dir, p))).update(readFileSync(p));
    }
  };
  walk(dir);
  return h.digest("hex").slice(0, 16);
};

const errorsIn = (r) => [...(r.stdout + r.stderr).matchAll(/^\.?\/?([^\s:]+\.tex):(\d+): (.*)$/gm)].map((m) => ({ file: m[1], line: Number(m[2]), message: m[3] }));

/** latexmk in `src`, output into `out`; a finished build is kept by its inputs, so the second scenario needs no TeX. */
function buildTeX(src, out, main, cache) {
  const stem = main.replace(/\.tex$/, "");
  const key = join(cache, hashDir(src, main));
  mkdirSync(out, { recursive: true });
  if (existsSync(join(key, `${stem}.pdf`))) {
    cpSync(key, out, { recursive: true });
    return { cached: true, errors: [], log: "" };
  }
  const r = sh("latexmk", ["-pdf", "-synctex=1", "-interaction=nonstopmode", "-file-line-error", `-outdir=${out}`, main], { cwd: src });
  const errors = errorsIn(r);
  if (existsSync(join(out, `${stem}.pdf`)) && !errors.length) {
    mkdirSync(key, { recursive: true });
    for (const e of ["pdf", "synctex.gz", "aux"].map((x) => `${stem}.${x}`)) if (existsSync(join(out, e))) cpSync(join(out, e), join(key, e));
  }
  const pdf = existsSync(join(out, `${stem}.pdf`));
  return { cached: false, errors, log: pdf || errors.length ? "" : r.stdout.split("\n").slice(-12).join("\n") };
}

/** `spans_in` and the types it needs, cut out of src-tauri/src/synctex.rs and compiled on their own, so the
 * marks in Compare are exactly what the app computes from SyncTeX. */
export function buildSpansTool(repo, scratch) {
  const lib = readFileSync(join(repo, "src-tauri/src/synctex.rs"), "utf8").replaceAll("\r\n", "\n");
  const from = lib.indexOf("#[derive(Serialize, Debug, PartialEq, Clone)]\npub(crate) struct Span {");
  const to = lib.indexOf("/// Where the given source lines are printed in `pdf`");
  if (from < 0 || to < 0) throw new Error("synctex.rs no longer has the spans code where docs/screenshots/make/backend.mjs looks for it");
  const body = lib.slice(from, to).replace(/#\[derive\(Serialize, /g, "#[derive(").replace(/#\[derive\(Serialize\)\]\n?/g, "");
  const main = `
use std::collections::{BTreeMap, HashMap};
use std::io::Read;
${body}
fn main() {
    let want: Vec<(String, Vec<u32>)> = std::env::args().skip(1).map(|a| { let (f, l) = a.rsplit_once(':').unwrap(); (f.to_string(), l.split(',').filter_map(|x| x.parse().ok()).collect()) }).collect();
    let mut text = String::new();
    std::io::stdin().read_to_string(&mut text).unwrap();
    let spans = spans_in(&text, &want);
    let items: Vec<String> = spans.iter().map(|s| format!("{{\\"file\\":{},\\"line\\":{},\\"page\\":{},\\"x\\":{},\\"y\\":{},\\"w\\":{},\\"h\\":{},\\"bx\\":{},\\"solid\\":{},\\"near\\":{}}}", s.file, s.line, s.page, s.x, s.y, s.w, s.h, s.bx, s.solid, s.near)).collect();
    println!("[{}]", items.join(","));
}
`;
  mkdirSync(scratch, { recursive: true });
  const src = join(scratch, "spans.rs");
  const bin = join(scratch, "spans.exe"); // the ending is for Windows, the others do not mind
  writeFileSync(src, main);
  const r = sh("rustc", ["--edition", "2021", "-O", "-A", "warnings", src, "-o", bin]);
  if (r.status !== 0) throw new Error(`could not compile the spans tool:\n${r.stderr}`);
  return bin;
}

// ---- the outline, as in lib.rs `outline_file` (simplified: plain titles) ----
const LEVELS = ["part", "chapter", "section", "subsection", "subsubsection"];
function outline(read, main) {
  const out = [];
  const heads = [];
  const walk = (file, open) => {
    const text = read(file);
    if (text == null || open.includes(file)) return;
    const path = () => heads.map((h) => h[1]);
    out.push({ file, line: 1, path: path() });
    open.push(file);
    text.split("\n").forEach((raw, n) => {
      const l = raw.replace(/(^|[^\\])%.*$/, "$1");
      for (const m of l.matchAll(/\\([a-zA-Z]+)\*?\s*(?:\[[^\]]*\])?\s*\{([^}]*)\}/g)) {
        const level = LEVELS.indexOf(m[1]);
        if (level >= 0) {
          while (heads.length && heads[heads.length - 1][0] >= level) heads.pop();
          heads.push([level, m[2].replace(/\\label\{[^}]*\}/g, "").trim()]);
          out.push({ file, line: n + 1, path: path() });
        } else if (["input", "include"].includes(m[1])) {
          const inc = m[2].includes(".") ? m[2] : `${m[2]}.tex`;
          const before = out.length;
          walk(inc, open);
          if (out.length > before) out.push({ file, line: n + 2, path: path() });
        }
      }
    });
    open.pop();
  };
  walk(main, []);
  return out;
}

// ---- unified diff → the app's FileDiff[] ----
function parseDiff(text) {
  const files = [];
  let cur = null;
  let o = 0;
  let n = 0;
  for (const l of text.split("\n")) {
    if (l.startsWith("diff --git")) cur = files.push({ old_path: null, new_path: null, lines: [] }) && files[files.length - 1], (cur.head = true);
    else if (!cur) continue;
    else if (cur.head && l.startsWith("--- ")) cur.old_path = l.startsWith("--- /dev/null") ? null : l.slice(6);
    else if (cur.head && l.startsWith("+++ ")) cur.new_path = l.startsWith("+++ /dev/null") ? null : l.slice(6);
    else if (l.startsWith("@@")) {
      cur.head = false;
      const m = /@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(l);
      [o, n] = [Number(m[1]), Number(m[2])];
      cur.lines.push(["@", null, null, l]);
    } else if (!cur.head && l.startsWith("+")) cur.lines.push(["+", null, n++, l.slice(1)]);
    else if (!cur.head && l.startsWith("-")) cur.lines.push(["-", o++, null, l.slice(1)]);
    else if (!cur.head && l.startsWith(" ")) cur.lines.push([" ", o++, n++, l.slice(1)]);
  }
  return files.map(({ head, ...f }) => f);
}

/** `Input:` of `synctex edit` as a project-relative path. */
const relInput = (input) => {
  const i = input.lastIndexOf("/./");
  const rel = slashed(i >= 0 ? input.slice(i + 3) : input);
  return rel.replace(/^.*\.cache\/wt\/[0-9a-f]{40}\//, "");
};

/**
 * @param {{ root: string, repo: string, now: number, demo: string }} world
 * `fake` are the home screen's other projects: just records, no files.
 */
export function makeBackend({ root, repo, now, paper, fake, groups, spansBin, cache, plugins = [], zotero = false }) {
  const real = (p) => (typeof p === "string" && p.startsWith(VIRTUAL) ? join(root, "overleaf", p.slice(VIRTUAL.length)) : p);
  const virt = (p) => (typeof p === "string" && p.startsWith(join(root, "overleaf")) ? VIRTUAL + slashed(p.slice(join(root, "overleaf").length)) : p);
  const paperVirt = virt(paper.path);
  const cfg = { groups: [...groups], projects: fake.map((f) => ({ ...f })) };
  const byPath = (p) => cfg.projects.find((x) => x.path === p);
  const stateFile = (p) => join(real(p), ".overtree/notes.json");
  const isPaper = (p) => p === paperVirt;
  const fail = (m) => {
    throw new Error(m);
  };

  const statusOf = (path) => {
    const out = git(path, "--no-optional-locks", "status", "--porcelain=v2", "--branch");
    const st = { branch: "", head: "", upstream: false, ahead: 0, behind: 0, changed: 0, merging: existsSync(join(path, ".git/MERGE_HEAD")) };
    for (const l of out.split("\n")) {
      if (l.startsWith("# branch.head ")) st.branch = l.slice(14);
      else if (l.startsWith("# branch.oid ")) st.head = l.slice(13);
      else if (l.startsWith("# branch.upstream ")) st.upstream = true;
      else if (l.startsWith("# branch.ab ")) {
        const [a, b] = l.slice(12).split(" ");
        st.ahead = Number(a.replace("+", ""));
        st.behind = Number(b.replace("-", ""));
      } else if (l && !l.startsWith("#")) st.changed++;
    }
    return st;
  };
  const commits = (path, ...revs) =>
    git(path, "log", "--format=%H%x00%s%x00%an%x00%ct", ...revs)
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [sha, summary, author, time] = l.split("\0");
        return { sha, summary, author, time: Number(time) };
      });

  /** What the Rust `overview_of` says for the demo repository. */
  const overviewOf = (p) => {
    const path = real(p.path);
    const tip = git(path, "rev-parse", "origin/master").trim();
    const all = commits(path, "HEAD", "origin/master");
    const authors = [...new Set(all.map((c) => c.author))];
    const seen = p.seen;
    const news = seen ? commits(path, `${seen}..${tip}`).filter((c) => c.author !== ME) : [];
    return { authors: authors.concat(p.extraAuthors ?? []).filter((a, i, l) => l.indexOf(a) === i), last: Math.max(...all.map((c) => c.time)), tip, new: news, who: [...new Set(news.map((c) => c.author))] };
  };
  const overviewFake = (p) => ({ authors: p.authors, last: p.last, tip: p.tip, new: p.news ?? [], who: [...new Set((p.news ?? []).map((c) => c.author))] });
  const overviewAny = (p) => (isPaper(p.path) ? overviewOf(p) : overviewFake(p));
  const synctexIn = (pdf) => {
    const r = pdf.replace(/\.pdf$/, "");
    return existsSync(`${r}.synctex.gz`) ? `${r}.synctex.gz` : null;
  };

  const listTex = (virtual) => {
    const path = real(virtual);
    const files = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith(".")) continue;
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/\.(tex|bib|sty|cls)$/.test(e.name)) files.push(slashed(relative(path, p)));
      }
    };
    walk(path);
    files.sort();
    const isRoot = (f) => f.endsWith(".tex") && /^\s*\\begin\{document\}/m.test(readFileSync(join(path, f), "utf8"));
    return { files, main: files.find((f) => f === "main.tex" && isRoot(f)) ?? files.find(isRoot) ?? null };
  };

  /** What is not TeX's: pictures, data, and folders with "/" at their end. */
  const listOthers = (virtual) => {
    const path = real(virtual);
    const out = [];
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        if (e.name.startsWith(".") || e.name === "builds") continue;
        const p = join(d, e.name);
        const rel = slashed(relative(path, p));
        if (e.isDirectory()) (out.push(`${rel}/`), walk(p));
        else if (!/\.(tex|bib|sty|cls)$/.test(e.name)) out.push(rel);
      }
    };
    walk(path);
    return out.sort();
  };
  const bytes = (f) => ({ __bytes: readFileSync(f).toString("base64") });
  const own = (p, name) => join(real(p), ".overtree", name);
  const text = (f) => (existsSync(f) ? readFileSync(f, "utf8") : "");
  const put = (f, t) => (mkdirSync(dirname(f), { recursive: true }), writeFileSync(f, t));

  // plugins: the ones of this repository, installed as `plugins` says
  const index = JSON.parse(readFileSync(join(repo, "plugins/index.json"), "utf8")).plugins;
  const pluginFile = (id, name) => readFileSync(join(repo, "plugins", id, name), "utf8").replaceAll("\r\n", "\n");
  const manifest = ({ files, ...m }) => ({ style: null, env: [], ...m });
  const storage = {};

  const handlers = {
    list_others: ({ path }) => listOthers(path),
    read_asset: ({ path, rel }) => bytes(join(real(path), rel)),
    create_entry: ({ path, rel, folder }) => (folder ? void mkdirSync(join(real(path), rel)) : put(join(real(path), rel), "")),
    rename_entry: ({ path, from, to }) => renameSync(join(real(path), from), join(real(path), to)),
    delete_entry: ({ path, rel }) => rmSync(join(real(path), rel), { recursive: true }),

    plugins_installed: () => index.filter((m) => plugins.includes(m.id)).map((m) => ({ id: m.id, manifest: manifest(m), enabled: true, granted: [...m.permissions, ...(m.env ?? []).map((e) => `env:${e}`)].sort(), dev: false, path: null, error: null })),
    plugins_registry: () => index,
    plugin_source: ({ id }) => ({ manifest: manifest(index.find((m) => m.id === id)), main: pluginFile(id, "main.js"), style: pluginFile(id, "style.css") }),
    sha256_hex: ({ text }) => createHash("sha256").update(text).digest("hex"),
    plugin_programs: () => ACCOUNTS.map(({ name, path }) => ({ name, path, installable: name === "opencode", command: null })),
    plugin_storage_get: ({ id }) => JSON.stringify(storage[id] ?? {}),
    plugin_storage_set: ({ id, json }) => void (storage[id] = JSON.parse(json)),
    plugin_files: ({ path }) => [...listTex(path).files, ...listOthers(path).filter((f) => !f.endsWith("/"))].sort(),
    plugin_read: ({ path, rel }) => readFileSync(join(real(path), rel), "utf8"),
    plugin_picture: ({ path, rel }) => bytes(join(real(path), rel)),
    /** No agent runs: `be.agent`, set by the scenario, says what one prints and does. A list of models is not in the pictures. */
    plugin_run: async ({ path, args, onLine }) => {
      if (args.includes("--input-format")) return { code: 0, stderr: "", stopped: false, changed: false };
      let index = 0;
      const say = (line) => be.emit(Number(onLine.split(":")[1]), { index: index++, message: JSON.stringify(line) });
      const before = hashDir(real(path));
      await be.agent({ say, edit: (rel, change) => writeFileSync(join(real(path), rel), change(readFileSync(join(real(path), rel), "utf8"))), wait: (ms) => new Promise((r) => setTimeout(r, ms)) });
      return { code: 0, stderr: "", stopped: false, changed: hashDir(real(path)) !== before };
    },
    edit_snapshot: ({ path }) => {
      const env = { GIT_INDEX_FILE: join(root, "snapshot-index") };
      gitIn(real(path), env, "add", "-A");
      return git(real(path), "commit-tree", gitIn(real(path), env, "write-tree").trim(), "-p", "HEAD", "-m", "before").trim();
    },
    agent_accounts: () => ACCOUNTS,
    agent_limits: () => LIMITS(now),

    backlog_read: ({ path }) => ({ text: text(own(path, "backlog.md")), exists: existsSync(own(path, "backlog.md")), last: text(own(path, "backlog-last.md")) || undefined }),
    backlog_write: ({ path, text }) => put(own(path, "backlog.md"), text),
    backlog_history: ({ path }) => text(own(path, "backlog-log.jsonl")).split("\n").filter(Boolean).map((l) => JSON.parse(l)),
    backlog_log: ({ path, entry, last }) => {
      put(own(path, "backlog-last.md"), last);
      appendFileSync(own(path, "backlog-log.jsonl"), `${JSON.stringify(entry)}\n`);
    },

    git_token_hosts: () => ["git.overleaf.com"],
    overleaf_saved: () => true,
    zotero_connected: () => zotero,
    zotero_get: ({ path, query }) => library(path, query),
    check_update: () => fail("not in the pictures"),
    add_project: () => fail("AUTH_REQUIRED:git.overleaf.com:none"),

    list_projects: () => cfg.projects.map(({ authors, last, tip, news, extraAuthors, ...p }) => p),
    list_groups: () => cfg.groups,
    menu_project: () => null,
    overview: () => Object.fromEntries(cfg.projects.map((p) => [p.path, overviewAny(p)])),
    check_project: ({ path }) => {
      const p = byPath(path) ?? fail("unknown project");
      if (isPaper(path)) git(real(path), "fetch", "--prune", "--quiet");
      return { overview: overviewAny(p), error: null };
    },
    my_name: () => ME,
    overleaf_people: () => 0,
    overleaf_versions: () => [],
    overleaf_connect: () => null,
    set_seen: ({ path, sha }) => void (byPath(path).seen = sha),
    set_name: ({ path, name }) => void (byPath(path).name = name.trim()),
    set_tags: ({ path, tags }) => void (byPath(path).tags = tags),
    create_group: ({ name }) => {
      name = name.trim();
      if (!name) fail("group name is empty");
      if (cfg.groups.some((g) => g.toLowerCase() === name.toLowerCase())) fail(`there is already a group named ${name}`);
      cfg.groups.push(name);
      return name;
    },
    rename_group: ({ from, to }) => {
      cfg.groups[cfg.groups.indexOf(from)] = to.trim();
      cfg.projects.forEach((p) => p.group === from && (p.group = to.trim()));
      return to.trim();
    },
    delete_group: ({ name }) => {
      cfg.groups = cfg.groups.filter((g) => g !== name);
      cfg.projects.forEach((p) => p.group === name && delete p.group);
    },
    set_group: ({ path, group }) => {
      const p = byPath(path);
      if (group) p.group = group;
      else delete p.group;
    },
    reorder_groups: ({ names }) => void cfg.groups.sort((a, b) => (names.indexOf(a) + 1 || 1e9) - (names.indexOf(b) + 1 || 1e9)),
    reorder_projects: ({ paths }) => void cfg.projects.sort((a, b) => (paths.indexOf(a.path) + 1 || 1e9) - (paths.indexOf(b.path) + 1 || 1e9)),
    remove_project: ({ path }) => void (cfg.projects = cfg.projects.filter((p) => p.path !== path)),

    list_tex: ({ path }) => listTex(path),
    read_file: ({ path, rel }) => readFileSync(join(real(path), rel), "utf8"),
    write_file: ({ path, rel, content, base }) => {
      const f = join(real(path), rel);
      if (base != null && existsSync(f) && readFileSync(f, "utf8") !== base) fail(`CHANGED_ON_DISK: ${rel} was changed by another program`);
      writeFileSync(f, content);
    },
    load_notes: ({ path }) => (existsSync(stateFile(path)) ? JSON.parse(readFileSync(stateFile(path), "utf8")) : []),
    save_notes: ({ path, notes }) => {
      mkdirSync(dirname(stateFile(path)), { recursive: true });
      writeFileSync(stateFile(path), JSON.stringify(notes, null, 2));
    },
    search_project: ({ path, query }) => {
      const hits = [];
      const q = query.toLowerCase();
      for (const f of listTex(path).files) {
        readFileSync(join(real(path), f), "utf8")
          .split("\n")
          .forEach((line, i) => {
            const col = line.toLowerCase().indexOf(q);
            if (col < 0) return;
            hits.push({ file: f, line: i + 1, before: line.slice(Math.max(0, col - 60), col), hit: line.slice(col, col + q.length), after: line.slice(col + q.length, col + q.length + 100), col });
          });
      }
      return { hits, capped: false };
    },

    git_state: ({ path }) => statusOf(real(path)),
    list_autosaves: ({ path }) => (sh("git", ["-C", real(path), "rev-parse", "-q", "--verify", "refs/overtree/autosaves"]).status ? [] : commits(real(path), "refs/overtree/autosaves")),
    list_commits: ({ path }) => commits(real(path), "HEAD", "@{upstream}").sort((a, b) => b.time - a.time),
    commits_between: ({ path, a, b }) => commits(real(path), b === "work" ? "HEAD" : b, `^${a}`),
    diff_tex: ({ path, a, b }) => {
      const args = ["diff", "--no-color", "-U3", "--find-renames", a, ...(b === "work" ? [] : [b]), "--", "*.tex", "*.bib"];
      return parseDiff(git(real(path), ...args));
    },
    outline: ({ path, rev, main }) => {
      const dir = real(path);
      const read = rev === "work" ? (f) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null) : (f) => sh("git", ["-C", dir, "show", `${rev}:${f}`]).stdout || null;
      return outline(read, main ?? listTex(path).main);
    },
    git_run: ({ path, action, message, done }) => {
      const dir = real(path);
      if (action === "fetch") return git(dir, "fetch", "--prune");
      if (action === "abort") return git(dir, "merge", "--abort"), "Merge undone: your files are as they were before the sync";
      const step = action.replace(/^sync-/, "");
      const did = (done ?? "").split("\n").filter(Boolean);
      const unmerged = () => git(dir, "diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
      const hasMarks = (f) => /^<{7}/m.test(readFileSync(join(dir, f), "utf8"));
      const conflict = (files) => {
        const marked = files.filter(hasMarks);
        const plain = files.filter((f) => !hasMarks(f));
        return `CONFLICT:${marked.join("\n")}${plain.length ? `\n\n${plain.join("\n")}` : ""}`;
      };
      const count = (range) => Number(git(dir, "rev-list", "--count", range).trim());
      const commitStep = () => {
        if (existsSync(join(dir, ".git/MERGE_HEAD"))) {
          const files = unmerged();
          if (files.some(hasMarks)) fail(conflict(files));
          git(dir, "add", "-A");
          git(dir, "commit", "--no-edit", "--cleanup=strip");
          did.push("finished the merge");
          return;
        }
        git(dir, "add", "-A");
        if (sh("git", ["-C", dir, "diff", "--cached", "--quiet"]).status !== 0) {
          const m = message?.trim() || "Update";
          git(dir, "commit", "-q", "-m", m);
          if (!did.some((d) => d.startsWith("committed"))) did.push(`committed “${m.split("\n")[0]}”`);
        }
      };
      if (action === "autosave") {
        const env = { ...process.env, GIT_INDEX_FILE: join(dir, ".git/autosave-index") };
        const run = (...a) => execFileSync("git", ["-C", dir, ...a], { env, encoding: "utf8" }).trim();
        run("add", "-A");
        const last = sh("git", ["-C", dir, "rev-parse", "-q", "--verify", "refs/overtree/autosaves"]).stdout.trim();
        git(dir, "update-ref", "refs/overtree/autosaves", run("commit-tree", run("write-tree"), "-m", "Autosave", ...(last ? ["-p", last] : [])));
        return "";
      }
      if (action === "commit") {
        commitStep();
        return did.length ? did[0][0].toUpperCase() + did[0].slice(1) : "Nothing to commit: it is all in the last commit";
      }
      if (step === "fetch") (commitStep(), git(dir, "fetch", "--prune"));
      else if (step === "merge") {
        commitStep();
        const behind = count("HEAD..origin/master");
        if (behind > 0) {
          const r = sh("git", ["-C", dir, "-c", "merge.conflictStyle=diff3", "merge", "--no-edit", "--ff", "origin/master"]);
          if (r.status !== 0) fail(unmerged().length ? conflict(unmerged()) : r.stderr);
          did.push(`got ${behind} commit${behind === 1 ? "" : "s"} from the server`);
        }
      } else if (step === "push") {
        if (count("origin/master..HEAD") > 0) (git(dir, "push", "-q"), did.push("pushed"));
        const all = did.join(" · ");
        return all ? all[0].toUpperCase() + all.slice(1) : "Up to date with the server";
      }
      return did.join("\n");
    },
    restore_version: ({ path, rev, file, before }) => {
      const dir = real(path);
      if (git(dir, "status", "--porcelain").trim()) {
        git(dir, "add", "-A");
        git(dir, "-c", "user.name=" + ME, "-c", "user.email=" + PEOPLE.elena[1], "commit", "-q", "-m", before);
      }
      git(dir, "restore", `--source=${rev}`, "--staged", "--worktree", "--", file ?? ".");
    },

    compile: ({ path, main }) => {
      const dir = real(path);
      const out = join(dir, ".cache/build");
      const r = buildTeX(dir, out, main, cache);
      return { quick: false, pdf: virt(join(out, main.replace(/\.tex$/, ".pdf"))), errors: r.errors, cached: r.cached, log: r.log };
    },
    build_version: ({ path, sha, main }) => {
      const dir = real(path);
      const wt = join(dir, ".cache/wt", sha);
      rmSync(wt, { recursive: true, force: true });
      mkdirSync(wt, { recursive: true });
      execFileSync("tar", ["-xf", "-"], { cwd: wt, input: execFileSync("git", ["-C", dir, "archive", sha], { maxBuffer: 1 << 28 }) });
      const out = join(dir, ".cache/ver", sha);
      const r = buildTeX(wt, out, main, cache);
      rmSync(wt, { recursive: true, force: true });
      return { quick: false, pdf: virt(join(out, main.replace(/\.tex$/, ".pdf"))), errors: r.errors, cached: r.cached, log: r.log };
    },
    /** One file alone, as the app does it (`compile_part` in tex.rs): the main file's preamble, then that file. */
    compile_part: ({ path, main, part }) => {
      const dir = real(path);
      const out = join(dir, ".cache/part");
      const stem = main.replace(/\.tex$/, "");
      mkdirSync(out, { recursive: true });
      cpSync(join(dir, `.cache/build/${stem}.aux`), join(out, `${stem}.aux`));
      const tex = (sheet) => sh("pdflatex", ["-synctex=1", "-interaction=nonstopmode", "-file-line-error", `-output-directory=${out}`, `-jobname=${stem}`, `\\AddToHook{begindocument/end}{\\input{${part}}${sheet}\\enddocument}\\input{${main}}`], { cwd: dir });
      let r = tex("");
      if (/no pages of output/i.test(r.stdout)) {
        // a file of drawings is shown as a sheet of them, each as the text calls it (`drawings_in` in tex.rs, for the demo's one command)
        const name = /\\newcommand\{(\\\w+)\}/.exec(readFileSync(join(dir, part), "utf8"))?.[1];
        const calls = listTex(path).files.flatMap((f) => readFileSync(join(dir, f), "utf8").split("\n")).flatMap((l) => l.split(name ?? "\0").slice(1).map((x) => /^\{[^{}]*\}/.exec(x)?.[0])).filter(Boolean);
        r = tex([...new Set(calls)].map((c) => `\\noindent ${name}${c}\\par\\nopagebreak\\smallskip\\noindent\\texttt{\\detokenize{${name}${c}}}\\par\\bigskip `).join(""));
      }
      return { quick: true, pdf: virt(join(out, `${stem}.pdf`)), errors: errorsIn(r), cached: false, log: "" };
    },
    read_pdf: ({ pdf }) => bytes(real(pdf)),
    synctex_spans: ({ pdf, want }) => {
      const gz = synctexIn(real(pdf)) ?? fail("no SyncTeX data");
      const text = gunzipSync(readFileSync(gz));
      const r = spawnSync(spansBin, want.map(([f, l]) => `${f}:${l.join(",")}`), { input: text, encoding: "utf8", maxBuffer: 1 << 28 });
      if (r.status !== 0) fail(r.stderr);
      return JSON.parse(r.stdout);
    },
    synctex_boxes: ({ pdf, file, lines }) => {
      const out = [];
      for (const line of lines) {
        const tails = [...file.matchAll(/\//g)].map((m) => file.slice(m.index + 1));
        for (const name of [file, ...tails]) {
          const r = sh("synctex", ["view", "-i", `${line}:0:${name}`, "-o", real(pdf)]);
          const found = parseSynctex(r.stdout);
          if (found.length) {
            out.push(...found.map((x) => ({ ...x, line })));
            break;
          }
        }
      }
      return out;
    },
    synctex_edit: ({ pdf, page, x, y }) => {
      const r = sh("synctex", ["edit", "-o", `${page}:${x}:${y}:${real(pdf)}`]);
      const input = /^Input:(.*)$/m.exec(r.stdout)?.[1];
      const line = /^Line:(\d+)/m.exec(r.stdout)?.[1];
      return input && line ? [relInput(input.trim()), Number(line)] : null;
    },
  };
  const be = {
    cfg,
    /** Set by shots.mjs: hands a message to a Channel of the page. */
    emit: null,
    /** Set by a scenario: what the agent prints and does, `({ say, edit, wait })`. */
    agent: null,
    storage,
    paperPath: paperVirt,
    real,
    virt,
    invoke(cmd, args = {}) {
      if (cmd.startsWith("plugin:dialog|")) return cmd.endsWith("|open") ? `${VIRTUAL}` : cmd.endsWith("|confirm") || cmd.endsWith("|ask") ? true : "Ok";
      if (cmd.startsWith("plugin:event|")) return 1;
      const h = handlers[cmd];
      if (!h) return null; // commands the screens never need (autosync's, Overleaf's)
      const a = { ...args };
      if (a.path) a.path = String(a.path);
      return h(a);
    },
  };
  return be;
}

function parseSynctex(out) {
  const rects = [];
  let cur = null;
  for (const l of out.split("\n")) {
    const i = l.indexOf(":");
    if (i < 0) continue;
    const k = l.slice(0, i);
    const n = Number(l.slice(i + 1).trim()) || 0;
    if (k === "Page") {
      if (cur) rects.push(cur);
      cur = { page: n, x: 0, y: 0, w: 0, h: 0 };
    } else if (cur && k === "h") cur.x = n;
    else if (cur && k === "v") cur.y = n;
    else if (cur && k === "W") cur.w = n;
    else if (cur && k === "H") ((cur.h = n), (cur.y -= n));
  }
  if (cur) rects.push(cur);
  return rects.filter((r) => r.w > 0 && r.h > 0);
}
