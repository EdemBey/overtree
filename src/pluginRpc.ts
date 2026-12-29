// The part of the plugin host that needs no page: what a call asks for and whether the plugin was allowed it, version
// order, and what a permission says in words. Plain functions, so that node tests them. The page checks a call with
// `allow` before it does anything, and the backend checks the permission again on its own.

/** The newest plugin api this app speaks; it speaks the ones before too. 2: `editor.get`, `editor.replace` and `place`. */
export const API = 2;

/** Version order after semver: -1, 0 or 1. A pre-release is lower than its release; `+build` is ignored. */
export function compareVersions(a: string, b: string): number {
  const split = (v: string) => {
    const [core, ...pre] = v.split("+")[0].split("-");
    return { n: core.split(".").map(Number), pre: pre.length ? pre.join("-").split(".") : [] };
  };
  const [x, y] = [split(a), split(b)];
  for (let i = 0; i < 3; i++) if (x.n[i] !== y.n[i]) return x.n[i] < y.n[i] ? -1 : 1;
  if (!x.pre.length || !y.pre.length) return x.pre.length === y.pre.length ? 0 : x.pre.length ? -1 : 1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i++) {
    const [p, q] = [x.pre[i], y.pre[i]];
    if (p === undefined || q === undefined) return p === undefined ? -1 : 1; // the shorter one is lower
    if (p === q) continue;
    const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1; // numbers are lower than words
    return p < q ? -1 : 1;
  }
  return 0;
}

/** What a manifest asks for, as the backend counts it: its permissions, and `env:NAME` for each setting it wants to pass on. */
export const capabilitiesOf = (m: { permissions: string[]; env?: string[] }) => [...new Set([...m.permissions, ...(m.env ?? []).map((e) => `env:${e}`)])].sort();

/** The order a person reads them in: the project's files first, then programs, then settings. */
export const ordered = (caps: string[]) => {
  const rank = (c: string) => (c === "project:read" ? 0 : c === "project:write" ? 1 : c.startsWith("run:") ? 2 : 3);
  return [...caps].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : 1));
};

/** A permission as the install dialog says it. */
export function describe(cap: string): string {
  if (cap === "project:read") return "Read the files of the project you have open";
  if (cap === "project:write") return "Change the files of the project you have open";
  if (cap.startsWith("run:")) return `Start the program “${cap.slice(4)}” in the project's folder, which can then do whatever that program can on this computer`;
  if (cap.startsWith("env:")) return `Give the programs it starts the setting ${cap.slice(4)}`;
  return cap;
}

const PROGRAM = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
const ENV = /^[A-Z][A-Z0-9_]{0,63}$/;
/** Names of the project that no plugin reaches: git's own, and what overtree makes. */
export function hiddenPath(rel: string): boolean {
  const parts = rel.split("/");
  return !rel || rel.startsWith("/") || rel.includes("\\") || rel.includes("\0") || parts.some((p) => p === ".." || p === "." || p === "" || p === ".git") || [".overtree", ".cache", "builds"].includes(parts[0]);
}

const bad = (m: string, why: string): never => {
  throw new TypeError(`overtree.${m}: ${why}`);
};
const str = (m: string, v: unknown, what: string, max = 1 << 16): string => (typeof v === "string" && v.length <= max ? v : bad(m, `${what} must be a text of at most ${max} characters`));
const path = (m: string, v: unknown): string => (hiddenPath(str(m, v, "the path", 400)) ? bad(m, `no such path: ${v}`) : (v as string));

/** What the call `m(...a)` needs the user to have allowed. Throws if the call is not one this api has, or is badly formed. */
export function requires(m: string, a: unknown[]): string[] {
  switch (m) {
    case "project":
    case "programs":
    case "stop":
    case "pane.close":
    case "storage.get":
    case "storage.set":
      if (m.startsWith("storage")) str(m, a[0], "the key", 100);
      return [];
    case "install":
      if (!PROGRAM.test(str(m, a[0], "the program"))) bad(m, "the program is a bare name");
      return [`run:${a[0]}`];
    case "backlog":
    case "compare": // it shows the project's text
    case "files.list":
      return ["project:read"];
    case "files.read":
    case "files.picture":
      path(m, a[0]);
      return ["project:read"];
    case "files.write":
      path(m, a[0]);
      str(m, a[1], "the text", 4 << 20);
      return ["project:write"];
    case "editor.open":
      path(m, a[0]);
      if (a[1] !== undefined && !(Number.isInteger(a[1]) && (a[1] as number) >= 1)) bad(m, "the line is a whole number from 1");
      return ["project:read"]; // it shows the file's text
    case "editor.get":
      return ["project:read"];
    case "editor.replace": {
      const whole = (v: unknown) => Number.isInteger(v) && (v as number) >= 0;
      if (!whole(a[0]) || !whole(a[1]) || (a[0] as number) > (a[1] as number)) bad(m, "from and to are places in the text");
      str(m, a[2], "the text", 1 << 20);
      if (a[3] !== undefined && !(Array.isArray(a[3]) && a[3].length === 2 && a[3].every(whole))) bad(m, "the selection is two places in the text");
      return ["project:write"];
    }
    case "link":
      if (!/^https?:\/\/[^\s\u0000-\u001f]+$/i.test(str(m, a[0], "the link", 1000))) bad(m, "only http and https links can be opened");
      return []; // the user is asked each time
    case "status":
      str(m, a[0], "the text", 300);
      return [];
    case "run": {
      const [program, args, opts] = [str(m, a[0], "the program"), a[1] ?? [], (a[2] ?? {}) as { stdin?: unknown; env?: unknown; edits?: unknown; backlog?: unknown }];
      if (!PROGRAM.test(program) || program.includes("..")) bad(m, "the program is a bare name, no path");
      if (!Array.isArray(args) || args.length > 1000 || args.some((x) => typeof x !== "string" || x.length > 1 << 16)) bad(m, "the arguments are a list of texts");
      if (opts.stdin !== undefined) str(m, opts.stdin, "stdin", 4 << 20);
      const env = opts.env ?? {};
      if (typeof env !== "object" || env === null || Array.isArray(env)) return bad(m, "env is an object of texts");
      const names = Object.keys(env);
      if (names.some((k) => !ENV.test(k) || typeof (env as Record<string, unknown>)[k] !== "string")) bad(m, "env names are upper case, the values texts");
      return [`run:${program}`, ...names.map((k) => `env:${k}`), ...(opts.edits || opts.backlog ? ["project:write"] : [])];
    }
    default:
      return bad(m, "no such call");
  }
}

/** Throws unless every permission the call needs was granted to the plugin. */
export function allow(granted: string[], m: string, a: unknown[]): void {
  const missing = requires(m, a).filter((c) => !granted.includes(c));
  if (missing.length) throw new Error(`overtree.${m}: this plugin was not allowed to: ${missing.map(describe).join("; ")}`);
}
