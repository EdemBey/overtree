// The shapes the backend and the screens share.
import type { Box } from "./compare";

export type Project = { name: string; url: string; path: string; tags: string[]; seen?: string; group?: string };
export type Overview = { authors: string[]; last: number; tip: string | null; new: Commit[]; who: string[] };
export type Check = { overview: Overview; error: string | null };
export type TexError = { file: string; line: number; message: string };
export type Commit = { sha: string; summary: string; author: string; time: number };
/** What a sync would bring: from `base`, the last version both sides have, to `to`, the server's. */
export type Incoming = { to: string; base: string; commits: Commit[] };
/** What going back to the server's side would do; `key` stands for all of it as it was looked at. */
export type Discard = { key: string; server: Incoming | null; files: [string, "removed" | "back" | "returned"][]; commits: Commit[]; stay: string[] };
export type Rect = { line: number; page: number; x: number; y: number; w: number; h: number };
export type Note = {
  id: string;
  page: number;
  x: number;
  y: number;
  text: string;
  file?: string;
  line?: number;
  /** which of the source line's boxes the note sat on, and how far below that box's top */
  k?: number;
  dy?: number;
  /** the main file of the document it was made on; an older note has none and belongs to whichever is shown */
  main?: string;
  created: number;
};
/** Text kept marked in the PDF: where (points from the page's top-left), what it says, an optional note of the reader's.
 * Stored beside the notes in notes.json, told apart by `kind`. */
export type Highlight = { kind: "highlight"; id: string; page: number; rects: Box[]; text: string; color: string; note?: string; created: number; main?: string; ctx?: [string[], string[]] };
export type GitState = { branch: string; head: string; upstream: boolean; ahead: number; behind: number; changed: number; merging: boolean; local: boolean };
export type Build = { pdf: string | null; errors: TexError[]; cached: boolean; log: string; quick: boolean };
