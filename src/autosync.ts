// When Auto-sync may run a sync by itself. Pure: main.ts reads its state, asks, and acts on the answer.
export const IDLE_MS = 60_000; // typing stopped this long ago, unless the user chose another time
export const POLL_MS = 2 * 60_000; // how often the server is asked while a project is open
export const BACKOFF_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000]; // after the 1st, 2nd, 3rd and later failed sync

export type AutoState = {
  on: boolean;
  now: number;
  typedAt: number; // the last keystroke
  idle: number; // how long typing must have stopped
  unsynced: boolean; // typed since the last sync, or git reports changes or commits the server lacks
  behind: number; // co-authors' commits as of the last fetch
  upstream: boolean; // a repository with a server to sync with
  busy: boolean; // a sync or a build is running
  merging: boolean; // a merge with marks is waiting for the user
  unreviewed: boolean; // an agent changed files since the last sync
  hidden: boolean; // window not visible
  offline: boolean;
  prompt: boolean; // the token or the commit message is being asked for
  failures: number; // syncs that failed in a row
  retryAt: number; // no attempt before this time
};

export const backoff = (failures: number) => BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1] ?? 0;

/** Why Auto-sync is stuck until something outside the editor changes (not just "not yet"), or "". */
export function pausedReason(s: AutoState) {
  if (!s.on) return "";
  if (s.merging) return "a conflict is waiting for you";
  if (s.unreviewed) return "an agent changed files. Look them over, then press Sync to publish them";
  if (s.offline) return "offline";
  if (s.failures && s.now < s.retryAt) return `the last sync failed, trying again in ${Math.ceil((s.retryAt - s.now) / 60_000)} min`;
  return "";
}

/** What a sync is due for right now: "idle" (own work to publish), "behind" (co-authors' work to fetch), or nothing. */
export function autoSyncDue(s: AutoState): "idle" | "behind" | null {
  if (!s.on || !s.upstream || s.busy || s.hidden || s.prompt || pausedReason(s)) return null;
  if (s.now - s.typedAt < s.idle) return null; // still typing: wait for the pause, even for what the others pushed
  return s.unsynced ? "idle" : s.behind > 0 ? "behind" : null;
}

/** Whether to ask the server again: a poll is due and nothing says it would be wasted. */
export const pollDue = (s: AutoState, fetchedAt: number) => s.on && s.upstream && !s.busy && !s.hidden && !s.offline && s.now - fetchedAt >= POLL_MS && !(s.failures && s.now < s.retryAt);

/** Whether an autosave is due: something was typed since the last one, and typing has paused. `failedAt`: the keystroke
 * after which one failed; it is not tried again before there is another. */
export const autosaveDue = (s: { on: boolean; now: number; typedAt: number; savedAt: number; failedAt: number; idle: number; busy: boolean }) =>
  s.on && !s.busy && s.typedAt > s.savedAt && s.typedAt !== s.failedAt && s.now - s.typedAt >= s.idle;
