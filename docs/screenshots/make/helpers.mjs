// Small things the scenarios share: finding text on the page and driving the pointer over it.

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
export async function openFile(page, rel) {
  const btn = page.locator(`#tree [data-file="${rel}"]`);
  if (!(await btn.isVisible())) await page.locator("#tree").getByText(rel.split("/")[0], { exact: true }).click();
  await btn.click();
  await page.waitForFunction((n) => document.querySelector("#fname")?.textContent?.endsWith(n), rel.split("/").pop());
}
