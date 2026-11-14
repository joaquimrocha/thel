import { toast } from "sonner";
import type { IBuffer } from "@xterm/xterm";
import { splitArgs } from "./launch";
import { fileUrl } from "./paths";
import { homeDir, openUrl, spawnDetached, terminalCwd } from "./pty";
import { usePrefs } from "@/store/prefs";
import { sessionTerminals, useSessions } from "@/store/sessions";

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

/**
 * The line of output that buffer row `y` is part of, as the rows it wraps
 * over, starting at row `first`. Rows it wraps from keep their trailing
 * spaces, so the parts join into the line's text.
 */
export function wrappedLine(buf: IBuffer, y: number): { first: number; parts: string[] } {
  let first = y;
  while (first > 0 && buf.getLine(first)?.isWrapped) first--;
  const parts: string[] = [];
  let row = first;
  do {
    const wraps = buf.getLine(row + 1)?.isWrapped ?? false;
    parts.push(buf.getLine(row)?.translateToString(!wraps) ?? "");
    row++;
  } while (buf.getLine(row)?.isWrapped);
  return { first, parts };
}

/** Which of `parts` holds character `i` of their joined text, and where in it. */
export function locate(parts: string[], i: number): { part: number; index: number } {
  let part = 0;
  while (part < parts.length - 1 && i >= parts[part].length) i -= parts[part++].length;
  return { part, index: i };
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

/**
 * Opens a path printed in terminal `terminalId`: relative paths resolve against
 * the folder that terminal is in now. Uses the editor command from Settings,
 * or the default app (which drops the line number) when none is set. The
 * backend refuses to hand the default app a file it would run, since any
 * program can print a path. Failures end in a toast.
 */
export async function openPath(terminalId: string, m: PathMatch): Promise<void> {
  const session = useSessions
    .getState()
    .sessions.find((s) => sessionTerminals(s).some((t) => t.id === terminalId));
  const cwd = (await terminalCwd(terminalId).catch(() => null)) ?? session?.cwd ?? "/";
  const file = resolvePath(m.path, cwd, await homeDir().catch(() => null));
  const editor = usePrefs.getState().editorCommand;
  try {
    if (editor) {
      const [cmd, ...args] = editorArgv(editor, file, m.line, m.col);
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
