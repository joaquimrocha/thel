import type { IBuffer } from "@xterm/xterm";
import { readText } from "@tauri-apps/plugin-clipboard-manager";
import { invoke } from "@tauri-apps/api/core";
import { scanClipboardWrites } from "@/lib/ansi";

// The clipboard goes through Rust, not the browser Clipboard API, which
// WebKitGTK restricts. Writes use copy_text, which uses GTK on Linux.

/** Copy `text`; rejects when the clipboard refuses it. */
export const copyTextOrFail = (text: string): Promise<void> => invoke("copy_text", { text });

/** Copy `text`, best-effort: a failure is swallowed. */
export async function copyText(text: string): Promise<void> {
  await copyTextOrFail(text).catch(() => {});
}

/**
 * A sink for one terminal's output that copies what the program asks for with
 * OSC 52. Stateful, because a sequence can span output frames, so each terminal
 * needs its own; both the mounted pane and the background listener use this so
 * a tab you aren't watching copies exactly like the one you are.
 */
export function createClipboardSink(): (data: string) => void {
  let carry = "";
  return (data) => {
    const scan = scanClipboardWrites(carry, data);
    carry = scan.carry;
    if (scan.text !== undefined) void copyText(scan.text);
  };
}

export async function pasteText(): Promise<string> {
  try {
    return (await readText()) ?? "";
  } catch {
    return "";
  }
}

/**
 * A terminal buffer as text: lines the terminal wrapped are joined back, and
 * blank space at line ends and the end of the buffer is dropped.
 */
export function bufferText(buf: Pick<IBuffer, "length" | "getLine">): string {
  let out = "";
  for (let i = 0; i < buf.length; i++) {
    const line = buf.getLine(i);
    if (!line) continue;
    if (i > 0 && !line.isWrapped) out += "\n";
    // Spaces before a wrap are real text, so only a line's true end is trimmed.
    out += line.translateToString(!buf.getLine(i + 1)?.isWrapped);
  }
  return out.trimEnd();
}

/**
 * Whether pasting `text` could run it line by line. A program in bracketed
 * paste mode gets the text as one block, so its newlines run nothing.
 */
export function pasteRunsLines(text: string, bracketed: boolean): boolean {
  return !bracketed && /[\r\n]/.test(text);
}

// The files on the clipboard (a file-manager "Copy"), as paths; empty when
// the clipboard holds none.
export async function clipboardFiles(): Promise<string[]> {
  try {
    return await invoke<string[]>("clipboard_files");
  } catch {
    return [];
  }
}

// Quote a path for the shell, only when it contains characters that need it.
export function shellQuote(path: string): string {
  if (/^[\w@%+=:,./-]+$/.test(path)) return path;
  return `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Reflow copied text into paragraphs: consecutive lines join into one line
 * with their indentation collapsed to a single space, and blank lines become
 * paragraph breaks (one newline). Undoes the hard wrapping + indentation of
 * quoted output (man pages, commit messages, agent replies). A quote bar
 * (▎, as Claude Code draws) at the start of a line goes too.
 */
export function paragraphs(text: string): string {
  return text
    .replace(/^[ \t]*▎/gm, "")
    .split(/\n[ \t]*\n/)
    .map((p) =>
      p
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean)
        .join(" "),
    )
    .filter(Boolean)
    .join("\n");
}

/**
 * Left-align a copied indented block (code, log output) while keeping relative
 * indentation. The dedent width is the smallest indent of the lines *after* the
 * first non-blank line, so the body de-indents to meet the first line even when
 * that first line is already flush (e.g. the selection started mid-line). Each
 * line loses at most that many leading whitespace chars, so content is never cut.
 */
export function dedent(text: string): string {
  const indentOf = (l: string) => l.length - l.replace(/^[ \t]+/, "").length;
  const lines = text.split("\n");
  const nonBlank = lines.filter((l) => l.trim() !== "");
  if (nonBlank.length === 0) return text;
  const width =
    nonBlank.length === 1
      ? indentOf(nonBlank[0])
      : Math.min(...nonBlank.slice(1).map(indentOf));
  if (width === 0) return text;
  return lines
    .map((l) => {
      let i = 0;
      while (i < width && (l[i] === " " || l[i] === "\t")) i++;
      return l.slice(i);
    })
    .join("\n");
}
