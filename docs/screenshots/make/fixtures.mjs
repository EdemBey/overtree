// The home screen's other projects: fictional names, people and paths. Only the demo paper (the first
// one) has files behind it; the rest are records, which is all the list, the graph and the chips need.
import { ME, VIRTUAL } from "./backend.mjs";

export const GROUPS = ["Thesis", "Papers", "Grants", "Teaching"];
const H = 3600;
const D = 86400;
const sha = (n) => String(n).padStart(40, "a");
const news = (n, items) => items.map(([author, summary, ago], i) => ({ sha: sha(n * 10 + i), author, summary, time: 0, ago }));

/** `now` is in unix seconds. */
export function fakeProjects(now) {
  const mk = (slug, name, group, tags, authors, ago, newItems = [], url = "") => ({
    name,
    url: url || `https://git.overleaf.com/${Buffer.from(slug).toString("hex").slice(0, 24)}`,
    path: `${VIRTUAL}/${slug}`,
    tags,
    group,
    seen: sha(1),
    authors: [ME, ...authors],
    last: now - ago,
    tip: sha(2),
    news: newItems.map((n) => ({ ...n, time: now - n.ago })),
  });
  return [
    mk("Reviewer-response", "Reviewer response, IEEE TSP", "Papers", ["revision"], ["Priya Raman"], 6 * H, news(3, [["Priya Raman", "Answer reviewer 2, point 4", 7 * H], ["Priya Raman", "New Monte Carlo figure for R1.3", 9 * H], ["Priya Raman", "Shorten the cover letter", 20 * H]])),
    mk("ERC-grant", "ERC Starting Grant proposal", "Grants", ["deadline"], ["Jonas Weber", "Anneke de Vries"], 4 * H, news(4, [["Jonas Weber", "Work package 3: staffing table", 4 * H], ["Anneke de Vries", "Comments on the budget", 10 * H], ["Jonas Weber", "Ethics section", 26 * H], ["Jonas Weber", "Fix the Gantt chart", 30 * H]])),
    mk("Coprime-journal", "Coprime sampling: journal extension", "Papers", ["submitted"], ["Hana Sato", "Marcus Lindqvist"], 2 * D, news(2, [["Marcus Lindqvist", "Add the proof of Lemma 3", 2 * D]])),
    mk("PhD-thesis", "PhD thesis: array signal processing", "Thesis", ["draft"], ["Anneke de Vries", "Marcus Lindqvist"], 1 * D),
    mk("EUSIPCO-poster", "EUSIPCO 2026 poster", undefined, ["camera-ready"], ["Hana Sato", "Tomás Ibarra"], 6 * D),
    mk("Lecture-notes", "Lecture notes: Signals and Systems", "Teaching", ["teaching"], ["Lena Fischer"], 5 * D),
    mk("Defence-slides", "Thesis defence slides", "Thesis", ["slides"], ["Anneke de Vries"], 12 * D),
    mk("Exam-2026", "Exam 2026: Signals and Systems", "Teaching", ["teaching"], ["Lena Fischer"], 24 * D),
  ].map(({ ...p }) => {
    if (!p.group) delete p.group;
    return p;
  });
}

/** The demo paper's record; its authors and news come from its git history. */
export const paperRecord = (virtPath, seen) => ({
  name: "Adaptive beamforming for sparse arrays",
  url: "https://git.overleaf.com/6700a1f2c3d4e5f607182930",
  path: virtPath,
  tags: [],
  group: "Papers",
  seen,
  extraAuthors: [],
});

// ---- Settings: the agents on this computer, their plans, and what the assistant used ----
export const ACCOUNTS = [
  { name: "claude", path: "/opt/homebrew/bin/claude", signed_in: true, detail: "A subscription." },
  { name: "codex", path: "/opt/homebrew/bin/codex", signed_in: true, detail: "A subscription." },
  { name: "agy", path: null, signed_in: null, detail: "" },
  { name: "opencode", path: "/opt/homebrew/bin/opencode", signed_in: false, detail: "" },
];
export const LIMITS = (now) => [
  { name: "claude", note: "", windows: [{ label: "5 hours", percent: 34, resets: (now + 2 * H + 700) * 1000 }, { label: "Week", percent: 61, resets: (now + 3 * D) * 1000 }] },
  { name: "codex", note: "", windows: [{ label: "5 hours", percent: 8, resets: (now + 4 * H) * 1000 }, { label: "Week", percent: 22, resets: (now + 5 * D) * 1000 }] },
];
const day = (now, ago) => new Date((now - ago * D) * 1000).toLocaleDateString("sv");
/** Rows as the assistant books them (`book` in plugins/assistant/main.js). */
export const usage = (now) =>
  [
    [0, "Adaptive beamforming for sparse arrays", "claude", "claude-opus-5-5", "Build", 3, 41_000, 612_000, 9_400, 0.83],
    [0, "Adaptive beamforming for sparse arrays", "claude", "claude-sonnet-5-5", "/check", 1, 22_000, 148_000, 3_100, 0.16],
    [2, "ERC Starting Grant proposal", "claude", "claude-opus-5-5", "/review", 2, 96_000, 540_000, 12_800, 1.12],
    [4, "PhD thesis: array signal processing", "codex", "default", "Build", 6, 210_000, 890_000, 21_500, null],
    [9, "Reviewer response, IEEE TSP", "claude", "claude-sonnet-5-5", "/rebuttal", 2, 74_000, 322_000, 11_900, 0.47],
    [16, "PhD thesis: array signal processing", "claude", "claude-sonnet-5-5", "/polish", 9, 120_000, 1_460_000, 31_000, 1.18],
  ].map(([ago, project, agent, model, task, runs, fresh, cached, out, usd]) => ({ day: day(now, ago), project, agent, model, task, runs, in: fresh, cached, out, usd }));

// ---- project notes ----
export const notes = (now) => `# Project notes

## Goals
- Submit to IEEE Transactions on Signal Processing by 30 April | ${day(now, 20)}
- The one result to remember: under 2 dB lost without any calibration signal | ${day(now, 20)}

## State now
- The run time, 3.1 ms per block, was measured on Priya's laptop with 16 elements | ${day(now, 6)}
- "Offset" is always a position error in wavelengths; "mismatch" is for the steering vector only | ${day(now, 14)}
- Table 1 comes from data/sinr-vs-offset.csv, the row at 5% | ${day(now, 3)}

## To do
- [ ] Rerun Table 1 at 5 dB SNR and offsets up to 0.1 wavelengths (Priya) | ${day(now, 3)}
- [ ] Say in the abstract how fast it is | ${day(now, 2)}
- [ ] Section 4: one sentence on correlated drift, no more | ${day(now, 2)}
- [x] Cite Vorobyov in the introduction | ${day(now, 9)}
- [x] Redraw Figure 1 with the offset bound | ${day(now, 12)}

## Decisions
- Keep the cone relaxation, not the exact vertex design | why: exact needs 2^N constraints and gains under 0.3 dB | ${day(now, 12)}
- Three baselines are enough | why: the reviewers of the conference version asked for no more | ${day(now, 8)}

## Dropped - do not do
- Learning the offsets with a network | why: needs a calibration signal, which is what we avoid | ${day(now, 15)}

## Outdated - not true any more
- The deadline is 15 March | now: 30 April, the special issue moved | ${day(now, 5)}
`;

// ---- Zotero: a collection already linked, and what the rest of the library has ----
const source = (key, cite, title, authors, date) => ({ id: `users/1/items/${key}`, cite, title, authors, date, doi: "", url: "", abstract: "", pdf: null, hash: "" });
export const SOURCES = {
  from: "users/1/collections/SPARSE01/items",
  name: "My library / Sparse arrays",
  bib: "refs.bib",
  sources: [
    source("A1", "pal2010nested", "Nested Arrays: A Novel Approach to Array Processing with Enhanced Degrees of Freedom", ["Piya Pal", "P. P. Vaidyanathan"], "2010"),
    source("A2", "vaidyanathan2011sparse", "Sparse Sensing With Co-Prime Samplers and Arrays", ["P. P. Vaidyanathan", "Piya Pal"], "2011"),
    source("A3", "friedlander1991eigenstructure", "Eigenstructure Methods for Direction Finding with Sensor Gain and Phase Uncertainties", ["Benjamin Friedlander", "Anthony J. Weiss"], "1991"),
    source("A4", "vorobyov2003robust", "Robust Adaptive Beamforming Using Worst-Case Performance Optimization", ["Sergiy A. Vorobyov", "Alex B. Gershman", "Zhi-Quan Luo"], "2003"),
  ],
};
/** Zotero's answer: only the search in the whole library is asked in the pictures. */
export const library = (path) =>
  path.endsWith("/items/top")
    ? [
        ["B1", "Robust Adaptive Beamforming", "Jian", "Li", "2005"],
        ["B2", "Robust Capon Beamforming", "Petre", "Stoica", "2003"],
      ].map(([key, title, firstName, lastName, date]) => ({ key, version: 1, bibtex: "", data: { itemType: "journalArticle", title, date, creators: [{ creatorType: "author", firstName, lastName }], collections: [] } }))
    : [];

// ---- what the agent says and does in the pictures of the AI assistant: made up, like the paper ----
const said = (...content) => ({ type: "assistant", message: { content } });
const text = (t) => said({ type: "text", text: t });
const use = (name, input) => said({ type: "tool_use", name, input });
const begin = { type: "system", subtype: "init", session_id: "demo" };
const end = { type: "result", is_error: false, modelUsage: {} };
/** It brings the abstract in line with the results, and shortens a paragraph. */
export const EDITS = async ({ say, edit, wait }) => {
  await say(begin);
  await say(said({ type: "thinking", thinking: "Table 1: the proposed design loses 1.2 to 1.9 dB. The abstract says two. The run time is in Section 3.3 only." }));
  for (const f of ["sections/results.tex", "main.tex", "sections/intro.tex"]) await say(use("Read", { file_path: f }));
  await edit("main.tex", (t) => t.replace("In simulation the method stays within two decibels of a perfectly calibrated array.", "In simulation the method loses at most 1.9\\,dB against a perfectly calibrated array of up to 24 elements, and one block of 16 elements takes 3.1\\,ms on a laptop."));
  await say(use("Edit", { file_path: "main.tex" }));
  await edit("sections/intro.tex", (t) =>
    t
      .replace("In practice positions are never exact. Arrays mounted on a vehicle flex, towed arrays sway, and low-cost deployments are placed by hand.", "In practice positions are never exact: arrays on a vehicle flex, towed arrays sway, and low-cost ones are placed by hand.")
      .replace("it needs the source, the time and an array that stays put afterwards", "it needs the source and an array that stays put afterwards")
      .replace("tolerate errors in the steering vector, which is not the same thing as errors in the positions.", "tolerate errors in the steering vector, not in the positions."),
  );
  await say(use("Edit", { file_path: "sections/intro.tex" }));
  await edit(".overtree/backlog.md", (t) => t.replace("- [ ] Say in the abstract", "- [x] Say in the abstract"));
  await wait(300);
  await say(
    text(`Both are done.

- **Abstract** (main.tex:19): it now gives the 1.9 dB of Table 1 instead of "within two decibels", and the run time.
- **Introduction** (sections/intro.tex:5): the second paragraph is ten words shorter. All citations are kept.

The 3.1 ms was measured on Priya's laptop, say the project notes. I did not check it, and sections/results.tex:30 does not name the machine: a reviewer may ask.`),
  );
  await say(end);
};
/** Plan: it changes nothing, and says what it would do. */
export const PLAN = async ({ say, wait }) => {
  await say(begin);
  for (const f of ["sections/results.tex", "data/sinr-vs-offset.csv"]) await say(use("Read", { file_path: f }));
  await wait(200);
  await say(
    text(`The table shows one offset. The file has ten, so a plot says more:

1. **Add a figure** after Table 1 in sections/results.tex:26, drawn from \`data/sinr-vs-offset.csv\` with \`\\plot\`, one line for each method.
2. **Keep Table 1**, but only the rows for 8 and 24 elements: the 16 are in the plot.
3. **Add one sentence** below it: at an offset of 5% of a wavelength, Capon has lost 9.4 dB and the proposed design 1.5.

| Offset | Capon | Proposed |
|---|---|---|
| 5% | −9.4 dB | −1.5 dB |
| 10% | −14.8 dB | −2.3 dB |

Before I start: is the page limit 13 pages? The figure takes a third of a page.`),
  );
  await say(end);
};
