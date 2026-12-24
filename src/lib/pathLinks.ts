import { toast } from "sonner";
import { invoke } from "@tauri-apps/api/core";
import type { IBuffer, IBufferCell } from "@xterm/xterm";
import { splitArgs } from "./launch";
import { fileUrl } from "./paths";
import { homeDir, openUrl, spawnDetached } from "./pty";
import { terminalFolder } from "./actions";
import { usePrefs } from "@/store/prefs";
import { showMarkdown } from "@/lib/views";
import { terminalMachine } from "@/store/sessions";

/** Why `url`, printed in a terminal on `machine`, can't be opened here: a
 * file or a loopback address names that machine. Null when it can, or when
 * the terminal runs on this computer. */
export function urlElsewhere(machine: string | undefined, url: string): string | null {
  if (!machine) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const loopback = /^(localhost|127\.\d+\.\d+\.\d+|0\.0\.0\.0|\[::1?\])$/i.test(u.hostname);
  return u.protocol === "file:" || loopback ? `${url} is on ${machine}, not this computer` : null;
}

/** A file path found in a line of terminal output. */
export interface PathMatch {
  /** Index in the line of the first character, 0-based. */
  start: number;
  /** Index just past the last character, `:line:col` included. */
  end: number;
  path: string;
  line?: number;
  col?: number;
}

// Path characters: letters and digits of any script, and `_.@+-`. A segment
// may hold a bracketed part, as in Next.js routes (`app/[id]/page.tsx`).
const SEG = String.raw`(?:[\p{L}\p{N}\p{M}_.@+\-]|\[[\p{L}\p{N}\p{M}_.@+\-]+\])+`;
// A match starts only where a run of path characters starts, so matching
// stays linear on a long run. A `<` before is HTML.
const START = String.raw`(?<![\p{L}\p{N}\p{M}_.@~+:/\-\]<])`;
// A run of path characters with an optional :line or :line:col after it.
const CANDIDATE = new RegExp(`${START}(?:~?(?:${SEG})?(?:/${SEG})+/?|${SEG}(?=:\\d))`, "gu");
const POSITION = /^:(\d+)(?::(\d+))?/;
const EXTENSION = /\.[A-Za-z]\w*$/;
const ROOTED = /^(~|\.{1,2})?\//;
// `name.com:8080` is a host and port, not a file and line.
const HOST = /\.(com|org|net|io|dev|app|local|localhost|internal|lan)$/i;
// git diff names its files `a/...` and `b/...`.
const DIFF_SIDE = /^[ab]\//;
const DIFF_LINE = /^(?:---|\+\+\+) |^diff --git /;

/**
 * The file paths in `text`: `src/a.ts`, `./run.sh`, `~/notes.md`, `/etc/hosts`,
 * and `a.ts:12:5`. A path with a slash must be rooted (/, ~/, ./, ../) or end
 * in a file extension, so prose like "and/or" is not one. A bare file name
 * counts only with a line number after it. Parts of URLs are skipped.
 */
export function findPaths(text: string): PathMatch[] {
  const out: PathMatch[] = [];
  for (const m of text.matchAll(CANDIDATE)) {
    let start = m.index;
    let path = m[0].replace(/\.+$/, "");
    if (path.endsWith("/") && path.length > 1) path = path.slice(0, -1);
    let end = start + path.length;
    const pos = path.length === m[0].length ? POSITION.exec(text.slice(end)) : null;
    const hasSlash = path.includes("/");
    const ok = hasSlash
      ? ROOTED.test(path) || EXTENSION.test(path)
      : pos !== null && EXTENSION.test(path);
    if (!ok || (pos && !hasSlash && HOST.test(path))) continue;
    if (DIFF_SIDE.test(path) && DIFF_LINE.test(text)) {
      path = path.slice(2);
      start += 2;
    }
    const match: PathMatch = { start, end, path };
    if (pos) {
      match.end = end += pos[0].length;
      match.line = Number(pos[1]);
      if (pos[2]) match.col = Number(pos[2]);
    }
    out.push(match);
  }
  return out;
}

// Spaces that may indent a styled row's continuation.
const MAX_INDENT = 8;

const styleOf = (c: IBufferCell) =>
  [c.getFgColorMode(), c.getFgColor(), c.getBgColorMode(), c.getBgColor(), c.isBold(), c.isItalic(), c.isUnderline()].join();

/**
 * Where row `y` continues the styled text that row `y - 1` broke off, as a
 * TUI does that wraps a long token itself with a newline and an indent, like
 * a path in Claude Code: the column its text starts at, or -1. The row above
 * must run to within a cell of the right edge and end in a colored cell, and
 * the first cell after this row's indent must look exactly the same.
 */
export function styledContinuation(buf: IBuffer, y: number, cols: number): number {
  const above = buf.getLine(y - 1);
  const line = buf.getLine(y);
  if (y < 1 || !above || !line || line.isWrapped) return -1;
  let x = cols - 1;
  while (x >= 0 && !above.getCell(x)?.getChars().trim()) x--;
  const last = above.getCell(x);
  if (x < cols - 2 || !last || last.isFgDefault()) return -1;
  let start = 0;
  while (start <= MAX_INDENT && line.getCell(start)?.getChars() === " ") start++;
  const next = line.getCell(start);
  if (start > MAX_INDENT || !next?.getChars().trim()) return -1;
  return styleOf(next) === styleOf(last) ? start : -1;
}

/**
 * The line of output that buffer row `y` is part of, as the rows it covers,
 * starting at row `first`. A row joins the one above when the terminal
 * wrapped it there, or when it continues that row's styled text (see
 * styledContinuation). `cols` is the column each part starts at. Rows
 * wrapped by the terminal keep their trailing spaces, so the parts join
 * into the line's text.
 */
export function wrappedLine(
  buf: IBuffer,
  y: number,
  width: number,
): { first: number; parts: string[]; cols: number[] } {
  const startCol = (row: number) =>
    buf.getLine(row)?.isWrapped ? 0 : styledContinuation(buf, row, width);
  let first = y;
  while (first > 0 && startCol(first) >= 0) first--;
  const parts: string[] = [];
  const cols: number[] = [];
  let row = first;
  let col = 0;
  do {
    const wraps = buf.getLine(row + 1)?.isWrapped ?? false;
    parts.push(buf.getLine(row)?.translateToString(!wraps, col) ?? "");
    cols.push(col);
    row++;
  } while (row < buf.length && (col = startCol(row)) >= 0);
  return { first, parts, cols };
}

/** Which of `parts` holds character `i` of their joined text, and where in it. */
export function locate(parts: string[], i: number): { part: number; index: number } {
  let part = 0;
  while (part < parts.length - 1 && i >= parts[part].length) i -= parts[part++].length;
  return { part, index: i };
}

/**
 * The cells, 1-based as xterm's link ranges count, that characters `start`
 * to `end` (exclusive) of `line`'s text cover on buffer row `y` (1-based),
 * or null when they are not on it. A range covers every cell between its
 * ends, so text broken over indented rows gets a range per row, or the
 * indent would be part of it. Text the terminal wrapped gets one range over
 * all its rows, so hovering any row lights up all of it.
 */
export function linkRange(
  line: { first: number; parts: string[]; cols: number[] },
  y: number,
  start: number,
  end: number,
): { start: { x: number; y: number }; end: { x: number; y: number } } | null {
  const { first, parts, cols } = line;
  const cell = (i: number) => {
    const { part, index } = locate(parts, i);
    return { x: cols[part] + index + 1, y: first + part + 1 };
  };
  const from = cell(start);
  const to = cell(end - 1);
  if (y < from.y || to.y < y) return null;
  if (!cols.slice(from.y - first, to.y - first).some((c) => c > 0)) return { start: from, end: to };
  const row = y - first - 1;
  return {
    start: y === from.y ? from : { x: cols[row] + 1, y },
    end: y === to.y ? to : { x: cols[row] + parts[row].length, y },
  };
}

/** `path` made absolute against the folder `cwd` and the home folder `home`. */
export function resolvePath(path: string, cwd: string, home: string | null): string {
  if (path.startsWith("/")) return path;
  if (path === "~" || path.startsWith("~/")) return (home ?? "~") + path.slice(1);
  return `${cwd.replace(/\/+$/, "")}/${path.replace(/^\.\//, "")}`;
}

/**
 * The argv that opens `file` in the editor command `template`, filling in
 * `{file}`, `{line}` and `{col}` (1 when unknown). A template without `{file}`
 * gets the file as its last argument.
 */
export function editorArgv(
  template: string,
  file: string,
  line = 1,
  col = 1,
): string[] {
  const args = splitArgs(template.trim());
  const values: Record<string, string> = { file, line: String(line), col: String(col) };
  // One pass with a function, so a `$` or a `{line}` inside the path stays as is.
  const fill = (a: string) => a.replace(/\{(file|line|col)\}/g, (_, k: string) => values[k]);
  const out = args.map(fill);
  if (!args.some((a) => a.includes("{file}"))) out.push(file);
  return out;
}

/** The folder of `path`, with its trailing slash. */
export const dirOf = (path: string) => path.slice(0, path.lastIndexOf("/") + 1) || "/";

/** Where a link in the Markdown file `from` points: a web address, or an
 * absolute path for a link to a file, without its #fragment. Null for a link
 * within the page. */
export function linkTarget(from: string, href: string): { url: string } | { path: string } | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) && !href.startsWith("file:")) return { url: href };
  const raw = href.replace(/^file:\/\//, "").replace(/[#?].*$/, "");
  let bare = raw;
  try {
    bare = decodeURI(raw);
  } catch {
    // A bare % that starts no escape, as in 100%.md, is part of the name.
  }
  if (!bare) return null;
  const parts = (bare.startsWith("/") ? bare : dirOf(from) + bare).split("/");
  const out: string[] = [];
  for (const p of parts) {
    if (p === "..") out.pop();
    else if (p && p !== ".") out.push(p);
  }
  return { path: `/${out.join("/")}` };
}

/** Whether `path` names a Markdown file, which thel can show itself. */
export const isMarkdown = (path: string) => /\.(md|markdown|mdx)$/i.test(path);

/**
 * Opens a path printed in terminal `terminalId`: relative paths resolve against
 * the folder that terminal is in now. A Markdown file opens in thel's viewer,
 * unless `external`; anything else goes to openFile. Failures end in a toast.
 */
export async function openPath(terminalId: string, m: PathMatch, external = false): Promise<void> {
  const machine = terminalMachine(terminalId);
  if (machine) return void toast(`${m.path} is on ${machine}, not this computer`);
  const cwd = (await terminalFolder(terminalId)) ?? "/";
  const file = resolvePath(m.path, cwd, await homeDir().catch(() => null));
  if (!external && isMarkdown(file)) return showMarkdown(file);
  await openFile(file, cwd, m.line, m.col);
}

/** The text of the Markdown file at `path`. Rejects other files, and files
 * over 2 MB. */
export const readMarkdown = (path: string) => invoke<string>("read_markdown", { path });

/**
 * Opens `file` with the editor command from Settings, run in `cwd`, or the
 * default app (which drops the line number) when none is set. The backend
 * refuses to hand the default app a file it would run, since any program can
 * print a path. Failures end in a toast.
 */
export async function openFile(file: string, cwd: string, line?: number, col?: number): Promise<void> {
  const editor = usePrefs.getState().editorCommand;
  try {
    if (editor) {
      const [cmd, ...args] = editorArgv(editor, file, line, col);
      await spawnDetached(cmd, args, cwd);
    } else {
      await openUrl(fileUrl(file));
    }
  } catch (err) {
    console.error("open path failed", file, err);
    if (editor) toast(`Couldn't run the editor command for ${file}`);
    else if (String(err).includes("would run")) toast(`${err}. Set an editor in Settings to open it.`);
    else toast(`Couldn't open ${file}`);
  }
}
