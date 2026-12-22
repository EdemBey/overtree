// The authors-and-projects graph on the home screen.
import cytoscape from "cytoscape";
import type { Project } from "./types";
import { $, dark, oops } from "./util";
import { fold, refresh, setFilter, tagFilter } from "./home";
import { openProject } from "./editor";

let graph: cytoscape.Core | null = null;
/**
 * Who wrote what with whom. Projects (squares) and their co-authors (circles) are both nodes, so a
 * person shared by several projects pulls them together, and a frequent co-author costs one node
 * rather than a line between every pair of their projects. Whoever is in more projects than anyone
 * else is taken as the user: being everywhere says nothing, so they are left out, and so are the
 * projects that then have nobody to be linked by.
 */
// where the user left the graph: node positions and the view, kept across changes and restarts
type GraphPlace = { pos: Record<string, cytoscape.Position>; zoom?: number; pan?: cytoscape.Position };
function loadPlace(): GraphPlace {
  try {
    return JSON.parse(localStorage.getItem("graph-place") ?? "null") ?? { pos: {} };
  } catch {
    return { pos: {} };
  }
}
function savePlace(cy: cytoscape.Core) {
  const pos: Record<string, cytoscape.Position> = {};
  cy.nodes().forEach((n) => void (pos[n.id()] = { ...n.position() }));
  try {
    localStorage.setItem("graph-place", JSON.stringify({ pos: { ...loadPlace().pos, ...pos }, zoom: cy.zoom(), pan: cy.pan() }));
  } catch {
    // not remembered: the next change lays the graph out again
  }
}
$("greset").onclick = () => {
  try {
    localStorage.removeItem("graph-place");
  } catch {
    // nothing kept anyway
  }
  graph?.scratch("key", null); // force a fresh layout
  refresh().catch(oops);
};

export function drawGraph(projects: Project[], authors: Record<string, string[]>) {
  // one entry per person, by folded name: the spelling first seen, and the projects they are in
  const people = new Map<string, { name: string; in: Project[] }>();
  for (const p of projects)
    for (const a of authors[p.path] ?? []) {
      const who = people.get(fold(a)) ?? { name: a, in: [] };
      people.set(fold(a), who);
      if (!who.in.includes(p)) who.in.push(p);
    }
  // shortcut: "me" is a guess from the counts, and a tie leaves nobody out; match git's user.email
  // in `overview_of` instead if the guess ever picks a co-author
  const [top, next] = [...people.values()].sort((a, b) => b.in.length - a.in.length);
  const me = top && top.in.length > (next?.in.length ?? 0) ? top : null;

  const team = new Map<string, string[]>(); // project path → its co-authors
  const nodes: cytoscape.ElementDefinition[] = [];
  const edges: cytoscape.ElementDefinition[] = [];
  for (const [id, who] of people) {
    if (who === me) continue;
    const n = who.in.length;
    const hint = `${who.name} · ${n} project${n > 1 ? "s" : ""}: ${who.in.map((p) => p.name).join(" · ")}`;
    nodes.push({ classes: "person", data: { id: `@${id}`, label: who.name, n, hint } });
    for (const p of who.in) {
      edges.push({ data: { source: `@${id}`, target: p.path, n } });
      team.set(p.path, [...(team.get(p.path) ?? []), who.name]);
    }
  }
  for (const p of projects) {
    const names = team.get(p.path);
    const label = p.name.length > 44 ? `${p.name.slice(0, 42).trimEnd()}…` : p.name;
    if (names) nodes.push({ classes: "project", data: { id: p.path, label, n: names.length, hint: `${p.name} · ${names.join(", ")}` } });
  }
  const solo = projects.length - team.size;
  const out = [me && `you (${me.name})`, solo && `${solo} project${solo > 1 ? "s" : ""} with no co-authors`].filter(Boolean).join(" and ");
  const about = nodes.length
    ? `Squares are projects, circles are their co-authors: a shared person pulls projects together. ${out && `Left out: ${out}. `}Click a project to open it, a person to filter the list.`
    : "Nothing to link yet: none of your projects has a co-author.";

  /** Lights a node and what it is linked to, dims the rest and says who or what it is. */
  const light = (n: cytoscape.CollectionReturnValue) => {
    graph!.elements().removeClass("dim lit on");
    $("ghint").textContent = n.empty() ? about : n.data("hint");
    if (n.empty()) return;
    const near = n.closedNeighborhood();
    const lit = n.hasClass("project") ? near.closedNeighborhood() : near; // a project also lights the projects its people lead to
    graph!.elements().not(lit).addClass("dim");
    lit.addClass("lit");
    n.addClass("on");
  };
  // at rest, the person the list is filtered by stays lit
  const rest = () => light(graph!.getElementById(`@${fold(tagFilter ?? "")}`));

  // the same people and projects in the same theme: keep the picture (and its zoom) the user is looking at
  const key = JSON.stringify([nodes, edges, about, dark.matches]);
  if (graph?.scratch("key") !== key) {
    // the graph is a canvas, so it gets the current theme's colours from the CSS tokens
    const css = getComputedStyle(document.documentElement);
    const token = (name: string) => css.getPropertyValue(name).trim();
    graph?.destroy();
    // nodes the user has already seen keep their places; only a first draw (or Reset) lays it all out
    const place = loadPlace();
    const kept = nodes.filter((n) => place.pos[n.data.id!]);
    const fresh = kept.length === 0;
    const cy = (graph = cytoscape({
      container: $("graph"),
      // an unseen hub, tied to every project by a weak spring, stands where the user would be: unrelated
      // groups gather round it as one picture instead of being stacked in rows
      elements: [...nodes, ...edges, { data: { id: "hub" } }, ...[...team.keys()].map((target) => ({ data: { source: "hub", target } }))],
      // cose pulls an edge shorter the shorter it already is, so the repulsion has to win at every length
      // below the ideal one, or linked nodes end up on top of each other: √(2·repulsion·elasticity) ≥ ideal²/4.
      // It grows with a node's links, which keeps apart the people who share many projects.
      layout: fresh
        ? { name: "cose", animate: false, fit: false, randomize: true, idealEdgeLength: 50, edgeElasticity: (e) => (e.data("n") ? 100 : 1500), nodeRepulsion: (n) => 4000 * (n.data("n") ?? 0) ** 1.5 }
        : { name: "preset", fit: false, // the typings say an id, cytoscape passes the node (layout/preset.mjs)
            positions: ((n: cytoscape.NodeSingular) => place.pos[n.id()] ?? { x: 0, y: 0 }) as unknown as cytoscape.NodePositionFunction },
      minZoom: 0.3,
      maxZoom: 1, // a few projects keep their natural size instead of being blown up to fill the box
      style: [
        { selector: "node", style: { label: "data(label)", "font-family": token("--font"), "font-size": 12, color: token("--fg"), "text-valign": "bottom", "text-margin-y": 4, "text-wrap": "wrap", "text-max-width": "130px", "text-outline-color": token("--surface"), "text-outline-width": 2 } },
        { selector: ".project", style: { shape: "round-rectangle", width: 16, height: 16, "background-color": token("--accent"), "z-index": 1 } },
        // the more projects a person is in, the bigger their dot and their name
        { selector: ".person", style: { width: "mapData(n, 1, 8, 9, 26)", height: "mapData(n, 1, 8, 9, 26)", "background-color": token("--muted"), color: token("--muted"), "font-size": "mapData(n, 1, 8, 11, 20)" } },
        { selector: ".person[n > 1]", style: { "background-color": token("--fg"), color: token("--fg"), "font-weight": 600, "z-index": (n: cytoscape.NodeSingular) => n.data("n") } },
        { selector: "edge", style: { width: "mapData(n, 1, 8, 1, 3)", "line-color": token("--muted"), "line-opacity": 0.45 } },
        { selector: ".up", style: { "text-valign": "top", "text-margin-y": -4 } },
        { selector: ".crowded", style: { "text-opacity": 0 } },
        { selector: ".lit", style: { "text-opacity": 1 } },
        { selector: ".dim", style: { opacity: 0.12 } },
        { selector: "edge.lit", style: { "line-color": token("--accent-fg"), "line-opacity": 0.9 } },
        { selector: ".on", style: { "underlay-color": token("--accent-fg"), "underlay-opacity": 0.3, "underlay-padding": 5, "underlay-shape": "ellipse", "z-index": 999 } },
      ],
    }));
    cy.scratch("key", key);
    cy.getElementById("hub").remove();
    if (fresh) {
      // labels are wide and flat, and so is the box: a tall layout is laid on its side, then pressed down to the box's shape
      const bb = cy.elements().boundingBox();
      const tall = bb.h > bb.w;
      const k = Math.max(0.65, Math.min(1, ((tall ? bb.h / bb.w : bb.w / bb.h) * cy.height()) / cy.width() || 1));
      cy.nodes().positions((n) => {
        const { x, y } = n.position();
        return tall ? { x: y, y: x * k } : { x, y: y * k };
      });
    } else {
      // a new node goes next to the nodes it links to (a little off, so it doesn't sit on them),
      // a node with no placed neighbour to the right of everything; even if it lands badly
      const old = cy.nodes().filter((n) => !!place.pos[n.id()]);
      const right = old.boundingBox().x2 + 60;
      let free = 0;
      cy.nodes()
        .filter((n) => !place.pos[n.id()])
        .forEach((n, i) => {
          const near = n.neighborhood("node").filter((m) => !!place.pos[m.id()]);
          if (near.empty()) return void n.position({ x: right, y: old.boundingBox().y1 + 40 * free++ });
          const c = (near.toArray() as cytoscape.NodeSingular[]).reduce((s, m) => ({ x: s.x + m.position("x") / near.length, y: s.y + m.position("y") / near.length }), { x: 0, y: 0 });
          const a = (i * 2.4) % (2 * Math.PI); // spread several newcomers round the same spot
          n.position({ x: c.x + 45 * Math.cos(a), y: c.y + 45 * Math.sin(a) });
        });
    }
    // a label must not cover a node, or the label of a node that matters more (a higher z-index): it goes over
    // its node if there is no room under it, and failing that stays hidden until the node is lit. Only the
    // name of somebody who joins projects may lie on a project, or the busiest people would have no name.
    const labels: cytoscape.BoundingBox12[] = [];
    for (const n of cy.nodes().toArray().sort((a, b) => b.numericStyle("z-index") - a.numericStyle("z-index"))) {
      const taken = [...cy.nodes(n.is(".person[n > 1]") ? ".person" : "node").map((o) => o.boundingBox({ includeLabels: false })), ...labels];
      const label = () => n.boundingBox({ includeNodes: false, includeOverlays: false, includeUnderlays: false });
      // 5px of overlap is halo and line spacing, not ink
      const free = (l = label()) => !taken.some((o) => l.x1 + 5 < o.x2 && o.x1 + 5 < l.x2 && l.y1 + 5 < o.y2 && o.y1 + 5 < l.y2);
      if (!free()) n.addClass("up");
      if (free()) labels.push(label());
      else n.removeClass("up").addClass("crowded");
    }
    if (!fresh && place.zoom && place.pan) cy.viewport({ zoom: place.zoom, pan: place.pan });
    else cy.fit(undefined, 30);
    savePlace(cy);
    // remember what the user arranges: a dragged node, a zoom or a pan
    let saving = 0;
    const later = () => (clearTimeout(saving), (saving = window.setTimeout(() => savePlace(cy), 300)));
    cy.on("dragfree", "node", later);
    cy.on("viewport", later);
    cy.on("mouseover", "node", (e) => light(e.target));
    cy.on("mouseout", rest);
    cy.on("tap", "node", (e) => {
      const p = (cy.scratch("projects") as Project[]).find((x) => x.path === e.target.id());
      const name: string = e.target.data("label");
      if (p) {
        rest(); // the pointer is gone by the time the user comes back
        openProject(p).catch(oops);
      } else setFilter(tagFilter !== null && fold(tagFilter) === fold(name) ? null : name); // like the person's chip in the list
    });
  }
  graph!.scratch("projects", projects);
  rest();
}

$("graph").addEventListener("wheel", (e) => e.ctrlKey || e.stopImmediatePropagation(), true);
$("graphbtn").onclick = () => {
  $("graph").hidden = !$("graph").hidden;
  $("graphbtn").setAttribute("aria-pressed", String(!$("graph").hidden));
  $("greset").hidden = $("graph").hidden;
  if ($("graph").hidden) {
    graph?.destroy();
    graph = null;
  } else refresh().catch(oops);
};

