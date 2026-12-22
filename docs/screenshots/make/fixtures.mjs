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
