import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EDITS, PLAN, SOURCES, notes, usage } from "./fixtures.mjs";
import { clickFile, inPdf, openAssistant, openFile, openPaper, selectInPdf, textBox, writeOwn } from "./helpers.mjs";

/** Changes the demo paper's files on disk, as if typed and saved: `edits` is [file, [[from, to], ...]]. */
function edit({ be }, ...edits) {
  for (const [rel, pairs] of edits) {
    const f = join(be.real(be.paperPath), rel);
    let t = readFileSync(f, "utf8");
    for (const [a, b] of pairs) {
      if (!t.includes(a)) throw new Error(`${rel} has no "${a}"`);
      t = t.replace(a, b);
    }
    writeFileSync(f, t);
  }
}

/** Gives the paper a drawing in a file of its own, and a figure that draws it twice. */
async function layouts({ be }) {
  const dir = be.real(be.paperPath);
  writeFileSync(join(dir, "sections/layout.tex"), "% The array with every #1-th place filled.\n\\newcommand{\\layout}[1]{%\n  \\begin{tikzpicture}[x=0.8cm]\n    \\draw[gray] (0,0) -- (14,0);\n    \\foreach \\n in {0,...,14} \\draw[gray, fill=white] (\\n,0) circle (0.12);\n    \\foreach \\n [evaluate=\\n as \\k using int(#1*\\n)] in {0,1,...,20} {%\n      \\ifnum\\k<15 \\fill[blue!60!black] (\\k,0) circle (0.14);\\fi}\n    \\node[below] at (7,-0.25) {one sensor in #1};\n  \\end{tikzpicture}}%\n");
  const f = join(dir, "sections/conclusion.tex");
  writeFileSync(f, `${readFileSync(f, "utf8")}\n\\input{sections/layout}\n\\begin{figure}[ht]\n  \\centering\n  \\layout{2}\n\n  \\bigskip\n  \\layout{3}\n  \\caption{Two sparse layouts on the same grid.}\n\\end{figure}\n`);
}

const P = "/Users/demo/Documents/overleaf/";
// the list is a column in the middle of a wide window: pictures of it show the column
const COLUMN = { x: 290, y: 0, width: 860, height: 1190 };
const GRAPH_PLACE = {
  [P + "Reviewer-response"]: { x: 70, y: 83 }, "@priya raman": { x: 170, y: 177 }, [P + "Sparse-arrays"]: { x: 290, y: 254 },
  "@tomas ibarra": { x: 215, y: 389 }, [P + "EUSIPCO-poster"]: { x: 370, y: 448 }, "@marcus lindqvist": { x: 450, y: 189 },
  [P + "Coprime-journal"]: { x: 540, y: 301 }, "@hana sato": { x: 565, y: 431 }, [P + "PhD-thesis"]: { x: 610, y: 88 },
  "@anneke de vries": { x: 745, y: 171 }, [P + "Defence-slides"]: { x: 815, y: 71 }, [P + "ERC-grant"]: { x: 835, y: 289 },
  "@jonas weber": { x: 880, y: 195 }, "@lena fischer": { x: 745, y: 419 }, [P + "Lecture-notes"]: { x: 660, y: 484 }, [P + "Exam-2026"]: { x: 860, y: 484 },
};
const ZOOM = 0.82;
export const SHOTS = [
  {
    name: "groups",
    open: { viewport: { width: 1440, height: 1200 } },
    async run({ page, file }) {
      await page.waitForFunction(() => document.querySelectorAll(".chip.new").length > 0);
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("groups"), clip: COLUMN });
    },
  },
  {
    name: "graph",
    // where the nodes stand is kept in localStorage; seeding it makes the picture the same on every run
    open: { storage: { "graph-place": JSON.stringify({ pos: GRAPH_PLACE, zoom: ZOOM, pan: { x: 8, y: -14 } }) } },
    async run({ page, file }) {
      await page.waitForFunction(() => document.querySelectorAll(".chip.new").length > 0);
      await page.click("#graphbtn");
      await page.waitForTimeout(800);
      await page.screenshot({ path: file("graph") });
    },
  },
  {
    name: "highlights",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/intro.tex" });
      await page.waitForSelector("#pdf .textLayer span");
      const highlight = async (from, to, note) => {
        await selectInPdf(page, from, to);
        await page.click("#hlbtn");
        if (!note) return;
        const mark = await page.locator("#pdf .hl").last().boundingBox();
        await page.mouse.click(mark.x + 12, mark.y + mark.height / 2);
        await page.click(".notepop .add");
        await page.fill(".notepop textarea", note);
        await page.click(".notepop .ok");
      };
      await highlight("difference co-array that gives", "assumed element", "Cite the co-array paper here too. Marcus knows the exact reference.");
      await highlight("Calibration with a known source", "stays put afterwards.", "This is the motivation for the whole paper: keep it.");
      await highlight("stays within two decibels", "calibrated array.", "Re-check this claim after Priya's new simulations.");
      // a note of one's own, anywhere on the page: ⌥-double-click
      const box = await textBox(page, "#pdf .textLayer", "nuisance parameters");
      const sheet = await page.locator('#pdf .page[data-page="1"]').boundingBox();
      await page.keyboard.down("Alt");
      await page.mouse.dblclick(sheet.x + sheet.width - 26, box.y + box.h / 2); // in the margin, clear of the text
      await page.keyboard.up("Alt");
      await page.fill(".notepop textarea", "Shorten this paragraph before the deadline.");
      await page.click(".notepop .ok");
      await page.click("#hlmenu");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("highlights") });
    },
  },
  {
    name: "compare-fetch",
    async run({ page, file }) {
      await page.locator(".project", { hasText: "Adaptive beamforming" }).locator(".chip.new").first().click();
      await page.waitForSelector("#pb .marks .cbar", { timeout: 120000 });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("compare-fetch") });
    },
  },
  {
    // the home screen as a flat list: what the last fetch found, in a line over the list and on each card
    name: "news",
    open: { groups: [] },
    async run({ page, file }) {
      await page.waitForFunction(() => document.querySelectorAll(".chip.new").length > 0);
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("news") });
    },
  },
  {
    // a card dragged from one group to another, as frames for site/shots/group-drag.gif (dark only: a GIF cannot follow the theme)
    name: "group-drag",
    open: { viewport: { width: 1440, height: 1200 } },
    async run({ page, scheme, repo, scratch }) {
      if (scheme !== "dark") return;
      await page.waitForFunction(() => document.querySelectorAll(".chip.new").length > 0);
      await page.waitForTimeout(600);
      // the pointer is not in a screenshot: a cursor arrow of our own follows it
      await page.evaluate(() => {
        const c = document.createElement("div");
        c.style.cssText = "position:fixed;z-index:99999;pointer-events:none;width:22px;height:22px;left:-50px;top:-50px;filter:drop-shadow(0 1px 2px rgba(0,0,0,.6))";
        c.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22"><path d="M4 2l15 9-6.5 1.5L9 19z" fill="#fff" stroke="#000" stroke-width="1.4" stroke-linejoin="round"/></svg>';
        document.body.append(c);
        addEventListener("pointermove", (e) => ((c.style.left = `${e.clientX - 3}px`), (c.style.top = `${e.clientY - 2}px`)), true);
      });
      const frames = join(scratch, "drag-frames");
      mkdirSync(frames, { recursive: true });
      const clip = { x: 290, y: 188, width: 860, height: 712 };
      let n = 0;
      const frame = () => page.screenshot({ path: join(frames, `f${String(n++).padStart(3, "0")}.png`), clip });
      const card = await page.locator(".project", { hasText: "Coprime sampling" }).boundingBox();
      const target = await page.locator('.grouphead[data-group="Grants"]').boundingBox();
      const x = card.x + 560;
      await page.mouse.move(x, card.y + 14);
      for (let i = 0; i < 6; i++) await frame();
      await page.mouse.down();
      const y1 = target.y + target.height + 40;
      const steps = 24;
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(x, card.y + 14 + ((y1 - card.y - 14) * i) / steps);
        await page.waitForTimeout(40);
        await frame();
      }
      await page.mouse.up();
      await page.waitForTimeout(500);
      for (let i = 0; i < 12; i++) await frame();
      const gif = join(repo, "site/shots/group-drag.gif");
      const r = spawnSync("ffmpeg", ["-y", "-loglevel", "error", "-framerate", "12", "-i", join(frames, "f%03d.png"), "-vf", "scale=760:-1:flags=lanczos,split[a][b];[a]palettegen=max_colors=64:stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4", gif]);
      if (r.status !== 0) console.log("no GIF:", String(r.stderr || r.error));
    },
  },
  {
    // the Files pane folded away
    name: "folded",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/method.tex" });
      await page.waitForSelector('#pdf .page[data-page="2"] .textLayer span');
      await page.click("#treepane .panehead button:last-child");
      await page.waitForTimeout(900);
      await page.evaluate(() => document.querySelector('#pdf .page[data-page="2"]').scrollIntoView());
      await page.waitForTimeout(800);
      await page.screenshot({ path: file("folded") });
    },
  },
  {
    name: "conflict",
    async run(w) {
      const { page, file } = w;
      // the same paragraph, edited at the same time by two people: different words merge by themselves, the same words are left to the user
      edit(
        w,
        ["sections/results.tex", [["three uncorrelated narrowband signals", "three uncorrelated narrowband Gaussian signals"], ["SNR of 10\\,dB", "SNR of 8\\,dB"]]],
        ["sections/conclusion.tex", [["cheap enough to run online", "cheap enough to run in real time"], ["is left for future work.", "is left for a later paper."]]],
      );
      await openPaper(page);
      await page.click("#gsync");
      await page.waitForFunction(() => document.querySelector("#status")?.textContent?.includes("Conflict"), null, { timeout: 60000 });
      await page.waitForSelector(".cm-cf-bar");
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("conflict") });
    },
  },
  {
    name: "compare",
    async run(w) {
      const { page, file } = w;
      // what has been typed since the last commit
      edit(
        w,
        ["main.tex", [["of a perfectly calibrated array.", "of a perfectly calibrated array and runs in real time."]]],
        ["sections/intro.tex", [["tolerate errors in the steering vector, which is not the same thing as errors in the positions.", "tolerate errors in the steering vector, not in the positions."]]],
        ["sections/method.tex", [["is exact but too large.", "is exact but far too large for more than a handful of elements."]]],
        ["sections/results.tex", [["a longer aperture makes the co-array more fragile.", "a longer aperture makes the co-array more fragile, and every extra element is one more position to get wrong."], ["$-6.1$", "$-6.4$"]]],
      );
      await openPaper(page);
      await page.click("#cmpbtn");
      await page.waitForSelector("#pb .marks .cbar", { timeout: 120000 });
      await page.click("#oldbtn");
      await page.waitForSelector("#pa .marks .cbar", { timeout: 120000 });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("compare") });
    },
  },
  {
    name: "selection",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/intro.tex" });
      await page.waitForSelector('#pdf .page[data-page="1"] .textLayer span');
      const phrase = "Calibration with a known source \\citep{friedlander1991eigenstructure} removes most of the error, but it needs the source, the time and an array that stays put afterwards.";
      const box = await textBox(page, ".cm-content", "Calibration with");
      await page.mouse.click(box.x + 0.5, box.y + box.h / 2);
      await page.mouse.click(box.x + 0.5, box.y + box.h / 2);
      for (let i = 0; i < phrase.length; i++) await page.keyboard.press("Shift+ArrowRight");
      await page.waitForSelector("#pdf .srcmark, #pdf [class*='mark']", { timeout: 20000 }).catch(() => {});
      await page.waitForTimeout(1200);
      await page.screenshot({ path: file("selection") });
    },
  },
  {
    name: "sync",
    open: { storage: { "autosync:/Users/demo/Documents/overleaf/Sparse-arrays": "1" } },
    async run(w) {
      const { page, file } = w;
      // two files changed here; the co-authors changed other lines of the same files, so the merge needs no help
      edit(w, ["sections/method.tex", [["its worst case is attained", "its worst case is always attained"]]], ["sections/results.tex", [["$-6.1$", "$-6.4$"]]]);
      await openPaper(page, { file: "sections/results.tex" });
      await page.click("#gsync");
      await page.waitForFunction(() => /pushed/.test(document.querySelector("#status")?.textContent ?? "") && /Compiled|Nothing changed/.test(document.querySelector("#status")?.textContent ?? ""), null, { timeout: 120000 });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("sync") });
    },
  },
  {
    name: "editor",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/method.tex" });
      await page.waitForSelector('#pdf .page[data-page="2"] .textLayer span');
      await page.evaluate(() => document.querySelector('#pdf .page[data-page="2"]').scrollIntoView());
      await page.waitForTimeout(800);
      await selectInPdf(page, "worst case is attained", "which we exploit in Section");
      await page.click("#hlbtn");
      const mark = await page.locator("#pdf .hl").last().boundingBox();
      await page.mouse.click(mark.x + 12, mark.y + mark.height / 2);
      await page.click(".notepop .add");
      await page.fill(".notepop textarea", "Vertex argument: ask Marcus whether the proof sketch is enough.");
      await page.click(".notepop .ok");
      const fig = await page.locator('#pdf .page[data-page="2"]').boundingBox();
      await page.keyboard.down("Alt");
      await page.mouse.dblclick(fig.x + fig.width * 0.86, fig.y + fig.height * 0.5);
      await page.keyboard.up("Alt");
      await page.fill(".notepop textarea", "Make the dashed curve easier to tell apart in greyscale.");
      await page.click(".notepop .ok");
      const phrase = "The constraint set is not convex";
      const box = await textBox(page, ".cm-content", phrase);
      await page.mouse.click(box.x + 0.5, box.y + box.h / 2);
      for (let i = 0; i < phrase.length; i++) await page.keyboard.press("Shift+ArrowRight");
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("editor") });
    },
  },
  {
    name: "search",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/method.tex" });
      await page.keyboard.press("Meta+Shift+F");
      await page.keyboard.type("offset");
      await page.waitForSelector("#psl .hit");
      await page.waitForTimeout(600);
      await page.screenshot({ path: file("search") });
    },
  },
  {
    name: "find-pdf",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/results.tex" });
      await page.waitForSelector('#pdf .page[data-page="1"] .textLayer span');
      const pdf = await page.locator("#pdf").boundingBox();
      await page.mouse.click(pdf.x + 14, pdf.y + 300); // the page's margin: the focus leaves the editor, so ⌘F is the PDF's
      await page.keyboard.press("Meta+f");
      await page.keyboard.type("offset");
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("find-pdf") });
    },
  },
  {
    // the assistant has edited two files: what it says beside the PDF, where its edits are marked
    name: "assistant",
    open: { plugins: ["assistant"] },
    async run(w) {
      const { page, file } = w;
      await openPaper(page, { file: "sections/intro.tex" });
      const a = await openAssistant(w, { agent: EDITS, notes: true });
      await a.ask("Bring the abstract in line with the results, and tighten the second paragraph of the introduction.");
      await page.waitForFunction(() => /changed files.*(Compiled|Nothing changed)/.test(document.querySelector("#status")?.textContent ?? ""), null, { timeout: 120000 });
      await page.waitForSelector("#agentmarks:not([hidden])");
      await page.click("#agentnext");
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("assistant") });
      await w.spots("assistant", { "It says what it did": "#pluginpane", "Its edits": "#agentmarks", "marked in the PDF": "#pdf .marks" });
    },
  },
  {
    // Plan: it reads, and says what it would do
    name: "assistant-plan",
    open: { plugins: ["assistant"] },
    async run(w) {
      const { page, file } = w;
      await openPaper(page, { file: "sections/results.tex" });
      const a = await openAssistant(w, { agent: PLAN, notes: true });
      await a.frame.locator("#mode").selectOption("plan");
      await a.ask("Would a plot say more than Table 1? The numbers are in @data/sinr-vs-offset.csv");
      await a.frame.getByText("Carry out the plan").waitFor();
      await page.waitForTimeout(600);
      await page.screenshot({ path: file("assistant-plan") });
    },
  },
  {
    // what "/" offers
    name: "assistant-skills",
    open: { plugins: ["assistant"] },
    async run(w) {
      const { page, file } = w;
      await openPaper(page, { file: "sections/intro.tex" });
      const a = await openAssistant(w, { notes: true });
      await a.frame.locator("#msg").pressSequentially("/");
      await a.frame.locator("#picks:not([hidden])").waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: file("assistant-skills") });
    },
  },
  {
    name: "notes",
    async run({ page, file, be }) {
      await openPaper(page);
      writeOwn(be, "backlog.md", notes(Date.now() / 1000));
      await page.keyboard.press("Meta+Shift+B");
      await page.waitForSelector(".bl-now .bl-item");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("notes") });
    },
  },
  {
    name: "plugins",
    open: { plugins: ["assistant"], viewport: { width: 1000, height: 800 } },
    async run({ page, file }) {
      await page.keyboard.press("Meta+Shift+X");
      await page.waitForSelector("dialog.plugins .pl-row:nth-of-type(2), dialog.plugins h3 + .pl-row");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("plugins") });
    },
  },
  {
    // a plugin that only reads
    name: "word-count",
    open: { plugins: ["word-count"] },
    async run({ page, file }) {
      await openPaper(page, { file: "sections/method.tex" });
      await page.evaluate(() => import("/src/pluginHost.ts").then((m) => m.openPlugin("word-count"))); // as from the menu bar's Tools
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("word-count") });
    },
  },
  {
    name: "settings",
    open: { plugins: ["assistant"], viewport: { width: 1000, height: 900 } },
    async run({ page, file, be }) {
      be.storage.assistant = { usage: usage(Date.now() / 1000) };
      await page.waitForFunction(() => document.querySelector("#olbtn").textContent.startsWith("✓"));
      await page.keyboard.press("Meta+,");
      await page.waitForFunction(() => document.querySelectorAll(".st-ai .pl-row").length > 2);
      await page.waitForTimeout(400);
      await page.screenshot({ path: file("settings") });
      await page.getByRole("button", { name: "AI usage" }).click();
      await page.waitForSelector(".st-limit");
      await page.waitForTimeout(400);
      await page.screenshot({ path: file("usage") });
    },
  },
  {
    // the sources of the linked collection, and what the rest of the library has
    name: "zotero",
    open: { zotero: true },
    async run({ page, file, be }) {
      writeOwn(be, "sources.json", JSON.stringify(SOURCES));
      await openPaper(page, { file: "sections/intro.tex" });
      await page.click("#zotero");
      await page.getByText("Find, cite or add a source…").click();
      await page.fill("#zq", "robust");
      await page.getByText("Elsewhere in this Zotero library").waitFor();
      await page.waitForTimeout(400);
      await page.screenshot({ path: file("zotero") });
    },
  },
  {
    // a CSV file: the table, the form over it, and the plot it wrote
    name: "data",
    async run(w) {
      const { page, file } = w;
      await openPaper(page, { file: "sections/results.tex" });
      const at = await textBox(page, ".cm-content", "The proposed design loses under");
      await page.mouse.click(at.x + 1, at.y + at.h / 2);
      await page.keyboard.press("Enter");
      await page.keyboard.press("ArrowUp");
      await clickFile(page, "data/sinr-vs-offset.csv");
      const form = page.locator(".dataform");
      await form.locator("select").first().selectOption("line");
      await form.locator("input").fill("Output SINR in dB against the offset bound in percent of a wavelength, 16 elements.");
      await page.waitForTimeout(600);
      await page.screenshot({ path: file("data") });
      await form.getByRole("button", { name: "Insert" }).click();
      await page.waitForFunction(() => !document.querySelector("#editor").hidden && document.querySelector(".cm-content").textContent.includes("\\plot["));
      await page.evaluate(() => (document.querySelector("#status").textContent = "")); // it may still tell of the first build
      await page.click("#fullbuild");
      await page.waitForFunction(() => /^Compiled|^Nothing changed|error/.test(document.querySelector("#status").textContent), null, { timeout: 240000 });
      await inPdf(page, "Output SINR in dB against");
      await page.waitForTimeout(1200);
      await page.screenshot({ path: file("plot") });
    },
  },
  {
    // the list of keys inside \\citep{}
    name: "complete",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/intro.tex" });
      const at = await textBox(page, ".cm-content", "The price is sensitivity");
      await page.mouse.click(at.x + 0.5, at.y + at.h / 2);
      await page.keyboard.type("Both need exact positions \\citep{", { delay: 30 });
      await page.waitForSelector(".cm-tooltip-autocomplete li");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("complete") });
    },
  },
  {
    name: "file-menu",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/method.tex" });
      await page.locator('#tree [data-file="sections/results.tex"]').click({ button: "right" });
      await page.waitForSelector(".menu");
      await page.waitForTimeout(300);
      await page.screenshot({ path: file("file-menu") });
    },
  },
  {
    // a file that only defines a drawing, shown as a sheet of the ways the paper draws it
    name: "drawings",
    async run(w) {
      const { page, file } = w;
      await layouts(w);
      await openPaper(page, { file: "sections/layout.tex" });
      await page.click("#partbtn");
      await page.click("#compile");
      await page.waitForFunction(() => /alone/.test(document.querySelector("#status").textContent), null, { timeout: 60000 });
      await page.waitForTimeout(900);
      await page.screenshot({ path: file("drawings") });
    },
  },
  {
    // where a picture is used, listed over it, and the place chosen in the PDF
    name: "uses",
    async run(w) {
      const { page, file } = w;
      await layouts(w);
      await openPaper(page, { file: "sections/intro.tex" });
      await clickFile(page, "sections/layout.tex");
      await page.waitForTimeout(600);
      await page.click("#topdf");
      await page.waitForSelector("#psl .hit:nth-child(2)");
      await page.click("#psl .hit:nth-child(2)");
      await page.waitForSelector("#pdf .here", { state: "attached" });
      await page.waitForTimeout(250);
      await w.spots("uses", { "Where it is used": "#psearch", "A click shows the place": "#pdf .here" });
      await page.screenshot({ path: file("uses") });
    },
  },
  {
    name: "habits",
    open: { viewport: { width: 1000, height: 640 } },
    async run({ page, file }) {
      await openPaper(page);
      await page.evaluate(() => import("/src/settings.ts").then((m) => m.openSettings(2))); // as from the menu bar's File
      await page.waitForSelector(".st-commits .pl-row");
      await page.evaluate(() => document.activeElement.blur());
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("habits") });
    },
  },
  {
    name: "text-format",
    open: { plugins: ["text-format"] },
    async run({ page, file }) {
      await openPaper(page, { file: "sections/results.tex" });
      await page.waitForSelector("#pluginbar iframe");
      await page.locator(".cm-line").nth(4).click({ position: { x: 120, y: 8 } });
      await page.waitForTimeout(1500);
      await page.screenshot({ path: file("text-format") });
    },
  },
  {
    name: "one-file",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/results.tex" });
      await page.click("#partbtn");
      await page.click("#compile");
      await page.waitForFunction(() => /alone/.test(document.querySelector("#status").textContent), null, { timeout: 60000 });
      await page.waitForTimeout(900);
      await page.screenshot({ path: file("one-file") });
    },
  },
  {
    name: "picture",
    async run({ page, file }) {
      await openPaper(page);
      await clickFile(page, "figures/beampattern.png");
      await page.waitForFunction(() => /×/.test(document.querySelector("#viewer").textContent));
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("picture") });
    },
  },
  {
    // two mistakes: a command that does not exist, and a brace left open in the maths
    name: "errors",
    async run(w) {
      const { page, file } = w;
      await openPaper(page, { file: "sections/method.tex" });
      edit(w, ["sections/method.tex", [["  \\centering", "  \\centring"], ["$N$ sensors", "$N_$ sensors"]]]);
      await page.click("#back");
      await openPaper(page, { file: "sections/method.tex" });
      await page.waitForSelector("#errors:not([hidden]) li", { timeout: 120000 });
      await page.waitForTimeout(900);
      await page.screenshot({ path: file("errors") });
    },
  },
  {
    // what will be sent, in the words OverTree wrote for it
    name: "commit",
    async run(w) {
      const { page, file } = w;
      edit(w, ["sections/method.tex", [["its worst case is attained", "its worst case is always attained"]]], ["sections/results.tex", [["$-6.1$", "$-6.4$"]]]);
      await openPaper(page, { file: "sections/results.tex" });
      await page.click("#gitstate");
      await page.waitForSelector("#commitform:not([hidden])");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("commit") });
    },
  },
  {
    name: "engine",
    async run(w) {
      const { page, file } = w;
      edit(w, ["main.tex", [["\\usepackage{tikz}", "\\usepackage{tikz}\n\\usepackage{fontspec}"]]]);
      await page.locator(".project", { hasText: "Adaptive beamforming" }).locator(".name").click();
      await page.waitForSelector("#enginebar:not([hidden])");
      await page.waitForTimeout(600);
      await page.screenshot({ path: file("engine") });
    },
  },
  {
    // the menu on a selection in the PDF
    name: "pdf-menu",
    async run({ page, file }) {
      await openPaper(page, { file: "sections/intro.tex" });
      await page.waitForSelector('#pdf .page[data-page="1"] .textLayer span');
      await selectInPdf(page, "Calibration with a known source", "stays put afterwards.");
      await page.waitForSelector("#selbar:not([hidden])");
      await page.waitForTimeout(700);
      await page.screenshot({ path: file("pdf-menu") });
    },
  },
  {
    name: "clone",
    open: { storage: { parent: P.slice(0, -1) } },
    async run({ page, file }) {
      await page.fill("#url", "https://www.overleaf.com/project/6700a1f2c3d4e5f607182930");
      await page.click("#clonebtn");
      await page.waitForSelector("#token:not([hidden])");
      await page.waitForTimeout(500);
      await page.screenshot({ path: file("clone"), clip: { ...COLUMN, height: 700 } });
    },
  },
];
