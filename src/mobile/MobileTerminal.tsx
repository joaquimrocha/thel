import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ArrowDown, ArrowLeft, Check, ChevronDown, ImagePlus } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { showImages } from "../lib/terminalImages";
import { TERMINAL_SCHEMES, DEFAULT_SCHEME, type TerminalSchemeId } from "@/lib/schemes";
import { arrow, bufferText, ctrlSequence, homeEnd, PAGE_DOWN, PAGE_UP, reconnectBudget, textEdit, withCtrl } from "./keys";
import { attachUrl } from "./api";
import { CommandsSheet } from "./Commands";
import { Dot } from "./Dot";
import type { Look, PageLauncher, PageTab } from "./sessions";

function schemeOf(look?: Look | null) {
  const id = look?.scheme as TerminalSchemeId | undefined;
  return (id && Object.prototype.hasOwnProperty.call(TERMINAL_SCHEMES, id) ? TERMINAL_SCHEMES[id] : TERMINAL_SCHEMES[DEFAULT_SCHEME]).theme;
}

/** Ctrl off, on for the next key, or on until tapped again. */
type CtrlMode = "off" | "once" | "lock";

/** How the server ends a socket (see End in web.rs). */
type End = { exited: number | null } | { error: string } | { lost: string };

const FONT_SIZE = 13;
const PANE_FONT_SIZE = 14;
const MIN_FONT_SIZE = 8;
const MAX_FONT_SIZE = 24;
const FONT_SIZE_KEY = "thel.fontSize";
// Key repeat, about a desktop's default delay and rate.
const REPEAT_AFTER_MS = 400;
const REPEAT_EVERY_MS = 50;
// A connection that takes longer than this shows as down. Shorter ones, as
// on every page load, would only flash the notice.
const DOWN_AFTER_MS = 1000;

/** The phone terminal's font size this browser keeps, within bounds. */
function storedFontSize(): number {
  try {
    const n = Number(localStorage.getItem(FONT_SIZE_KEY));
    return n >= MIN_FONT_SIZE && n <= MAX_FONT_SIZE ? n : FONT_SIZE;
  } catch {
    return FONT_SIZE;
  }
}

/** On a touch screen, takes the on-screen keyboard's typing from `t`.
 *
 * xterm.js reads it from a hidden text box that keeps everything typed, and
 * assumes the keyboard only ever adds at its end. Android keyboards rewrite
 * words already there, to correct them or put in a suggestion, and xterm
 * then sends the wrong part of the box, old lines included. Here each change
 * to the box goes out as the edit that makes it: DELs, then the new text.
 * `forget` empties the box once something else is sent, such as Enter, a
 * key bar key or a Ctrl combo, since the box then no longer matches the
 * line. Null on a
 * screen with a mouse, where xterm's own handling is kept. */
function touchKeyboard(el: HTMLElement, t: Terminal, type: (data: string) => void) {
  const box = t.textarea;
  if (!box || !window.matchMedia("(pointer: coarse)").matches) return null;
  let sent = "";
  let composing = false;
  // A key with a real key code, from a hardware keyboard, is typed by xterm
  // on its own; the text box only catches up.
  let keyed = false;
  const sync = () => {
    const edit = textEdit(sent, box.value);
    sent = box.value;
    if (edit && !keyed) type(edit);
    keyed = false;
  };
  // Capturing on the parent runs before xterm's listeners on the box, and
  // stops the event before it reaches them.
  const on: [string, (e: Event) => void][] = [
    ["compositionstart", () => ((composing = true), (keyed = false))],
    ["compositionupdate", () => {}],
    ["compositionend", () => ((composing = false), sync())],
    ["input", sync],
  ];
  const handlers = on.map(([name, f]) => {
    const h = (e: Event) => {
      if (e.target !== box) return;
      e.stopPropagation();
      f(e);
    };
    el.addEventListener(name, h, true);
    return [name, h] as const;
  });
  // 229 is what a keydown carries while a keyboard app composes text. xterm
  // must not see it: it would read the text box on its own after it, and
  // send the same letters again.
  const onKey = (e: KeyboardEvent) => {
    if (e.target !== box) return;
    const composed = e.keyCode === 229 || e.isComposing;
    keyed = !composed;
    if (composed) e.stopPropagation();
  };
  // Its text, if any, came before its keyup; a key that typed none must not
  // swallow the keyboard app's next text.
  const onKeyUp = () => (keyed = false);
  el.addEventListener("keydown", onKey, true);
  el.addEventListener("keyup", onKeyUp, true);
  handlers.push(["keydown", onKey as (e: Event) => void], ["keyup", onKeyUp]);
  let refocusing = false;
  return {
    forget: () => {
      // The keyboard app would go on composing the old word; leaving the
      // box ends that.
      if (composing) {
        composing = false;
        refocusing = true;
        box.blur();
        box.focus();
        refocusing = false;
      }
      box.value = "";
      sent = "";
    },
    /** Whether forget is moving the focus, whose reports the program must
     * not get. */
    refocusing: () => refocusing,
    dispose: () => handlers.forEach(([name, h]) => el.removeEventListener(name, h, true)),
  };
}

function endMessage(end: End): string {
  if ("exited" in end) return end.exited === null ? "The program ended." : `The program ended with status ${end.exited}.`;
  if ("error" in end) return end.error;
  return "This terminal prints faster than the connection carries it.";
}

/** One terminal: full screen with the keys a phone keyboard lacks, or, as
 * a `pane` of a desktop browser's layout, just the terminal, drawn with the
 * window's `look`. */
export function MobileTerminal({
  id,
  name,
  session,
  tabs = [],
  launchers = [],
  banner,
  profileMenu,
  onBack,
  pane = false,
  look,
  onUpload,
}: {
  id: string;
  /** The tab's and its session's names, for the header, when known. */
  name?: string;
  session?: string;
  /** The session's running tabs, to switch to from the header. */
  tabs?: PageTab[];
  /** thel's launchers, for the commands sheet. */
  launchers?: PageLauncher[];
  /** Shown over the bottom of the terminal, just above the key bar. */
  banner?: React.ReactNode;
  /** Shown in the header next to Back, such as the profile picker. */
  profileMenu?: React.ReactNode;
  onBack: () => void;
  pane?: boolean;
  look?: Look | null;
  /** Sends an image for thel to paste the path of into this terminal. No
   * onUpload hides the photo button. */
  onUpload?: (image: File) => Promise<void>;
}) {
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const send = useRef<(data: string) => void>(() => {});
  const [ctrl, setCtrl] = useState<CtrlMode>("off");
  const ctrlRef = useRef<CtrlMode>("off");
  const [ended, setEnded] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [selecting, setSelecting] = useState<{ text: string; at: number } | null>(null);
  // Whether the terminal shows history rather than its latest output.
  const [scrolledUp, setScrolledUp] = useState(false);
  const selectBox = useRef<HTMLPreElement>(null);
  const [commands, setCommands] = useState(false);
  const [uploadNote, setUploadNote] = useState<string | null>(null);
  const photo = useRef<HTMLInputElement>(null);
  const upload = async (image: File) => {
    setUploadNote("Sending the image…");
    try {
      await onUpload!(image);
      setUploadNote(null);
    } catch (e) {
      setUploadNote(`Couldn't send it: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const [switching, setSwitching] = useState(false);
  const [fn, setFn] = useState(false);
  const [down, setDown] = useState<string | null>(null);
  // False while another screen, such as thel's window, gave the terminal its
  // size. Coming back to the page takes it back.
  const [fits, setFits] = useState(true);
  const claim = useRef(() => {});
  const [copied, setCopied] = useState<boolean | null>(null);
  const [fontSize, setFontSize] = useState(storedFontSize);
  // What a terminal made again, after Retry, starts with.
  const fontSizeRef = useRef(fontSize);
  const refitRef = useRef<() => void>(() => {});
  const copiedTimer = useRef<ReturnType<typeof setTimeout>>();

  const toggleCtrl = (to: CtrlMode) => {
    ctrlRef.current = to;
    setCtrl(to);
  };

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const t = new Terminal({
      fontSize: pane ? (look?.fontSize ?? PANE_FONT_SIZE) : fontSizeRef.current,
      fontFamily: `${pane && look?.fontFamily ? `${look.fontFamily}, ` : ""}ui-monospace, Menlo, monospace, "thel Symbols"`,
      theme: schemeOf(look),
      scrollback: 2000,
    });
    const fit = new FitAddon();
    t.loadAddon(fit);
    t.open(el);
    try {
      // Each row a scroll passes redraws the screen; the GPU does it in a
      // fraction of the time the DOM renderer takes on a phone.
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      t.loadAddon(webgl);
    } catch {
      // Without WebGL the DOM renderer draws.
    }
    showImages(t);
    fit.fit();
    term.current = t;

    const encoder = new TextEncoder();
    let ws: WebSocket | null = null;
    let done = false;
    const allow = reconnectBudget();
    let downTimer: ReturnType<typeof setTimeout> | undefined;
    let opened = false;

    const connect = () => {
      t.reset();
      const sock = new WebSocket(attachUrl(id, t.cols, t.rows));
      sock.binaryType = "arraybuffer";
      clearTimeout(downTimer);
      downTimer = setTimeout(() => setDown(opened ? "Reconnecting… Keys typed now are not sent." : "Connecting…"), DOWN_AFTER_MS);
      // The terminal may have been refit while the socket was connecting.
      sock.onopen = () => {
        clearTimeout(downTimer);
        setDown(null);
        opened = true;
        sock.send(JSON.stringify({ cols: t.cols, rows: t.rows }));
      };
      let end: End | null = null;
      setFits(true);
      sock.onmessage = (e) => {
        if (typeof e.data !== "string") t.write(new Uint8Array(e.data as ArrayBuffer));
        else {
          const m = JSON.parse(e.data) as End | { fits: boolean };
          if ("fits" in m) setFits(m.fits);
          else end = m;
        }
      };
      sock.onclose = () => {
        if (done || ws !== sock) return;
        ws = null;
        clearTimeout(downTimer);
        setDown(null);
        if (end && !("lost" in end)) {
          done = true;
          setEnded(endMessage(end));
        } else if (document.visibilityState === "visible") {
          if (allow()) connect();
          else {
            done = true;
            setEnded(end ? endMessage(end) : "Lost the connection to thel.");
          }
        }
      };
      ws = sock;
    };

    // Each piece of input goes in its own message: the daemon tells a
    // terminal query's reply from typed keys one message at a time.
    const raw = (data: string) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(encoder.encode(data));
    };
    claim.current = () => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ use: true }));
    };
    const ctrled = (d: string) => {
      // Focus reports come from xterm on a refocus, not from the user.
      if (ctrlRef.current === "off" || d === "\x1b[I" || d === "\x1b[O") return d;
      if (ctrlRef.current === "once") toggleCtrl("off");
      return withCtrl(d);
    };
    // Typing here skips xterm's input path, which is what scrolls to the
    // bottom on input.
    const keyboard = touchKeyboard(el, t, (d) => {
      t.scrollToBottom();
      const out = ctrled(d);
      raw(out);
      // The box holds the letter, the line doesn't.
      if (out !== d) keyboard?.forget();
    });
    send.current = (data) => {
      keyboard?.forget();
      raw(data);
    };
    const onData = t.onData((d) => {
      if (!keyboard?.refocusing()) send.current(ctrled(d));
    });
    // On a desktop browser Ctrl+Shift+C copies the selection and
    // Ctrl+Shift+V pastes, as in thel's window: the browser's paste event
    // reaches the terminal, and plain Ctrl+C stays an interrupt.
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown" || !e.ctrlKey || !e.shiftKey) return true;
      if (e.code === "KeyC") {
        const text = t.getSelection();
        if (text) void navigator.clipboard?.writeText(text).catch(() => {});
        e.preventDefault();
        return false;
      }
      return e.code !== "KeyV";
    });
    const onBinary = t.onBinary((d) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(Uint8Array.from(d, (c) => c.charCodeAt(0)));
    });

    let size = `${t.cols}x${t.rows}`;
    const refit = () => {
      fit.fit();
      const now = `${t.cols}x${t.rows}`;
      if (now === size) return;
      size = now;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ cols: t.cols, rows: t.rows }));
    };
    refitRef.current = refit;
    const observer = new ResizeObserver(refit);
    const stopTouchScroll = touchScroll(el, t);
    const where = () => setScrolledUp(t.buffer.active.viewportY < t.buffer.active.baseY);
    const onScroll = t.onScroll(where);
    const onWrite = t.onWriteParsed(where);
    observer.observe(el);

    // A hidden page lets go of the terminal, so its size stops holding the
    // terminal small in thel's window, and takes it back when shown.
    const onVisible = () => {
      if (done) return;
      if (document.visibilityState === "hidden") {
        const sock = ws;
        ws = null;
        sock?.close();
      } else if (!ws) connect();
    };
    document.addEventListener("visibilitychange", onVisible);

    connect();
    return () => {
      done = true;
      clearTimeout(downTimer);
      document.removeEventListener("visibilitychange", onVisible);
      observer.disconnect();
      stopTouchScroll();
      onScroll.dispose();
      onWrite.dispose();
      onData.dispose();
      onBinary.dispose();
      keyboard?.dispose();
      ws?.close();
      t.dispose();
      term.current = null;
    };
  }, [id, attempt, pane]);

  const zoom = (by: number) => {
    const n = Math.min(MAX_FONT_SIZE, Math.max(MIN_FONT_SIZE, fontSizeRef.current + by));
    fontSizeRef.current = n;
    setFontSize(n);
    if (term.current) {
      term.current.options.fontSize = n;
      refitRef.current();
    }
    try {
      localStorage.setItem(FONT_SIZE_KEY, String(n));
    } catch {
      // Without storage the size lasts until the page closes.
    }
  };

  const fitted = useVisibleArea();

  const scheme = look?.scheme;
  useEffect(() => {
    if (term.current) term.current.options.theme = schemeOf(look);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the scheme id is what matters
  }, [scheme]);

  // A desktop pane follows the window's font; the phone keeps its own size.
  const paneFont = pane ? look?.fontSize : undefined;
  const paneFamily = pane ? look?.fontFamily : undefined;
  useEffect(() => {
    const t = term.current;
    if (!t || !pane) return;
    t.options.fontSize = paneFont ?? PANE_FONT_SIZE;
    t.options.fontFamily = `${paneFamily ? `${paneFamily}, ` : ""}ui-monospace, Menlo, monospace, "thel Symbols"`;
    refitRef.current();
  }, [pane, paneFont, paneFamily]);

  // Ctrl applies to the key bar's keys too, as to typed ones.
  const press = (data: string | (() => string)) => {
    let seq = typeof data === "string" ? data : data();
    if (ctrlRef.current !== "off") {
      seq = ctrlSequence(seq);
      if (ctrlRef.current === "once") toggleCtrl("off");
    }
    send.current(seq);
    term.current?.scrollToBottom();
  };
  const key = (data: string | (() => string)) => ({
    // Keep the focus, and so the keyboard, on the terminal.
    onPointerDown: (e: React.PointerEvent) => e.preventDefault(),
    onClick: () => press(data),
  });
  const repeat = useRef<{ wait?: ReturnType<typeof setTimeout>; every?: ReturnType<typeof setInterval>; byPointer?: boolean }>({});
  const stopRepeat = () => {
    clearTimeout(repeat.current.wait);
    clearInterval(repeat.current.every);
  };
  useEffect(() => stopRepeat, []);
  // Sends on press, then repeats while held; the click that ends a press
  // sends nothing more. A click with no press, from a keyboard, sends once.
  const repeatingKey = (data: () => string) => ({
    onPointerDown: (e: React.PointerEvent) => {
      e.preventDefault();
      stopRepeat();
      press(data);
      repeat.current.byPointer = true;
      repeat.current.wait = setTimeout(() => {
        repeat.current.every = setInterval(() => press(data), REPEAT_EVERY_MS);
      }, REPEAT_AFTER_MS);
    },
    onClick: () => {
      if (repeat.current.byPointer) repeat.current.byPointer = false;
      else press(data);
    },
    onPointerUp: stopRepeat,
    onPointerLeave: stopRepeat,
    onPointerCancel: stopRepeat,
  });

  // xterm.js has no touch selection, so Select shows the terminal's text
  // as page text, where the phone's own selection and Copy work.
  const startSelecting = () => {
    const t = term.current;
    if (!t) return;
    const buf = t.buffer.active;
    t.blur();
    setSelecting({ text: bufferText(buf), at: buf.length ? buf.viewportY / buf.length : 1 });
  };
  useLayoutEffect(() => {
    const el = selectBox.current;
    if (el && selecting) el.scrollTop = selecting.at * el.scrollHeight;
  }, [selecting]);
  const appCursor = () => term.current?.modes.applicationCursorKeysMode ?? false;

  useEffect(() => {
    if (fits) return;
    const back = () => document.visibilityState === "visible" && claim.current();
    window.addEventListener("focus", back);
    document.addEventListener("visibilitychange", back);
    return () => {
      window.removeEventListener("focus", back);
      document.removeEventListener("visibilitychange", back);
    };
  }, [fits]);
  const fitNote = !fits && !ended && (
    <p role="status" className="absolute left-2 top-2 z-10 flex items-center gap-2 rounded bg-background/90 px-2 py-1 text-xs text-muted-foreground">
      Sized for another screen
      <button className="rounded border border-border px-2 py-0.5 text-foreground active:bg-muted" onClick={() => claim.current()}>
        Use this size
      </button>
    </p>
  );
  const note = down ?? uploadNote;
  const downNote = note && !ended && (
    <p role="status" className="absolute right-2 top-2 rounded bg-background/90 px-2 py-1 text-xs text-muted-foreground" onClick={() => setUploadNote(null)}>
      {note}
    </p>
  );
  const endedBox = ended && (
    <div className="absolute inset-x-0 bottom-0 space-y-2 border-t border-border bg-background/95 p-3 text-sm">
      <p>{ended}</p>
      <div className="flex gap-2">
        {!pane && (
          <button className="rounded border border-border px-3 py-1" onClick={onBack}>
            Back
          </button>
        )}
        <button
          className="rounded border border-border px-3 py-1"
          onClick={() => {
            setEnded(null);
            setAttempt((a) => a + 1);
          }}
        >
          Try again
        </button>
      </div>
    </div>
  );
  if (pane)
    return (
      <div
        className="relative h-full min-h-0 w-full"
        style={{ background: schemeOf(look).background }}
        // A blur and refocus only brings back a touch keyboard; with a mouse
        // it would send the program a focus-out and focus-in per click.
        onClick={() => {
          const t = term.current;
          if (!t) return;
          if (matchMedia("(pointer: coarse)").matches) showKeyboard(t);
          else t.focus();
        }}
      >
        <div ref={box} className="absolute inset-0 p-1" />
        {downNote}
        {fitNote}
        {endedBox}
      </div>
    );

  return (
    <div
      className={`flex flex-col bg-background text-foreground ${fitted ? "" : "h-dvh pb-[env(safe-area-inset-bottom)]"}`}
      style={fitted}
    >
      <header className="flex items-center gap-2 border-b border-border px-2 pb-1 pt-[max(0.25rem,env(safe-area-inset-top))]">
        <button aria-label="Back to the list" className="rounded p-2 active:bg-muted" onClick={onBack}>
          <ArrowLeft className="h-5 w-5" />
        </button>
        {profileMenu}
        <button
          aria-haspopup="dialog"
          disabled={tabs.length < 2}
          className="flex min-w-0 flex-1 items-center gap-1 rounded px-1 py-1 text-left text-sm active:bg-muted disabled:active:bg-transparent"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => setSwitching(true)}
        >
          <span className="min-w-0 truncate">
            {name || "Terminal"}
            {session && <span className="text-muted-foreground"> · {session}</span>}
          </span>
          {tabs.length > 1 && <ChevronDown className="size-4 shrink-0 text-muted-foreground" />}
        </button>
        {onUpload && (
          <>
            <button
              aria-label="Send an image"
              className="rounded px-2 py-1 active:bg-muted"
              onPointerDown={(e) => e.preventDefault()}
              onClick={() => photo.current?.click()}
            >
              <ImagePlus className="size-4" />
            </button>
            <input
              ref={photo}
              type="file"
              accept="image/png,image/jpeg,image/gif,image/webp"
              className="hidden"
              aria-hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (f) void upload(f);
              }}
            />
          </>
        )}
        <button
          aria-label="Smaller text"
          disabled={fontSize <= MIN_FONT_SIZE}
          className="rounded px-2 py-1 text-xs active:bg-muted disabled:opacity-40"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => zoom(-1)}
        >
          A−
        </button>
        <button
          aria-label="Larger text"
          disabled={fontSize >= MAX_FONT_SIZE}
          className="rounded px-2 py-1 text-base active:bg-muted disabled:opacity-40"
          onPointerDown={(e) => e.preventDefault()}
          onClick={() => zoom(1)}
        >
          A+
        </button>
      </header>
      <div className="relative min-h-0 flex-1">
        <div ref={box} className="absolute inset-0 p-1" />
        {selecting && (
          <pre
            ref={selectBox}
            aria-label="Terminal text"
            className="absolute inset-0 select-text overflow-auto whitespace-pre-wrap break-all p-1"
            style={{
              background: schemeOf(look).background,
              color: schemeOf(look).foreground,
              fontFamily: term.current?.options.fontFamily,
              fontSize,
              WebkitUserSelect: "text",
            }}
          >
            {selecting.text}
          </pre>
        )}
        {downNote}
        {fitNote}
        {endedBox}
        {scrolledUp && !selecting && (
          <button
            aria-label="Jump to the latest output"
            className={`absolute right-3 rounded-full border border-border bg-muted p-2 shadow active:opacity-70 ${banner ? "bottom-16" : "bottom-3"}`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => term.current?.scrollToBottom()}
          >
            <ArrowDown className="size-5" />
          </button>
        )}
        {banner && <div className="absolute inset-x-2 bottom-1">{banner}</div>}
      </div>
      {selecting ? (
        <div className="flex items-center gap-2 border-t border-border p-1 text-sm">
          <span className="flex-1 px-2 text-muted-foreground">
            {copied === null ? "Press and hold to select, then Copy." : copied ? "Copied." : "This browser can't copy it here."}
          </span>
          <KeyButton
            onClick={() => {
              void copyAll(selecting.text, selectBox.current).then((ok) => {
                setCopied(ok);
                clearTimeout(copiedTimer.current);
                copiedTimer.current = setTimeout(() => setCopied(null), 2000);
              });
            }}
          >
            Copy all
          </KeyButton>
          <KeyButton onClick={() => setSelecting(null)}>Done</KeyButton>
        </div>
      ) : (
        <div className="grid grid-cols-6 gap-1 border-t border-border p-1 font-mono text-sm [@media(orientation:landscape)_and_(max-height:500px)]:grid-cols-12 [@media(orientation:landscape)_and_(max-height:500px)]:[&>button]:py-1">
          {fn ? (
            <>
              <KeyButton {...key(() => homeEnd("home", appCursor()))}>Home</KeyButton>
              <KeyButton {...key(() => homeEnd("end", appCursor()))}>End</KeyButton>
              <KeyButton {...key(PAGE_UP)}>PgUp</KeyButton>
              <KeyButton {...key(PAGE_DOWN)}>PgDn</KeyButton>
              <KeyButton {...key("|")}>|</KeyButton>
              <KeyButton {...key("~")}>~</KeyButton>
            </>
          ) : (
            <>
              <KeyButton {...key("\x1b")}>Esc</KeyButton>
              <KeyButton {...key("\t")}>Tab</KeyButton>
              <KeyButton
                aria-pressed={ctrl !== "off"}
                aria-label={ctrl === "lock" ? "Ctrl, locked" : "Ctrl"}
                className={ctrl === "lock" ? "bg-primary text-primary-foreground underline" : ctrl === "once" ? "bg-primary text-primary-foreground" : ""}
                onPointerDown={(e) => e.preventDefault()}
                onClick={() => toggleCtrl(ctrl === "off" ? "once" : ctrl === "once" ? "lock" : "off")}
              >
                Ctrl
              </KeyButton>
              <KeyButton {...key("\x03")}>^C</KeyButton>
              <KeyButton onClick={startSelecting}>Select</KeyButton>
              <KeyButton onClick={() => setCommands(true)}>Cmds</KeyButton>
            </>
          )}
          <KeyButton
            aria-pressed={fn}
            aria-label="Fn, more keys"
            className={fn ? "bg-primary text-primary-foreground" : ""}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => setFn(!fn)}
          >
            Fn
          </KeyButton>
          <KeyButton aria-label="Left" {...repeatingKey(() => arrow("left", appCursor()))}>←</KeyButton>
          <KeyButton aria-label="Down" {...repeatingKey(() => arrow("down", appCursor()))}>↓</KeyButton>
          <KeyButton aria-label="Up" {...repeatingKey(() => arrow("up", appCursor()))}>↑</KeyButton>
          <KeyButton aria-label="Right" {...repeatingKey(() => arrow("right", appCursor()))}>→</KeyButton>
          <KeyButton {...key("\r")}>Enter</KeyButton>
        </div>
      )}
      <Dialog open={switching} onOpenChange={setSwitching}>
        <DialogContent
          className="max-w-sm gap-3 rounded-lg"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            term.current?.focus();
          }}
        >
          <DialogTitle>{session ?? "Tabs"}</DialogTitle>
          <div className="-mx-2 flex flex-col">
            {tabs.map((t) => (
              <button
                key={t.id}
                aria-current={t.id === id}
                className="flex items-center gap-3 rounded px-2 py-3 text-left text-base active:bg-muted"
                onClick={() => {
                  setSwitching(false);
                  if (t.id !== id) location.replace(`#/t/${encodeURIComponent(t.id)}`);
                }}
              >
                <Check className={t.id === id ? "size-4 shrink-0" : "size-4 shrink-0 opacity-0"} />
                <span className="min-w-0 flex-1 truncate">{t.name || "Terminal"}</span>
                <Dot large state={t.dot} />
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <CommandsSheet
        open={commands}
        onOpenChange={setCommands}
        launchers={launchers}
        onSend={(c, run) => {
          term.current?.paste(c);
          if (run) send.current("\r");
          term.current?.scrollToBottom();
        }}
        onClosed={() => term.current?.focus()}
      />
    </div>
  );
}

// Less than this between the window and the visible area is browser
// chrome, not a keyboard.
const KEYBOARD_MIN_PX = 80;

// The tallest visible area seen at the current width: the page with no
// keyboard. Chrome shrinks the whole window for its keyboard, so comparing
// with the window's height alone can't tell.
let tallest = { width: 0, height: 0 };
function keyboardShown(): boolean {
  const height = window.visualViewport?.height ?? window.innerHeight;
  if (window.innerWidth !== tallest.width) tallest = { width: window.innerWidth, height: 0 };
  tallest.height = Math.max(tallest.height, height);
  return height < tallest.height - KEYBOARD_MIN_PX;
}
if (typeof window !== "undefined") {
  keyboardShown();
  window.visualViewport?.addEventListener("resize", keyboardShown);
}

/** Focuses `t` and brings back an on-screen keyboard the user put away.
 * Hiding the keyboard leaves the terminal focused, and focusing it again
 * then does nothing, so a hidden keyboard costs a blur first. Only when
 * hidden: the blur would make an open keyboard flicker. */
function showKeyboard(t: Terminal) {
  const box = t.textarea;
  if (box && document.activeElement === box && !keyboardShown()) box.blur();
  t.focus();
}

/** Keeps the terminal and its keys above the on-screen keyboard where the
 * browser lays the page out under it, as Safari does: Chrome resizes the
 * page itself (interactive-widget in mobile.html). Returns the style that
 * fits the visible area, or undefined while no keyboard covers the page. */
function useVisibleArea(): React.CSSProperties | undefined {
  const [area, setArea] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!vv) return;
    const fit = () =>
      // A pinch zoom shrinks the visible area too, but is no keyboard.
      setArea(
        Math.abs(vv.scale - 1) < 0.01 && window.innerHeight - vv.height > KEYBOARD_MIN_PX
          ? { top: vv.offsetTop, height: vv.height }
          : null,
      );
    fit();
    vv.addEventListener("resize", fit);
    vv.addEventListener("scroll", fit);
    return () => {
      vv.removeEventListener("resize", fit);
      vv.removeEventListener("scroll", fit);
    };
  }, []);
  return area ? { position: "fixed", left: 0, right: 0, top: area.top, height: area.height } : undefined;
}

/** Copies `text` with the clipboard API, which only a secure page (HTTPS
 * or this computer) has, or else by selecting `shown` and the older copy
 * command. Resolves whether it worked. */
async function copyAll(text: string, shown: HTMLElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    if (!shown) return false;
    const range = document.createRange();
    range.selectNodeContents(shown);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    // Deprecated, but the only copy a plain-HTTP page has.
    return document.execCommand("copy");
  }
}

/**
 * Scrolls the terminal with the finger, and keeps it scrolling after a
 * swipe, slowing to a stop, as a page does. Replaces xterm.js's own touch
 * scrolling, which rounds each move to whole rows and drops the rest, so a
 * slow drag barely moves, and which stops dead when the finger lifts.
 * Touch does not scroll while the program reads the mouse.
 * Returns a function that removes the listeners.
 */
function touchScroll(el: HTMLElement, t: Terminal): () => void {
  const scrolls = () => t.modes.mouseTrackingMode === "none";
  let samples: { y: number; t: number }[] = [];
  let lastY = 0;
  let startY = 0;
  let started = false;
  let dragged = false;
  // How far, in pixels from 0 to under a row, the screen sits above the
  // top row xterm.js shows. xterm.js only scrolls by whole rows, so the
  // part of a row is drawn by moving its screen.
  let rest = 0;
  let frame = 0;
  // When the last fling or settle frame ran.
  let animated = 0;
  const stop = () => cancelAnimationFrame(frame);
  const screen = () => el.querySelector<HTMLElement>(".xterm-screen");
  const rowHeight = () => (screen()?.clientHeight ?? 0) / t.rows || 16;
  if (t.element) t.element.style.overflow = "hidden";
  el.style.touchAction = "none";
  const first = screen();
  if (first) first.style.willChange = "transform";
  const paint = () => {
    const s = screen();
    if (s) s.style.transform = rest ? `translateY(${-rest}px)` : "";
  };
  // xterm.js draws scrolled rows in a later frame; moving the screen before
  // then shows the old rows a row off.
  let drawing = false;
  const rendered = t.onRender(() => {
    if (drawing) paint();
    drawing = false;
  });
  // Scrolls by `px`, + down, and says whether the terminal could move.
  const scroll = (px: number) => {
    const h = rowHeight();
    rest += px;
    // The 0.01 keeps a float error from leaving the screen a row short.
    const rows = Math.floor((rest + 0.01) / h);
    rest = Math.max(0, rest - rows * h);
    const b = t.buffer.active;
    const at = b.viewportY;
    if (rows) t.scrollLines(rows);
    const moved = at + rows >= 0 && b.viewportY < b.baseY;
    if (!moved) rest = 0;
    if (b.viewportY !== at) drawing = true;
    if (!drawing) paint();
    return moved;
  };
  // Eases the screen to the nearest whole row.
  const settle = () => {
    const step = () => {
      animated = performance.now();
      const to = rest > rowHeight() / 2 ? rowHeight() : 0;
      const d = to - rest;
      if (Math.abs(d) < 0.5) return void scroll(d);
      scroll(d * 0.35);
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
  };
  const onStart = (e: TouchEvent) => {
    stop();
    lastY = startY = e.touches[0].pageY;
    started = false;
    // A touch that stops a fling is no tap.
    dragged = performance.now() - animated < 100;
    // Chrome holds back the moves of a touch it may scroll until the
    // finger passes its slop, which made a drag slow to start. Taking the
    // touch also takes its click, so onEnd focuses on a tap.
    if (scrolls() && e.touches.length === 1 && e.cancelable) e.preventDefault();
    samples = [{ y: lastY, t: e.timeStamp }];
  };
  const onMove = (e: TouchEvent) => {
    if (!scrolls() || e.touches.length !== 1) return;
    const y = e.touches[0].pageY;
    // A browser that held back the first moves, up to its touch slop,
    // gives them at once; the drag starts from the finger instead.
    if (started) scroll(lastY - y);
    started = true;
    dragged ||= Math.abs(y - startY) > 10;
    lastY = y;
    samples.push({ y, t: e.timeStamp });
    // Only the last 50 ms of the swipe sets its speed: a flick speeds up
    // to the end, and an older move would slow the fling.
    while (samples.length > 2 && e.timeStamp - samples[0].t > 50) samples.shift();
    // Also keeps the page from scrolling or reloading on a pull at the top.
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
  };
  const onEnd = (e: TouchEvent) => {
    if (!dragged) {
      showKeyboard(t);
      if (scrolls()) settle();
      return;
    }
    // A finger that stopped before lifting doesn't fling.
    const from = samples[0];
    const last = samples[samples.length - 1];
    if (!from || e.timeStamp - last.t > 100 || last.t === from.t || !scrolls()) return settle();
    let v = (from.y - last.y) / (last.t - from.t); // px per ms, + scrolls down
    if (Math.abs(v) < 0.3) return settle();
    let then = performance.now();
    const step = (now: number) => {
      animated = now;
      // The first frame can have begun before the finger lifted.
      const dt = Math.min(Math.max(now - then, 0), 50);
      then = now;
      if (!scroll(v * dt)) return;
      v *= Math.pow(0.998, dt); // iOS's deceleration: half the speed every 350 ms
      if (Math.abs(v) > 0.02) frame = requestAnimationFrame(step);
      else settle();
    };
    frame = requestAnimationFrame(step);
  };
  const passive = { capture: true, passive: true };
  const active = { capture: true, passive: false };
  el.addEventListener("touchstart", onStart, active);
  el.addEventListener("touchmove", onMove, active);
  el.addEventListener("touchend", onEnd, passive);
  el.addEventListener("touchcancel", settle, passive);
  return () => {
    stop();
    rendered.dispose();
    el.removeEventListener("touchstart", onStart, active);
    el.removeEventListener("touchmove", onMove, active);
    el.removeEventListener("touchend", onEnd, passive);
    el.removeEventListener("touchcancel", settle, passive);
  };
}

function KeyButton({ className = "", ...props }: React.ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      className={`min-w-11 shrink-0 touch-manipulation select-none rounded bg-muted px-2 py-2 [-webkit-touch-callout:none] active:opacity-70 ${className}`}
      onContextMenu={(e) => e.preventDefault()}
      {...props}
    />
  );
}
