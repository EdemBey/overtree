// A conflict block in the editor: buttons above it, its marks said in words, the words that differ lit.
// The text stays what git wrote (the user can still edit it); only its look and the three buttons are added.
import { Decoration, type DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { type EditorState, type Range, StateField, type Text } from "@codemirror/state";
import { differing, findConflicts, replacement, type Conflict, type How } from "./conflicts";

const MINE = "Yours";
const THEIRS = "Overleaf / co-authors"; // what a sync merges in: the server's side

const text = (tag: string, cls: string, s: string, title?: string) => Object.assign(document.createElement(tag), { className: cls, textContent: s, title: title ?? "" });

/** The row of buttons above a block. */
class Bar extends WidgetType {
  constructor(readonly c: Conflict, readonly n: number) {
    super();
  }
  eq(o: Bar) {
    return o.c.from === this.c.from && o.c.to === this.c.to && o.c.mine.text === this.c.mine.text && o.c.theirs.text === this.c.theirs.text && o.n === this.n;
  }
  toDOM(view: EditorView) {
    const bar = text("div", "cm-cf-bar", "");
    bar.append(text("span", "cm-cf-title", "Conflict: both of you changed this"));
    for (const [how, label, hint] of [
      ["mine", "Keep mine", `Keep only the ${MINE} version`],
      ["theirs", "Keep theirs", `Keep only the ${THEIRS} version`],
      ["both", "Keep both", `Keep both versions, ${MINE} first, one under the other`],
    ] as [How, string, string][]) {
      const b = Object.assign(text("button", "cm-cf-btn", label, hint), { type: "button" });
      b.onmousedown = (e) => e.preventDefault(); // the editor keeps its cursor
      b.onclick = () => {
        // the block as it is now: the text may have been edited since this bar was drawn
        const now = findConflicts(view.state.doc.toString()).find((x) => x.from === this.c.from);
        if (now && !view.state.readOnly) view.dispatch({ changes: replacement(now, how), userEvent: "input" }); // a sync merging holds the editor
      };
      bar.append(b);
    }
    return bar;
  }
  ignoreEvent() {
    return false; // the buttons get their clicks
  }
}

/** A mark line, said in words; the real line stays in the text underneath. */
class Label extends WidgetType {
  constructor(readonly s: string, readonly raw: string) {
    super();
  }
  eq(o: Label) {
    return o.s === this.s && o.raw === this.raw;
  }
  toDOM() {
    return text("span", "cm-cf-label", this.s, this.raw);
  }
}

function decorate(blocks: Conflict[], doc: Text) {
  const ranges: Range<Decoration>[] = [];
  blocks.forEach((b, n) => {
    ranges.push(Decoration.widget({ widget: new Bar(b, n), block: true, side: -1 }).range(b.from));
    for (const m of b.marks) {
      const label = { start: MINE, sep: THEIRS, base: "Before either of you", end: "End of the conflict" }[m.kind];
      ranges.push(Decoration.line({ class: `cm-cf-line cm-cf-${m.kind}` }).range(m.from));
      ranges.push(Decoration.replace({ widget: new Label(label, doc.sliceString(m.from, m.to)) }).range(m.from, m.to));
    }
    const lit = differing(b);
    for (const [side, cls, words] of [[b.mine, "cm-cf-mine", lit.mine], [b.theirs, "cm-cf-theirs", lit.theirs]] as const) {
      if (side.to > side.from)
        for (let l = doc.lineAt(side.from); ; l = doc.line(l.number + 1)) {
          ranges.push(Decoration.line({ class: `cm-cf-line ${cls}` }).range(l.from));
          if (l.to >= side.to) break;
        }
      for (const [from, to] of words) ranges.push(Decoration.mark({ class: "cm-cf-diff" }).range(from, to));
    }
  });
  return Decoration.set(ranges, true);
}

const build = (doc: Text) => {
  const blocks = findConflicts(doc.toString());
  return { n: blocks.length, set: decorate(blocks, doc) as DecorationSet };
};

/** Draws every conflict block of the file; its value counts them. */
export const conflictField = StateField.define<{ n: number; set: DecorationSet }>({
  create: (s) => build(s.doc),
  update: (v, tr) => (tr.docChanged ? build(tr.state.doc) : v),
  provide: (f) => EditorView.decorations.from(f, (v) => v.set),
});

/** How many conflict blocks the file in `state` still holds. */
export const conflictCount = (state: EditorState) => state.field(conflictField).n;
