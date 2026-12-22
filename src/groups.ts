// The home list's sections. Pure: main.ts reads the config, asks, and draws the answer.
export type Section<T> = { name: string | null; items: T[] };

/** `items` (already sorted and filtered) split into one section per group, in the groups' order, then the ungrouped
 * ones (`name: null`). Order inside a section is the order given, so sorting applies inside each group. A project
 * naming a group that no longer exists counts as ungrouped. With no groups there is one unlabelled section. While
 * filtering, a section with nothing in it is left out; otherwise an empty group stays, as a place to drop cards. */
export function sections<T extends { group?: string }>(items: T[], groups: string[], filtering: boolean): Section<T>[] {
  const out: Section<T>[] = groups.map((name) => ({ name, items: items.filter((p) => p.group === name) }));
  out.push({ name: null, items: items.filter((p) => !p.group || !groups.includes(p.group)) });
  return groups.length ? out.filter((s) => !filtering || s.items.length) : [out[out.length - 1]];
}

/** The collapsed groups as remembered (a JSON array of names; "" is the ungrouped section). */
export function parseCollapsed(raw: string | null): Set<string> {
  try {
    const a = JSON.parse(raw ?? "[]");
    return new Set(Array.isArray(a) ? a.filter((x) => typeof x === "string") : []);
  } catch {
    return new Set();
  }
}
