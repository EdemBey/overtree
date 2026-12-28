// Small things the scenarios share: finding text on the page and driving the pointer over it.
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { notes } from "./fixtures.mjs";

/** The client rectangle of the first `phrase` inside `root`'s text (a DOM Range over its text nodes). */
export async function textBox(page, root, phrase, { nth = 0 } = {}) {
  return page.evaluate(
    ([root, phrase, nth]) => {
      let n = 0;
      for (const el of document.querySelectorAll(root)) {
        const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
        for (let t; (t = w.nextNode()); ) {
          const i = t.data.indexOf(phrase);
          if (i < 0 || n++ < nth) continue;
          const r = document.createRange();
          r.setStart(t, i);
          r.setEnd(t, i + phrase.length);
          const b = r.getClientRects()[0]; // a phrase that wraps has one rectangle per line: the first is where it starts
          return { x: b.x, y: b.y, w: b.width, h: b.height };
        }
      }
      return null;
    },
    [root, phrase, nth],
  );
}

/** Selects the text from `from` to the end of `to` in the PDF's text layers, as a drag over it would, and lets the page see the mouse go up. */
export async function selectInPdf(page, from, to = from) {
  const ok = await page.evaluate(
    ([from, to]) => {
      const nodes = [];
      for (const layer of document.querySelectorAll("#pdf .textLayer")) {
        const w = document.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
        for (let t; (t = w.nextNode()); ) nodes.push(t);
      }
      const a = nodes.find((t) => t.data.includes(from));
      const bi = nodes.indexOf(a);
      const b = nodes.slice(bi).find((t) => t.data.includes(to) && (t !== a || t.data.indexOf(to) >= t.data.indexOf(from)));
      if (!a || !b) return false;
      const sel = getSelection();
      sel.setBaseAndExtent(a, a.data.indexOf(from), b, b.data.indexOf(to, b === a ? a.data.indexOf(from) : 0) + to.length);
      document.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
      return true;
    },
    [from, to],
  );
  if (!ok) throw new Error(`no text "${from}" … "${to}" in the PDF`);
  await page.waitForTimeout(150);
}

/** Opens the demo paper from the home screen and waits for its PDF to be drawn. */
export async function openPaper(page, { file } = {}) {
  await page.locator(".project", { hasText: "Adaptive beamforming" }).locator(".name").click();
  await page.waitForSelector("#pdf .page canvas", { timeout: 120000 });
  if (file) await openFile(page, file);
  await page.waitForTimeout(500);
}

/** Clicks a file in the tree, opening its folder first. */
export async function clickFile(page, rel) {
  const btn = page.locator(`#tree [data-file="${rel}"]`);
  if (!(await btn.isVisible())) await page.locator("#tree").getByText(rel.split("/")[0], { exact: true }).click();
  await btn.click();
}

/** Opens a file in the editor. */
export async function openFile(page, rel) {
  await clickFile(page, rel);
  await page.waitForFunction((n) => document.querySelector("#fname")?.textContent?.endsWith(n), rel.split("/").pop());
}

/** Writes `name` in the paper's `.overtree` folder. */
export function writeOwn(be, name, text) {
  const f = join(be.real(be.paperPath), ".overtree", name);
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, text);
}

/** Scrolls the PDF until `phrase` stands a third from the top. */
export async function inPdf(page, phrase) {
  for (const sheet of await page.locator("#pdf .page").all()) {
    await sheet.scrollIntoViewIfNeeded();
    await page.waitForTimeout(500); // its text layer is drawn when it comes near
    if (await textBox(page, "#pdf .textLayer", phrase)) break;
  }
  const box = await textBox(page, "#pdf .textLayer", phrase);
  if (!box) throw new Error(`no "${phrase}" in the PDF`);
  await page.evaluate((y) => (document.querySelector("#pdf").scrollTop += y - innerHeight * 0.62), box.y);
}

/** Opens the assistant's pane, the file list folded to make room. `agent`: what it says and does when it is asked. */
export async function openAssistant({ page, be }, { agent, notes: seed }) {
  if (seed) writeOwn(be, "backlog.md", notes(Date.now() / 1000));
  be.agent = agent;
  await page.click('#pluginbtns [data-id="assistant"]');
  await page.click("#treepane .panehead button:last-child");
  const frame = page.frameLocator("#pluginframes iframe:not([hidden])");
  await frame.locator("#choice").waitFor();
  await page.waitForTimeout(500);
  const ask = async (text) => {
    await frame.locator("#msg").fill(text);
    await frame.locator("#send").click();
  };
  return { frame, ask };
}
