// Makes site/shots/{light,dark}/*.png, for the site and the README: runs the real front end (Vite) in headless Chromium against a stand-in
// backend (backend.mjs) that works on a demo paper with real git and real pdfLaTeX. See the README.
//
//   node docs/screenshots/make/shots.mjs [name ...]      # all shots, or only those named
//   SHOTS_SCHEME=light node docs/screenshots/make/shots.mjs editor     # one theme only
//
// Needs: node, git, latexmk + synctex (MacTeX), rustc (for the SyncTeX marks) and playwright-core
// with a Chromium (PLAYWRIGHT_CORE=/path/to/node_modules/playwright-core if it is not found).
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSpansTool, makeBackend, makePaper } from "./backend.mjs";
import { GROUPS, fakeProjects, paperRecord } from "./fixtures.mjs";
import { SHOTS } from "./scenarios.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, "../../..");
const base = resolve(process.env.SHOTS_OUT ?? join(repo, "site/shots"));
const PORT = 5189; // not Tauri's 1420: a running `tauri dev` is left alone
const scratch = process.env.SHOTS_TMP ?? mkdtempSync(join(tmpdir(), "overtree-shots-"));
mkdirSync(scratch, { recursive: true });

function loadPlaywright() {
  const direct = process.env.PLAYWRIGHT_CORE; // the playwright-core folder itself
  if (direct) return createRequire(join(direct, "x.js"))(direct);
  for (const root of [repo, spawnSync("npm", ["root", "-g"], { encoding: "utf8" }).stdout.trim()])
    for (const name of ["playwright-core", "playwright"]) {
      try {
        return createRequire(join(root, "x.js"))(name);
      } catch {
        // try the next one
      }
    }
  throw new Error("playwright-core not found: npm i -g playwright-core, or set PLAYWRIGHT_CORE to its folder");
}

async function startVite() {
  const proc = spawn(process.execPath, [join(repo, "node_modules/vite/bin/vite.js"), "--port", String(PORT), "--strictPort", "--host", "127.0.0.1"], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${PORT}/`)).ok) return proc;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  proc.kill();
  throw new Error(`Vite did not start on port ${PORT}`);
}

/** The browser side of the stand-in: Tauri's `invoke`, `transformCallback` and the dialog plugin, all answered by Node. */
const SHIM = () => {
  let ids = 0;
  const calls = {};
  window.__emit = (id, message) => calls[id]?.(message); // a Channel's message
  Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }); // a Mac's keys in the pictures, wherever they are made
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { label: "main", windowLabel: "main" } },
    transformCallback: (f) => ((calls[++ids] = f), ids),
    unregisterCallback() {},
    convertFileSrc: (p) => p,
    async invoke(cmd, args) {
      const r = await window.__rpc(cmd, JSON.parse(JSON.stringify(args ?? {})));
      if (r && r.__err !== undefined) throw r.__err;
      if (r && r.__bytes) return Uint8Array.from(atob(r.__bytes), (c) => c.charCodeAt(0)).buffer;
      return r;
    },
  };
};

const { chromium } = loadPlaywright();
const vite = await startVite();
/** CHROMIUM=/path/to/browser, else a Chromium or Chrome from Playwright's cache or /Applications. */
function findBrowser() {
  if (process.env.CHROMIUM) return process.env.CHROMIUM;
  const cache = join(process.env.HOME ?? "", "Library/Caches/ms-playwright");
  const found = existsSync(cache) ? readdirSync(cache).filter((d) => /^chromium-\d+$/.test(d)).sort().reverse() : [];
  for (const d of found)
    for (const app of ["Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing", "Chromium.app/Contents/MacOS/Chromium"])
      for (const arch of ["chrome-mac-arm64", "chrome-mac"]) if (existsSync(join(cache, d, arch, app))) return join(cache, d, arch, app);
  const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return existsSync(chrome) ? chrome : undefined;
}
const browser = await chromium.launch({ executablePath: findBrowser(), args: ["--disable-features=IsolateSandboxedIframes"] });
process.on("exit", () => vite.kill());

const demo = join(here, "demo");
const spansBin = buildSpansTool(repo, join(scratch, "tools"));
const cache = join(scratch, "tex-cache");
mkdirSync(cache, { recursive: true });

/** A fresh world for one shot: its own copy of the demo paper's repositories, and a browser page in front of it. */
async function open(scheme, opts = {}) {
  const now = Math.floor(Date.now() / 1000);
  const root = mkdtempSync(join(scratch, "world-"));
  const paper = makePaper(root, demo, now);
  const be = makeBackend({
    root,
    repo,
    now,
    paper,
    cache,
    spansBin,
    plugins: opts.plugins,
    zotero: opts.zotero,
    groups: opts.groups ?? [...GROUPS],
    fake: [paperRecord("/Users/demo/Documents/overleaf/Sparse-arrays", paper.commits.c3), ...fakeProjects(now)].map((p) => (opts.ungrouped ? { ...p, group: undefined } : p)),
  });
  const context = await browser.newContext({ viewport: opts.viewport ?? { width: 1440, height: 900 }, deviceScaleFactor: 2, colorScheme: scheme, locale: "en-GB" });
  const page = await context.newPage();
  be.emit = (id, message) => page.evaluate(([id, message]) => window.__emit(id, message), [id, message]);
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  await page.exposeFunction("__rpc", async (cmd, args) => {
    try {
      return await be.invoke(cmd, args);
    } catch (e) {
      return { __err: String(e?.message ?? e) };
    }
  });
  await page.addInitScript(SHIM);
  for (const [k, v] of Object.entries(opts.storage ?? {})) await context.addInitScript(([k, v]) => localStorage.setItem(k, v), [k, v]);
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector(".project");
  return { page, be, paper, root, errors, close: () => context.close() };
}

const written = new Set();
/** Shrinks the PNGs to a 256-colour palette (a UI has few colours; 700 KB becomes 250 KB). Skipped without python3 + Pillow. */
function optimise(files) {
  const py = `import sys\nfrom PIL import Image\nfor f in sys.argv[1:]:\n    Image.open(f).convert("RGB").quantize(colors=256, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(f, optimize=True)`;
  const r = spawnSync(process.env.PYTHON ?? "python3", ["-I", "-c", py, ...files], { encoding: "utf8" });
  console.log(r.status === 0 ? `optimised ${files.length} PNGs` : `PNGs left as they are (python3 + Pillow missing?): ${r.stderr.split("\n").slice(-2)[0]}`);
}

/** Prints where `marks` ({label: selector}) stand, in percent of the picture: for `data-spots` in site/index.html. */
async function spots(page, name, marks) {
  const { width, height } = page.viewportSize();
  const pct = (n, of) => Math.round((n / of) * 1000) / 10;
  for (const [label, selector] of Object.entries(marks)) {
    const b = typeof selector === "string" ? await page.locator(selector).first().boundingBox() : selector;
    if (b) console.log(`spot ${name}: ${JSON.stringify([pct(b.x, width), pct(b.y, height), pct(b.width, width), pct(b.height, height), label])}`);
  }
}

const want = process.argv.slice(2);
let failed = 0;
const schemes = process.env.SHOTS_SCHEME ? [process.env.SHOTS_SCHEME] : ["dark", "light"];
for (const [scheme, shot] of schemes.flatMap((s) => SHOTS.map((shot) => [s, shot]))) {
  if (want.length && !want.includes(shot.name)) continue;
  const t = Date.now();
  const out = join(base, scheme);
  const w = await open(scheme, shot.open);
  try {
    await shot.run({ ...w, spots: (...a) => spots(w.page, ...a), file: (n) => (written.add(join(out, `${n}.png`)), join(out, `${n}.png`)), scheme, repo, scratch });
    console.log(`ok   ${scheme} ${shot.name} (${((Date.now() - t) / 1000).toFixed(1)} s)${w.errors.length ? `  console errors: ${w.errors.slice(0, 3).join(" | ")}` : ""}`);
  } catch (e) {
    failed++;
    console.log(`FAIL ${scheme} ${shot.name}: ${e?.stack ?? e}\n     console errors: ${w.errors.join(" | ")}`);
    await w.page.screenshot({ path: join(scratch, `fail-${scheme}-${shot.name}.png`) }).catch(() => {});
  } finally {
    await w.close();
  }
}
await browser.close();
vite.kill();
if (written.size) optimise([...written]);
process.exit(failed ? 1 : 0);
