import { isMac } from "./platform";
import type { Side } from "./paneGeometry";
import { useUI } from "@/store/ui";
import { useSessions } from "@/store/sessions";
import { activeViewTab, showShortcuts } from "@/lib/views";
import { addTerminal, splitPane } from "@/lib/launch";
import {
  closeActiveTerminal,
  closeAllTerminals,
  flipActiveSplit,
  swapActivePane,
  evenActiveSplits,
  reopenClosedTerminal,
  focusPaneOnSide,
  resizeActivePane,
  cycleTerminal,
  cycleSession,
  cyclePane,
  moveTerminal,
  moveSession,
  renameActiveTerminal,
  toggleActiveTerminalMute,
  queueInputForActiveTerminal,
  openActiveSessionSettings,
  toggleActiveSessionUsage,
  toggleProfileUsage,
  toggleActiveSessionNotes,
  toggleActiveSessionBroadcast,
  moveTerminalToPane,
  closeActiveSession,
  goToNextFinishedOrWorkingTerminal,
  toggleMaximizePane,
  runTerminalAction,
} from "@/lib/actions";
import { goToPreviousSession } from "@/lib/sessionHistory";

export interface Combo {
  code: string; // KeyboardEvent.code, e.g. "KeyK", "BracketRight", "Tab"
  meta?: boolean;
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

export interface Shortcut {
  id: string;
  description: string;
  defaultCombo: Combo;
  run: () => void;
  // Handled inside the focused terminal (see TerminalPane), not the global
  // shortcut handler. Still listed/rebindable in the shortcuts panel; the
  // global handler skips it so the key reaches xterm.
  terminalOnly?: boolean;
  // Rate-limit OS key-repeat for actions that enqueue async UI/backend work.
  // Holding a key can still repeat, but queued repeat bursts won't all execute
  // after the UI catches up.
  repeatThrottleMs?: number;
}

const ui = () => useUI.getState();
const def = (mac: Combo, other: Combo): Combo => (isMac ? mac : other);

const SIDES: Side[] = ["left", "right", "up", "down"];
const SIDE_KEY: Record<Side, string> = {
  left: "ArrowLeft",
  right: "ArrowRight",
  up: "ArrowUp",
  down: "ArrowDown",
};
const SIDE_WORD: Record<Side, string> = {
  left: "on the left",
  right: "on the right",
  up: "above",
  down: "below",
};

export const SHORTCUTS: Shortcut[] = [
  {
    id: "palette",
    description: "Command palette",
    defaultCombo: def(
      { code: "KeyK", meta: true },
      { code: "KeyP", ctrl: true, shift: true },
    ),
    run: () => ui().togglePalette(),
  },
  {
    id: "launchers-palette",
    description: "Open launcher list",
    defaultCombo: def(
      { code: "KeyL", meta: true, shift: true },
      { code: "KeyL", ctrl: true, shift: true },
    ),
    // The palette pre-filtered to the Launchers section.
    run: () => ui().openPaletteWith("l:"),
  },
  {
    id: "terminals-palette",
    description: "Find a terminal",
    defaultCombo: def(
      { code: "KeyF", meta: true, alt: true },
      { code: "KeyF", ctrl: true, alt: true },
    ),
    // The palette pre-filtered to the Terminals section.
    run: () => ui().openPaletteWith("t:"),
  },
  {
    id: "new-session",
    description: "New session",
    defaultCombo: def(
      { code: "KeyN", meta: true },
      { code: "KeyN", ctrl: true, shift: true },
    ),
    run: () => ui().openNewSession(),
    repeatThrottleMs: 500,
  },
  {
    id: "new-terminal",
    description: "New terminal",
    defaultCombo: def(
      { code: "KeyT", meta: true },
      { code: "KeyT", ctrl: true, shift: true },
    ),
    run: () => void addTerminal(),
    repeatThrottleMs: 500,
  },
  {
    id: "split-pane",
    description: "Split right",
    defaultCombo: def(
      { code: "KeyD", meta: true },
      { code: "KeyD", ctrl: true, shift: true },
    ),
    run: () => void splitPane(undefined, "row"),
    repeatThrottleMs: 500,
  },
  {
    id: "split-pane-down",
    description: "Split down",
    defaultCombo: def(
      { code: "KeyD", meta: true, shift: true },
      { code: "KeyD", ctrl: true, alt: true },
    ),
    run: () => void splitPane(undefined, "col"),
    repeatThrottleMs: 500,
  },
  {
    id: "close-terminal",
    description: "Close terminal",
    defaultCombo: def(
      { code: "KeyW", meta: true },
      { code: "KeyW", ctrl: true, shift: true },
    ),
    run: () => closeActiveTerminal(),
    repeatThrottleMs: 500,
  },
  {
    id: "reopen-terminal",
    description: "Reopen closed terminal",
    // A browser's reopen-tab key; Ctrl+Shift+T is already New terminal.
    defaultCombo: def(
      { code: "KeyT", meta: true, shift: true },
      { code: "KeyT", ctrl: true, shift: true, alt: true },
    ),
    run: () => reopenClosedTerminal(),
  },
  {
    id: "close-all-terminals",
    description: "Close all terminals",
    defaultCombo: def(
      { code: "KeyW", meta: true, shift: true },
      { code: "KeyW", ctrl: true, alt: true },
    ),
    run: () => closeAllTerminals(),
    repeatThrottleMs: 500,
  },
  {
    id: "rename-terminal",
    description: "Rename terminal",
    // Shift so plain F2 still reaches TUI apps (htop, mc) in the terminal.
    defaultCombo: { code: "F2", shift: true },
    run: () => renameActiveTerminal(),
  },
  {
    id: "mute-terminal",
    description: "Mute / unmute terminal",
    // M alone is the app menu, so mute takes Alt and keeps the mnemonic.
    defaultCombo: def(
      { code: "KeyM", meta: true, alt: true },
      { code: "KeyM", ctrl: true, alt: true },
    ),
    run: () => toggleActiveTerminalMute(),
  },
  {
    id: "queue-input",
    description: "Queue input for the terminal",
    // Enter, since it sends a line, only later.
    defaultCombo: def(
      { code: "Enter", meta: true, alt: true },
      { code: "Enter", ctrl: true, alt: true },
    ),
    run: () => queueInputForActiveTerminal(),
  },
  {
    id: "close-session",
    description: "Close session",
    defaultCombo: def(
      { code: "KeyW", meta: true, alt: true },
      { code: "KeyW", ctrl: true, alt: true, shift: true },
    ),
    run: () => closeActiveSession(),
    repeatThrottleMs: 500,
  },
  {
    id: "close-all-windows",
    description: "Close all windows",
    // Not Cmd+Shift+Q, which logs out on macOS.
    defaultCombo: def(
      { code: "KeyQ", meta: true, alt: true },
      { code: "KeyQ", ctrl: true, shift: true },
    ),
    run: () => ui().setCloseAllOpen(true),
  },
  {
    id: "terminal-copy",
    description: "Copy",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyC", meta: true },
      { code: "KeyC", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-copy"),
  },
  {
    id: "terminal-find",
    description: "Find in terminal output",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyF", meta: true },
      { code: "KeyF", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-find"),
  },
  {
    id: "terminal-paste",
    description: "Paste",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyV", meta: true },
      { code: "KeyV", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-paste"),
  },
  {
    id: "terminal-copy-dedent",
    description: "Copy without indentation",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyC", meta: true, alt: true },
      { code: "KeyC", ctrl: true, alt: true },
    ),
    run: () => runTerminalAction("terminal-copy-dedent"),
  },
  {
    id: "terminal-copy-paragraph",
    description: "Copy as paragraph",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyC", meta: true, alt: true, shift: true },
      { code: "KeyC", ctrl: true, alt: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-copy-paragraph"),
  },
  {
    id: "terminal-copy-all",
    description: "Copy all output",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyA", meta: true, alt: true, shift: true },
      { code: "KeyA", ctrl: true, alt: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-copy-all"),
  },
  {
    id: "terminal-copy-last-output",
    description: "Copy the last command's output",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyO", meta: true, alt: true, shift: true },
      { code: "KeyO", ctrl: true, alt: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-copy-last-output"),
  },
  {
    id: "terminal-bookmark",
    description: "Bookmark the cursor's line, or remove its bookmark",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyM", meta: true, alt: true, shift: true },
      { code: "KeyM", ctrl: true, alt: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-bookmark"),
  },
  {
    id: "terminal-hints",
    description: "Open a link or path on screen by its label",
    terminalOnly: true,
    defaultCombo: def(
      { code: "KeyH", meta: true, shift: true },
      { code: "KeyH", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-hints"),
  },
  {
    id: "terminal-scroll-top",
    description: "Scroll to the top of the output",
    terminalOnly: true,
    defaultCombo: def(
      { code: "Home", meta: true },
      { code: "Home", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-scroll-top"),
  },
  {
    id: "terminal-scroll-bottom",
    description: "Scroll to the bottom of the output",
    terminalOnly: true,
    defaultCombo: def(
      { code: "End", meta: true },
      { code: "End", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-scroll-bottom"),
  },
  {
    id: "terminal-copy-mode",
    description: "Copy mode (select with the keyboard)",
    terminalOnly: true,
    defaultCombo: def(
      { code: "Space", meta: true, shift: true },
      { code: "Space", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("terminal-copy-mode"),
  },
  {
    id: "prev-prompt",
    description: "Scroll to previous shell prompt or bookmark",
    terminalOnly: true,
    defaultCombo: def(
      { code: "ArrowUp", meta: true, shift: true },
      { code: "ArrowUp", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("prev-prompt"),
  },
  {
    id: "next-prompt",
    description: "Scroll to next shell prompt or bookmark",
    terminalOnly: true,
    defaultCombo: def(
      { code: "ArrowDown", meta: true, shift: true },
      { code: "ArrowDown", ctrl: true, shift: true },
    ),
    run: () => runTerminalAction("next-prompt"),
  },
  {
    id: "next-terminal",
    description: "Next terminal",
    defaultCombo: { code: "PageDown", ctrl: true },
    run: () => cycleTerminal(1),
  },
  {
    id: "prev-terminal",
    description: "Previous terminal",
    defaultCombo: { code: "PageUp", ctrl: true },
    run: () => cycleTerminal(-1),
  },
  {
    id: "next-session",
    description: "Next session",
    defaultCombo: def(
      { code: "PageDown", meta: true, alt: true },
      { code: "PageDown", ctrl: true, alt: true },
    ),
    run: () => cycleSession(1),
  },
  {
    id: "prev-session",
    description: "Previous session",
    defaultCombo: def(
      { code: "PageUp", meta: true, alt: true },
      { code: "PageUp", ctrl: true, alt: true },
    ),
    run: () => cycleSession(-1),
  },
  {
    id: "next-finished-or-working",
    description: "Next finished or working terminal",
    defaultCombo: def(
      { code: "KeyU", meta: true, alt: true },
      { code: "KeyU", ctrl: true, alt: true },
    ),
    run: () => goToNextFinishedOrWorkingTerminal(),
  },
  {
    id: "prev-visited-session",
    description: "Previously visited session (hold to go further back)",
    defaultCombo: def(
      { code: "Minus", meta: true, alt: true },
      { code: "Minus", ctrl: true, alt: true },
    ),
    run: () => goToPreviousSession(),
  },
  {
    id: "next-pane",
    description: "Next pane (split)",
    // Tab, not a bracket: on several layouts (German among them) a bracket sits
    // behind AltGr, which puts the shortcut we print out of the user's reach.
    // Ctrl rather than Cmd on macOS too, since Ctrl+Tab cycles tabs there as
    // well, and one binding is one thing to learn.
    defaultCombo: { code: "Tab", ctrl: true },
    run: () => cyclePane(1),
  },
  {
    id: "prev-pane",
    description: "Previous pane (split)",
    defaultCombo: { code: "Tab", ctrl: true, shift: true },
    run: () => cyclePane(-1),
  },
  {
    id: "maximize-pane",
    description: "Maximize or restore pane (split)",
    // Cmd+Shift+Enter, the maximize-pane key common in Mac terminals.
    defaultCombo: def(
      { code: "Enter", meta: true, shift: true },
      { code: "Enter", ctrl: true, shift: true },
    ),
    run: () => toggleMaximizePane(),
  },
  {
    id: "flip-split",
    description: "Flip split direction (side by side or stacked)",
    defaultCombo: def(
      { code: "KeyR", meta: true, alt: true },
      { code: "KeyR", ctrl: true, alt: true },
    ),
    run: () => flipActiveSplit(),
  },
  {
    id: "swap-pane",
    description: "Swap pane with the next one (split)",
    defaultCombo: def(
      { code: "KeyS", meta: true, alt: true },
      { code: "KeyS", ctrl: true, alt: true },
    ),
    run: () => swapActivePane(),
  },
  {
    id: "even-splits",
    description: "Make all splits even",
    // Ctrl+= alone is zoom in; Alt keeps them apart.
    defaultCombo: def(
      { code: "Equal", meta: true, alt: true },
      { code: "Equal", ctrl: true, alt: true },
    ),
    run: () => evenActiveSplits(),
  },
  ...SIDES.map(
    (side): Shortcut => ({
      id: `focus-pane-${side}`,
      description: `Go to the pane ${SIDE_WORD[side]}`,
      // iTerm2's and Ghostty's keys.
      defaultCombo: def(
        { code: SIDE_KEY[side], meta: true, alt: true },
        { code: SIDE_KEY[side], ctrl: true, alt: true },
      ),
      run: () => focusPaneOnSide(side),
    }),
  ),
  ...SIDES.map(
    (side): Shortcut => ({
      id: `resize-pane-${side}`,
      description: `Move the pane's divider ${side}`,
      defaultCombo: def(
        { code: SIDE_KEY[side], meta: true, ctrl: true },
        { code: SIDE_KEY[side], ctrl: true, alt: true, shift: true },
      ),
      run: () => resizeActivePane(side),
    }),
  ),
  {
    id: "move-terminal-right",
    description: "Move terminal right",
    defaultCombo: { code: "PageDown", ctrl: true, shift: true },
    run: () => moveTerminal(1),
  },
  {
    id: "move-terminal-left",
    description: "Move terminal left",
    defaultCombo: { code: "PageUp", ctrl: true, shift: true },
    run: () => moveTerminal(-1),
  },
  {
    id: "move-terminal-next-pane",
    description: "Move terminal to next pane",
    defaultCombo: def(
      { code: "BracketRight", meta: true, alt: true },
      { code: "BracketRight", ctrl: true, alt: true },
    ),
    run: () => moveTerminalToPane(1),
    repeatThrottleMs: 500,
  },
  {
    id: "move-terminal-prev-pane",
    description: "Move terminal to previous pane",
    defaultCombo: def(
      { code: "BracketLeft", meta: true, alt: true },
      { code: "BracketLeft", ctrl: true, alt: true },
    ),
    run: () => moveTerminalToPane(-1),
    repeatThrottleMs: 500,
  },
  {
    id: "move-session-down",
    description: "Move session down",
    defaultCombo: def(
      { code: "PageDown", meta: true, alt: true, shift: true },
      { code: "PageDown", ctrl: true, alt: true, shift: true },
    ),
    run: () => moveSession(1),
  },
  {
    id: "move-session-up",
    description: "Move session up",
    defaultCombo: def(
      { code: "PageUp", meta: true, alt: true, shift: true },
      { code: "PageUp", ctrl: true, alt: true, shift: true },
    ),
    run: () => moveSession(-1),
  },
  {
    id: "focus-sessions",
    description: "Focus session list",
    defaultCombo: def(
      { code: "KeyE", meta: true, shift: true },
      { code: "KeyE", ctrl: true, shift: true },
    ),
    run: () => focusSessions(),
  },
  {
    id: "focus-terminal",
    description: "Focus current terminal",
    // L went to the launchers palette (better mnemonic there).
    defaultCombo: def(
      { code: "KeyJ", meta: true, shift: true },
      { code: "KeyJ", ctrl: true, shift: true },
    ),
    run: () => ui().focusTerminal(),
  },
  {
    id: "toggle-sidebar",
    description: "Toggle sidebar",
    defaultCombo: def(
      { code: "KeyB", meta: true },
      { code: "KeyB", ctrl: true, shift: true },
    ),
    run: () => ui().toggleSidebar(),
  },
  {
    id: "sidebar-menu",
    description: "Sidebar menu",
    // Shares the sidebar's B, one modifier along, since it opens on the panel.
    defaultCombo: def(
      { code: "KeyB", meta: true, shift: true },
      { code: "KeyB", ctrl: true, alt: true },
    ),
    run: () => ui().toggleSidebarMenu(),
  },
  {
    id: "status-board",
    description: "Status board",
    // A for all sessions, or agents.
    defaultCombo: def(
      { code: "KeyA", meta: true, shift: true },
      { code: "KeyA", ctrl: true, shift: true },
    ),
    run: () => ui().setBoardOpen(!ui().boardOpen),
  },
  {
    id: "notifications",
    description: "Notifications",
    defaultCombo: def(
      { code: "KeyO", meta: true, shift: true },
      { code: "KeyO", ctrl: true, shift: true },
    ),
    run: () => ui().openNotifications(),
  },
  {
    id: "app-menu",
    description: "App menu",
    defaultCombo: def(
      { code: "KeyM", meta: true, shift: true },
      { code: "KeyM", ctrl: true, shift: true },
    ),
    run: () => ui().toggleProfileMenu(),
  },
  {
    id: "settings",
    description: "Settings",
    defaultCombo: def({ code: "Comma", meta: true }, { code: "Comma", ctrl: true }),
    run: () => ui().openSettings(),
  },
  {
    id: "session-settings",
    description: "Session settings",
    defaultCombo: def(
      { code: "Comma", meta: true, shift: true },
      { code: "Comma", ctrl: true, shift: true },
    ),
    run: () => openActiveSessionSettings(),
  },
  {
    id: "session-usage",
    description: "Session resource usage",
    defaultCombo: def(
      { code: "KeyR", meta: true, shift: true },
      { code: "KeyR", ctrl: true, shift: true },
    ),
    run: () => toggleActiveSessionUsage(),
  },
  {
    id: "profile-usage",
    description: "Resource usage of all sessions",
    defaultCombo: def(
      { code: "KeyR", meta: true, alt: true, shift: true },
      { code: "KeyR", ctrl: true, alt: true, shift: true },
    ),
    run: () => toggleProfileUsage(),
  },
  {
    id: "session-broadcast",
    description: "Type into all panes of the session",
    defaultCombo: def(
      { code: "KeyI", meta: true, alt: true },
      { code: "KeyI", ctrl: true, alt: true },
    ),
    run: () => toggleActiveSessionBroadcast(),
  },
  {
    id: "session-notes",
    description: "Session notes",
    // N for notes; plain Cmd/Ctrl+Shift+N is already New session on Linux.
    defaultCombo: def(
      { code: "KeyN", meta: true, alt: true },
      { code: "KeyN", ctrl: true, alt: true },
    ),
    run: () => toggleActiveSessionNotes(),
  },
  {
    id: "help",
    description: "Keyboard shortcuts",
    defaultCombo: def({ code: "Slash", meta: true }, { code: "Slash", ctrl: true }),
    run: () => {
      const s = useUI.getState();
      if (s.helpOpen) return s.setHelpOpen(false);
      const tab = activeViewTab("shortcuts");
      if (tab) useSessions.getState().closeTerminal(tab);
      else showShortcuts();
    },
  },
];

// Shown in the panel as fixed references (not rebindable).
export const STATIC_SHORTCUTS: { keys: string; description: string }[] = [
  { keys: isMac ? "⌘+ / ⌘- / ⌘0" : "Ctrl++ / Ctrl+- / Ctrl+0", description: "Zoom terminal in / out / reset" },
  { keys: isMac ? "⌘1–9" : "Alt+1–9", description: "Jump to terminal 1–9" },
  { keys: isMac ? "⌘⌥1–9" : "Ctrl+Alt+1–9", description: "Jump to session 1–9" },
  { keys: "↑ / ↓ or j / k", description: "Move between sessions (list focused)" },
  { keys: "Enter", description: "Open highlighted session" },
  { keys: "x", description: "Close highlighted session" },
  { keys: "Esc", description: "Back to terminal / close dialog" },
  { keys: "?", description: "This shortcuts panel" },
];

function focusSessions() {
  const find = () => document.querySelector<HTMLElement>("[data-session-list]");
  const el = find();
  if (el) el.focus();
  else {
    useUI.getState().toggleSidebar();
    setTimeout(() => find()?.focus(), 50);
  }
}

export function comboMatches(e: KeyboardEvent, c: Combo): boolean {
  return (
    e.code === c.code &&
    e.metaKey === !!c.meta &&
    e.ctrlKey === !!c.ctrl &&
    e.shiftKey === !!c.shift &&
    e.altKey === !!c.alt
  );
}

const CODE_LABEL: Record<string, string> = {
  Tab: "Tab",
  PageUp: "PgUp",
  PageDown: "PgDn",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Backquote: "`",
  Minus: "-",
  Equal: "=",
  Space: "Space",
  Enter: "Enter",
  ArrowUp: "↑",
  ArrowDown: "↓",
  ArrowLeft: "←",
  ArrowRight: "→",
};

function codeLabel(code: string): string {
  if (CODE_LABEL[code]) return CODE_LABEL[code];
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return code;
}

export function comboToString(c: Combo): string {
  const parts: string[] = [];
  if (isMac) {
    if (c.ctrl) parts.push("⌃");
    if (c.alt) parts.push("⌥");
    if (c.shift) parts.push("⇧");
    if (c.meta) parts.push("⌘");
    return parts.join("") + codeLabel(c.code);
  }
  if (c.ctrl) parts.push("Ctrl");
  if (c.alt) parts.push("Alt");
  if (c.shift) parts.push("Shift");
  if (c.meta) parts.push("Meta");
  parts.push(codeLabel(c.code));
  return parts.join("+");
}

const MOD_CODES = /^(Shift|Control|Alt|Meta|OS)(Left|Right)?$/;

/**
 * Build a Combo from a keydown while recording. Returns null until a real key
 * with at least one of ⌘/Ctrl/Alt is pressed (a bare key would clobber the
 * terminal, so we require a modifier).
 */
export function comboFromEvent(e: KeyboardEvent): Combo | null {
  if (MOD_CODES.test(e.code)) return null;
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return null;
  return {
    code: e.code,
    meta: e.metaKey || undefined,
    ctrl: e.ctrlKey || undefined,
    shift: e.shiftKey || undefined,
    alt: e.altKey || undefined,
  };
}

export function matchJumpDigit(e: KeyboardEvent): number | null {
  const ok = isMac ? e.metaKey && !e.altKey : e.altKey && !e.ctrlKey;
  if (ok && /^Digit[1-9]$/.test(e.code)) return Number(e.code.slice(5)) - 1;
  return null;
}

/**
 * The 0-based session index for ⌘⌥1–9 (macOS) or Ctrl+Alt+1–9, else null.
 * AltGr is left alone: some layouts type characters like @ with it.
 */
export function matchSessionDigit(e: KeyboardEvent): number | null {
  const ok = isMac ? e.metaKey && e.altKey && !e.ctrlKey : e.ctrlKey && e.altKey && !e.metaKey;
  if (!ok || e.shiftKey || e.getModifierState?.("AltGraph")) return null;
  return /^Digit[1-9]$/.test(e.code) ? Number(e.code.slice(5)) - 1 : null;
}

// Terminal zoom. Uses the platform's primary modifier. Zoom IN ignores Shift so
// both Ctrl+= and Ctrl++ (Shift+=) work, like browsers/GNOME Terminal. Zoom OUT
// requires Shift to be UP: Ctrl+Shift+- is Ctrl+_ (e.g. emacs undo), which must
// reach the terminal. Not rebindable (the +/= Shift ambiguity doesn't fit the
// single-combo model).
export function matchZoom(e: KeyboardEvent): "in" | "out" | "reset" | null {
  const primary = isMac ? e.metaKey : e.ctrlKey;
  if (!primary || e.altKey) return null;
  switch (e.code) {
    case "Equal":
    case "NumpadAdd":
      return "in";
    case "Minus":
      return e.shiftKey ? null : "out";
    case "NumpadSubtract":
      return "out";
    case "Digit0":
    case "Numpad0":
      return "reset";
    default:
      return null;
  }
}
