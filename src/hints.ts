// Shows what docs.ts knows: beside the completion list, under the pointer, and over a command while its arguments are typed.
import { completionStatus } from "@codemirror/autocomplete";
import { type EditorState, StateEffect, StateField } from "@codemirror/state";
import { EditorView, hoverTooltip, showTooltip, type Tooltip } from "@codemirror/view";
import { commandDoc, type Doc, helpAt, insideOf, optionDoc } from "./docs";
import { dataPlace } from "./latex";
import { el } from "./util";

/** What the project defines itself, by name: the line that does. It goes before what LaTeX has under that name. */
let own = new Map<string, string>();
export const setOwn = (v: typeof own) => (own = v);

const ownLine = (command: string) => own.get(command) ?? own.get(command.replace(/\*$/, "")); // the star may be a sign after it
const docOf = (command: string): Doc | undefined => {
  const line = ownLine(command);
  return line ? { sig: line, text: "Defined in this project." } : commandDoc(command);
};

/** `active`: the part of the first line that is being written; `option`: the option of it. */
function draw(doc: Doc, active?: [number, number], option?: Doc) {
  const box = el("div", "doc");
  const sig = el("code", "sig");
  if (active) sig.append(doc.sig.slice(0, active[0]), el("b", "", doc.sig.slice(...active)), doc.sig.slice(active[1]));
  else sig.textContent = doc.sig;
  box.append(sig);
  const say = ({ text, example }: Doc) => {
    box.append(el("p", "", text));
    if (example) box.append(el("code", "example", example));
  };
  if (option) box.append(el("code", "sig", option.sig));
  say(option ?? doc);
  if (doc.pkg && !option) box.append(el("p", "needs", `Needs \\usepackage{${doc.pkg}}${doc.pkg === "overtree-data" ? ", which OverTree adds by itself" : ""}`));
  return box;
}

/** For a completion's `info`. */
export const infoOf = (doc: Doc | undefined) => (doc ? () => draw(doc) : undefined);
export const commandInfo = (command: string) => infoOf(docOf(command));

const hover = (ready: () => Promise<unknown>) => hoverTooltip(async (view, pos, side) => {
  await ready();
  if (pos > view.state.doc.length) return null; // another file was opened meanwhile
  const line = view.state.doc.lineAt(pos);
  const at = pos - line.from;
  const under = (from: number, to: number) => (from < at || (from === at && side >= 0)) && (at < to || (at === to && side <= 0));
  const tip = (from: number, to: number, doc: Doc | undefined): Tooltip | null => (doc ? { pos: line.from + from, end: line.from + to, above: true, create: () => ({ dom: draw(doc) }) } : null);
  for (const m of line.text.matchAll(/\\(?:begin\s*\{[a-zA-Z]+\*?\}|[a-zA-Z]+\*?|.)/g))
    if (under(m.index, m.index + m[0].length)) return tip(m.index, m.index + m[0].length, docOf(m[0].replace(/\s/g, "")));
  // the name of an option of \plot[…]
  for (const m of line.text.matchAll(/[a-z]+/g)) {
    const end = m.index + m[0].length;
    if (!under(m.index, end)) continue;
    const to = line.from + end;
    const d = dataPlace(view.state.sliceDoc(Math.max(0, to - 1000), to), "");
    return d?.at === "option" && d.typed === m[0] && !ownLine(`\\${d.command}`) ? tip(m.index, end, optionDoc(m[0])) : null;
  }
  return null;
});

type Hint = { from: number; key: string; tip: Tooltip | null }; // no tip: the reader closed it
const close = StateEffect.define<null>();

function hintAt(state: EditorState, was: Hint | null, typed: boolean): Hint | null {
  const pos = state.selection.main.head;
  const start = Math.max(0, pos - 1000);
  const before = state.sliceDoc(start, pos);
  if (was && !was.tip && insideOf(before, was.from - start)) return was;
  const h = helpAt(before, state.sliceDoc(pos, state.doc.lineAt(pos).to));
  if (!h || ownLine(h.command)) return null;
  const from = pos - h.back;
  if (!typed && was?.from !== from) return null;
  const key = `${h.command} ${h.active} ${h.option?.sig}`;
  if (was && was.tip && was.from === from && was.key === key) return was;
  return { from, key, tip: { pos: from, above: true, create: () => ({ dom: draw(h.doc, h.active, h.option) }) } };
}

/** It opens as one types in an argument, not as one clicks there: under the pointer the same is to be had. */
const hint = StateField.define<Hint | null>({
  create: () => null,
  update(was, tr) {
    if (tr.effects.some((e) => e.is(close))) return was && { ...was, tip: null };
    if (was && tr.docChanged) {
      const from = tr.changes.mapPos(was.from, 1);
      if (from !== was.from) was = { ...was, from, tip: was.tip && { ...was.tip, pos: from } };
    }
    const typed = tr.docChanged && tr.isUserEvent("input") && !tr.isUserEvent("input.type.compose"); // Vim names its edits so
    return typed || (was && (tr.docChanged || tr.selection)) ? hintAt(tr.state, was, typed) : was;
  },
  provide: (f) => showTooltip.from(f, (h) => h?.tip ?? null),
});

/** `ready` has read what the project defines. */
export const hints = (ready: () => Promise<unknown>) => [
  hover(ready),
  hint,
  // the first Escape closes the completion list, the next one this; Vim gets both
  EditorView.domEventObservers({
    keydown: (e, view) => {
      if (e.key === "Escape" && !completionStatus(view.state) && view.state.field(hint)?.tip) view.dispatch({ effects: close.of(null) });
    },
  }),
];
