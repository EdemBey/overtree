// The order of the files list. An entry is a path from the project's folder; a folder's ends with "/".
export type By = "name" | "time" | "mine";

const isDir = (e: string) => e.endsWith("/");
/** One folder's entries, as the list shows them. By name and by time folders go first; in one's own order they stand
 * where they were put, and what was never put anywhere comes last. */
export function sorted(level: string[], by: By, times: Map<string, number>, mine: string[]) {
  const named = [...level].sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || (isDir(a) ? a.localeCompare(b) : a < b ? -1 : 1));
  if (by === "time") return named.sort((a, b) => Number(isDir(b)) - Number(isDir(a)) || (times.get(b) ?? 0) - (times.get(a) ?? 0));
  if (by === "name") return named;
  const place = new Map(mine.map((e, i) => [e, i]));
  return named.sort((a, b) => (place.get(a) ?? mine.length) - (place.get(b) ?? mine.length));
}

/** One's own order once `rel` was put before or after `beside`, in the folder whose entries are `level`. */
export function putBeside(mine: string[], level: string[], rel: string, beside: string, after: boolean) {
  const now = level.filter((e) => e !== rel);
  now.splice(now.indexOf(beside) + (after ? 1 : 0), 0, rel);
  return [...mine.filter((e) => !now.includes(e)), ...now];
}

/** One's own order after a rename, a move or a delete (`moved` gives the new name, or none). What went to another folder
 * has no place there yet. */
export function followed(mine: string[], moved: (e: string) => string) {
  const folder = (e: string) => e.replace(/[^/]+\/?$/, "");
  return mine.flatMap((e) => (moved(e) && folder(moved(e)) === moved(folder(e)) ? moved(e) : []));
}

/** When each file changed last, and each folder: when the newest file in it did. */
export function timesOf(files: string[], changed: number[]) {
  const times = new Map<string, number>();
  files.forEach((f, i) => {
    if (isDir(f)) return;
    times.set(f, changed[i]);
    for (const m of f.matchAll(/\//g)) times.set(f.slice(0, m.index + 1), Math.max(times.get(f.slice(0, m.index + 1)) ?? 0, changed[i]));
  });
  return times;
}
