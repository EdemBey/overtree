// What the AI assistant used, added up for Settings. The plugin books it (`book` in plugins/assistant/main.js), one row
// a day for each project, agent, model and task.
export type Used = { runs: number; in: number; cached: number; out: number; usd: number | null };
export type Row = Used & { day: string; project: string; agent: string; model: string; task: string };

const sum = (rows: Row[]): Used => ({
  runs: rows.reduce((n, r) => n + r.runs, 0),
  in: rows.reduce((n, r) => n + r.in, 0),
  cached: rows.reduce((n, r) => n + r.cached, 0),
  out: rows.reduce((n, r) => n + r.out, 0),
  usd: rows.some((r) => r.usd !== null) ? rows.reduce((n, r) => n + (r.usd ?? 0), 0) : null, // null: nobody named a price
});

/** The first day of the last `days` days, today being one of them, as rows name days. */
export const since = (days: number, now = new Date()) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days + 1).toLocaleDateString("sv");

/** The rows from `day` on, added up: all of them, and by each `key`, the dearest first, then the one with most tokens. */
export function tally(rows: Row[], day: string, key: (r: Row) => string): { all: Used; by: [string, Used][] } {
  const now = rows.filter((r) => r.day >= day);
  const by = [...new Set(now.map(key))].map((k): [string, Used] => [k, sum(now.filter((r) => key(r) === k))]);
  const size = (u: Used) => u.in + u.cached + u.out;
  return { all: sum(now), by: by.sort(([, a], [, b]) => (b.usd ?? 0) - (a.usd ?? 0) || size(b) - size(a)) };
}

/** How long until `at`: "2 d 5 h", "3 h 20 min", "4 min"; "" if that is no date or has passed. */
export function until(at: string | number, now = Date.now()) {
  const t = new Date(at).getTime();
  if (!(t > now)) return "";
  const min = Math.max(1, Math.ceil((t - now) / 60_000));
  const [d, h, m] = [Math.floor(min / 1440), Math.floor((min % 1440) / 60), min % 60];
  return d ? `${d} d ${h} h` : h ? `${h} h ${m} min` : `${m} min`;
}

/** 1234567 → "1.2M" */
export const short = (n: number) => (n < 1000 ? String(n) : n < 999_950 ? `${+(n / 1000).toFixed(1)}K` : `${+(n / 1e6).toFixed(1)}M`);
export const money = (usd: number | null) => (usd === null ? "—" : usd > 0 && usd < 0.01 ? "< $0.01" : `$${usd.toFixed(2)}`);
