import { memo, useEffect, useRef, useState, type CSSProperties } from "react";
import { flushSync } from "react-dom";
import { Terminal, type IDisposable, type IMarker } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { SearchAddon } from "@xterm/addon-search";
import { showImages } from "../lib/terminalImages";
import { CaseSensitive, ChevronDown, ChevronUp, Loader2, Regex, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { registerTerminal, unregisterTerminal } from "@/lib/automation";
import { registerTerminalActions } from "@/lib/actions";
import {
  createSession,
  writeSession,
  resizeSession,
  claimSize,
  closeSession,
  openUrl,
} from "@/lib/pty";
import {
  useSessions,
  broadcastPeers,
  sessionTerminals,
  findTerminal,
  terminalEnv,
  terminalMachine,
  terminalDisplayTitle,
  layoutLeafIds,
  type FindFlags,
  type Terminal as TerminalTab,
} from "@/store/sessions";
import { ActionTooltip } from "./ActionTooltip";
import { machineLost, retryMachine, useMachineLinks } from "@/store/machineLinks";
import { useUI } from "@/store/ui";
import { onSplitDragEnd, splitDragging } from "@/lib/splitDrag";
import { agentEvent, agentGone, notify, useNotifications } from "@/store/notifications";
import { markInput, clearActivity } from "@/lib/activity";
import {
  createTerminalActivity,
  AGENT_QUIET_MS,
  type TerminalActivity,
} from "@/lib/termActivity";
import { noteWindowTyped, pageDriving } from "@/lib/pageDriving";
import { appFocused, onFocusGained } from "@/lib/focus";
import { isMac } from "@/lib/platform";
import { findPaths, isMarkdown, linkRange, openPath, urlElsewhere, wrappedLine } from "@/lib/pathLinks";
import { findHints, type Hint, type WrappedLine } from "@/lib/hints";
import {
  copyText,
  createClipboardSink,
  pasteText,
  pasteRunsLines,
  bufferText,
  dedent,
  paragraphs,
  clipboardFiles,
  shellQuote,
} from "@/lib/clipboard";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { comboMatches } from "@/lib/keymap";
import { lastOutputRange, promptTarget } from "@/lib/promptNav";
import { effectiveCombo, shortcutLabel } from "@/store/keybindings";
import { usePrefs } from "@/store/prefs";
import { toast } from "sonner";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from "@/components/ui/context-menu";
import {
  contrastRatio,
  findDecorations,
  terminalScheme,
  loadTerminalFont,
  terminalFontFamily,
  zoomedFontSize,
} from "@/lib/theme";
import { hasVisibleOutput, progressFromOsc9 } from "@/lib/ansi";
import {
  step as copyModeStep,
  selection as copyModeSelection,
  type CopyModeState,
  type Grid,
} from "@/lib/copyMode";

// A Markdown path opens in thel's viewer; Shift sends it where other files go.
const markdownHint = () =>
  `${isMac ? "⌘-click" : "Ctrl+click"} to view, with Shift in the ${usePrefs.getState().editorCommand ? "editor" : "default app"}`;

type CopyMode = "raw" | "dedent" | "paragraph";

// Spelled out beside a hovered link: the underline alone would suggest a plain
// click opens it, which is exactly what it no longer does.
const OPEN_LINK_HINT = isMac ? "⌘-click to open" : "Ctrl+click to open";

interface LinkBadge {
  url: string;
  style: CSSProperties;
  // A Markdown path, which a click shows in thel's viewer.
  markdown?: boolean;
}

// Space between the badge and the hovered row, and the badge's height plus
// that space, in px.
const BADGE_GAP = 8;
const BADGE_ROOM = 22 + BADGE_GAP;

// Places a link's target badge on the row above the hovered one, or below it
// when there is no room above, so it covers only the line next to the link and
// never the prompt at the bottom of the pane.
function linkBadge(
  container: HTMLElement,
  rows: number,
  url: string,
  e: MouseEvent,
): LinkBadge {
  const pane = container.getBoundingClientRect();
  const screen = container.querySelector(".xterm-screen")?.getBoundingClientRect() ?? pane;
  const rowH = screen.height / rows;
  const row = Math.min(rows - 1, Math.max(0, Math.floor((e.clientY - screen.top) / rowH)));
  const rowTop = screen.top - pane.top + row * rowH;
  const x = Math.max(4, Math.min(e.clientX - pane.left, pane.width - 256));
  const style: CSSProperties = { left: x, maxWidth: `calc(100% - ${x + 4}px)` };
  if (rowTop >= BADGE_ROOM) style.bottom = pane.height - rowTop + BADGE_GAP;
  else style.top = rowTop + rowH + BADGE_GAP;
  return { url, style };
}

const FIND_ALT = isMac ? "⌥" : "Alt+";
// Matches the search addon highlights and counts. It stops counting there,
// so the bar shows "1000+".
const FIND_LIMIT = 1000;

/** The find bar's "3/12", or "3/1000+" past the count limit. */
function findCounter(index: number, count: number): string {
  if (count === 0) return "0/0";
  const total = count >= FIND_LIMIT ? `${FIND_LIMIT}+` : String(count);
  return index < 0 ? total : `${index + 1}/${total}`;
}

// Actions on the scrollback. A full-screen program has none, so it gets
// their keys instead.
const SCROLLBACK_ACTIONS = new Set(["prev-prompt", "next-prompt", "terminal-scroll-top", "terminal-scroll-bottom"]);

const COPY_TOAST: Record<CopyMode, string> = {
  raw: "Copied",
  dedent: "Copied (no indentation)",
  paragraph: "Copied (as paragraph)",
};

// Transient "Copied" toast after a terminal copy, if the user enabled it.
function notifyCopied(mode: CopyMode) {
  if (usePrefs.getState().copyToasts) {
    toast(COPY_TOAST[mode], {
      duration: 1500,
      // Semi-transparent (! overrides the Toaster's solid bg-popover) so the
      // brief copy confirmation is less obtrusive over terminal output.
      className: "!bg-popover/80 backdrop-blur-sm",
    });
  }
}

// Copy the terminal's selection (optionally dedented), shared by the copy
// shortcut and the right-click menu.
function copyTermSelection(term: Terminal, mode: CopyMode) {
  const sel = term.getSelection();
  if (!sel) return;
  void copyText(
    mode === "dedent" ? dedent(sel) : mode === "paragraph" ? paragraphs(sel) : sel,
  );
  notifyCopied(mode);
}

// Copy everything the terminal holds, leaving any selection as it is.
function copyTermOutput(term: Terminal) {
  void copyText(bufferText(term.buffer.active));
  notifyCopied("raw");
}

// The xterm of each mounted pane, by terminal id, so one pane can paste into
// another.
const mountedTerms = new Map<string, Terminal>();

/** Pastes `text` into terminal `id`: through its xterm while a pane shows
 * it, so a program that asked for bracketed paste gets one, else straight
 * to the terminal. */
export function pasteIntoTerminal(id: string, text: string) {
  const term = mountedTerms.get(id);
  if (term) term.paste(text);
  else writeSession(id, text).catch(() => {});
}

/** Pastes `text` into the pane showing terminal `id` as the paste shortcut
 * would, asking first where a program could run it line by line. Never
 * presses Enter. False when no pane shows that terminal. */
export function pasteCheckedIntoTerminal(id: string, text: string): boolean {
  const term = mountedTerms.get(id);
  if (!term) return false;
  if (pasteChecked(term, text)) term.focus();
  return true;
}

// How many lines above the bottom each unmounted terminal was scrolled, by
// terminal id. Only the shown tab is mounted, and a remount rebuilds the
// terminal from the daemon's replay, so this puts the view back after it.
// ponytail: counted from the bottom, so output while hidden shifts the view by
// that much; a replay over one 4 MB frame restores against its first chunk.
const savedScroll = new Map<string, number>();

// Paste the clipboard into the terminal, shared by the paste shortcut and menu.
// Copied files paste as their shell-quoted paths. Checked before text because
// file managers set both (the text form is file:// URIs, useless in a shell).
// A terminal on another machine gets only text: the files are on this one.
function pasteIntoTerm(term: Terminal, remote: boolean) {
  void (async () => {
    const files = remote ? [] : await clipboardFiles();
    if (files.length) {
      term.paste(files.map(shellQuote).join(" "));
      return;
    }
    const t = await pasteText();
    if (t) pasteChecked(term, t);
  })();
}

// The first lines of a paste, cut short, for the paste prompt.
function pastePreview(t: string): string {
  const lines = t.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
  const shown = lines.slice(0, 5).map((l) => (l.length > 200 ? `${l.slice(0, 200)}…` : l));
  const more = lines.length - shown.length;
  return more ? `${shown.join("\n")}\n… and ${more} more line${more === 1 ? "" : "s"}` : shown.join("\n");
}

// Paste `t`, asking first when the program could run it line by line. True
// when it went in right away, false when it waits for that answer.
function pasteChecked(term: Terminal, t: string): boolean {
  if (
    usePrefs.getState().confirmMultilinePaste &&
    pasteRunsLines(t, term.modes.bracketedPasteMode)
  ) {
    const { requestConfirm, focusTerminal } = useUI.getState();
    requestConfirm({
      title: "Paste multiple lines?",
      description: "The program in this terminal may run each line as it arrives.",
      preview: pastePreview(t),
      confirmLabel: "Paste",
      checkbox: { label: "Don't ask again" },
      onConfirm: (dontAsk) => {
        if (dontAsk) usePrefs.getState().setConfirmMultilinePaste(false);
        term.paste(t);
        focusTerminal();
      },
      onCancel: focusTerminal,
    });
    return false;
  }
  term.paste(t);
  return true;
}

// Construct an xterm with thel's addons (fit, Unicode 11 widths, and a WebGL
// renderer that falls back to DOM), open it in `container`, and fit it. Links
// come from two places: OSC 8 sequences a program emits, and URLs the web-links
// addon spots in plain output; both open in the system browser (file paths in
// output get their own provider in TerminalPane). `onLinkHover`
// tracks the URL under the pointer and the pointer event (null on leave), for
// the target badge and the context menu's "Copy URL".
function createXterm(
  id: string,
  container: HTMLDivElement,
  zoom: number,
  onLinkHover: (uri: string | null, e?: MouseEvent) => void,
): { term: Terminal; fit: FitAddon; search: SearchAddon } {
  // Open links in the system browser; the webview's default window.open (what
  // WebLinksAddon uses otherwise) does nothing under WebKitGTK.
  //
  // xterm activates a link on any mouseup over it, so without the guard a stray
  // click while reading, or a right-click meaning to reach the menu, would
  // launch a browser. Hold the platform's modifier and use the primary button,
  // the same bargain other terminals strike.
  const openLink = (e: MouseEvent, uri: string) => {
    if (e.button !== 0 || !(isMac ? e.metaKey : e.ctrlKey)) return;
    const elsewhere = urlElsewhere(terminalMachine(id), uri);
    if (elsewhere) return void toast(elsewhere);
    // Say so when it doesn't open. A refused scheme, or a desktop with nothing
    // registered for one, is otherwise a click that does nothing at all, which
    // reads as a broken link rather than an unhandled one.
    openUrl(uri).catch((err) => {
      console.error("open link failed", uri, err);
      toast(String(err).includes("would run") ? String(err) : "Couldn't open that link");
    });
  };
  const hover = (e: MouseEvent, uri: string) => onLinkHover(uri, e);
  const leave = () => onLinkHover(null);
  const term = new Terminal({
    fontFamily: terminalFontFamily(usePrefs.getState().fontFamily),
    fontSize: zoomedFontSize(zoom),
    lineHeight: usePrefs.getState().lineHeight,
    macOptionIsMeta: usePrefs.getState().optionAsMeta,
    minimumContrastRatio: contrastRatio(usePrefs.getState().minimumContrast),
    cursorStyle: usePrefs.getState().cursorStyle,
    cursorBlink: usePrefs.getState().cursorBlink,
    allowProposedApi: true,
    // Room on the scrollbar for the command exit marks.
    overviewRulerWidth: 8,
    scrollback: usePrefs.getState().scrollback,
    theme: terminalScheme(usePrefs.getState().terminalScheme),
    // OSC 8 hyperlinks, which is what `ls --hyperlink` emits. xterm parses them
    // either way but drops them on the floor without a handler, and skips every
    // non-http scheme unless asked not to, which is exactly the file:// URLs a
    // file listing produces. Letting them through here is safe because the
    // backend opener is the guard: it takes http(s) and file, nothing else.
    linkHandler: { activate: openLink, hover, leave, allowNonHttpProtocols: true },
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const search = new SearchAddon({ highlightLimit: FIND_LIMIT });
  term.loadAddon(search);
  term.loadAddon(new WebLinksAddon(openLink, { hover, leave }));
  // Use Unicode 11 width tables so emoji and other wide glyphs occupy two cells;
  // otherwise the next character overlaps them.
  term.loadAddon(new Unicode11Addon());
  term.unicode.activeVersion = "11";
  term.open(container);
  try {
    // GPU-accelerated renderer; dispose on context loss to fall back to DOM.
    const webgl = new WebglAddon();
    webgl.onContextLoss(() => webgl.dispose());
    term.loadAddon(webgl);
  } catch {
    // WebGL unavailable (e.g. headless/software GL); DOM renderer is fine.
  }
  showImages(term);
  fit.fit();
  return { term, fit, search };
}

// Memoized: its terminal keeps its identity until that terminal itself changes.
export const TerminalPane = memo(function TerminalPane({
  terminal: tab,
  visible,
  focused,
}: {
  terminal: TerminalTab;
  // Shown in its column (the active tab of its split group, session active).
  visible: boolean;
  // Has keyboard focus (visible AND its split group is the active one).
  focused: boolean;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  // Set by the mount effect, which owns copy mode's state; lets the find bar
  // (rendered out here) start the mode on the match it just highlighted.
  const enterCopyModeRef = useRef<((resume?: CopyModeState | null) => void) | null>(null);
  // The copy mode the find bar was opened from, to go back to when it closes.
  const findFromCopy = useRef<CopyModeState | null>(null);
  const copyLastOutputRef = useRef<(() => void) | null>(null);
  const bookmarkRef = useRef<{
    lineAt(clientY: number): number | undefined;
    has(line: number): boolean;
    toggle(line: number): void;
  } | null>(null);
  // The line right-clicked, and whether it has a bookmark, for the menu.
  const [menuLine, setMenuLine] = useState<{ line: number; marked: boolean } | null>(null);
  const bellFlashRef = useRef<HTMLDivElement>(null);
  // The prompt of the command whose output fills the top of a scrolled-up pane.
  const [sticky, setSticky] = useState<{ line: number; text: string } | null>(null);
  const stickyJumpRef = useRef<(line: number) => void>(() => {});
  // Hint mode's labels, placed in px over the pane, and the letters typed.
  const [hints, setHints] = useState<(Hint & { x: number; y: number })[] | null>(null);
  const [hintTyped, setHintTyped] = useState("");
  // Same trick the other way: the key handler is registered once at mount, so
  // it reads the current opener through a ref instead of closing over a stale
  // one.
  const openFindRef = useRef<(() => void) | null>(null);
  // Set when a right-click menu item moves focus itself (the find bar, another
  // pane), so the menu's closing focus restore can be suppressed just then.
  const menuMovesFocus = useRef(false);
  // The find bar's state lives on the terminal, not here: a background tab has
  // no pane (only the group's active terminal is mounted), and the bar has to
  // come back with the tab.
  const findOpen = tab.findOpen ?? false;
  const query = tab.findQuery ?? "";
  const broadcastId = useUI((s) => s.broadcastSessionId);
  const broadcasting = useSessions(
    (s) => broadcastPeers(s.sessions, broadcastId, tab.id) !== null,
  );
  const setFindOpen = useSessions((s) => s.setFindOpen);
  const setFindQuery = useSessions((s) => s.setFindQuery);
  const setFindFlags = useSessions((s) => s.setFindFlags);
  const flags: FindFlags = { findCase: tab.findCase, findRegex: tab.findRegex };
  // Whether the current query matched. Local, since it describes this
  // terminal instance's scrollback, which a remount rebuilds anyway.
  const [noMatch, setNoMatch] = useState(false);
  // Where the current match is among all of them, for "3/12" in the bar.
  // index is -1 when the current match is past the addon's count limit.
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  // Drives the enabled state of the right-click Copy items.
  const [hasSelection, setHasSelection] = useState(false);
  // Copy mode is on for this pane (drives the hint bar); the cursor itself
  // lives in a ref, since the key handler is registered once.
  const [copyModeOn, setCopyModeOn] = useState(false);
  // The link under the pointer and where its target badge goes.
  const [link, setLink] = useState<LinkBadge | null>(null);
  // False while another screen, such as the browser page, gave the terminal
  // its size. Coming back to the window takes it back.
  const [fits, setFits] = useState(true);
  const fitsRef = useRef(fits);
  fitsRef.current = fits;
  useEffect(() => {
    if (visible && !fitsRef.current) void claimSize(tab.id);
  }, [visible, tab.id]);
  useEffect(() => {
    if (fits || !visible) return;
    const back = () => void claimSize(tab.id);
    const offFocus = onFocusGained(back);
    window.addEventListener("pointerdown", back, { capture: true });
    return () => {
      offFocus();
      window.removeEventListener("pointerdown", back, { capture: true });
    };
  }, [fits, visible, tab.id]);
  const linkUrl = link?.url ?? null;
  const showLink = (url: string | null, e?: MouseEvent, markdown = false) =>
    setLink(
      url && e && containerRef.current && termRef.current
        ? { ...linkBadge(containerRef.current, termRef.current.rows, url, e), markdown }
        : null,
    );
  // Tracked to show a spinner until the daemon accepts the open.
  const [attached, setAttached] = useState(false);
  // What the pointer was on when the menu opened. Opening it blanks pointer
  // events on the body, which makes xterm report the link left before the menu
  // has rendered, so reading the live value there always found nothing.
  const [menuLink, setMenuLink] = useState<string | null>(null);
  const markExited = useSessions((s) => s.markExited);
  const setAttention = useSessions((s) => s.setAttention);
  const setBusy = useSessions((s) => s.setBusy);
  const setProcTitle = useSessions((s) => s.setProcTitle);
  const closeTerminal = useSessions((s) => s.closeTerminal);
  const clearNotifications = useNotifications((s) => s.clearForTerminal);

  // Read inside event handlers that were registered once; these change over the
  // pane's life. A terminal is "watched" when it's visible on screen AND the app
  // window is focused; otherwise activity warrants a notification (this is what
  // makes a terminal notify when it's a background tab or you've switched apps).
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  // Effective zoom (px offset from the system font): the terminal's own zoom, or
  // the default for ones not individually zoomed. The default is read once at
  // mount (not subscribed) so changing it in Settings only affects terminals
  // opened afterward, never ones already on screen. The ref keeps the
  // once-mounted async font handler from reading a stale value.
  const defaultZoom = useRef(usePrefs.getState().terminalZoom).current;
  const zoom = tab.zoom ?? defaultZoom;
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const watched = () => visibleRef.current && appFocused() && !pageDriving();
  // The shared notification state machine (replay gate, bell debounce, idle
  // "finished" alert, busy→working edge). Created in the mount effect and fed by
  // the session callbacks; the visibility/resize effects also reach it.
  const activityRef = useRef<TerminalActivity | null>(null);
  // "Waiting for input" detection for resident agents: a periodic check watches
  // the visible screen *text*. An agent animates while working (a ticking
  // elapsed timer, a spinner) so the text keeps changing; when its turn ends
  // the text goes static even though the cursor stays visible (you can type
  // mid-turn) and a border may still shimmer in colour only. Static text while
  // busy = waiting for you. Cursor visibility can't tell the states apart here,
  // so we don't use it. See the interval in the mount effect. This stays here
  // (not in the shared core) because only a mounted pane has screen text.
  const agentCheck = useRef<number | undefined>(undefined);
  const lastScreen = useRef("");
  const screenChangedAt = useRef(0);
  const agentSawWork = useRef(false);
  const waitingNotified = useRef(false);
  // The size last sent to the daemon, so a fit that changes nothing sends
  // nothing. Reset on mount: a reattach keeps the tab's old size.
  const sentSize = useRef("");
  const sendSize = (term: Terminal): boolean => {
    const size = `${term.cols}x${term.rows}`;
    if (size === sentSize.current) return false;
    sentSize.current = size;
    resizeSession(tab.id, term.cols, term.rows).catch(() => {});
    return true;
  };

  // Create the terminal + session exactly once; the pane is kept mounted
  // across tab switches so scrollback and PTY wiring survive.
  useEffect(() => {
    // Ignore channel messages once this instance is torn down. React StrictMode
    // (dev) mounts twice: the first child is spawned then killed on cleanup, and
    // its real exit must NOT mark the (re-spawned) terminal as exited.
    let closed = false;
    const { term, fit, search } = createXterm(
      tab.id,
      containerRef.current!,
      zoomRef.current,
      showLink,
    );
    termRef.current = term;
    fitRef.current = fit;
    sentSize.current = "";
    searchRef.current = search;
    const resultsDisp = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }),
    );
    registerTerminal(tab.id, term);
    mountedTerms.set(tab.id, term);
    // Paths in plain output, like src/a.ts:12, matched in the whole line so
    // one that wraps, or that a TUI broke over rows, is a link on every row
    // it covers.
    // One cell per character: a wide glyph earlier on the row shifts the link
    // by a cell.
    term.registerLinkProvider({
      provideLinks: (y, done) => {
        // Paths name the files of the machine the terminal runs on.
        if (terminalMachine(tab.id)) return done(undefined);
        const line = wrappedLine(term.buffer.active, y - 1, term.cols);
        const text = line.parts.join("");
        done(
          findPaths(text).flatMap((m) => {
            const range = linkRange(line, y, m.start, m.end);
            if (!range) return [];
            return [{
              range,
              text: text.slice(m.start, m.end),
              activate: (e: MouseEvent) => {
                if (e.button !== 0 || !(isMac ? e.metaKey : e.ctrlKey)) return;
                void openPath(tab.id, m, e.shiftKey);
              },
              hover: (e: MouseEvent, t: string) => showLink(t, e, isMarkdown(m.path)),
              leave: () => showLink(null),
            }];
          }),
        );
      },
    });

    // Clipboard, handled here (not the global shortcut handler) because it needs
    // the focused terminal's selection. The combos are the rebindable terminal-*
    // shortcuts (defaults: Ctrl+Shift+C / V, Ctrl+Alt+C; ⌘ on macOS), read live
    // so they track the shortcuts panel. xterm paints to a canvas, so the
    // browser's native copy can't see the selection; preventDefault stops the
    // webview from also copying/pasting.
    const matches = (e: KeyboardEvent, id: string) => {
      const c = effectiveCombo(id);
      return !!c && comboMatches(e, c);
    };
    const hasAttention = () =>
      useSessions
        .getState()
        .sessions.some((s) =>
          sessionTerminals(s).some((t) => t.id === tab.id && t.attention),
        );
    // Drop this terminal's attention dot once you're attending it. Guarded so an
    // ordinary keystroke doesn't churn the store.
    const clearAttention = () => {
      if (hasAttention()) setAttention(tab.id, false);
    };
    // Copy mode: a keyboard cursor over the buffer. With no anchor set the
    // selection is the single cell under the cursor, so xterm's own selection
    // highlight *is* the cursor and nothing extra has to be painted.
    // ponytail: output keeps flowing while the mode is on. Anchors are absolute
    // buffer rows, so they only drift once the scrollback ring trims; freeze the
    // pane if that ever bites.
    let copy: CopyModeState | null = null;
    const grid = (): Grid => {
      const buf = term.buffer.active;
      return {
        cols: term.cols,
        rows: term.rows,
        maxY: buf.length - 1,
        line: (y) => buf.getLine(y)?.translateToString(true) ?? "",
      };
    };
    const showCopy = () => {
      const { column, row, length } = copyModeSelection(copy!, term.cols);
      term.select(column, row, length);
      // Follow the cursor when it walks out of the viewport.
      const top = term.buffer.active.viewportY;
      if (copy!.y < top) term.scrollLines(copy!.y - top);
      else if (copy!.y >= top + term.rows)
        term.scrollLines(copy!.y - top - term.rows + 1);
    };
    // Start copy mode over the existing selection, so a find match (or a
    // mouse-dragged selection) carries straight into the mode with its text
    // already selected and the cursor at its end. Nothing selected means the
    // shell cursor, as before. xterm reports the selection 0-based with an
    // exclusive end column.
    // `resume` is the copy mode the find bar was opened from: a selection it
    // had started grows to the match, and with no match it comes back as it was.
    const enterCopy = (resume?: CopyModeState | null) => {
      const buf = term.buffer.active;
      const sel = term.hasSelection() ? term.getSelectionPosition() : undefined;
      const end = sel && { x: Math.max(0, sel.end.x - 1), y: sel.end.y };
      const a = resume?.anchor;
      copy =
        sel && end && a
          ? a.y < sel.start.y || (a.y === sel.start.y && a.x <= sel.start.x)
            ? { ...end, anchor: a }
            : { x: sel.start.x, y: sel.start.y, anchor: a }
          : sel && end
            ? { ...end, anchor: { x: sel.start.x, y: sel.start.y } }
            : resume ?? { x: buf.cursorX, y: buf.baseY + buf.cursorY, anchor: null };
      setCopyModeOn(true);
      showCopy();
    };
    enterCopyModeRef.current = enterCopy;

    const exitCopy = () => {
      copy = null;
      setCopyModeOn(false);
      term.clearSelection();
    };
    // Where the shell's prompts are, from its OSC 133;A marks. The daemon keeps
    // these in the scrollback it replays, so a reattach rebuilds them.
    let prompts: IMarker[] = [];
    // And where each command's output starts, from OSC 133;C.
    let outputs: IMarker[] = [];
    // Lines the user bookmarked. Unlike prompts, a reattach loses them.
    let bookmarks: IMarker[] = [];
    const liveBookmarks = () => (bookmarks = bookmarks.filter((m) => !m.isDisposed));
    const toggleBookmark = (line: number) => {
      const buf = term.buffer.active;
      const hit = liveBookmarks().find((m) => m.line === line);
      if (hit) {
        hit.dispose();
        liveBookmarks();
        return;
      }
      if (buf.type !== "normal") return;
      const marker = term.registerMarker(line - (buf.baseY + buf.cursorY));
      if (!marker) return;
      bookmarks.push(marker);
      const color = "#f59e0b";
      term
        .registerDecoration({ marker, width: term.cols, overviewRulerOptions: { color, position: "left" } })
        ?.onRender((el) => {
          el.dataset.bookmark = "";
          Object.assign(el.style, {
            width: "100%",
            pointerEvents: "none",
            background: `${color}26`,
            boxShadow: `inset 2px 0 ${color}`,
          });
        });
    };
    bookmarkRef.current = {
      lineAt: (clientY) => {
        const box = term.element?.querySelector(".xterm-screen")?.getBoundingClientRect();
        if (!box || term.buffer.active.type !== "normal") return undefined;
        const row = Math.floor(((clientY - box.top) / box.height) * term.rows);
        return row >= 0 && row < term.rows ? term.buffer.active.viewportY + row : undefined;
      },
      has: (line) => liveBookmarks().some((m) => m.line === line),
      toggle: toggleBookmark,
    };
    const jumpToPrompt = (dir: 1 | -1) => {
      if (term.buffer.active.type !== "normal") return;
      const lines = [...prompts, ...liveBookmarks()]
        .filter((m) => !m.isDisposed)
        .map((m) => m.line)
        .sort((a, b) => a - b);
      if (!lines.length) {
        toast("No prompts to jump to. It needs a shell that marks its prompts (OSC 133).");
        return;
      }
      const line = promptTarget(lines, term.buffer.active.viewportY, dir);
      // Past the last prompt, "next" goes on to the bottom.
      if (line !== undefined) term.scrollToLine(line);
      else if (dir > 0) term.scrollToBottom();
    };
    const copyLastOutput = () => {
      const buf = term.buffer.active;
      const live = (marks: IMarker[]) => marks.filter((m) => !m.isDisposed).map((m) => m.line);
      const range =
        buf.type === "normal"
          ? lastOutputRange(live(prompts), live(outputs), buf.baseY + buf.cursorY)
          : undefined;
      const text = range
        ? bufferText({
            length: range.end - range.start,
            getLine: (i) => buf.getLine(range.start + i),
          })
        : "";
      if (!text) {
        toast(
          buf.type !== "normal"
            ? "Quit the full-screen program to copy the last command's output."
            : live(prompts).length
              ? "The last command printed nothing."
              : "No command output to copy. It needs a shell that marks its prompts (OSC 133).",
        );
        return;
      }
      void copyText(text);
      notifyCopied("raw");
    };
    copyLastOutputRef.current = copyLastOutput;
    // Mark the finished command's prompt line, and its spot on the scrollbar,
    // with its exit status from OSC 133;D;<code>.
    const markExit = (data: string) => {
      const code = Number(data.split(";")[1]);
      const prompt = prompts[prompts.length - 1];
      if (!data.includes(";") || !Number.isInteger(code) || !prompt || prompt.isDisposed) return;
      const theme = term.options.theme ?? {};
      const color = code === 0 ? (theme.green ?? "#4caf50") : (theme.red ?? "#e5534b");
      const deco = term.registerDecoration({
        marker: prompt,
        overviewRulerOptions: { color, position: "full" },
      });
      deco?.onRender((el) => {
        el.dataset.exit = String(code);
        el.title = code === 0 ? "Succeeded" : `Failed with exit status ${code}`;
        Object.assign(el.style, { background: color, width: "3px", left: "auto", right: "0" });
      });
    };
    // A program resetting the cursor (DECSCUSR 0, as vim sends on exit) gets
    // the user's cursor back; xterm alone would make it a blinking block.
    const cursorResetDisp = term.parser.registerCsiHandler(
      { intermediates: " ", final: "q" },
      (params) => {
        if (params[0]) return false;
        const { cursorStyle, cursorBlink } = usePrefs.getState();
        term.options.cursorStyle = cursorStyle;
        term.options.cursorBlink = cursorBlink;
        return true;
      },
    );
    const osc133Disp = term.parser.registerOscHandler(133, (data) => {
      const kind = data[0];
      if (term.buffer.active.type !== "normal") return true;
      if (kind === "D") markExit(data);
      if (kind !== "A" && kind !== "C") return true;
      // Marks that left the scrollback are disposed, and a shell repainting a
      // prompt marks its line again: dropping both keeps each list bounded.
      const list = (kind === "A" ? prompts : outputs).filter((m) => !m.isDisposed);
      const mark = term.registerMarker(0);
      if (list[list.length - 1]?.line === mark.line) mark.dispose();
      else list.push(mark);
      if (kind === "A") prompts = list;
      else outputs = list;
      return true;
    });
    // Hint mode: while `hinted` is set, letters pick a label and anything
    // else ends it.
    let hinted: { hints: Hint[]; typed: string } | null = null;
    const endHints = () => {
      hinted = null;
      setHints(null);
      setHintTyped("");
    };
    const showHints = () => {
      // Whole lines, so a link that wraps is found in full.
      const buf = term.buffer.active;
      const lines: WrappedLine[] = [];
      for (let y = buf.viewportY; y < buf.viewportY + term.rows; ) {
        const { first, parts, cols } = wrappedLine(buf, y, term.cols);
        lines.push({ row: first - buf.viewportY, parts, cols });
        y = first + parts.length;
      }
      const found = findHints(lines, term.rows);
      const screen = term.element?.querySelector(".xterm-screen");
      const host = containerRef.current;
      if (!found.length || !screen || !host) {
        toast("No links or paths on screen");
        return;
      }
      // One cell per character, like the path links.
      const box = screen.getBoundingClientRect();
      const origin = host.getBoundingClientRect();
      const cellW = box.width / term.cols;
      const cellH = box.height / term.rows;
      hinted = { hints: found, typed: "" };
      setHintTyped("");
      setHints(
        found.map((h) => ({
          ...h,
          x: box.left - origin.left + h.col * cellW,
          y: box.top - origin.top + h.row * cellH,
        })),
      );
    };
    const hintKey = (e: KeyboardEvent) => {
      if (!hinted) return;
      const ch = e.key.length === 1 ? e.key.toLowerCase() : "";
      if (!/^[a-z]$/.test(ch) || e.ctrlKey || e.altKey || e.metaKey) {
        // Modifier keys alone don't end it, so Shift can be held to copy.
        if (!["Shift", "Control", "Alt", "Meta"].includes(e.key)) endHints();
        return;
      }
      const typed = hinted.typed + ch;
      const matches = hinted.hints.filter((h) => h.label.startsWith(typed));
      const hit = matches.find((h) => h.label === typed);
      if (hit) {
        endHints();
        if (e.shiftKey) {
          void copyText(hit.text);
          notifyCopied("raw");
        } else if ("url" in hit.target) {
          const { url } = hit.target;
          const elsewhere = urlElsewhere(terminalMachine(tab.id), url);
          if (elsewhere) toast(elsewhere);
          else void openUrl(url).catch(() => toast(`Couldn't open ${url}`));
        } else {
          void openPath(tab.id, hit.target.path);
        }
      } else if (matches.length) {
        hinted.typed = typed;
        setHintTyped(typed);
      } else {
        endHints();
      }
    };
    // A prompt already on the top row needs no pinned copy over it.
    const updateSticky = () => {
      const buf = term.buffer.active;
      const line =
        buf.type === "normal" && buf.viewportY < buf.baseY
          ? promptTarget(
              prompts.filter((m) => !m.isDisposed).map((m) => m.line),
              buf.viewportY + 1,
              -1,
            )
          : undefined;
      const text =
        line === undefined || line === buf.viewportY
          ? ""
          : (buf.getLine(line)?.translateToString(true).trim() ?? "");
      setSticky((cur) =>
        line === undefined || !text
          ? null
          : cur?.line === line && cur.text === text
            ? cur
            : { line, text },
      );
    };
    stickyJumpRef.current = (line) => {
      term.scrollToLine(line);
      term.focus();
    };
    // xterm's onScroll misses a scroll by the user, but every scroll repaints.
    // Hint labels sit on screen positions, which scrolling moves. Output that
    // redraws in place leaves them up: a program that repaints all the time
    // would otherwise close them at once.
    let viewTop = term.buffer.active.viewportY;
    // The labels belong to this screen, while the user looks at it.
    const endHintsIfShown = () => {
      if (hinted) endHints();
    };
    const resizeHintsDisp = term.onResize(endHintsIfShown);
    // Output that scrolls a full scrollback moves the text under the labels
    // while the viewport's top line number stays the same.
    const outputScrollDisp = term.onScroll(endHintsIfShown);
    term.textarea?.addEventListener("blur", endHintsIfShown);
    const viewMoveDisp = term.onRender(() => {
      if (term.buffer.active.viewportY === viewTop) return;
      viewTop = term.buffer.active.viewportY;
      if (hinted) endHints();
      updateSticky();
    });
    // The terminal-only shortcuts, by id. Copy is matched on its own, ahead
    // of copy mode, since it also works inside it.
    const actions: Record<string, () => void> = {
      "terminal-find": () => openFindRef.current?.(),
      "terminal-copy-all": () => copyTermOutput(term),
      "terminal-copy-last-output": () => copyLastOutput(),
      "terminal-bookmark": () => {
        const buf = term.buffer.active;
        toggleBookmark(buf.baseY + buf.cursorY);
      },
      "terminal-hints": () => showHints(),
      "terminal-copy-mode": () => enterCopy(),
      "terminal-scroll-top": () => term.scrollToTop(),
      "terminal-scroll-bottom": () => term.scrollToBottom(),
      "terminal-paste": () => pasteIntoTerm(term, !!terminalMachine(tab.id)),
      "prev-prompt": () => jumpToPrompt(-1),
      "next-prompt": () => jumpToPrompt(1),
    };
    // Run from the palette, which held focus: hints and copy mode read keys
    // from the terminal.
    const unregisterActions = registerTerminalActions(
      tab.id,
      Object.fromEntries(
        Object.entries({
          ...actions,
          "terminal-copy": () => copyTermSelection(term, "raw"),
          "terminal-copy-dedent": () => copyTermSelection(term, "dedent"),
          "terminal-copy-paragraph": () => copyTermSelection(term, "paragraph"),
        }).map(([id, run]) => [id, () => (term.focus(), run())]),
      ),
    );
    term.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      if (hinted) {
        e.preventDefault();
        hintKey(e);
        return false;
      }
      // A real keystroke means you're attending this terminal. Done here, not in
      // onData, because onData also fires for xterm's automatic replies to
      // terminal queries (which some programs provoke) and those must not clear the dot.
      clearAttention();
      // Shift+PageUp/PageDown page through xterm's scrollback; plain
      // PageUp/PageDown still reach the program. Exclude Ctrl/Alt so the
      // tab/session move shortcuts (Ctrl+Shift+PageUp etc.) still get through.
      if (
        !copy &&
        e.shiftKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.key === "PageUp" || e.key === "PageDown")
      ) {
        e.preventDefault();
        term.scrollPages(e.key === "PageUp" ? -1 : 1);
        return false;
      }
      // The copy combos keep working inside copy mode (and end it), so they're
      // matched before copy mode claims the keyboard.
      for (const mode of ["dedent", "paragraph", "raw"] as const) {
        const id = mode === "raw" ? "terminal-copy" : `terminal-copy-${mode}`;
        if (matches(e, id)) {
          e.preventDefault();
          copyTermSelection(term, mode);
          if (copy) exitCopy();
          return false;
        }
      }
      if (copy) {
        e.preventDefault();
        if (matches(e, "terminal-find")) {
          findFromCopy.current = copy;
          exitCopy();
          openFindRef.current?.();
          return false;
        }
        const r = copyModeStep(copy, e, grid());
        if (r.kind === "exit") exitCopy();
        else if (r.kind === "copy") {
          copyTermSelection(term, "raw");
          exitCopy();
        } else if (r.kind === "state") {
          copy = r.state;
          showCopy();
        }
        return false;
      }
      // After the copy-mode block above, so its keys keep the keyboard while
      // it's active.
      for (const id in actions) {
        if (matches(e, id) && (!SCROLLBACK_ACTIONS.has(id) || term.buffer.active.type === "normal")) {
          e.preventDefault();
          actions[id]();
          return false;
        }
      }
      return true;
    });

    // Mouse-wheel scroll is left to xterm: the daemon (and the direct PTY) keep
    // the scrollback in xterm itself, so its native wheel handling scrolls
    // history on the normal screen and alternate-scrolls full-screen apps.

    // Settle the terminal on program exit (delivered as the channel's exit
    // message). Guarded so it runs once.
    let exitHandled = false;
    const handleExit = () => {
      if (exitHandled) return;
      exitHandled = true;
      closeTerminal(tab.id);
    };

    // The shared notification core: replay gate, bell debounce, idle "finished"
    // alert, and the busy→working edge. watched() reads the same live refs as
    // the rest of the pane; onNotify/onWorking bridge to the store.
    const activity = createTerminalActivity({
      id: tab.id,
      watched,
      onNotify: (kind, text) => notify(tab.id, kind, text),
      onWorking: (working) => setBusy(tab.id, working),
    });
    activityRef.current = activity;

    // Snapshot of the current screen's visible text (colour/cursor ignored), so
    // an agent that only shimmers or blinks while idle reads as unchanged.
    const screenText = (): string => {
      const buf = term.buffer.active;
      let s = "";
      for (let i = 0; i < term.rows; i++) {
        s += (buf.getLine(buf.baseY + i)?.translateToString(true) ?? "") + "\n";
      }
      return s;
    };

    // Poll for the working -> waiting transition: while busy and unwatched,
    // watch the screen text. Each change resets the clock and marks that real
    // work happened; once it holds still for AGENT_QUIET_MS, notify once. A
    // busy-but-static screen from the start (an editor sitting open) never
    // "saw work", so it doesn't fire. Skips reattach replay and bell handling.
    // A broken link goes quiet like an agent waiting for input, so nothing
    // after it may count as that.
    let linkLost = false;
    const agentCheckTick = () => {
      if (linkLost) return;
      if (watched() || !activity.isBusy() || !activity.isReplaySettled()) {
        lastScreen.current = screenText();
        screenChangedAt.current = Date.now();
        agentSawWork.current = false;
        return;
      }
      const scr = screenText();
      if (scr !== lastScreen.current) {
        lastScreen.current = scr;
        screenChangedAt.current = Date.now();
        agentSawWork.current = true;
        waitingNotified.current = false;
        return;
      }
      if (
        agentSawWork.current &&
        !waitingNotified.current &&
        !activity.isBellPending() &&
        Date.now() - screenChangedAt.current >= AGENT_QUIET_MS
      ) {
        waitingNotified.current = true;
        notify(tab.id, "waiting");
      }
    };

    const clipboard = createClipboardSink();
    useSessions.getState().wake(tab.id);
    createSession(
      {
        id: tab.id,
        command: tab.command,
        args: tab.args,
        cwd: tab.cwd,
        env: terminalEnv(tab.id),
        cols: term.cols,
        rows: term.rows,
        scrollback: term.options.scrollback,
      },
      (msg) => {
        if (closed) return;
        setAttached(true);
        if (msg.kind === "data") {
          const visible = hasVisibleOutput(msg.data);
          // Absorb into the bell window before the write, so a bell inside THIS
          // chunk (armed by onBell during the write) isn't judged by its own
          // trailing text.
          activity.absorbOutputBeforeWrite(visible);
          const back = savedScroll.get(tab.id);
          savedScroll.delete(tab.id);
          term.write(
            msg.data,
            back ? () => term.scrollToLine(Math.max(0, term.buffer.active.baseY - back)) : undefined,
          );
          activity.noteOutput(visible);
          clipboard(msg.data);
        } else if (msg.kind === "busy") {
          // Pushed by the daemon: once on attach, as a heartbeat while busy,
          // and once on going idle.
          activity.noteBusy(msg.busy);
          // A progress bar belongs to a running command. One that ends without
          // clearing its own (Ctrl+C, a crash, a program that just forgets)
          // would otherwise leave the bar on the tab for good.
          if (!msg.busy) {
            useSessions.getState().setProgress(tab.id, undefined);
            agentGone(tab.id);
          }
        } else if (msg.kind === "notify") {
          // `thel notify` routed through the daemon (out-of-band, tty-independent).
          // It's a live, explicit request, so it skips the replay gate; suppress
          // only while watched, matching the OSC message path.
          if (msg.event) agentEvent(tab.id, msg.event, msg.message, watched());
          else if (!watched()) notify(tab.id, "message", msg.message);
        } else if (msg.kind === "ports") {
          useSessions.getState().setPorts(tab.id, msg.ports);
        } else if (msg.kind === "idle") {
          useSessions.getState().setIdle(tab.id, msg.idle);
        } else if (msg.kind === "fit") {
          setFits(msg.fits);
        } else if (msg.kind === "lost") {
          linkLost = true;
          activity.dispose();
          const machine = terminalMachine(tab.id);
          if (machine) machineLost(machine);
        } else {
          handleExit();
        }
      },
    )
      .then(() => {
        if (!closed) setAttached(true);
        const machine = terminalMachine(tab.id);
        if (machine && machine in useMachineLinks.getState().down) void retryMachine(machine);
      })
      .catch((e) => {
        if (closed) return;
        setAttached(true);
        term.write(`\r\n\x1b[31mfailed to start session: ${e}\x1b[0m\r\n`);
        // The terminal may still run on an unreachable machine, which is
        // retried until it is back.
        const machine = terminalMachine(tab.id);
        if (machine) machineLost(machine, String(e));
        else markExited(tab.id, null);
      });

    // Once the user types into a terminal, its bells become real "wants
    // input"/done signals (see notify's startup-bell filter). Set the flag once;
    // markInteracted is idempotent, so the local guard just avoids re-dispatch.
    let interacted = false;
    // xterm marks keys, input method text and pastes as user input just
    // before their onData. Its automatic replies to terminal queries are not
    // marked, so they never reach panes whose programs did not ask.
    // ponytail: coreService is xterm's internal API (5.5); onKey misses
    // composed text, so this is the only signal for it.
    let typed = false;
    const core = (term as unknown as { _core: { coreService: { onUserInput: (f: () => void) => IDisposable } } })
      ._core;
    const onUserDisp = core.coreService.onUserInput(() => (typed = true));
    // The mouse counts as user input too: its reports, and the arrow keys
    // the wheel sends to a full-screen program, are about this pane only.
    // A timer, not a microtask: those run before xterm's own wheel listener.
    let wheeling = false;
    const onWheel = () => {
      wheeling = true;
      setTimeout(() => (wheeling = false));
    };
    const termEl = term.element;
    termEl?.addEventListener("wheel", onWheel, { capture: true, passive: true });
    const onDataDisp = term.onData((d) => {
      markInput(tab.id);
      if (!interacted) {
        interacted = true;
        useSessions.getState().markInteracted(tab.id);
      }
      writeSession(tab.id, d).catch(() => {});
      const fromKeys = typed && !wheeling && !/^\x1b\[(<|M)/.test(d);
      typed = false;
      if (!fromKeys) return;
      noteWindowTyped();
      const peers = broadcastPeers(
        useSessions.getState().sessions,
        useUI.getState().broadcastSessionId,
        tab.id,
      );
      for (const id of peers ?? []) {
        markInput(id);
        writeSession(id, d).catch(() => {});
      }
    });

    const onSelDisp = term.onSelectionChange(() =>
      setHasSelection(term.hasSelection()),
    );

    // The shell/program sets its title via the OSC title escape, exactly as
    // GNOME Terminal reads it; mirror it onto the tab (unless manually renamed).
    const onTitleDisp = term.onTitleChange((title) =>
      setProcTitle(tab.id, title),
    );

    // Bell = the program (e.g. an agent) wants attention. Don't notify on the
    // bell itself: resident agents ring the bell mid-action too. Wait for the
    // terminal to fall quiet; if fresh output follows first, the data handler
    // cancels this. Skip when focused, or when the BEL is just a byte in the
    // reattach replay burst (historical, not a live request).
    const onBellDisp = term.onBell(() => {
      activity.noteBell();
      if (usePrefs.getState().visualBell && activity.isReplaySettled()) {
        bellFlashRef.current?.animate([{ opacity: 0.2 }, { opacity: 0 }], {
          duration: 200,
          easing: "ease-out",
        });
      }
    });

    // Programs can request a desktop notification directly: OSC 9 (iTerm2,
    // what Claude Code's iterm2/auto channel emits), OSC 777;notify (rxvt),
    // OSC 99 (kitty). Unlike a bell this is an explicit ask carrying its own
    // message, so it fires immediately; the replay gate keeps a reattach
    // snapshot from re-notifying with stale messages.
    const oscNotify = (body: string): boolean => {
      activity.noteMessage(body);
      return true;
    };
    // OSC 9 carries two unrelated things: a notification message, and ConEmu's
    // progress reports (`9;4;state;value`), which drive the tab's progress bar.
    const osc9Disp = term.parser.registerOscHandler(9, (body) => {
      const p = progressFromOsc9(body);
      if (p === undefined) return oscNotify(body);
      useSessions.getState().setProgress(tab.id, p ?? undefined);
      return true;
    });
    const osc777Disp = term.parser.registerOscHandler(777, (data) => {
      const [k, title, ...rest] = data.split(";");
      if (k !== "notify") return false;
      return oscNotify([title, rest.join(";")].filter(Boolean).join(": "));
    });
    const osc99Disp = term.parser.registerOscHandler(99, (data) => {
      // ponytail: minimal kitty support, payload only; metadata if ever needed.
      const i = data.indexOf(";");
      return oscNotify(i >= 0 ? data.slice(i + 1) : data);
    });

    // When the app regains focus, clear notifications for the focused terminal.
    // The attention dot is left alone: it should linger so you can still see
    // which terminal wanted you, and clear only when you actually attend that
    // terminal (switch to its tab or type into it), not on mere window focus.
    const onWindowFocus = () => {
      if (!focusedRef.current) return;
      clearNotifications(tab.id);
      // On reopen / alt-tab back, the webview parks DOM focus on <body>, so the
      // mount-time focus is lost; restore it to the active terminal. Don't steal
      // focus from an open dialog or text input.
      const ae = document.activeElement;
      if (!ae || ae === document.body) termRef.current?.focus();
    };
    // Via the focus tracker (Tauri-authoritative) rather than the raw DOM
    // `focus` event, which WebKitGTK doesn't reliably emit on OS refocus.
    const offFocusGained = onFocusGained(onWindowFocus);

    // Clicking into the terminal attends it, so drop its attention dot (typing
    // already clears it via the key handler above). Bare window refocus does
    // not, by design: you dismiss a specific terminal by interacting with it.
    const container = containerRef.current;
    // A finished mouse selection, not onSelectionChange: that also fires on
    // every drag step and for the selections find and copy mode make. Left
    // button only, so a right-click on an old selection keeps the clipboard.
    const copyMouseSelection = () => {
      if (usePrefs.getState().copyOnSelect && term.hasSelection())
        void copyText(term.getSelection());
    };
    const onPointerDown = (e: MouseEvent) => {
      clearAttention();
      if (hinted) endHints();
      if (e.button === 0)
        document.addEventListener("mouseup", copyMouseSelection, { once: true });
    };
    container?.addEventListener("mousedown", onPointerDown);
    // Shift+Insert and a middle-click paste arrive as the page's own paste
    // event, which xterm would paste unchecked.
    const onNativePaste = (e: ClipboardEvent) => {
      const t = e.clipboardData?.getData("text/plain");
      if (!t) return;
      e.preventDefault();
      e.stopPropagation();
      pasteChecked(term, t);
    };
    container?.addEventListener("paste", onNativePaste, true);

    // Dropping files onto this pane pastes their shell-quoted paths. The
    // webview swallows native HTML5 drops, so the real paths arrive via
    // Tauri's drag-drop event; it's webview-global, so hit-test the (physical)
    // drop position against this pane and ignore drops elsewhere.
    const unlistenDrop = getCurrentWebview().onDragDropEvent((e) => {
      if (e.payload.type !== "drop" || !visibleRef.current) return;
      const rect = containerRef.current?.getBoundingClientRect();
      if (!rect) return;
      const x = e.payload.position.x / window.devicePixelRatio;
      const y = e.payload.position.y / window.devicePixelRatio;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom)
        return;
      const machine = terminalMachine(tab.id);
      if (machine) return void toast(`Dropped files stay on this computer; the terminal runs on ${machine}`);
      term.paste(e.payload.paths.map(shellQuote).join(" "));
      term.focus();
    });

    let raf = 0;
    const refit = () => {
      fit.fit();
      // The resize makes programs redraw; don't treat that as activity.
      if (sendSize(term)) activity.noteResize();
    };
    const ro = new ResizeObserver(() => {
      // Coalesce bursts of resize events into one fit per frame.
      cancelAnimationFrame(raf);
      if (!splitDragging()) raf = requestAnimationFrame(refit);
    });
    ro.observe(containerRef.current!);
    const offSplitDrag = onSplitDragEnd(refit);

    // Poll the screen once a second for the working -> waiting transition.
    lastScreen.current = screenText();
    screenChangedAt.current = Date.now();
    agentCheck.current = window.setInterval(agentCheckTick, 1000);

    return () => {
      closed = true;
      cancelAnimationFrame(raf);
      window.clearInterval(agentCheck.current);
      activity.dispose();
      ro.disconnect();
      offSplitDrag();
      resultsDisp.dispose();
      onDataDisp.dispose();
      onBellDisp.dispose();
      osc9Disp.dispose();
      osc777Disp.dispose();
      osc99Disp.dispose();
      cursorResetDisp.dispose();
      osc133Disp.dispose();
      viewMoveDisp.dispose();
      outputScrollDisp.dispose();
      resizeHintsDisp.dispose();
      term.textarea?.removeEventListener("blur", endHintsIfShown);
      onUserDisp.dispose();
      termEl?.removeEventListener("wheel", onWheel, true);
      onSelDisp.dispose();
      onTitleDisp.dispose();
      offFocusGained();
      container?.removeEventListener("mousedown", onPointerDown);
      container?.removeEventListener("paste", onNativePaste, true);
      document.removeEventListener("mouseup", copyMouseSelection);
      unlistenDrop.then((f) => f()).catch(() => {});
      clearActivity(tab.id);
      const buf = term.buffer.active;
      if (!findTerminal(tab.id)) agentGone(tab.id);
      else if (buf.type === "normal" && buf.viewportY < buf.baseY) savedScroll.set(tab.id, buf.baseY - buf.viewportY);
      closeSession(tab.id).catch(() => {});
      // Upstream leak: WebglRenderer never disposes its CursorBlinkStateManager
      // (the one MutableDisposable it does not register()), so the blink
      // interval survives dispose() and retains the whole terminal. Flipping
      // the option off first makes the renderer clear it.
      term.options.cursorBlink = false;
      // After the panes mounting in this same commit opened: xterm frees its
      // glyph atlas with the last terminal using it, and a session switch
      // would otherwise redraw every glyph from scratch.
      queueMicrotask(() => term.dispose());
      unregisterTerminal(tab.id);
      unregisterActions();
      mountedTerms.delete(tab.id);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply the system font once it resolves, in case this terminal was created
  // before the cache warmed (the very first open after launch), and the
  // chosen family whenever it changes.
  const fontFamily = usePrefs((s) => s.fontFamily);
  useEffect(() => {
    let cancelled = false;
    loadTerminalFont().then(() => {
      const term = termRef.current;
      if (cancelled || !term) return;
      const family = terminalFontFamily(fontFamily);
      const size = zoomedFontSize(zoomRef.current);
      if (term.options.fontFamily === family && term.options.fontSize === size) {
        return;
      }
      term.options.fontFamily = family;
      term.options.fontSize = size;
      fitRef.current?.fit();
      sendSize(term);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fontFamily]);

  const schemeId = usePrefs((s) => s.terminalScheme);
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.theme = terminalScheme(schemeId);
  }, [schemeId]);

  const lineHeight = usePrefs((s) => s.lineHeight);
  useEffect(() => {
    const term = termRef.current;
    if (!term || term.options.lineHeight === lineHeight) return;
    term.options.lineHeight = lineHeight;
    fitRef.current?.fit();
    sendSize(term);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lineHeight]);

  const scrollback = usePrefs((s) => s.scrollback);
  useEffect(() => {
    if (termRef.current) termRef.current.options.scrollback = scrollback;
  }, [scrollback]);

  const minimumContrast = usePrefs((s) => s.minimumContrast);
  useEffect(() => {
    const term = termRef.current;
    if (term) term.options.minimumContrastRatio = contrastRatio(minimumContrast);
  }, [minimumContrast]);

  const optionAsMeta = usePrefs((s) => s.optionAsMeta);
  useEffect(() => {
    if (termRef.current) termRef.current.options.macOptionIsMeta = optionAsMeta;
  }, [optionAsMeta]);

  const cursorStyle = usePrefs((s) => s.cursorStyle);
  const cursorBlink = usePrefs((s) => s.cursorBlink);
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.cursorStyle = cursorStyle;
    term.options.cursorBlink = cursorBlink;
  }, [cursorStyle, cursorBlink]);

  // Re-apply the font size when the zoom changes (Ctrl+± / Ctrl+0, or a change
  // to the default zoom for terminals following it).
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const size = zoomedFontSize(zoom);
    if (term.options.fontSize === size) return;
    term.options.fontSize = size;
    fitRef.current?.fit();
    sendSize(term);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  // When this pane becomes visible it's on screen, so drop its attention dot.
  // Hidden panes keep `visibility` (not `display`), so they keep their layout
  // dimensions and stay fitted in the background.
  const wasHidden = useRef(false);
  useEffect(() => {
    if (visible) {
      activityRef.current?.cancelIdle();
      // Watching this pane; let the next work burst re-establish the baseline.
      agentSawWork.current = false;
      waitingNotified.current = false;
      setAttention(tab.id, false);
      // All terminals share one WebGL glyph atlas. Its pages can merge or
      // move while this pane is hidden, and this pane's GPU copy is checked
      // by a per-page version that can match a different page, which leaves
      // most glyphs blank until a resize. Clearing makes every page upload
      // again.
      if (wasHidden.current) termRef.current?.clearTextureAtlas();
    }
    wasHidden.current = !visible;
  }, [visible]);

  // Take keyboard focus when this pane becomes the focused one, and clear its
  // notifications; only the focused terminal counts as attended, so opening a
  // session with splits doesn't wipe the other panes' notifications.
  useEffect(() => {
    if (focused) {
      clearNotifications(tab.id);
      termRef.current?.focus();
    }
  }, [focused]);

  // Refocus the active terminal on request (e.g. leaving sidebar navigation).
  const focusNonce = useUI((s) => s.focusNonce);
  useEffect(() => {
    if (focused && focusNonce) {
      termRef.current?.focus();
      useUI.getState().clearFocusRequest();
    }
  }, [focusNonce, focused]);

  // Rendered and focused before the next key event, so keys typed right after
  // the shortcut land in the query, not the shell. Reopening the bar
  // re-selects the previous query, so the next search can be typed over it.
  const openFind = () => {
    flushSync(() => setFindOpen(tab.id, true));
    findInputRef.current?.focus();
    findInputRef.current?.select();
  };
  openFindRef.current = openFind;

  // Search this pane's scrollback. xterm scrolls the hit into view and selects
  // it, which is the highlight. A search driven by typing is incremental, so
  // each keystroke refines the match under the cursor instead of walking
  // forward to the next one.
  const find = (dir: "next" | "prev", q = query, incremental = false, f = flags) => {
    const search = searchRef.current;
    if (!search || !q) {
      setNoMatch(false);
      setResults(null);
      search?.clearDecorations();
      return;
    }
    const opts = {
      incremental,
      caseSensitive: f.findCase,
      regex: f.findRegex,
      decorations: findDecorations(termRef.current?.options.theme ?? {}),
    };
    try {
      setNoMatch(!(dir === "next" ? search.findNext(q, opts) : search.findPrevious(q, opts)));
    } catch {
      // A regex still being typed, like "foo(", does not compile yet.
      setNoMatch(true);
      setResults(null);
    }
  };

  const toggleFlag = (key: keyof FindFlags) => {
    const next = { ...flags, [key]: !flags[key] };
    setFindFlags(tab.id, next);
    // The addon redraws the highlights only for a new query, not new options.
    searchRef.current?.clearDecorations();
    find("next", query, true, next);
  };

  const closeFind = (keepSelection = false) => {
    setFindOpen(tab.id, false);
    setNoMatch(false);
    setResults(null);
    searchRef.current?.clearDecorations();
    if (!keepSelection) termRef.current?.clearSelection();
    termRef.current?.focus();
  };

  const backToCopyMode = () => {
    const resume = findFromCopy.current;
    findFromCopy.current = null;
    closeFind(true);
    enterCopyModeRef.current?.(resume);
  };

  // The copy-mode shortcut works from the find bar too: the terminal's own key
  // handler never sees it while the query field has focus, so match it here and
  // hand the highlighted match to copy mode instead of dropping it.
  const findToCopyMode = (e: React.KeyboardEvent) => {
    const combo = effectiveCombo("terminal-copy-mode");
    if (!combo || !comboMatches(e.nativeEvent, combo)) return false;
    e.preventDefault();
    backToCopyMode();
    return true;
  };

  // Right-click menu acts on this exact pane's terminal.
  const copySelection = (mode: CopyMode) => {
    if (termRef.current) copyTermSelection(termRef.current, mode);
  };
  const pasteClipboard = () => {
    if (termRef.current) pasteIntoTerm(termRef.current, !!terminalMachine(tab.id));
  };
  const menuY = useRef<number | null>(null);
  // The other panes on screen in this session, as the menu opens.
  const [sendTargets, setSendTargets] = useState<
    { sessionId: string; id: string; title: string; pane: number }[]
  >([]);
  const findSendTargets = () => {
    const s = useSessions
      .getState()
      .sessions.find((x) => sessionTerminals(x).some((t) => t.id === tab.id));
    if (!s) return [];
    // Numbered in screen order, since two panes often share a title.
    return layoutLeafIds(s.layout).flatMap((groupId, i) => {
      const g = s.groups.find((x) => x.id === groupId);
      const t = g?.terminals.find((x) => x.id === g.activeTerminalId);
      return t && !t.view && t.id !== tab.id && mountedTerms.has(t.id)
        ? [{ sessionId: s.id, id: t.id, title: terminalDisplayTitle(t), pane: i + 1 }]
        : [];
    });
  };
  // Pasted, not run: the target gets focus so you can read it and press Enter.
  const sendSelection = (target: { sessionId: string; id: string }) => {
    const text = termRef.current?.getSelection();
    const to = mountedTerms.get(target.id);
    if (!text || !to) return;
    useSessions.getState().setActiveTerminal(target.sessionId, target.id);
    useUI.getState().focusTerminal();
    pasteChecked(to, text);
  };

  // Hidden panes must keep a real size (visibility, not display:none): an
  // xterm in a zero-size container loses its renderer dimensions, which
  // corrupts the cursor/scroll state and leaves a stale frame painted over the
  // prompt when the pane is shown again.
  return (
    <ContextMenu
      onOpenChange={(open) => {
        if (!open) return;
        setMenuLink(linkUrl);
        setSendTargets(findSendTargets());
        const line = menuY.current === null ? undefined : bookmarkRef.current?.lineAt(menuY.current);
        setMenuLine(line === undefined ? null : { line, marked: !!bookmarkRef.current?.has(line) });
      }}
    >
      <ContextMenuTrigger asChild>
        <div
          className="relative h-full w-full"
          style={{ visibility: visible ? "visible" : "hidden" }}
          onContextMenu={(e) => {
            menuY.current = e.clientY;
          }}
        >
          <div ref={containerRef} className="h-full w-full" />
          {sticky && (
            <button
              type="button"
              data-sticky-command
              title="Scroll to this command"
              onClick={() => stickyJumpRef.current(sticky.line)}
              className="absolute left-0 right-2 top-0 z-10 truncate border-b border-border bg-popover/95 px-2 py-0.5 text-left font-mono text-xs text-muted-foreground shadow-sm backdrop-blur-sm hover:text-foreground"
            >
              {sticky.text}
            </button>
          )}
          {hints && (
            <div className="pointer-events-none absolute inset-0 z-10" data-hints>
              {hints
                .filter((h) => h.label.startsWith(hintTyped))
                .map((h) => (
                  <span
                    key={h.label}
                    data-hint={h.label}
                    style={{ left: h.x, top: h.y }}
                    className="absolute rounded-sm bg-amber-400 px-0.5 font-mono text-xs font-bold leading-tight text-black shadow"
                  >
                    <span className="opacity-40">{hintTyped}</span>
                    {h.label.slice(hintTyped.length)}
                  </span>
                ))}
            </div>
          )}
          <div
            ref={bellFlashRef}
            data-bell-flash
            className="pointer-events-none absolute inset-0 z-10 bg-foreground opacity-0"
          />
          {!fits && visible && !tab.exited && (
            <div className="absolute bottom-2 right-3 z-10 flex items-center gap-2 rounded-md border border-border bg-popover/95 px-2 py-1 text-xs text-muted-foreground shadow-md">
              Sized for another screen
              <button
                type="button"
                className="rounded px-1.5 py-0.5 font-medium text-foreground hover:bg-secondary"
                onClick={() => void claimSize(tab.id)}
              >
                Use this size
              </button>
            </div>
          )}
          {!attached && !tab.exited && (
            <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-background/80 text-muted-foreground backdrop-blur-sm">
              <Loader2 className="size-6 animate-spin text-muted-foreground/80" />
              <span className="text-xs font-medium text-muted-foreground/70">
                Connecting...
              </span>
            </div>
          )}
          {findOpen && (
            // z-10 clears xterm's layer canvases (the link layer sits at
            // z-index 2): they are transparent, so without it the bar is
            // visible but every click on it lands on the canvas instead.
            <div className="absolute right-2 top-2 z-10 flex items-center gap-1 rounded-md border border-border bg-popover px-2 py-1 shadow-md">
              <input
                ref={findInputRef}
                value={query}
                placeholder="Find"
                spellCheck={false}
                aria-label="Find in terminal output"
                // Colour alone would leave a screen reader with no idea the
                // query found nothing.
                aria-invalid={noMatch}
                onChange={(e) => {
                  setFindQuery(tab.id, e.target.value);
                  find("next", e.target.value, true);
                }}
                onKeyDown={(e) => {
                  if (findToCopyMode(e)) return;
                  // VS Code's keys for the two toggles.
                  if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === "KeyC" || e.code === "KeyR")) {
                    e.preventDefault();
                    toggleFlag(e.code === "KeyC" ? "findCase" : "findRegex");
                  } else if (e.key === "Enter") {
                    e.preventDefault();
                    find(e.shiftKey ? "prev" : "next");
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    if (findFromCopy.current) backToCopyMode();
                    else closeFind();
                  }
                }}
                className={cn(
                  "w-40 bg-transparent text-sm outline-none",
                  noMatch && "text-destructive",
                )}
              />
              {results && query && (
                <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
                  {findCounter(results.index, results.count)}
                </span>
              )}
              {(
                [
                  ["findCase", "Match case", "C", CaseSensitive],
                  ["findRegex", "Use regular expression", "R", Regex],
                ] as const
              ).map(([key, label, letter, Icon]) => (
                <ActionTooltip key={key} label={`${label} (${FIND_ALT}${letter})`}>
                  <button
                    onClick={() => toggleFlag(key)}
                    aria-label={label}
                    aria-pressed={!!flags[key]}
                    className={cn(
                      "rounded hover:bg-secondary",
                      flags[key] && "bg-primary/20 text-primary",
                    )}
                  >
                    <Icon className="size-4" />
                  </button>
                </ActionTooltip>
              ))}
              <button
                onClick={() => find("prev")}
                aria-label="Find previous"
                className="rounded hover:bg-secondary"
              >
                <ChevronUp className="size-4" />
              </button>
              <button
                onClick={() => find("next")}
                aria-label="Find next"
                className="rounded hover:bg-secondary"
              >
                <ChevronDown className="size-4" />
              </button>
              <button
                onClick={() => closeFind()}
                aria-label="Close find"
                className="rounded hover:bg-secondary"
              >
                <X className="size-4" />
              </button>
            </div>
          )}
          {/* Where a link goes, since a terminal has no status bar to put it
              in. Sits outside the xterm element and takes no pointer events,
              so it can never swallow a click meant for the link it is
              describing. */}
          {link && (
            <div
              data-link-target
              style={link.style}
              className="pointer-events-none absolute z-20 truncate rounded border border-border bg-popover/90 px-1.5 py-0.5 text-xs text-muted-foreground shadow-sm"
            >
              {link.url}
              <span className="pl-1.5 opacity-60">
                {link.markdown ? markdownHint() : OPEN_LINK_HINT}
              </span>
            </div>
          )}
          {broadcasting && (
            <div
              data-broadcast
              className="pointer-events-none absolute bottom-1 left-1 rounded border border-primary bg-popover/90 px-2 py-0.5 text-xs text-foreground backdrop-blur-sm"
            >
              Typing into all panes · {shortcutLabel("session-broadcast")} stops
            </div>
          )}
          {copyModeOn && (
            <div
              data-copy-mode
              className="pointer-events-none absolute bottom-1 right-1 rounded border bg-popover/90 px-2 py-0.5 text-xs text-muted-foreground backdrop-blur-sm"
            >
              Copy mode · arrows move · Space select ·{" "}
              {shortcutLabel("terminal-find")} find · Enter copy · Esc exit
            </div>
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(e) => {
          if (menuMovesFocus.current) {
            menuMovesFocus.current = false;
            e.preventDefault();
          }
        }}
      >
        {menuLink && (
          <>
            <ContextMenuItem
              onSelect={() => {
                void copyText(menuLink);
                notifyCopied("raw");
              }}
            >
              {/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(menuLink) ? "Copy URL" : "Copy path"}
            </ContextMenuItem>
            <ContextMenuSeparator />
          </>
        )}
        <ContextMenuItem disabled={!hasSelection} onSelect={() => copySelection("raw")}>
          Copy
          <ContextMenuShortcut>{shortcutLabel("terminal-copy")}</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!hasSelection}
          onSelect={() => copySelection("dedent")}
        >
          Copy without indentation
          <ContextMenuShortcut>{shortcutLabel("terminal-copy-dedent")}</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem
          disabled={!hasSelection}
          onSelect={() => copySelection("paragraph")}
        >
          Copy as paragraph
          <ContextMenuShortcut>{shortcutLabel("terminal-copy-paragraph")}</ContextMenuShortcut>
        </ContextMenuItem>
        {sendTargets.length > 0 && (
          <ContextMenuSub>
            <ContextMenuSubTrigger disabled={!hasSelection}>Send selection to</ContextMenuSubTrigger>
            <ContextMenuSubContent>
              {sendTargets.map((t) => (
                <ContextMenuItem
                  key={t.id}
                  onSelect={() => {
                    menuMovesFocus.current = true;
                    setTimeout(() => sendSelection(t), 0);
                  }}
                >
                  {t.title}
                  <ContextMenuShortcut>pane {t.pane}</ContextMenuShortcut>
                </ContextMenuItem>
              ))}
            </ContextMenuSubContent>
          </ContextMenuSub>
        )}
        <ContextMenuItem
          onSelect={() => {
            if (termRef.current) copyTermOutput(termRef.current);
          }}
        >
          Copy all output
          <ContextMenuShortcut>{shortcutLabel("terminal-copy-all")}</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => copyLastOutputRef.current?.()}>
          Copy last command output
          <ContextMenuShortcut>{shortcutLabel("terminal-copy-last-output")}</ContextMenuShortcut>
        </ContextMenuItem>
        {menuLine && (
          <ContextMenuItem onSelect={() => bookmarkRef.current?.toggle(menuLine.line)}>
            {menuLine.marked ? "Remove bookmark" : "Bookmark this line"}
          </ContextMenuItem>
        )}
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={pasteClipboard}>
          Paste
          <ContextMenuShortcut>{shortcutLabel("terminal-paste")}</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          // Deferred past the menu's close (which also has to be told to leave
          // focus alone, above): both, because the menu blurs on its way out
          // whether or not it restores the trigger.
          onSelect={() => {
            menuMovesFocus.current = true;
            setTimeout(openFind, 0);
          }}
        >
          Find
          <ContextMenuShortcut>{shortcutLabel("terminal-find")}</ContextMenuShortcut>
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
});
