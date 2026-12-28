import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addItem,
  diff,
  dropItem,
  editItem,
  emptyDoc,
  items,
  moveItem,
  outdateItem,
  parse,
  print,
  removeItem,
  SECTIONS,
  templateText,
  toggleDone,
  type Doc,
} from "./backlogDoc.ts";

const wellFormed = () => print(emptyDoc());
const add = (doc: Doc, key: Parameters<typeof addItem>[1], text: string, date?: string) => addItem(doc, key, text, date ? { date } : {});

test("the empty backlog has every section in order, the rules comment, and round-trips", () => {
  const text = wellFormed();
  assert.equal(text, templateText());
  for (const s of SECTIONS) assert.ok(text.includes(`## ${s.title}\n`), s.title);
  assert.ok(text.startsWith("# Project notes\n"));
  assert.ok(text.includes("<!-- Read this before the project."));
  assert.ok(text.includes("Never do what stands in \"Dropped - do not do\""));
  assert.equal(print(parse(text)), text);
  const crlf = text.replace(/\n/g, "\r\n");
  assert.equal(print(parse(crlf)), crlf);
  assert.equal(print(parse("")), "");
});

test("round trip keeps unknown headings, stray lines and text under a heading", () => {
  const text = [
    "# Backlog",
    "",
    "<!-- rules -->",
    "",
    "Stray note before any section.",
    "",
    "## Goals",
    "- Finish the draft",
    "Some prose under Goals.",
    "",
    "## Notes",
    "- not a backlog item",
    "raw text in Notes",
    "",
    "## State now",
    "- 12 runs so far",
    "## To do",
    "- [ ] write intro",
    "## Decisions",
    "- use the plain array",
    "## Dropped - do not do",
    "- whole-array model",
    "## Outdated - not true any more",
    "- sample rate 1 kHz",
    "",
  ].join("\n");
  const doc = parse(text);
  assert.equal(print(doc), text);
  const notes = doc.sections.find((s) => s.heading === "## Notes")!;
  assert.equal(notes.key, null);
  assert.equal(notes.blocks.length, 3);
  assert.equal(print(parse(print(doc))), text);
});

test("items, tails, dates and checkboxes parse and print in the fixed order", () => {
  let doc = emptyDoc();
  doc = addItem(doc, "dropped", "Try the optimum solver", { why: "too slow on 10k points", date: "2026-12-27" });
  doc = addItem(doc, "outdated", "Sample rate 1 kHz", { now: "2 kHz after the new ADC", date: "2026-12-26" });
  doc = addItem(doc, "todo", "Write the intro", { done: true, date: "2026-12-25" });
  doc = addItem(doc, "goals", "Weird | text with | bars");
  const text = print(doc);
  const again = parse(text);
  assert.deepEqual(
    items(again, "dropped").map(({ text, why, now, date }) => ({ text, why, now, date })),
    [{ text: "Try the optimum solver", why: "too slow on 10k points", now: undefined, date: "2026-12-27" }],
  );
  assert.equal(items(again, "outdated")[0].now, "2 kHz after the new ADC");
  assert.equal(items(again, "todo")[0].done, true);
  assert.ok(print(again).includes("- [x] Write the intro | 2026-12-25"));
  assert.equal(items(again, "goals")[0].text, "Weird | text with | bars");
  assert.equal(print(parse(print(again))), print(again));
});

test("operations add, edit, toggle, move, drop, outdate and remove", () => {
  let doc = add(emptyDoc(), "goals", "Goal one", "2026-12-27");
  doc = add(doc, "goals", "Goal two");
  doc = add(doc, "state", "Fact");
  doc = add(doc, "todo", "Task");
  doc = add(doc, "decisions", "Decision");
  assert.deepEqual(items(doc, "goals").map((i) => [i.text, i.date]), [["Goal one", "2026-12-27"], ["Goal two", undefined]]);
  assert.equal(items(doc, "todo")[0].done, false);

  const [g1, g2] = items(doc, "goals");
  doc = editItem(doc, g1.id, "Goal one, sharper");
  assert.equal(items(doc, "goals")[0].text, "Goal one, sharper");
  assert.equal(editItem(doc, g1.id, "  "), doc, "an empty edit changes nothing");

  const task = items(doc, "todo")[0];
  doc = toggleDone(doc, task.id);
  assert.equal(items(doc, "todo")[0].done, true);
  doc = toggleDone(doc, task.id);
  assert.equal(items(doc, "todo")[0].done, false);
  assert.equal(toggleDone(doc, g2.id), doc, "only To do items toggle");

  doc = moveItem(doc, g2.id, "todo");
  assert.deepEqual(items(doc, "goals").map((i) => i.text), ["Goal one, sharper"]);
  assert.deepEqual(items(doc, "todo").map((i) => [i.text, i.done]), [["Task", false], ["Goal two", false]]);

  doc = dropItem(doc, g1.id, "too vague", "2026-12-27");
  assert.deepEqual(items(doc, "goals"), []);
  assert.deepEqual(items(doc, "dropped").map((i) => [i.text, i.why, i.date]), [["Goal one, sharper", "too vague", "2026-12-27"]]);

  const fact = items(doc, "state")[0];
  doc = outdateItem(doc, fact.id, "Now it is different", "2026-12-27");
  assert.deepEqual(items(doc, "state"), []);
  assert.deepEqual(items(doc, "outdated").map((i) => [i.text, i.now, i.date]), [["Fact", "Now it is different", "2026-12-27"]]);

  const decision = items(doc, "decisions")[0];
  doc = removeItem(doc, decision.id);
  assert.deepEqual(items(doc, "decisions"), []);

  // moving an item out of Dropped clears its reason; out of Outdated clears its replacement
  const dropped = items(doc, "dropped")[0];
  doc = moveItem(doc, dropped.id, "goals");
  assert.deepEqual(items(doc, "goals").map((i) => ({ text: i.text, why: i.why })), [{ text: "Goal one, sharper", why: "too vague" }]); // the reason goes along

  const text = print(doc);
  assert.equal(print(parse(text)), text);
  const reparsed = parse(text);
  assert.equal(items(reparsed, "goals").length, 1);
  assert.equal(items(reparsed, "todo").length, 2);
  assert.equal(items(reparsed, "outdated").length, 1);
});

test("a broken or partial file never loses text, and edits keep it valid", () => {
  const broken = "# Backlog\r\n\r\n## Goals\r\n- good\r\n- \r\n### sub\r\nraw words\r\n## Notes\r\n- [ ] kept\r\n## To do\r\n- [x]\r\nodd line\r\n";
  const doc = parse(broken);
  const text = print(doc);
  assert.ok(text.includes("\r\n"));
  for (const line of ["- good", "- ", "### sub", "raw words", "- [ ] kept", "- [x]", "odd line", "## Notes"]) {
    assert.ok(text.split("\r\n").includes(line), `kept: ${line}`);
  }
  assert.ok(text.includes("## State now"));
  assert.ok(text.includes("## Dropped - do not do"));
  assert.deepEqual(items(doc, "goals").map((i) => i.text), ["good"]);
  assert.equal(items(doc, "todo").length, 0);
  // still idempotent once printed in canonical shape
  assert.equal(print(parse(text)), text);

  const partial = parse("## Goals\n- a\n");
  const withTodo = addItem(partial, "todo", "b");
  const printed = print(withTodo);
  assert.ok(printed.includes("## Goals\n- a\n"));
  assert.ok(printed.includes("## To do\n- [ ] b"));
  assert.ok(printed.includes("## Outdated - not true any more"));
  assert.equal(items(parse(printed), "todo")[0].text, "b");
});

test("diff reports added, changed, removed and moved items with old and new text", () => {
  let old = emptyDoc();
  old = add(old, "goals", "Goal A");
  old = add(old, "goals", "Goal B");
  old = add(old, "state", "Fact C");
  let next = old;
  next = editItem(next, items(next, "goals")[0].id, "Goal A2");
  next = moveItem(next, items(next, "goals")[1].id, "todo");
  next = removeItem(next, items(next, "state")[0].id);
  next = add(next, "decisions", "Use X");
  assert.deepEqual(diff(old, next), [
    { kind: "changed", section: "goals", text: "Goal A2", before: "Goal A" },
    { kind: "removed", section: "state", text: "Fact C" },
    { kind: "moved", section: "todo", from: "goals", text: "Goal B" },
    { kind: "added", section: "decisions", text: "Use X" },
  ]);
  // text form works too
  assert.deepEqual(diff(print(old), print(next)), diff(old, next));
});

test("diff sees drop and outdate as moves, a checkbox as a change, and nothing for unchanged", () => {
  let doc = add(emptyDoc(), "goals", "Try X", "2026-12-20");
  doc = add(doc, "todo", "Task");
  let next = dropItem(doc, items(doc, "goals")[0].id, "too slow", "2026-12-27");
  assert.deepEqual(diff(doc, next), [{ kind: "moved", section: "dropped", from: "goals", text: "Try X" }]);
  next = outdateItem(next, items(next, "todo")[0].id, "done already", "2026-12-27");
  assert.deepEqual(diff(doc, next), [
    { kind: "moved", section: "dropped", from: "goals", text: "Try X" },
    { kind: "moved", section: "outdated", from: "todo", text: "Task" },
  ]);
  const toggled = toggleDone(doc, items(doc, "todo")[0].id);
  const id = items(toggled, "todo")[0].id;
  assert.deepEqual(diff(doc, toggled), [{ kind: "changed", section: "todo", text: "Task", before: "Task", done: true }]);
  assert.deepEqual(diff(toggled, toggleDone(toggled, id)), [{ kind: "changed", section: "todo", text: "Task", before: "Task", done: false }]);
  assert.deepEqual(diff(doc, editItem(toggled, id, "Task 2")), [{ kind: "changed", section: "todo", text: "Task 2", before: "Task", done: true }]);
  assert.deepEqual(diff(doc, parse(print(doc))), []);
  assert.deepEqual(diff("", ""), []);
  assert.deepEqual(diff("", print(add(emptyDoc(), "goals", "First"))), [{ kind: "added", section: "goals", text: "First" }]);
});

test("diff pairs two items as an edit only when their words overlap", () => {
  let doc = add(emptyDoc(), "todo", "Fix table 2");
  doc = toggleDone(doc, items(doc, "todo")[0].id);
  let next = removeItem(doc, items(doc, "todo")[0].id);
  next = add(next, "todo", "Write the abstract");
  assert.deepEqual(diff(doc, next), [
    { kind: "added", section: "todo", text: "Write the abstract" },
    { kind: "removed", section: "todo", text: "Fix table 2" },
  ]);
  // a rewording keeps its pairing, the best match and not the first; also in Russian
  const a = add(add(emptyDoc(), "todo", "Fix table 2 in the paper"), "todo", "Исправить таблицу два");
  const b = add(add(emptyDoc(), "todo", "Исправить таблицу три"), "todo", "Fix table 3 in the paper");
  assert.deepEqual(diff(a, b), [
    { kind: "changed", section: "todo", text: "Исправить таблицу три", before: "Исправить таблицу два" },
    { kind: "changed", section: "todo", text: "Fix table 3 in the paper", before: "Fix table 2 in the paper" },
  ]);
});
