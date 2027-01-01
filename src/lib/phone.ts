import { Channel, invoke } from "@tauri-apps/api/core";
import { create } from "zustand";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { sessionTerminals, terminalDisplayTitle, useSessions } from "@/store/sessions";
import { usePrefs } from "@/store/prefs";
import { useTheme } from "@/store/theme";
import { sessionDotState, terminalDotState, type DotState } from "@/components/StatusDot";
import { terminalFontFamily, zoomedFontSize } from "@/lib/theme";
import { toast } from "sonner";
import { addTerminal, basename, createSessionInDir, isAppLauncher, sessionNameForDir, splitPane } from "@/lib/launch";
import { branches, createWorktree, updateBase } from "@/lib/git";
import type { Session } from "@/store/sessions";
import { getDefaultLauncher, SHELL_LAUNCHER, useLaunchers, type Launcher } from "@/store/launchers";
import { shellQuote } from "@/lib/clipboard";
import { pasteIntoTerminal } from "@/components/TerminalPane";
import { useProfiles } from "@/store/profiles";
import { kindLabel, useNotifications } from "@/store/notifications";
import { useNotes } from "@/store/notes";
import { useMachineLinks } from "@/store/machineLinks";
import { itemSessions, sidebarItems } from "@/lib/sessionGroups";
import type { PageAction, TabState, WindowReport } from "@/mobile/sessions";

/** Browser access as the app sees it (web::WebStatus). */
export interface PhoneStatus {
  /** The address for the owner's other devices on the tailnet. */
  url: string | null;
  /** The address for a browser on this computer. */
  local_url: string | null;
  /** Why the last start failed, or why other devices can't reach it. */
  error: string | null;
  /** When the HTTPS certificate expires (seconds since the epoch), while
   * other devices get HTTPS. */
  https_until: number | null;
  /** The devices linked to use the page, while it is on. */
  devices: LinkedDevice[];
  /** A device or browser that asked to link and waits for the user to
   * confirm. */
  link_request: { name: string; code: string; passkey: boolean } | null;
}

/** A device or a browser on this computer that can use the page
 * (web::LinkedDevice). */
export interface LinkedDevice {
  id: string;
  /** Its Tailscale name when it linked, or its browser's on this computer. */
  name: string;
  /** When it linked, in seconds since the epoch. */
  linked: number;
  /** Whether it uses the page now: it has a terminal open, or asked for
   * anything in the last few seconds. */
  connected: boolean;
  /** Whether it opens the page with a passkey. */
  passkey: boolean;
  /** Whether it is a browser on this computer. */
  here: boolean;
  /** Whether its page turned on thel's notifications. */
  notifies: boolean;
}

export const NO_PHONE: PhoneStatus = {
  url: null,
  local_url: null,
  error: null,
  https_until: null,
  devices: [],
  link_request: null,
};

/** This window's latest PhoneStatus (polled by usePhoneStatusPoll). */
export const usePhoneStatus = create<{ status: PhoneStatus; set: (s: PhoneStatus) => void }>((set) => ({
  status: NO_PHONE,
  set: (status) => set({ status }),
}));

export const phoneStatus = () => invoke<PhoneStatus>("web_status");
export const startPhone = () => invoke<PhoneStatus>("web_start");
export const stopPhone = () => invoke<void>("web_stop");

/** Starts linking a device: resolves to the one-time code its QR carries.
 * With `passkey`, thel links a device with a passkey only. */
export const startLink = (passkey: boolean) => invoke<string>("web_link_start", { passkey });
/** Starts linking a browser on this computer: resolves to the page's
 * local address with a one-time code, to open in the browser. */
export const linkHere = () => invoke<string>("web_link_here");
/** Links the device that asked, once the user checked its match code. */
export const confirmLink = (code: string) => invoke<void>("web_link_confirm", { code });
/** Ends linking, refusing a device that asked. */
export const cancelLink = () => invoke<void>("web_link_cancel");
/** Forgets a linked device and ends its open terminals. */
export const unlinkDevice = (id: string) => invoke<void>("web_unlink", { id });

/** Gets an HTTPS certificate for this machine's Tailscale name (the system
 * asks for the user's password), then restarts browser access to use it.
 * `onAuthorized` runs once the password is accepted. */
export async function getPhoneCert(onAuthorized: () => void): Promise<PhoneStatus> {
  const channel = new Channel<null>();
  channel.onmessage = onAuthorized;
  await invoke<void>("web_get_cert", { onAuthorized: channel });
  await stopPhone();
  return startPhone();
}

/** Starts the terminals the phone page asks for, among this window's
 * restored ones that wait to be shown (Terminal.dormant). Resolves to the
 * function that stops listening. */
export function listenPhoneStarts(): Promise<() => void> {
  return listen<string[]>("phone-start-terminals", (e) => {
    const asked = new Set(e.payload);
    const { sessions, wake } = useSessions.getState();
    for (const s of sessions) for (const t of sessionTerminals(s)) if (t.dormant && asked.has(t.id)) wake(t.id);
  });
}

// Idle shows as running unless the user wants idle marked, as StatusDot does.
const shownDot = (d: DotState): DotState => (d === "idle" && !usePrefs.getState().markIdle ? "running" : d);

/** What this window shows, for the browser page: its profile, and its
 * sessions in sidebar order with their repo group, tabs and splits. */
export function windowReport(): WindowReport {
  const { profiles, currentId } = useProfiles.getState();
  const profile = profiles.find((p) => p.id === currentId) ?? { id: currentId, name: currentId };
  const notes = useNotifications.getState().items;
  const { down } = useMachineLinks.getState();
  const asks = (id: string) => {
    const n = notes.find((x) => x.terminalId === id);
    return n ? { text: kindLabel(n.kind, n.detail), at: n.at } : undefined;
  };
  const sessions = sidebarItems(useSessions.getState().sessions).flatMap((item) =>
    itemSessions(item).map((s) => ({
      id: s.id,
      name: s.name,
      dot: shownDot(sessionDotState(s)),
      branch: s.branch ?? null,
      dirty: !!s.dirty,
      merged: !!s.merged,
      machine: s.machine ?? null,
      group: item.t === "group" ? { key: item.group.key, name: item.group.name } : null,
      layout: s.layout,
      // View tabs show thel's own panels, which the page has not.
      groups: s.groups.map((g) => ({
        id: g.id,
        active: g.terminals.some((t) => t.id === g.activeTerminalId && !t.view)
          ? g.activeTerminalId!
          : (g.terminals.find((t) => !t.view)?.id ?? null),
        tabs: g.terminals.filter((t) => !t.view).map((t) => ({
          id: t.id,
          name: terminalDisplayTitle(t),
          // A lost machine's tabs can't open from the page until it is back.
          state: (t.exited ? "exited" : t.dormant || (s.machine && s.machine in down) ? "dormant" : "live") as TabState,
          dot: shownDot(terminalDotState(t)),
          asks: t.attention ? asks(t.id) : undefined,
        })),
      })),
    })),
  );
  const prefs = usePrefs.getState();
  const look = {
    dark: useTheme.getState().theme === "dark",
    fontFamily: terminalFontFamily(prefs.fontFamily),
    fontSize: zoomedFontSize(prefs.terminalZoom),
    scheme: prefs.terminalScheme,
  };
  const { launchers: all, defaultLauncherId } = useLaunchers.getState();
  const launchers = all.filter((l) => !isAppLauncher(l)).map((l) => ({ id: l.id, name: l.name, command: l.command }));
  const defaultLauncher = launchers.some((l) => l.id === defaultLauncherId) ? defaultLauncherId : null;
  return { profile, profiles, sessions, look, launchers, defaultLauncher };
}

/** An image the page sent for a terminal, saved on this computer. */
interface PageUpload {
  session: string;
  terminal: string;
  path: string;
}

/** Pastes an uploaded image's path into its terminal, if this window has
 * it. Programs such as Claude Code take a pasted image path as the image. */
function pasteUpload(u: PageUpload) {
  const session = useSessions.getState().sessions.find((s) => s.id === u.session && !s.machine);
  if (session && sessionTerminals(session).some((t) => t.id === u.terminal)) pasteIntoTerminal(u.terminal, `${shellQuote(u.path)} `);
}

/** Saves the page's edit of a session's notes, unless they changed since
 * the page read them as `base`: the page reads them again and tells. */
async function setNoteFromPage(sessionId: string, text: string, base: string) {
  if (useNotes.getState().notes[sessionId] === undefined) await useNotes.getState().loadNote(sessionId);
  if (useNotes.getState().notes[sessionId] === base) useNotes.getState().setNote(sessionId, text);
}

/** Does what the page asks, if this window has the session. */
export function doPageAction(a: PageAction) {
  const store = useSessions.getState();
  const session = store.sessions.find((s) => s.id === a.session);
  if (!session) return;
  const owns = (terminal: string) => sessionTerminals(session).some((t) => t.id === terminal);
  const hasGroup = (group: string) => session.groups.some((g) => g.id === group);
  // A launcher the page names must be one this window reports. None named
  // runs the default, or a plain shell when the default starts a program
  // outside thel. null is an unknown one, and starts nothing.
  const launcher = (id?: string): Launcher | null => {
    if (id === undefined) {
      const l = getDefaultLauncher();
      return isAppLauncher(l) ? SHELL_LAUNCHER : l;
    }
    return useLaunchers.getState().launchers.find((l) => l.id === id && !isAppLauncher(l)) ?? null;
  };
  switch (a.action) {
    case "new-tab": {
      const l = launcher(a.launcher);
      if (hasGroup(a.group) && l !== null) void addTerminal(l, a.group, session.id);
      break;
    }
    case "split": {
      const l = launcher(a.launcher);
      if (hasGroup(a.group) && l !== null) void splitPane(a.group, a.dir === "col" ? "col" : "row", l, session.id);
      break;
    }
    case "new-session": {
      const l = launcher(a.launcher);
      // It makes its worktree with this computer's git.
      if (l !== null && !session.machine) void newSessionBeside(session, a.branch?.trim() || undefined, l);
      break;
    }
    case "close-tab":
      if (owns(a.terminal)) store.closeTerminal(a.terminal);
      break;
    case "rename-tab":
      if (owns(a.terminal)) store.renameTerminal(a.terminal, a.name);
      break;
    case "rename-session":
      store.renameSession(session.id, a.name);
      break;
    case "set-note":
      void setNoteFromPage(session.id, a.text, a.base);
      break;
  }
}

/** A session the page asked for, beside `anchor`: in a new worktree on
 * `branch`, started from the default branch as New Session starts it, or
 * in the repo's main checkout, or in `anchor`'s folder when it is in no
 * repo. The window keeps showing the session it shows. A failure shows in
 * the window, which the page tells to look at. */
async function newSessionBeside(anchor: Session, branch: string | undefined, launcher: Launcher) {
  const shown = useSessions.getState().activeSessionId;
  const repo = anchor.repoMain;
  try {
    if (repo && branch) {
      const b = await branches(repo);
      let base = b.default_branch ?? "HEAD";
      if (usePrefs.getState().updateBaseFirst && b.has_remote && b.branches.includes(base)) {
        const r = await updateBase(repo, base);
        if (r.note) toast.warning(r.note);
        base = r.base;
      }
      const created = await createWorktree(repo, `${repo}.${branch.replace(/\//g, "-")}`, branch, base);
      const setup = usePrefs.getState().worktreeSetup[repo]?.trim();
      await createSessionInDir({
        cwd: created,
        repoRoot: repo,
        name: basename(created),
        launcher,
        setup: setup ? { command: setup, repo } : undefined,
      });
    } else {
      const cwd = repo ?? anchor.cwd;
      if (!cwd) return;
      await createSessionInDir({ cwd, repoRoot: repo ?? anchor.repoRoot, name: sessionNameForDir(cwd), launcher });
    }
  } catch (e) {
    toast.error(`Couldn't make the session the browser page asked for: ${e}`);
  }
  if (shown) useSessions.getState().setActiveSession(shown);
}

// Coalesces a burst of store changes (a drag, typing that renames a tab).
const REPORT_DEBOUNCE_MS = 500;

// Set once this window left the page for good.
let windowWithdrawn = false;

/** Takes this window out of the browser page, for a window that is closing
 * and won't come back. */
export async function withdrawWindow() {
  windowWithdrawn = true;
  await invoke("report_window", { report: null }).catch(() => {});
}

/** Keeps the browser page's copy of this window current, and opens a
 * profile's window when the page asks. Returns the function that stops. */
export function startWindowReports(): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let last = "";
  const report = () => {
    timer = undefined;
    if (windowWithdrawn) return;
    const r = windowReport();
    const key = JSON.stringify(r);
    if (key === last) return;
    last = key;
    void invoke("report_window", { report: r }).catch(() => {});
  };
  report();
  // A pending report is left to fire, not pushed back: titles and busy
  // states change the store often enough to hold it back for good.
  const later = () => {
    timer ??= setTimeout(report, REPORT_DEBOUNCE_MS);
  };
  const unsubscribe = [useSessions.subscribe(later), useProfiles.subscribe(later), usePrefs.subscribe(later), useTheme.subscribe(later), useNotifications.subscribe(later), useLaunchers.subscribe(later), useMachineLinks.subscribe(later)];
  const opening = getCurrentWindow().listen<string>("phone-open-profile", (e) => {
    if (!useProfiles.getState().profiles.some((p) => p.id === e.payload)) return;
    void useProfiles.getState().switchProfile(e.payload);
  });
  const acting = listen<PageAction>("phone-action", (e) => doPageAction(e.payload));
  const uploading = listen<PageUpload>("phone-upload", (e) => pasteUpload(e.payload));
  return () => {
    clearTimeout(timer);
    for (const u of unsubscribe) u();
    void opening.then((u) => u());
    void acting.then((u) => u());
    void uploading.then((u) => u());
  };
}
