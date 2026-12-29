// Small helpers every screen uses: DOM lookups, the two status lines, the system theme.
import { keys } from "./keys";

// index.html names the Mac's keys. Here, before any other module reads those texts.
for (const e of document.querySelectorAll<HTMLElement>("kbd, [title], [data-empty]")) {
  if (e.tagName === "KBD") e.textContent = keys(e.textContent!);
  if (e.title) e.title = keys(e.title);
  if (e.dataset.empty) e.dataset.empty = keys(e.dataset.empty);
}

export const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
export const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", textContent = "") => Object.assign(document.createElement(tag), { className, textContent });
export const dark = matchMedia("(prefers-color-scheme: dark)");
/** A path as the Finder's title bar would say it: the home folder (this is a Mac app) is "~". */
export const tilde = (p: string) => p.replace(/^\/Users\/[^/]+/, "~");

export function say(text: string, error = false) {
  $("msg").textContent = text;
  $("msg").className = error ? "error" : "";
}
export const oops = (e: unknown) => say(String(e), true);

/** What a 403 means when a token is saved: the server knows it and says no. */
export const FORBIDDEN = "the server refused access (403). The project may be read-only for you, or the token may not have the rights it needs";

export let errorSeen = ""; // the last error shown, so that Auto-sync can tell a failed sync from a good one
export const setErrorSeen = (v: typeof errorSeen) => (errorSeen = v);
export function status(text: string, error = false) {
  if (error) errorSeen = text;
  const el = $("status");
  el.textContent = el.title = text; // the title shows a message too long for the bar
  el.className = error ? "error" : "";
}
export const fail = (e: unknown) => status(String(e), true);
