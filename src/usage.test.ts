import { test } from "node:test";
import assert from "node:assert/strict";
import { money, short, since, tally, until, type Row } from "./usage.ts";

test("adds up the days asked for, the dearest first; no price is not a price of nothing", () => {
  const row = (day: string, model: string, out: number, usd: number | null): Row => ({ day, project: "P", agent: "a", model, task: "Build", runs: 1, in: 10, cached: 5, out, usd });
  const rows = [row("2026-11-01", "old", 9, 9), row("2026-12-27", "free", 900, null), row("2026-12-28", "dear", 1, 2), row("2026-12-28", "free", 1, null)];
  const { all, by } = tally(rows, since(7, new Date(2026, 11, 28)), (r) => r.model);
  assert.deepEqual(all, { runs: 3, in: 30, cached: 15, out: 902, usd: 2 });
  assert.deepEqual(by.map(([k, u]) => [k, u.runs, u.usd]), [["dear", 1, 2], ["free", 2, null]]);
  assert.equal(since(1, new Date(2026, 0, 1, 23, 59)), "2026-01-01");
  assert.equal(since(7, new Date(2026, 0, 3)), "2025-12-28");
  assert.deepEqual([0, 999, 1500, 999_960, 1_234_567].map(short), ["0", "999", "1.5K", "1M", "1.2M"]);
  assert.deepEqual([null, 0.001, 1.234].map(money), ["—", "< $0.01", "$1.23"]);
  assert.deepEqual([60_000, 12_000_000, 190_800_000, 0, "0001-01-01T00:00:00Z", "no"].map((t) => until(t, 0)), ["1 min", "3 h 20 min", "2 d 5 h", "", "", ""]);
});
