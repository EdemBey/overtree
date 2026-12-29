import { test } from "node:test";
import assert from "node:assert/strict";
import { IDLE_MS, POLL_MS, autosaveDue, autoSyncDue, backoff, pausedReason, pollDue, type AutoState } from "./autosync.ts";

const base: AutoState = { on: true, now: 1_000_000, typedAt: 0, idle: IDLE_MS, unsynced: false, behind: 0, upstream: true, busy: false, merging: false, unreviewed: false, hidden: false, offline: false, prompt: false, failures: 0, retryAt: 0 };
const due = (o: Partial<AutoState>) => autoSyncDue({ ...base, ...o });

test("off by default state: never due", () => assert.equal(due({ on: false, unsynced: true, behind: 3 }), null));
test("idle: unsynced work after the pause", () => assert.equal(due({ unsynced: true }), "idle"));
test("idle: not while typing", () => assert.equal(due({ unsynced: true, typedAt: base.now - IDLE_MS + 1 }), null));
test("idle: right at the pause", () => assert.equal(due({ unsynced: true, typedAt: base.now - IDLE_MS }), "idle"));
test("behind: co-authors' commits, no edit of mine", () => assert.equal(due({ behind: 2 }), "behind"));
test("behind waits for the pause as well", () => assert.equal(due({ behind: 2, typedAt: base.now - 1000 }), null));
test("idle: the user's own time", () => assert.deepEqual([4, 6].map((min) => due({ unsynced: true, idle: 5 * 60_000, typedAt: base.now - min * 60_000 })), [null, "idle"]));
test("autosave: after the pause, once for what was typed, and not again after a failure", () => {
  const a = { on: true, now: 100_000, typedAt: 60_000, savedAt: 0, failedAt: 0, idle: 30_000, busy: false };
  assert.ok(autosaveDue(a));
  for (const o of [{ on: false }, { busy: true }, { typedAt: 80_000 }, { savedAt: 60_000 }, { failedAt: 60_000 }, { typedAt: 0 }]) assert.ok(!autosaveDue({ ...a, ...o }), JSON.stringify(o));
});
test("nothing to do", () => assert.equal(due({}), null));
test("never while syncing or building", () => assert.equal(due({ unsynced: true, busy: true }), null));
test("never while hidden", () => assert.equal(due({ unsynced: true, hidden: true }), null));
test("never with the token or message prompt open", () => assert.equal(due({ unsynced: true, prompt: true }), null));
test("never in a merge with marks", () => assert.equal(due({ unsynced: true, merging: true }), null));
test("an agent's edits wait for the user's own Sync", () => {
  assert.equal(due({ unsynced: true, behind: 1, unreviewed: true }), null);
  assert.match(pausedReason({ ...base, unreviewed: true }), /agent/);
});
test("never offline", () => assert.equal(due({ behind: 1, offline: true }), null));
test("never without a server", () => assert.equal(due({ unsynced: true, upstream: false }), null));
test("backoff 2, 5, 15 min, then stays 15", () => assert.deepEqual([0, 1, 2, 3, 4, 9].map(backoff), [0, 120_000, 300_000, 900_000, 900_000, 900_000]));
test("failed sync waits for retryAt, then goes again", () => {
  const f = { unsynced: true, failures: 1, retryAt: base.now + 60_000 };
  assert.equal(due(f), null);
  assert.equal(due({ ...f, retryAt: base.now }), "idle");
});
test("paused reasons are told", () => {
  assert.equal(pausedReason({ ...base, offline: true }), "offline");
  assert.match(pausedReason({ ...base, failures: 1, retryAt: base.now + 90_000 }), /trying again in 2 min/);
  assert.match(pausedReason({ ...base, merging: true }), /conflict/);
  assert.equal(pausedReason({ ...base, on: false, offline: true }), "");
  assert.equal(pausedReason(base), "");
});
test("poll: every POLL_MS, not hidden, not busy, not offline, not in backoff", () => {
  assert.equal(pollDue(base, base.now - POLL_MS), true);
  assert.equal(pollDue(base, base.now - POLL_MS + 1), false);
  for (const o of [{ hidden: true }, { busy: true }, { offline: true }, { on: false }, { upstream: false }, { failures: 1, retryAt: base.now + 1 }]) assert.equal(pollDue({ ...base, ...o }, 0), false, JSON.stringify(o));
});
