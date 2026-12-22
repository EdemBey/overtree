import { test } from "node:test";
import assert from "node:assert/strict";
import { parseCollapsed, sections } from "./groups.ts";

const p = (n: string, group?: string) => ({ n, group });
const names = (s: { name: string | null; items: { n: string }[] }[]) => s.map((x) => [x.name, x.items.map((i) => i.n)]);

test("no groups: one unlabelled section, order kept", () => assert.deepEqual(names(sections([p("b"), p("a")], [], false)), [[null, ["b", "a"]]]));
test("sections follow the groups' order, ungrouped last, order inside kept", () =>
  assert.deepEqual(names(sections([p("1", "B"), p("2"), p("3", "A"), p("4", "B")], ["A", "B"], false)), [["A", ["3"]], ["B", ["1", "4"]], [null, ["2"]]]));
test("an unknown group is ungrouped", () => assert.deepEqual(names(sections([p("1", "Gone")], ["A"], false)), [["A", []], [null, ["1"]]]));
test("empty groups stay without a filter", () => assert.deepEqual(names(sections([], ["A"], false)), [["A", []], [null, []]]));
test("filtering hides empty sections", () => assert.deepEqual(names(sections([p("1", "B")], ["A", "B"], true)), [["B", ["1"]]]));
test("filtering with no groups still gives the one section", () => assert.deepEqual(names(sections([], [], true)), [[null, []]]));
test("collapsed: reads an array of strings, ignores the rest", () => {
  assert.deepEqual([...parseCollapsed('["A","",3]')], ["A", ""]);
  assert.equal(parseCollapsed("nonsense").size, 0);
  assert.equal(parseCollapsed(null).size, 0);
  assert.equal(parseCollapsed('{"a":1}').size, 0);
});
