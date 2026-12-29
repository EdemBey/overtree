// Makes plugins/index.json: the list the app reads (from GitHub) to show the plugins that can be installed. For each
// plugin folder it checks plugin.json and lists every file with its size and SHA-256, which the app checks again
// after downloading. No dependencies; node 18 or newer.
//
//   node plugins/build-index.mjs          writes plugins/index.json
//   node plugins/build-index.mjs --check  exits with an error if plugins/index.json is not what the folders say
//
// The same rules are in src-tauri/src/plugins.rs (the app refuses what this lets through, never the other way).
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_FILES = 40;
const MAX_TOTAL = 5 << 20;
const FIELDS = ["id", "name", "version", "api", "description", "author", "homepage", "main", "style", "place", "permissions", "env"];
const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(-[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?(\+[0-9A-Za-z-]+(\.[0-9A-Za-z-]+)*)?$/;
const TEXT = /\.(js|mjs|css|json|html|svg|txt|md)$/i;
const RESERVED = /^(con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9])$/i;

/** A path inside a plugin: plain names, nothing absolute or hidden, none that Windows would not make a file of. */
export const safePath = (p) => typeof p === "string" && p.length > 0 && p.length <= 200 && p.split("/").every((s) => s && !s.startsWith(".") && !s.endsWith(".") && !RESERVED.test(s.split(".")[0]) && /^[A-Za-z0-9._-]+$/.test(s));

/** The manifest of plugin `dir` (named `id`), or an error that says what to fix. Returns the manifest in the order the index keeps. */
export function checkManifest(id, raw) {
  let m;
  try {
    m = JSON.parse(raw);
  } catch (e) {
    throw new Error(`${id}/plugin.json is not JSON: ${e.message}`);
  }
  const bad = (why) => {
    throw new Error(`${id}/plugin.json: ${why}`);
  };
  if (typeof m !== "object" || m === null || Array.isArray(m)) bad("it must be an object");
  for (const k of Object.keys(m)) if (!FIELDS.includes(k)) bad(`unknown field "${k}"`);
  if (m.id !== id) bad(`id is "${m.id}", the folder is called "${id}"`);
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(m.id)) bad("id: lower-case letters, digits and dashes, 2 to 41 characters");
  if (m.api !== 1 && m.api !== 2) bad("api must be 1 or 2");
  if (m.place !== undefined && (m.place !== "bar" || m.api < 2)) bad('place can only be "bar", with api 2');
  if (typeof m.version !== "string" || !SEMVER.test(m.version)) bad(`version "${m.version}" is not like 1.2.3`);
  for (const [k, max] of [["name", 60], ["author", 80], ["description", 400]]) {
    if (typeof m[k] !== "string" || !m[k].trim() || m[k].length > max || /[\u0000-\u001f\u007f]/.test(m[k])) bad(`${k} is missing, too long (${max} at most) or has control characters`);
  }
  if (m.homepage !== undefined && !(typeof m.homepage === "string" && /^https:\/\/\S{1,190}$/.test(m.homepage))) bad("homepage must be an https:// link");
  if (!safePath(m.main)) bad("main is not a plain path inside the plugin");
  if (m.style !== undefined && !safePath(m.style)) bad("style is not a plain path inside the plugin");
  const perms = m.permissions ?? bad("permissions is missing (an empty list is fine)");
  if (!Array.isArray(perms) || new Set(perms).size !== perms.length) bad("permissions is a list without repeats");
  for (const p of perms) {
    if (p === "network") bad("the permission network is not offered in this version");
    const known = p === "project:read" || p === "project:write" || (typeof p === "string" && /^run:[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(p));
    if (!known) bad(`unknown permission ${JSON.stringify(p)} (project:read, project:write, run:<program>)`);
    if (p.includes("..")) bad(`${p}: a bare program name is needed`);
  }
  if (m.env !== undefined) {
    const ok = Array.isArray(m.env) && m.env.length <= 16 && m.env.every((e) => /^[A-Z][A-Z0-9_]{0,63}$/.test(e) && e !== "PATH" && !e.startsWith("LD_") && !e.startsWith("DYLD_"));
    if (!ok) bad("env: up to 16 upper-case names, never PATH, LD_* or DYLD_*");
  }
  return Object.fromEntries(FIELDS.filter((k) => m[k] !== undefined).map((k) => [k, m[k]]));
}

function filesOf(dir, rel = "") {
  return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => {
    const p = rel ? `${rel}/${e.name}` : e.name;
    return e.isDirectory() ? filesOf(dir, p) : [p]; // a link or other thing is listed too, and fails the checks below
  });
}

/** The index of the plugin folders in `root`, as the text of index.json. Throws with every problem found, one per line. */
export function buildIndex(root) {
  const problems = [];
  const plugins = [];
  const ids = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  for (const id of ids) {
    try {
      const dir = join(root, id);
      if (!existsSync(join(dir, "plugin.json"))) throw new Error(`${id}/plugin.json is missing`);
      const manifest = checkManifest(id, readFileSync(join(dir, "plugin.json"), "utf8"));
      const names = filesOf(dir).sort();
      if (names.length > MAX_FILES) throw new Error(`${id}: ${names.length} files, ${MAX_FILES} at most`);
      const folded = new Set();
      const files = names.map((path) => {
        const full = join(dir, path);
        if (!safePath(path) || !statSync(full).isFile()) throw new Error(`${id}/${path}: not a plain file name (letters, digits . _ - only; no dotfiles, no Windows-reserved names)`);
        if (folded.has(path.toLowerCase())) throw new Error(`${id}/${path}: another file differs from it only by letter case`);
        folded.add(path.toLowerCase());
        const bytes = readFileSync(full);
        if (TEXT.test(path) && bytes.includes(13)) throw new Error(`${id}/${path}: has CR line ends; use LF (the list's checksums must be the same on every system)`);
        return { path, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
      });
      if (files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) throw new Error(`${id}: more than ${MAX_TOTAL >> 20} MB`);
      for (const need of [manifest.main, manifest.style].filter(Boolean)) if (!files.some((f) => f.path === need)) throw new Error(`${id}: ${need} is not in the folder`);
      plugins.push({ ...manifest, files });
    } catch (e) {
      problems.push(e.message);
    }
  }
  if (problems.length) throw new Error(problems.join("\n"));
  return `${JSON.stringify({ plugins }, null, 2)}\n`;
}

const here = dirname(fileURLToPath(import.meta.url));
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const text = buildIndex(here);
    const file = join(here, "index.json");
    if (process.argv.includes("--check")) {
      if (!existsSync(file) || readFileSync(file, "utf8") !== text) throw new Error("plugins/index.json is out of date: run `node plugins/build-index.mjs` and commit the result");
      console.log("plugins/index.json is up to date");
    } else {
      writeFileSync(file, text);
      console.log(`wrote plugins/index.json (${JSON.parse(text).plugins.length} plugins)`);
    }
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
