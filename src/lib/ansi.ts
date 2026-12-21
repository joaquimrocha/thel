// Pure ANSI/escape-sequence parsing shared by the mounted terminal pane (which
// also has xterm's own parser) and the background daemon listener (which only
// sees the raw byte stream). Kept dependency-free so both can use one copy and
// it can be unit-tested.

// Strips escape/control sequences; matches CSI, OSC and other ESC-introduced
// sequences so what's left is just printable content.
// eslint-disable-next-line no-control-regex
export const ESC_SEQ =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[PX^_][^\x1b]*\x1b\\|[@-Z\\-_])/g;

// ESC_SEQ anchored at lastIndex, to skip one sequence in place.
const ESC_SEQ_AT = new RegExp(ESC_SEQ.source, "y");

// Whether a data chunk carries actual screen content (a printable character)
// rather than only control sequences. a multiplexer broadcasts a cursor-visibility update
// to every attached client whenever another client attaches; treating that as
// output would make every other terminal flag itself "finished".
export function hasVisibleOutput(data: string): boolean {
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (c === 0x1b) {
      ESC_SEQ_AT.lastIndex = i;
      // Skip the sequence; the loop's i++ steps past its last char.
      if (ESC_SEQ_AT.test(data)) i = ESC_SEQ_AT.lastIndex - 1;
    } else if (c >= 0x20 && c !== 0x7f) {
      return true;
    }
  }
  return false;
}

// Explicit notification requests in raw output: OSC 9;body (iTerm2, what
// Claude Code emits), OSC 777;notify;title;body (rxvt), OSC 99;meta;body
// (kitty, minimal). Returns the message texts plus the data with those
// sequences removed, so their BEL terminators can't read as ring-the-bell.
export function oscNotifications(data: string): { texts: string[]; rest: string } {
  const texts: string[] = [];
  // eslint-disable-next-line no-control-regex
  const re =
    /\x1b\](?:9;([^\x07\x1b]*)|777;notify;([^\x07\x1b]*)|99;[^\x07\x1b;]*;([^\x07\x1b]*))(?:\x07|\x1b\\)/g;
  const rest = data.replace(re, (_m, m9, m777, m99) => {
    // An OSC 9 that parses as a progress report is not a message; progress is
    // what it means, and progressFromOsc9 alone decides which bodies those are.
    if (m9 !== undefined && progressFromOsc9(m9) !== undefined) return "";
    const text = (m9 ?? m777?.replace(";", ": ") ?? m99 ?? "").trim();
    if (text) texts.push(text);
    return "";
  });
  return { texts, rest };
}

/** Tells whether each chunk of a terminal's output rings the bell, given its
 * chunks in order. A BEL that ends an OSC sequence is no bell, also when the
 * sequence spans chunks, as an inline image does. */
export function createBellScanner(): (data: string) => boolean {
  let inOsc = false;
  return (data) => {
    if (inOsc) {
      // eslint-disable-next-line no-control-regex
      const end = data.search(/[\x07\x1b]/);
      if (end < 0) return false;
      inOsc = false;
      data = data.slice(data[end] === "\x07" ? end + 1 : end);
    }
    // eslint-disable-next-line no-control-regex
    const rest = data.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
    // eslint-disable-next-line no-control-regex
    inOsc = /\x1b\][^\x07\x1b]*$/.test(rest);
    return rest.includes("\x07");
  };
}

// How far along a program says it is: a percentage, or a bar of unknown length.
export type TermProgress = number | "indeterminate";

/** Parse the body of an OSC 9 as a ConEmu progress report (`4;state;value`),
 * which flatpak, systemd and friends emit and Windows Terminal and Ptyxis show.
 * State 0 clears it (null), 3 is indeterminate, and 1/2/4 (normal, error,
 * paused) carry a percentage. Returns undefined when the body is a plain OSC 9
 * notification message instead. */
export function progressFromOsc9(
  body: string,
): TermProgress | null | undefined {
  const m = /^4;(\d+)(?:;(\d+))?$/.exec(body);
  if (!m) return undefined;
  const state = Number(m[1]);
  if (state === 0) return null;
  if (state === 3) return "indeterminate";
  return Math.max(0, Math.min(100, Number(m[2] ?? 0)));
}

/** The last progress report in a raw output chunk, for the background listener
 * (a mounted pane gets the bodies from xterm's OSC handler instead). undefined
 * when the chunk has none. */
export function oscProgress(data: string): TermProgress | null | undefined {
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\]9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  let last: TermProgress | null | undefined;
  for (const m of data.matchAll(re)) {
    const p = progressFromOsc9(m[1]);
    if (p !== undefined) last = p;
  }
  return last;
}

// A program can put text on the clipboard with OSC 52 (`ESC ] 52 ; targets ;
// base64 BEL/ST`), which is how a remote shell copies through ssh. Only writes
// are honoured: a `?` payload asks the terminal to *read* the clipboard back,
// which would let anything on the far end of a connection exfiltrate it.
// Payloads above the cap are dropped rather than truncated, since half a
// base64 blob is not what anyone meant to copy.
const MAX_CLIPBOARD_B64 = 1024 * 1024;
const OSC52 = "\x1b]52;";

// What survives a chunk that ends mid-sequence: the unterminated OSC 52 tail to
// prepend to the next chunk, or "" when there is nothing to finish. Output
// arrives in 8 KB frames and a base64 payload inflates by 4/3, so any copy over
// about 6 KB spans frames and would otherwise be lost entirely.
function pendingTail(buf: string, searchFrom: number): string {
  const start = buf.lastIndexOf(OSC52);
  if (start >= searchFrom) {
    const tail = buf.slice(start);
    // A terminator or a fresh escape after the introducer means this one is
    // over (or was abandoned) without ever being a write we honour.
    // eslint-disable-next-line no-control-regex
    if (/[\x07\x1b]/.test(tail.slice(OSC52.length))) return "";
    // Bounded, so a stream that opens a sequence and never closes it can't grow
    // the carry without limit.
    return tail.length <= MAX_CLIPBOARD_B64 + OSC52.length ? tail : "";
  }
  // The introducer itself can be split; keep just enough to finish it.
  for (let n = OSC52.length - 1; n > 0; n--) {
    if (buf.endsWith(OSC52.slice(0, n))) return buf.slice(-n);
  }
  return "";
}

/**
 * Scan one chunk (with `carry` from the last call prepended) for clipboard
 * writes. Returns the last text asked for, matching how the clipboard itself
 * behaves, and the carry for the next chunk.
 */
export function scanClipboardWrites(
  carry: string,
  data: string,
): { text?: string; carry: string } {
  const buf = carry + data;
  let text: string | undefined;
  let end = 0;
  // eslint-disable-next-line no-control-regex
  const re = /\x1b\]52;([^;\x07\x1b]*);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  for (let m = re.exec(buf); m; m = re.exec(buf)) {
    end = m.index + m[0].length;
    const [, targets, payload] = m;
    // Targets name which selection to set; "c" (or the default) is the
    // clipboard. A primary-selection-only write has nowhere to go here.
    if (targets && !targets.includes("c")) continue;
    if (payload === "?" || payload.length > MAX_CLIPBOARD_B64) continue;
    try {
      const bytes = Uint8Array.from(atob(payload), (c) => c.charCodeAt(0));
      // Drop one trailing newline. Pasting into a shell runs whatever ends in
      // one, and nothing can see that a remote just set the clipboard, so a
      // hostile host could otherwise plant a command that executes on paste.
      text = new TextDecoder().decode(bytes).replace(/\r?\n$/, "");
    } catch {
      // Not valid base64: ignore rather than paste garbage.
    }
  }
  return { text, carry: pendingTail(buf, end) };
}

// The last window/icon title set in a chunk via OSC 0 or OSC 2, or undefined.
// xterm's onTitleChange follows the same sequences for mounted terminals.
export function terminalTitleFromOutput(data: string): string | undefined {
  let title: string | undefined;
  const re = /\x1b\](?:0|2);([^\x07\x1b]*)(?:\x07|\x1b\\)/g;
  for (let m = re.exec(data); m; m = re.exec(data)) title = m[1];
  return title;
}
