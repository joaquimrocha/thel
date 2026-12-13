import { create } from "zustand";
import { emit, listen } from "@tauri-apps/api/event";
import {
  clampLineHeight,
  clampScrollback,
  SCROLLBACK_DEFAULT,
  clampZoomOffset,
  DEFAULT_SCHEME,
  TERMINAL_SCHEMES,
  type TerminalSchemeId,
} from "@/lib/theme";
import { isMac, runsDaemon } from "@/lib/platform";
import { parseTriggers, type OutputTrigger } from "@/lib/triggers";
import { parseLayouts, type SessionLayout } from "@/lib/sessionLayouts";

// Small persisted UI preferences (localStorage, like the theme).
const COPY_TOASTS_KEY = "thel.copyToasts";
const CONFIRM_PASTE_KEY = "thel.confirmMultilinePaste";
const COPY_ON_SELECT_KEY = "thel.copyOnSelect";
const ZOOM_KEY = "thel.terminalZoom";
const CUSTOM_TITLEBAR_KEY = "thel.customTitlebar";
const SESSION_DIR_KEY = "thel.newTerminalInSessionDir";
const PANELS_AS_TABS_KEY = "thel.panelsAsTabs";
// Named for the daemon it originally switched on. Kept, along with the "1"/"0"
// it has always stored for keep/stop, so the setting survives an upgrade in
// either direction: a build that predates "ask each time" reads that one value
// as stop, which is the safe half of the question it can't pose.
const SESSIONS_ON_CLOSE_KEY = "thel.useDaemon";
const NOTIFY_DESKTOP_KEY = "thel.notifyDesktop";
const NOTIFY_BELL_KEY = "thel.notifyBell";
const RAISE_KEY = "thel.raiseOnAttention";
const NOTIFY_WAITING_KEY = "thel.notifyAgentWaiting";
const NOTIFY_FINISHED_KEY = "thel.notifyCommandFinished";
const GROUP_BY_REPO_KEY = "thel.groupSessionsByRepo";
const UPDATE_BASE_KEY = "thel.updateBaseFirst";
const MARK_IDLE_KEY = "thel.markIdle";
const SESSION_CLI_KEY = "thel.sessionCli";
const PHONE_ACCESS_KEY = "thel.phoneAccess";
const CURSOR_STYLE_KEY = "thel.cursorStyle";
const CURSOR_BLINK_KEY = "thel.cursorBlink";
const DIM_PANES_KEY = "thel.dimInactivePanes";
const GROW_PANE_KEY = "thel.growActivePane";
const VISUAL_BELL_KEY = "thel.visualBell";
const OPTION_META_KEY = "thel.optionAsMeta";
const MIN_CONTRAST_KEY = "thel.minimumContrast";
const FONT_FAMILY_KEY = "thel.fontFamily";
const SCHEME_KEY = "thel.terminalScheme";
const LINE_HEIGHT_KEY = "thel.lineHeight";
const SCROLLBACK_KEY = "thel.scrollback";
const EDITOR_KEY = "thel.editorCommand";
const TRIGGERS_KEY = "thel.outputTriggers";
const LAYOUTS_KEY = "thel.sessionLayouts";
const MACHINES_KEY = "thel.machines";
const WORKTREE_SETUP_KEY = "thel.worktreeSetup";
const DEFAULT_LAYOUT_KEY = "thel.defaultSessionLayout";
const LAST_LAYOUT_KEY = "thel.lastSessionLayout";

function toScheme(v: unknown): TerminalSchemeId {
  return typeof v === "string" && Object.prototype.hasOwnProperty.call(TERMINAL_SCHEMES, v)
    ? (v as TerminalSchemeId)
    : DEFAULT_SCHEME;
}
const NOTIFY_COMMAND_KEY = "thel.notifyCommand";
const NOTIFY_COMMAND_WHEN_KEY = "thel.notifyCommandWhen";
const NOTIFY_AWAY_MINUTES_KEY = "thel.notifyAwayMinutes";

// Prefs live in localStorage shared by every app window, but each window caches
// them in its own store. We broadcast each change so the others update live
// instead of only on next launch (push-based; no polling). `applyingRemote`
// guards against re-emitting a change we just received.
const SYNC_EVENT = "prefs:changed";
let applyingRemote = false;
function broadcast(key: string, value: boolean | number | string): void {
  if (applyingRemote) return;
  void emit(SYNC_EVENT, { key, value }).catch(() => {});
}

function persistBool(key: string, value: boolean): void {
  try {
    localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // ignore
  }
  broadcast(key, value);
}

function persistNum(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(value));
  } catch {
    // ignore
  }
  broadcast(key, value);
}

function readBool(key: string, def: boolean): boolean {
  if (typeof localStorage === "undefined") return def;
  const v = localStorage.getItem(key);
  return v === null ? def : v === "1";
}

function persistStr(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore
  }
  broadcast(key, value);
}

function readNum(key: string, def: number): number {
  if (typeof localStorage === "undefined") return def;
  const v = localStorage.getItem(key);
  const n = v === null ? NaN : Number(v);
  return Number.isFinite(n) ? n : def;
}

/** The stored machines: a JSON array of SSH targets. */
function toMachines(json: string | null): string[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((m): m is string => typeof m === "string" && !!m) : [];
  } catch {
    return [];
  }
}

/** The stored setup commands: a JSON object of strings by repo path. */
function toWorktreeSetup(json: string | null): Record<string, string> {
  try {
    const v: unknown = JSON.parse(json ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v).filter((e): e is [string, string] => typeof e[1] === "string" && !!e[1]),
    );
  } catch {
    return {};
  }
}

/** The terminal cursor's shape. */
export type CursorStyle = "block" | "bar" | "underline";

function toCursorStyle(v: unknown): CursorStyle {
  return v === "bar" || v === "underline" ? v : "block";
}

/** What a window closing does to the terminals it was showing. */
export type SessionsOnClose = "keep" | "stop" | "ask";

const ON_CLOSE_STORED: Record<SessionsOnClose, string> = {
  keep: "1",
  stop: "0",
  ask: "ask",
};

/** Decode the stored value; anything unrecognised means the default, keep. */
function toSessionsOnClose(v: string | null): SessionsOnClose {
  return v === "0" ? "stop" : v === "ask" ? "ask" : "keep";
}

function readSessionsOnClose(): SessionsOnClose {
  if (typeof localStorage === "undefined") return "keep";
  return toSessionsOnClose(localStorage.getItem(SESSIONS_ON_CLOSE_KEY));
}

/** When the notification command runs: only while the user is away from thel
 * (window unfocused, or no input for a while), or for every notification. */
export type NotifyCommandWhen = "away" | "always";

/** Range of the "away after" setting, in minutes. */
export const AWAY_MINUTES_MIN = 1;
export const AWAY_MINUTES_MAX = 120;

function clampAwayMinutes(n: number): number {
  if (!Number.isFinite(n)) return 5;
  return Math.min(AWAY_MINUTES_MAX, Math.max(AWAY_MINUTES_MIN, Math.round(n)));
}

function readStr(key: string, def: string): string {
  if (typeof localStorage === "undefined") return def;
  return localStorage.getItem(key) ?? def;
}

interface PrefsState {
  // The split pane with focus takes most of the room; the others shrink.
  growActivePane: boolean;
  setGrowActivePane: (value: boolean) => void;
  cursorStyle: CursorStyle;
  setCursorStyle: (value: CursorStyle) => void;
  cursorBlink: boolean;
  setCursorBlink: (value: boolean) => void;
  // Fade the split panes that do not have focus.
  dimInactivePanes: boolean;
  setDimInactivePanes: (value: boolean) => void;
  // Flash the terminal when its program rings the bell.
  visualBell: boolean;
  setVisualBell: (value: boolean) => void;
  // macOS: Option sends Meta (ESC prefix) instead of typing its special
  // characters.
  optionAsMeta: boolean;
  setOptionAsMeta: (value: boolean) => void;
  // Lighten or darken text whose colour is too close to its background.
  minimumContrast: boolean;
  setMinimumContrast: (value: boolean) => void;
  // The terminal font family; empty means the system monospace font.
  fontFamily: string;
  setFontFamily: (value: string) => void;
  terminalScheme: TerminalSchemeId;
  setTerminalScheme: (value: TerminalSchemeId) => void;
  lineHeight: number;
  // Lines each terminal keeps above the screen.
  scrollback: number;
  setScrollback: (value: number) => void;
  setLineHeight: (value: number) => void;
  // The command a Ctrl+clicked path opens in, with {file}, {line} and {col};
  // empty means the default app.
  editorCommand: string;
  setEditorCommand: (value: string) => void;
  // Patterns that raise a notification when a terminal prints a match.
  outputTriggers: OutputTrigger[];
  setOutputTriggers: (value: OutputTrigger[]) => void;
  // Pane arrangements saved from sessions, offered for new ones.
  sessionLayouts: SessionLayout[];
  setSessionLayouts: (value: SessionLayout[]) => void;
  // Other computers whose sessions open here, by SSH target (a host
  // ~/.ssh/config knows, or user@host). Shared by every profile.
  machines: string[];
  setMachines: (value: string[]) => void;
  // The command to run in each new worktree of a repo, keyed by the repo's
  // main checkout.
  // Name of the saved layout New Session starts from ("" = one terminal).
  // By name, since saving a layout again under its name gives it a new id.
  defaultSessionLayout: string;
  setDefaultSessionLayout: (name: string) => void;
  // Name of the layout the last New Session used, picked when none is starred.
  lastSessionLayout: string;
  setLastSessionLayout: (name: string) => void;
  worktreeSetup: Record<string, string>;
  // An empty command forgets the repo's.
  setWorktreeSetup: (repo: string, command: string) => void;

  // Show an in-app toast when copying from a terminal.
  copyToasts: boolean;
  setCopyToasts: (value: boolean) => void;
  // Copy text to the clipboard as soon as it is selected with the mouse.
  copyOnSelect: boolean;
  setCopyOnSelect: (value: boolean) => void;
  // Ask before a paste whose line breaks the program could run one by one.
  confirmMultilinePaste: boolean;
  setConfirmMultilinePaste: (value: boolean) => void;
  // Default zoom offset (px from the system font size) for terminals that the
  // user hasn't individually zoomed.
  terminalZoom: number;
  setTerminalZoom: (value: number) => void;
  // Use thel's own window decoration (OS decorations off) vs the native one.
  customTitlebar: boolean;
  setCustomTitlebar: (value: boolean) => void;
  // Open a new terminal in the session's own directory rather than following
  // the one you were last in. Default off, so new terminals follow.
  newTerminalInSessionDir: boolean;
  setNewTerminalInSessionDir: (value: boolean) => void;
  // Notes, resource usage, shortcuts and Markdown files open as tabs in the
  // active pane rather than as side panels. Default off.
  panelsAsTabs: boolean;
  setPanelsAsTabs: (value: boolean) => void;
  // What happens to a window's terminals when it closes (unix): keep them
  // running in the background, stop them, or ask at the time. Default keep.
  sessionsOnClose: SessionsOnClose;
  setSessionsOnClose: (value: SessionsOnClose) => void;
  // Desktop (OS) notifications when the window is unfocused; the in-app
  // notification list is unaffected. Master switch for the ones below.
  notifyDesktop: boolean;
  setNotifyDesktop: (value: boolean) => void;
  // Notify when a program rings the terminal bell.
  notifyBell: boolean;
  setNotifyBell: (value: boolean) => void;
  // Move a session to the top of the sidebar when it raises a notification.
  raiseOnAttention: boolean;
  setRaiseOnAttention: (value: boolean) => void;
  // Notify when a busy terminal (a resident agent) goes quiet, i.e. its turn
  // ended. Best-effort screen-activity heuristic.
  notifyAgentWaiting: boolean;
  setNotifyAgentWaiting: (value: boolean) => void;
  // Notify when a foreground command finishes in a background terminal.
  notifyCommandFinished: boolean;
  setNotifyCommandFinished: (value: boolean) => void;
  // Group the sidebar's sessions under their repo (one header per repo, all of
  // its worktrees beneath). Default off: a flat list in the user's order.
  // New Session brings a worktree's base branch up to date from its remote
  // before starting the new branch from it.
  updateBaseFirst: boolean;
  setUpdateBaseFirst: (value: boolean) => void;
  groupSessionsByRepo: boolean;
  setGroupSessionsByRepo: (value: boolean) => void;
  // Show a terminal the daemon reports idle with a gray dot. Off draws it as
  // running.
  markIdle: boolean;
  setMarkIdle: (value: boolean) => void;
  // Let programs in thel's terminals use `thel session`. Default off: it
  // lets them start and type into terminals with the user's authority.
  sessionCli: boolean;
  setSessionCli: (value: boolean) => void;
  /** Serve the phone page to the user's tailnet (see docs/phone.md). */
  phoneAccess: boolean;
  setPhoneAccess: (on: boolean) => void;
  // Shell command run for each notification, with the notification in THEL_*
  // env vars (e.g. a curl to a push service). Empty is off.
  notifyCommand: string;
  setNotifyCommand: (value: string) => void;
  notifyCommandWhen: NotifyCommandWhen;
  setNotifyCommandWhen: (value: NotifyCommandWhen) => void;
  // Minutes without input to thel after which the user counts as away.
  notifyAwayMinutes: number;
  setNotifyAwayMinutes: (value: number) => void;
}

export const usePrefs = create<PrefsState>((set) => ({
  cursorStyle: toCursorStyle(
    typeof localStorage === "undefined" ? null : localStorage.getItem(CURSOR_STYLE_KEY),
  ),
  setCursorStyle: (cursorStyle) => {
    persistStr(CURSOR_STYLE_KEY, cursorStyle);
    set({ cursorStyle });
  },
  minimumContrast: readBool(MIN_CONTRAST_KEY, true),
  setMinimumContrast: (minimumContrast) => {
    persistBool(MIN_CONTRAST_KEY, minimumContrast);
    set({ minimumContrast });
  },
  optionAsMeta: readBool(OPTION_META_KEY, false),
  setOptionAsMeta: (optionAsMeta) => {
    persistBool(OPTION_META_KEY, optionAsMeta);
    set({ optionAsMeta });
  },
  growActivePane: readBool(GROW_PANE_KEY, false),
  setGrowActivePane: (growActivePane) => {
    persistBool(GROW_PANE_KEY, growActivePane);
    set({ growActivePane });
  },
  visualBell: readBool(VISUAL_BELL_KEY, false),
  setVisualBell: (visualBell) => {
    persistBool(VISUAL_BELL_KEY, visualBell);
    set({ visualBell });
  },
  dimInactivePanes: readBool(DIM_PANES_KEY, true),
  setDimInactivePanes: (dimInactivePanes) => {
    persistBool(DIM_PANES_KEY, dimInactivePanes);
    set({ dimInactivePanes });
  },
  cursorBlink: readBool(CURSOR_BLINK_KEY, true),
  setCursorBlink: (cursorBlink) => {
    persistBool(CURSOR_BLINK_KEY, cursorBlink);
    set({ cursorBlink });
  },
  fontFamily:
    (typeof localStorage === "undefined" ? null : localStorage.getItem(FONT_FAMILY_KEY)) ?? "",
  terminalScheme: toScheme(
    typeof localStorage === "undefined" ? null : localStorage.getItem(SCHEME_KEY),
  ),
  setTerminalScheme: (terminalScheme) => {
    persistStr(SCHEME_KEY, terminalScheme);
    set({ terminalScheme });
  },
  scrollback: clampScrollback(readNum(SCROLLBACK_KEY, SCROLLBACK_DEFAULT)),
  setScrollback: (value) => {
    const scrollback = clampScrollback(value);
    persistNum(SCROLLBACK_KEY, scrollback);
    set({ scrollback });
  },
  lineHeight: clampLineHeight(readNum(LINE_HEIGHT_KEY, 1)),
  setLineHeight: (value) => {
    const lineHeight = clampLineHeight(value);
    persistNum(LINE_HEIGHT_KEY, lineHeight);
    set({ lineHeight });
  },
  editorCommand:
    (typeof localStorage === "undefined" ? null : localStorage.getItem(EDITOR_KEY)) ?? "",
  setEditorCommand: (value) => {
    const editorCommand = value.trim();
    persistStr(EDITOR_KEY, editorCommand);
    set({ editorCommand });
  },
  outputTriggers: parseTriggers(
    typeof localStorage === "undefined" ? null : localStorage.getItem(TRIGGERS_KEY),
  ),
  setOutputTriggers: (outputTriggers) => {
    persistStr(TRIGGERS_KEY, JSON.stringify(outputTriggers));
    set({ outputTriggers });
  },
  sessionLayouts: parseLayouts(
    typeof localStorage === "undefined" ? null : localStorage.getItem(LAYOUTS_KEY),
  ),
  setSessionLayouts: (sessionLayouts) => {
    persistStr(LAYOUTS_KEY, JSON.stringify(sessionLayouts));
    set({ sessionLayouts });
  },
  machines: toMachines(typeof localStorage === "undefined" ? null : localStorage.getItem(MACHINES_KEY)),
  setMachines: (machines) => {
    persistStr(MACHINES_KEY, JSON.stringify(machines));
    set({ machines });
  },
  defaultSessionLayout:
    (typeof localStorage === "undefined" ? null : localStorage.getItem(DEFAULT_LAYOUT_KEY)) ?? "",
  setDefaultSessionLayout: (defaultSessionLayout) => {
    persistStr(DEFAULT_LAYOUT_KEY, defaultSessionLayout);
    set({ defaultSessionLayout });
  },
  lastSessionLayout:
    (typeof localStorage === "undefined" ? null : localStorage.getItem(LAST_LAYOUT_KEY)) ?? "",
  setLastSessionLayout: (lastSessionLayout) => {
    persistStr(LAST_LAYOUT_KEY, lastSessionLayout);
    set({ lastSessionLayout });
  },
  worktreeSetup: toWorktreeSetup(
    typeof localStorage === "undefined" ? null : localStorage.getItem(WORKTREE_SETUP_KEY),
  ),
  setWorktreeSetup: (repo, command) =>
    set((s) => {
      const worktreeSetup = { ...s.worktreeSetup };
      if (command.trim()) worktreeSetup[repo] = command.trim();
      else delete worktreeSetup[repo];
      persistStr(WORKTREE_SETUP_KEY, JSON.stringify(worktreeSetup));
      return { worktreeSetup };
    }),
  setFontFamily: (value) => {
    const fontFamily = value.trim();
    persistStr(FONT_FAMILY_KEY, fontFamily);
    set({ fontFamily });
  },
  copyToasts: readBool(COPY_TOASTS_KEY, true),
  setCopyToasts: (copyToasts) => {
    persistBool(COPY_TOASTS_KEY, copyToasts);
    set({ copyToasts });
  },
  copyOnSelect: readBool(COPY_ON_SELECT_KEY, false),
  setCopyOnSelect: (copyOnSelect) => {
    persistBool(COPY_ON_SELECT_KEY, copyOnSelect);
    set({ copyOnSelect });
  },
  confirmMultilinePaste: readBool(CONFIRM_PASTE_KEY, true),
  setConfirmMultilinePaste: (confirmMultilinePaste) => {
    persistBool(CONFIRM_PASTE_KEY, confirmMultilinePaste);
    set({ confirmMultilinePaste });
  },
  terminalZoom: clampZoomOffset(readNum(ZOOM_KEY, 0)),
  setTerminalZoom: (value) => {
    const terminalZoom = clampZoomOffset(value);
    persistNum(ZOOM_KEY, terminalZoom);
    set({ terminalZoom });
  },
  // Defaults off on macOS, whose native window carries traffic lights and the
  // menu bar, and on elsewhere, where the WM's own decorations are plainer.
  customTitlebar: readBool(CUSTOM_TITLEBAR_KEY, !isMac),
  setCustomTitlebar: (customTitlebar) => {
    persistBool(CUSTOM_TITLEBAR_KEY, customTitlebar);
    set({ customTitlebar });
  },
  newTerminalInSessionDir: readBool(SESSION_DIR_KEY, false),
  setNewTerminalInSessionDir: (newTerminalInSessionDir) => {
    persistBool(SESSION_DIR_KEY, newTerminalInSessionDir);
    set({ newTerminalInSessionDir });
  },
  panelsAsTabs: readBool(PANELS_AS_TABS_KEY, false),
  setPanelsAsTabs: (panelsAsTabs) => {
    persistBool(PANELS_AS_TABS_KEY, panelsAsTabs);
    set({ panelsAsTabs });
  },
  // Only where the daemon runs (Linux + macOS). Off elsewhere regardless of any
  // saved value, so Windows never activates the daemon (and never restores
  // terminals expecting reattach).
  sessionsOnClose: runsDaemon ? readSessionsOnClose() : "stop",
  setSessionsOnClose: (sessionsOnClose) => {
    persistStr(SESSIONS_ON_CLOSE_KEY, ON_CLOSE_STORED[sessionsOnClose]);
    set({ sessionsOnClose });
  },
  notifyDesktop: readBool(NOTIFY_DESKTOP_KEY, true),
  setNotifyDesktop: (notifyDesktop) => {
    persistBool(NOTIFY_DESKTOP_KEY, notifyDesktop);
    set({ notifyDesktop });
  },
  raiseOnAttention: readBool(RAISE_KEY, false),
  setRaiseOnAttention: (raiseOnAttention) => {
    persistBool(RAISE_KEY, raiseOnAttention);
    set({ raiseOnAttention });
  },
  notifyBell: readBool(NOTIFY_BELL_KEY, true),
  setNotifyBell: (notifyBell) => {
    persistBool(NOTIFY_BELL_KEY, notifyBell);
    set({ notifyBell });
  },
  notifyAgentWaiting: readBool(NOTIFY_WAITING_KEY, true),
  setNotifyAgentWaiting: (notifyAgentWaiting) => {
    persistBool(NOTIFY_WAITING_KEY, notifyAgentWaiting);
    set({ notifyAgentWaiting });
  },
  notifyCommandFinished: readBool(NOTIFY_FINISHED_KEY, true),
  setNotifyCommandFinished: (notifyCommandFinished) => {
    persistBool(NOTIFY_FINISHED_KEY, notifyCommandFinished);
    set({ notifyCommandFinished });
  },
  updateBaseFirst: readBool(UPDATE_BASE_KEY, true),
  setUpdateBaseFirst: (updateBaseFirst) => {
    persistBool(UPDATE_BASE_KEY, updateBaseFirst);
    set({ updateBaseFirst });
  },
  groupSessionsByRepo: readBool(GROUP_BY_REPO_KEY, false),
  setGroupSessionsByRepo: (groupSessionsByRepo) => {
    persistBool(GROUP_BY_REPO_KEY, groupSessionsByRepo);
    set({ groupSessionsByRepo });
  },
  markIdle: readBool(MARK_IDLE_KEY, true),
  setMarkIdle: (markIdle) => {
    persistBool(MARK_IDLE_KEY, markIdle);
    set({ markIdle });
  },
  sessionCli: readBool(SESSION_CLI_KEY, false),
  setSessionCli: (sessionCli) => {
    persistBool(SESSION_CLI_KEY, sessionCli);
    set({ sessionCli });
  },
  phoneAccess: readBool(PHONE_ACCESS_KEY, false),
  setPhoneAccess: (phoneAccess) => {
    persistBool(PHONE_ACCESS_KEY, phoneAccess);
    set({ phoneAccess });
  },
  notifyCommand: readStr(NOTIFY_COMMAND_KEY, ""),
  setNotifyCommand: (notifyCommand) => {
    persistStr(NOTIFY_COMMAND_KEY, notifyCommand);
    set({ notifyCommand });
  },
  notifyCommandWhen:
    readStr(NOTIFY_COMMAND_WHEN_KEY, "away") === "always" ? "always" : "away",
  setNotifyCommandWhen: (notifyCommandWhen) => {
    persistStr(NOTIFY_COMMAND_WHEN_KEY, notifyCommandWhen);
    set({ notifyCommandWhen });
  },
  notifyAwayMinutes: clampAwayMinutes(Number(readStr(NOTIFY_AWAY_MINUTES_KEY, "5"))),
  setNotifyAwayMinutes: (value) => {
    const notifyAwayMinutes = clampAwayMinutes(value);
    persistNum(NOTIFY_AWAY_MINUTES_KEY, notifyAwayMinutes);
    set({ notifyAwayMinutes });
  },
}));

// Apply a change received from another window. Reuses the public setters (under
// the `applyingRemote` guard so they don't re-broadcast), which also refreshes
// this window's localStorage cache.
const REMOTE_APPLIERS: Record<string, (value: unknown) => void> = {
  [COPY_TOASTS_KEY]: (v) => usePrefs.getState().setCopyToasts(Boolean(v)),
  [COPY_ON_SELECT_KEY]: (v) => usePrefs.getState().setCopyOnSelect(Boolean(v)),
  [CONFIRM_PASTE_KEY]: (v) =>
    usePrefs.getState().setConfirmMultilinePaste(Boolean(v)),
  [ZOOM_KEY]: (v) => usePrefs.getState().setTerminalZoom(Number(v)),
  [CUSTOM_TITLEBAR_KEY]: (v) => usePrefs.getState().setCustomTitlebar(Boolean(v)),
  [SESSION_DIR_KEY]: (v) =>
    usePrefs.getState().setNewTerminalInSessionDir(Boolean(v)),
  [SESSIONS_ON_CLOSE_KEY]: (v) =>
    usePrefs.getState().setSessionsOnClose(toSessionsOnClose(String(v))),
  [NOTIFY_DESKTOP_KEY]: (v) => usePrefs.getState().setNotifyDesktop(Boolean(v)),
  [NOTIFY_BELL_KEY]: (v) => usePrefs.getState().setNotifyBell(Boolean(v)),
  [RAISE_KEY]: (v) => usePrefs.getState().setRaiseOnAttention(Boolean(v)),
  [NOTIFY_WAITING_KEY]: (v) => usePrefs.getState().setNotifyAgentWaiting(Boolean(v)),
  [NOTIFY_FINISHED_KEY]: (v) =>
    usePrefs.getState().setNotifyCommandFinished(Boolean(v)),
  [GROUP_BY_REPO_KEY]: (v) =>
    usePrefs.getState().setGroupSessionsByRepo(Boolean(v)),
  [MARK_IDLE_KEY]: (v) => usePrefs.getState().setMarkIdle(Boolean(v)),
  [UPDATE_BASE_KEY]: (v) => usePrefs.getState().setUpdateBaseFirst(Boolean(v)),
  [SESSION_CLI_KEY]: (v) => usePrefs.getState().setSessionCli(Boolean(v)),
  [PHONE_ACCESS_KEY]: (v) => usePrefs.getState().setPhoneAccess(Boolean(v)),
  [CURSOR_STYLE_KEY]: (v) => usePrefs.getState().setCursorStyle(toCursorStyle(v)),
  [CURSOR_BLINK_KEY]: (v) => usePrefs.getState().setCursorBlink(Boolean(v)),
  [DIM_PANES_KEY]: (v) => usePrefs.getState().setDimInactivePanes(Boolean(v)),
  [GROW_PANE_KEY]: (v) => usePrefs.getState().setGrowActivePane(Boolean(v)),
  [VISUAL_BELL_KEY]: (v) => usePrefs.getState().setVisualBell(Boolean(v)),
  [OPTION_META_KEY]: (v) => usePrefs.getState().setOptionAsMeta(Boolean(v)),
  [MIN_CONTRAST_KEY]: (v) => usePrefs.getState().setMinimumContrast(Boolean(v)),
  [SCHEME_KEY]: (v) => usePrefs.getState().setTerminalScheme(toScheme(v)),
  [FONT_FAMILY_KEY]: (v) => usePrefs.getState().setFontFamily(String(v ?? "")),
  [LINE_HEIGHT_KEY]: (v) => usePrefs.getState().setLineHeight(Number(v)),
  [SCROLLBACK_KEY]: (v) => usePrefs.getState().setScrollback(Number(v)),
  [EDITOR_KEY]: (v) => usePrefs.getState().setEditorCommand(String(v ?? "")),
  [DEFAULT_LAYOUT_KEY]: (v) => usePrefs.setState({ defaultSessionLayout: String(v ?? "") }),
  [LAST_LAYOUT_KEY]: (v) => usePrefs.setState({ lastSessionLayout: String(v ?? "") }),
  [WORKTREE_SETUP_KEY]: (v) =>
    usePrefs.setState({ worktreeSetup: toWorktreeSetup(String(v ?? "")) }),
  [LAYOUTS_KEY]: (v) =>
    usePrefs.getState().setSessionLayouts(parseLayouts(String(v ?? ""))),
  [MACHINES_KEY]: (v) => usePrefs.getState().setMachines(toMachines(String(v ?? ""))),
  [TRIGGERS_KEY]: (v) =>
    usePrefs.getState().setOutputTriggers(parseTriggers(String(v ?? ""))),
  [NOTIFY_COMMAND_KEY]: (v) => usePrefs.getState().setNotifyCommand(String(v)),
  [NOTIFY_COMMAND_WHEN_KEY]: (v) =>
    usePrefs.getState().setNotifyCommandWhen(v === "always" ? "always" : "away"),
  [NOTIFY_AWAY_MINUTES_KEY]: (v) =>
    usePrefs.getState().setNotifyAwayMinutes(Number(v)),
};

/** Mirror preference changes made in other app windows. No-op outside Tauri. */
export async function initPrefsSync(): Promise<void> {
  try {
    await listen<{ key: string; value: unknown }>(SYNC_EVENT, ({ payload }) => {
      const apply = REMOTE_APPLIERS[payload.key];
      if (!apply) return;
      applyingRemote = true;
      try {
        apply(payload.value);
      } finally {
        applyingRemote = false;
      }
    });
  } catch {
    // not running under Tauri; nothing to sync
  }
}
