import { findPaths, locate, type PathMatch } from "./pathLinks";

/** A link or path on screen that hint mode can open. */
export interface Hint {
  label: string;
  /** Row in the viewport and column in that row, 0-based. */
  row: number;
  col: number;
  text: string;
  /** A URL to open, or a path match for openPath. */
  target: { url: string } | { path: PathMatch };
}

const URL_RE = /\bhttps?:\/\/[^\s"'<>`]+/g;
const LETTERS = "asdfghjklqwertyuiopzxcvbnm";

/**
 * Labels for `n` hints: single home-row-first letters while they last, then
 * two letters, so no label is the start of another.
 */
export function hintLabels(n: number): string[] {
  if (n <= LETTERS.length) return [...LETTERS.slice(0, n)];
  const out: string[] = [];
  for (const a of LETTERS) for (const b of LETTERS) out.push(a + b);
  return out.slice(0, n);
}

/**
 * A line of output as the screen rows it wraps over. `row` is the first
 * one's viewport row, negative when the line starts above the screen.
 */
export interface WrappedLine {
  row: number;
  parts: string[];
  // The column each part starts at.
  cols: number[];
}

/**
 * The URLs and file paths in `lines`, labelled in reading order. A match
 * that starts below the screen's `rows` is left out, and one that starts
 * above it is labelled at the top left. Matches past the last two-letter
 * label are left out too.
 */
export function findHints(lines: WrappedLine[], rows: number): Hint[] {
  const found: Omit<Hint, "label">[] = [];
  for (const { row, parts, cols } of lines) {
    const text = parts.join("");
    // The screen row and column of the character at `i` in `text`.
    const at = (i: number) => {
      const { part, index } = locate(parts, i);
      return row + part < 0 ? { row: 0, col: 0 } : { row: row + part, col: cols[part] + index };
    };
    const urls = [...text.matchAll(URL_RE)].map((m) => {
      // Closing punctuation after a URL is usually the sentence's.
      const url = m[0].replace(/[.,;:!?)\]}]+$/, "");
      return { start: m.index, end: m.index + url.length, url };
    });
    const paths = findPaths(text).filter(
      (p) => !urls.some((u) => p.start < u.end && u.start < p.end),
    );
    const items = [
      ...urls.map((u) => ({ start: u.start, text: u.url, target: { url: u.url } })),
      ...paths.map((p) => ({
        start: p.start,
        text: text.slice(p.start, p.end),
        target: { path: p },
      })),
    ].sort((a, b) => a.start - b.start);
    for (const { start, ...h } of items) {
      const pos = at(start);
      if (pos.row < rows) found.push({ ...h, ...pos });
    }
  }
  const labels = hintLabels(found.length);
  return found.slice(0, labels.length).map((h, i) => ({ ...h, label: labels[i] }));
}
