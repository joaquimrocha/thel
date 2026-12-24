import { create } from "zustand";
import type { DaemonHealth } from "@/lib/pty";
import type { NoteScope } from "./notes";

export interface ConfirmRequest {
  title: string;
  description?: string;
  // Text shown as is, in a monospace box under the description.
  preview?: string;
  confirmLabel?: string;
  // Optional opt-in checkbox (e.g. "also delete the worktree"); its checked
  // state is passed to onConfirm. `warning` shows under the label (e.g. a
  // data-loss caveat that applies to the checked action, not the dialog itself).
  checkbox?: { label: string; defaultChecked?: boolean; warning?: string };
  // Optional one-of-several answer, the first picked at first; its index is
  // passed to onConfirm.
  choices?: { label: string }[];
  // Notice mode: a single non-destructive OK button, no Cancel (e.g. an error
  // report where there is nothing to confirm).
  okOnly?: boolean;
  cancelLabel?: string;
  onConfirm: (checked: boolean, choice: number) => void;
  // Called when the user declines: Cancel, Escape or clicking away.
  onCancel?: () => void;
  // Names the request so withdrawConfirm can take it back unanswered.
  key?: string;
  // Raised by something other than the user: the confirm button stays
  // disabled for a moment and focus starts on the dialog itself, so keystrokes
  // meant for a terminal answer it neither way.
  guarded?: boolean;
  // The text whose end matters most, e.g. the command a program asks to run.
  // While a guarded description is not scrolled to its end, the last of this
  // text shows next to the buttons.
  end?: string;
}

interface UIState {
  newSessionOpen: boolean;
  // Directory the dialog should default to; set when opened from a repo
  // group's "+" button. Cleared once consumed so a later plain open falls
  // back to the active session's cwd.
  newSessionDir: string | null;
  setNewSessionOpen: (open: boolean) => void;
  openNewSession: (dir?: string) => void;

  settingsOpen: boolean;
  // Which settings tab to show when the dialog (re)opens.
  settingsTab: string;
  setSettingsOpen: (open: boolean) => void;
  openSettings: (tab?: string) => void;

  // The initial screen (InitialScreen): a tour of thel, first run or on request.
  initialScreenOpen: boolean;
  setInitialScreenOpen: (open: boolean) => void;

  launchersOpen: boolean;
  setLaunchersOpen: (open: boolean) => void;
  openLaunchers: () => void;

  notificationsOpen: boolean;
  setNotificationsOpen: (open: boolean) => void;

  // The linked devices dialog, and the one that links a device
  // (RemoteDevices.tsx).
  devicesOpen: boolean;
  setDevicesOpen: (open: boolean) => void;
  linkOpen: boolean;
  setLinkOpen: (open: boolean) => void;
  openNotifications: () => void;

  // The sessions/backend dialog.
  sessionsOpen: boolean;
  setSessionsOpen: (open: boolean) => void;
  openSessions: () => void;

  // The running session daemon is of another version, which the user decides
  // about before this window opens its sessions.
  daemonUpdate: DaemonHealth | null;
  setDaemonUpdate: (health: DaemonHealth | null) => void;

  paletteOpen: boolean;
  // Initial query for the palette (e.g. a section prefix like "l:"), consumed
  // when it opens. Plain open/toggle clear it.
  paletteSeed: string;
  setPaletteOpen: (open: boolean) => void;
  togglePalette: () => void;
  openPaletteWith: (seed: string) => void;

  helpOpen: boolean;
  setHelpOpen: (open: boolean) => void;
  openHelp: () => void;

  // The "thel >_" app/profile menu in the title bar.
  profileMenuOpen: boolean;
  setProfileMenuOpen: (open: boolean) => void;
  toggleProfileMenu: () => void;

  // The sidebar's own menu (grouping, collapse). Kept here so the shortcut can
  // reach it, as the profile menu's is.
  sidebarMenuOpen: boolean;
  setSidebarMenuOpen: (open: boolean) => void;
  toggleSidebarMenu: () => void;

  // The "new profile" dialog, hoisted to the store so both the in-app menu (Linux)
  // and the native menu bar (macOS) can open it without owning a local copy.
  profileDialogOpen: boolean;
  setProfileDialogOpen: (open: boolean) => void;

  // Bumped to ask the active terminal to refocus (e.g. leaving sidebar nav).
  // Cleared once served, so a later remount of the pane can't replay it.
  focusNonce: number;
  focusTerminal: () => void;
  clearFocusRequest: () => void;

  // Which terminal's tab label should enter rename mode, bumped per request
  // (null = none). Lives here so the rename shortcut and the tab context menu
  // share one trigger.
  renameTerminalReq: { id: string; nonce: number } | null;
  requestTerminalRename: (terminalId: string) => void;
  // Clear when editing ends (commit or cancel) so a remounted tab strip does
  // not replay the request.
  clearTerminalRename: () => void;

  sidebarWidth: number;
  setSidebarWidth: (w: number) => void;
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  // Repo groups folded shut in the sidebar, keyed by the repo's main worktree
  // path (Session.repoMain). Persisted so a fold survives a restart.
  collapsedRepos: string[];
  toggleRepoCollapsed: (repo: string) => void;
  expandRepo: (repo: string) => void;
  // The sidebar's inactive rows the user opened: group keys,
  // LOOSE_INACTIVE for the Inactive section at the end, and
  // sectionGroupKey keys for the groups inside it. Shut on each start,
  // so dozens of restored sessions stay out of the way.
  openInactive: string[];
  toggleInactive: (key: string) => void;
  setInactiveOpen: (keys: string[], open: boolean) => void;

  // The session whose settings dialog (name + icon) is open (null = closed).
  sessionSettings: string | null;
  openSessionSettings: (sessionId: string) => void;
  closeSessionSettings: () => void;

  // The Close all windows dialog is open.
  closeAllOpen: boolean;
  setCloseAllOpen: (open: boolean) => void;
  // What the resource usage panel reports: one session, or every session of
  // this profile when sessionId is null (null = closed). Nothing is sampled
  // unless this is set.
  usage: { sessionId: string | null } | null;
  openUsage: (sessionId: string | null) => void;
  closeUsage: () => void;

  // The session whose notes panel is open (null = closed), and whose note
  // it shows: the session's, its repo's or the window's profile's.
  sessionNotes: string | null;
  sessionNotesScope: NoteScope;
  openSessionNotes: (sessionId: string, scope?: NoteScope) => void;
  closeSessionNotes: () => void;
  // The Markdown file the viewer shows, as an absolute path.
  markdownFile: string | null;
  openMarkdown: (path: string) => void;
  closeMarkdown: () => void;

  // The status board: every session by what it is doing.
  boardOpen: boolean;
  setBoardOpen: (open: boolean) => void;

  // The main checkout of the repo whose worktrees are listed (null = closed).
  worktreesFor: string | null;
  setWorktreesFor: (repo: string | null) => void;

  // The session whose layout is being saved (null = dialog closed).
  saveLayoutFor: string | null;
  setSaveLayoutFor: (sessionId: string | null) => void;

  // The session whose panes all receive what you type. Runtime-only, so a
  // restart never starts typing into several terminals.
  broadcastSessionId: string | null;
  toggleBroadcast: (sessionId: string) => void;

  // The "add an icon to the library" dialog (global, not session-specific).
  addIconOpen: boolean;
  setAddIconOpen: (open: boolean) => void;

  // The confirmation currently shown, plus any requested while it's open. A
  // single slot would let a second request (a rapid second close, a launcher
  // error) clobber an open dialog; queue them so each is answered in turn.
  confirm: ConfirmRequest | null;
  confirmQueue: ConfirmRequest[];
  // Sessions whose programs may act on that session without asking, to when
  // (ms since the epoch). In memory, so a restart asks again.
  trustedSessions: Record<string, number>;
  setSessionTrust: (sessionId: string, until: number | null) => void;
  requestConfirm: (req: ConfirmRequest) => void;
  clearConfirm: () => void;
  // Drops the request with this key, shown or queued, without calling back.
  withdrawConfirm: (key: string) => void;
}

export const SIDEBAR_MIN = 160;
export const SIDEBAR_MAX = 480;

const WIDTH_KEY = "thel.sidebarWidth";
const COLLAPSED_KEY = "thel.sidebarCollapsed";
const COLLAPSED_REPOS_KEY = "thel.sidebarCollapsedRepos";

function readWidth(): number {
  if (typeof localStorage === "undefined") return 224;
  const n = Number(localStorage.getItem(WIDTH_KEY));
  return Number.isFinite(n) && n > 0
    ? Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, n))
    : 224;
}

function readCollapsed(): boolean {
  return (
    typeof localStorage !== "undefined" &&
    localStorage.getItem(COLLAPSED_KEY) === "1"
  );
}

function readCollapsedRepos(): string[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const v: unknown = JSON.parse(localStorage.getItem(COLLAPSED_REPOS_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeCollapsedRepos(repos: string[]): void {
  if (typeof localStorage === "undefined") return;
  localStorage.setItem(COLLAPSED_REPOS_KEY, JSON.stringify(repos));
}

export const useUI = create<UIState>((set) => ({
  newSessionOpen: false,
  newSessionDir: null,
  setNewSessionOpen: (open) =>
    set({ newSessionOpen: open, ...(open ? {} : { newSessionDir: null }) }),
  openNewSession: (dir) => set({ newSessionOpen: true, newSessionDir: dir ?? null }),

  settingsOpen: false,
  settingsTab: "appearance",
  setSettingsOpen: (open) => set({ settingsOpen: open }),
  openSettings: (tab = "appearance") =>
    set({ settingsOpen: true, settingsTab: tab }),

  initialScreenOpen: false,
  setInitialScreenOpen: (open) => set({ initialScreenOpen: open }),

  launchersOpen: false,
  setLaunchersOpen: (open) => set({ launchersOpen: open }),
  openLaunchers: () => set({ launchersOpen: true }),

  notificationsOpen: false,
  setNotificationsOpen: (open) => set({ notificationsOpen: open }),

  devicesOpen: false,
  setDevicesOpen: (open) => set({ devicesOpen: open }),
  linkOpen: false,
  setLinkOpen: (open) => set({ linkOpen: open }),
  openNotifications: () => set({ notificationsOpen: true }),

  sessionsOpen: false,
  setSessionsOpen: (open) => set({ sessionsOpen: open }),
  openSessions: () => set({ sessionsOpen: true }),

  daemonUpdate: null,
  setDaemonUpdate: (daemonUpdate) => set({ daemonUpdate }),

  paletteOpen: false,
  paletteSeed: "",
  setPaletteOpen: (open) => set({ paletteOpen: open, paletteSeed: "" }),
  togglePalette: () =>
    set((s) => ({ paletteOpen: !s.paletteOpen, paletteSeed: "" })),
  openPaletteWith: (seed) => set({ paletteOpen: true, paletteSeed: seed }),

  helpOpen: false,
  setHelpOpen: (open) => set({ helpOpen: open }),
  openHelp: () => set({ helpOpen: true }),

  profileMenuOpen: false,
  setProfileMenuOpen: (open) => set({ profileMenuOpen: open }),
  toggleProfileMenu: () => set((s) => ({ profileMenuOpen: !s.profileMenuOpen })),

  sidebarMenuOpen: false,
  setSidebarMenuOpen: (open) => set({ sidebarMenuOpen: open }),
  toggleSidebarMenu: () => set((s) => ({ sidebarMenuOpen: !s.sidebarMenuOpen })),

  profileDialogOpen: false,
  setProfileDialogOpen: (open) => set({ profileDialogOpen: open }),

  broadcastSessionId: null,
  toggleBroadcast: (sessionId) =>
    set((s) => ({
      broadcastSessionId: s.broadcastSessionId === sessionId ? null : sessionId,
    })),

  focusNonce: 0,
  focusTerminal: () => set((s) => ({ focusNonce: s.focusNonce + 1 })),
  clearFocusRequest: () => set({ focusNonce: 0 }),

  renameTerminalReq: null,
  requestTerminalRename: (terminalId) =>
    set((s) => ({
      renameTerminalReq: {
        id: terminalId,
        nonce: (s.renameTerminalReq?.nonce ?? 0) + 1,
      },
    })),
  clearTerminalRename: () => set({ renameTerminalReq: null }),

  sidebarWidth: readWidth(),
  setSidebarWidth: (w) => {
    const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w));
    localStorage.setItem(WIDTH_KEY, String(clamped));
    set({ sidebarWidth: clamped });
  },
  sidebarCollapsed: readCollapsed(),
  toggleSidebar: () =>
    set((s) => {
      const collapsed = !s.sidebarCollapsed;
      localStorage.setItem(COLLAPSED_KEY, collapsed ? "1" : "0");
      return { sidebarCollapsed: collapsed };
    }),
  collapsedRepos: readCollapsedRepos(),
  toggleRepoCollapsed: (repo) =>
    set((s) => {
      const collapsedRepos = s.collapsedRepos.includes(repo)
        ? s.collapsedRepos.filter((r) => r !== repo)
        : [...s.collapsedRepos, repo];
      writeCollapsedRepos(collapsedRepos);
      return { collapsedRepos };
    }),
  expandRepo: (repo) =>
    set((s) => {
      if (!s.collapsedRepos.includes(repo)) return {};
      const collapsedRepos = s.collapsedRepos.filter((r) => r !== repo);
      writeCollapsedRepos(collapsedRepos);
      return { collapsedRepos };
    }),

  openInactive: [],
  toggleInactive: (key) =>
    set((s) => ({
      openInactive: s.openInactive.includes(key)
        ? s.openInactive.filter((k) => k !== key)
        : [...s.openInactive, key],
    })),
  setInactiveOpen: (keys, open) =>
    set((s) => {
      const rest = s.openInactive.filter((k) => !keys.includes(k));
      return { openInactive: open ? [...rest, ...keys] : rest };
    }),

  sessionSettings: null,
  openSessionSettings: (sessionId) => set({ sessionSettings: sessionId }),
  closeSessionSettings: () => set({ sessionSettings: null }),

  closeAllOpen: false,
  setCloseAllOpen: (open) => set({ closeAllOpen: open }),
  usage: null,
  openUsage: (sessionId) => set({ usage: { sessionId } }),
  closeUsage: () => set({ usage: null }),

  sessionNotes: null,
  sessionNotesScope: "session",
  openSessionNotes: (sessionId, scope = "session") =>
    set({ sessionNotes: sessionId, sessionNotesScope: scope }),
  closeSessionNotes: () => set({ sessionNotes: null, sessionNotesScope: "session" }),
  markdownFile: null,
  openMarkdown: (path) => set({ markdownFile: path }),
  closeMarkdown: () => set({ markdownFile: null }),

  boardOpen: false,
  setBoardOpen: (boardOpen) => set({ boardOpen }),

  worktreesFor: null,
  setWorktreesFor: (worktreesFor) => set({ worktreesFor }),
  saveLayoutFor: null,
  setSaveLayoutFor: (saveLayoutFor) => set({ saveLayoutFor }),

  addIconOpen: false,
  setAddIconOpen: (open) => set({ addIconOpen: open }),

  confirm: null,
  confirmQueue: [],
  trustedSessions: {},
  setSessionTrust: (sessionId, until) =>
    set((s) => {
      const trustedSessions = { ...s.trustedSessions };
      if (until === null) delete trustedSessions[sessionId];
      else trustedSessions[sessionId] = until;
      return { trustedSessions };
    }),
  // Show it now if nothing's open, else line it up behind the current one.
  requestConfirm: (req) =>
    set((s) =>
      s.confirm ? { confirmQueue: [...s.confirmQueue, req] } : { confirm: req },
    ),
  // Advance to the next queued confirmation, or close when none remain.
  clearConfirm: () =>
    set((s) => {
      const [next, ...rest] = s.confirmQueue;
      return { confirm: next ?? null, confirmQueue: rest };
    }),
  withdrawConfirm: (key) =>
    set((s) => {
      const confirmQueue = s.confirmQueue.filter((r) => r.key !== key);
      if (s.confirm?.key !== key) return { confirmQueue };
      const [next, ...rest] = confirmQueue;
      return { confirm: next ?? null, confirmQueue: rest };
    }),
}));
