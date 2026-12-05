/** What Ctrl plus `key` sends, or `key` itself when Ctrl does nothing to it. */
export function withCtrl(key: string): string {
  if (key.length !== 1) return key;
  const code = key.toUpperCase().charCodeAt(0);
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  if (key === " ") return "\x00";
  if (key === "?") return "\x7f";
  return key;
}

/** What an arrow key sends, in the mode the program asked for. */
export function arrow(dir: "up" | "down" | "right" | "left", appCursor: boolean): string {
  const c = { up: "A", down: "B", right: "C", left: "D" }[dir];
  return (appCursor ? "\x1bO" : "\x1b[") + c;
}

/** What Home or End sends, in the cursor mode the program asked for. */
export function homeEnd(key: "home" | "end", appCursor: boolean): string {
  return (appCursor ? "\x1bO" : "\x1b[") + (key === "home" ? "H" : "F");
}

/** A key bar key's sequence with Ctrl held, as xterm sends it: arrows,
 * Home, End and the page keys get the Ctrl modifier; other keys are sent as
 * they are. */
export function ctrlSequence(seq: string): string {
  const cursor = seq.match(/^\x1b[[O]([A-DHF])$/);
  if (cursor) return `\x1b[1;5${cursor[1]}`;
  const tilde = seq.match(/^\x1b\[(\d+)~$/);
  if (tilde) return `\x1b[${tilde[1]};5~`;
  return seq;
}

/** What Page Up and Page Down send. */
export const PAGE_UP = "\x1b[5~";
export const PAGE_DOWN = "\x1b[6~";

/**
 * Allows `max` reconnects in any `windowMs`, as `thel attach` does, so a
 * terminal that prints faster than the phone reads ends with a message
 * instead of a reconnect loop.
 */
export function reconnectBudget(max = 3, windowMs = 60_000) {
  const times: number[] = [];
  return (now = Date.now()): boolean => {
    while (times.length && now - times[0] > windowMs) times.shift();
    if (times.length >= max) return false;
    times.push(now);
    return true;
  };
}

/** The part of an xterm buffer that `bufferText` reads. */
export interface TextBuffer {
  length: number;
  getLine(y: number): { isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined;
}

/** The buffer's text, scrollback included, one terminal line per text
 * line: a line the terminal wrapped joins the one before it, so a long
 * command or URL copies whole. Trailing blank lines are dropped. */
export function bufferText(buf: TextBuffer): string {
  const lines: string[] = [];
  for (let y = 0; y < buf.length; y++) {
    const line = buf.getLine(y);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

/** What turns a line typed as `before` into `after`: a DEL for each
 * character after their common start, then the rest of `after`. A phone
 * keyboard edits words already typed, by suggestion or correction, and the
 * shell sees the same edit this way. Counts code points, as the shell's
 * backspace does. */
export function textEdit(before: string, after: string): string {
  const a = Array.from(before);
  const b = Array.from(after);
  let same = 0;
  while (same < a.length && same < b.length && a[same] === b[same]) same++;
  return "\x7f".repeat(a.length - same) + b.slice(same).join("");
}
