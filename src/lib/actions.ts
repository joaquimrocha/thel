import {
  useSessions,
  sessionTerminals,
  activeGroupOf,
  layoutLeafIds,
  terminalDisplayTitle,
  type Terminal,
} from "@/store/sessions";
import { useUI } from "@/store/ui";
import { activeViewTab, showNotes, showUsage } from "@/lib/views";
import { useInputQueue } from "@/store/inputQueue";
import { usePrefs } from "@/store/prefs";
import { clampZoomOffset } from "@/lib/theme";
import { openUrl, terminalBusy, terminalCwd, terminalCwdWithin } from "@/lib/pty";
import { copyTextOrFail } from "@/lib/clipboard";
import { gitInfo, worktreeInfo, removeWorktree } from "@/lib/git";
import { abbreviatePath, fileUrl } from "@/lib/paths";
import {
  sessionsInDisplayOrder,
  sidebarItems,
  itemSessions,
  itemEdgeId,
} from "@/lib/sessionGroups";
import { toast } from "sonner";
import { moveSessionsToProfile } from "@/lib/persistence";
import { nudgeDivider, paneOnSide, type Side } from "@/lib/paneGeometry";

/**
 * The folder terminal `terminalId` is in now. Falls back to the folder it
 * started in, then to its session's, when it has exited or the daemon can't
 * say. Null for a terminal that is gone.
 */
export async function terminalFolder(terminalId: string): Promise<string | null> {
  for (const s of useSessions.getState().sessions) {
    const t = sessionTerminals(s).find((x) => x.id === terminalId);
    if (!t) continue;
    const live = t.exited ? null : await terminalCwdWithin(terminalId);
    return live || t.cwd || s.cwd || null;
  }
  return null;
}

/** Copy the folder path `dir`, and say so in a toast. */
export function copyFolderPath(dir: string): Promise<void> {
  return copyTextOrFail(dir).then(
    () => void toast("Copied path"),
    (e) => void toast.error(`Could not copy the path: ${e}`),
  );
}

/** Copy a session's port; a failure ends in a toast. */
export function copySessionPort(port: number): Promise<void> {
  return copyTextOrFail(String(port)).then(
    () => void toast(`Copied port ${port}`),
    (e) => void toast.error(`Could not copy the port: ${e}`),
  );
}

/** Open the folder `dir` in the file manager; a failure ends in a toast. */
export function openFolder(dir: string): Promise<void> {
  return openUrl(fileUrl(dir)).catch((e) => void toast.error(`Could not open the folder: ${e}`));
}

/** Copy the path of the folder a terminal is in now. */
export async function copyTerminalFolder(terminalId: string) {
  const dir = await terminalFolder(terminalId);
  if (!dir) return void toast.error("Could not tell which folder this terminal is in");
  await copyFolderPath(dir);
}

/** Open the folder a terminal is in now in the file manager. */
export async function openTerminalFolder(terminalId: string) {
  const dir = await terminalFolder(terminalId);
  if (!dir) return void toast.error("Could not tell which folder this terminal is in");
  await openFolder(dir);
}

// What reopenClosedTerminal needs of a closed terminal, newest last. In
// memory, so a restart or another window does not see them.
const closedTerminals: {
  sessionId: string;
  groupId: string;
  terminal: Omit<Terminal, "id">;
}[] = [];
const MAX_CLOSED = 20;
// Terminals waiting on their folder before they close, so a second close of
// one, like a double click on its tab's X, doesn't remember it twice.
const closing = new Set<string>();

/** Closes a terminal without asking, and remembers it for
 * reopenClosedTerminal, in the folder it had got to rather than the one it
 * started in. */
export async function closeTerminal(terminalId: string) {
  const s = useSessions
    .getState()
    .sessions.find((x) => sessionTerminals(x).some((t) => t.id === terminalId));
  const group = s?.groups.find((g) => g.terminals.some((t) => t.id === terminalId));
  const t = group?.terminals.find((x) => x.id === terminalId);
  if (s && group && t) {
    if (closing.has(terminalId)) return;
    closing.add(terminalId);
    const cwd = t.exited
      ? null
      : await terminalCwd(terminalId)
          .catch(() => null)
          .finally(() => closing.delete(terminalId));
    const { title, defaultTitle, renamed, command, args, zoom, muted, launcher, resumeArgs, agentSession, agent } = t;
    closedTerminals.push({
      sessionId: s.id,
      groupId: group.id,
      terminal: {
        title, defaultTitle, renamed, command, args, zoom, muted, launcher, resumeArgs, agentSession, agent,
        cwd: cwd || t.cwd,
      },
    });
    if (closedTerminals.length > MAX_CLOSED) closedTerminals.shift();
  }
  useSessions.getState().closeTerminal(terminalId);
}

/**
 * Open the most recently closed terminal again: same command, folder and
 * title, in its old pane, or the session's active one if that pane is gone.
 * Skips terminals whose session was closed. Its output is not restored.
 */
export function reopenClosedTerminal() {
  const { sessions, addTerminal, setActiveSession } = useSessions.getState();
  while (closedTerminals.length) {
    const c = closedTerminals.pop()!;
    const s = sessions.find((x) => x.id === c.sessionId);
    if (!s) continue;
    setActiveSession(s.id);
    const groupId = s.groups.some((g) => g.id === c.groupId) ? c.groupId : undefined;
    addTerminal(s.id, { ...c.terminal, id: crypto.randomUUID() }, groupId);
    return;
  }
}

/** Close a terminal, confirming first if a command is running. */
export async function closeTerminalConfirmed(terminalId: string) {
  const { sessions } = useSessions.getState();
  let title = "this terminal";
  let running = false;
  for (const s of sessions) {
    const t = sessionTerminals(s).find((x) => x.id === terminalId);
    if (t) {
      title = terminalDisplayTitle(t);
      running = !t.exited;
      break;
    }
  }
  if (running && (await terminalBusy(terminalId).catch(() => false))) {
    useUI.getState().requestConfirm({
      title: `Close “${title}”?`,
      description: "A command is still running. Closing it ends the process.",
      confirmLabel: "Close terminal",
      onConfirm: () => void closeTerminal(terminalId),
    });
  } else {
    await closeTerminal(terminalId);
  }
}

/** Make sessions inactive: end their programs and keep their tabs, to
 * start again when shown. Confirms first if a command is running. `name`
 * is the session's name, or the group's when there are several. */
export async function makeSessionsInactive(sessionIds: string[], name: string) {
  const { sessions, sleepSession, activeSessionId } = useSessions.getState();
  const picked = sessions.filter((s) => sessionIds.includes(s.id));
  if (picked.length === 0) return;
  const live = picked.flatMap(sessionTerminals).filter((t) => !t.exited && !t.dormant);
  const busy = (await Promise.all(live.map((t) => terminalBusy(t.id).catch(() => false)))).some(Boolean);
  // The active one goes last, so the window never switches to a session
  // that is about to stop.
  const ids = picked.map((s) => s.id).sort((a, b) => Number(a === activeSessionId) - Number(b === activeSessionId));
  const sleep = () => ids.forEach(sleepSession);
  if (!busy) return sleep();
  const one = picked.length === 1;
  useUI.getState().requestConfirm({
    title: one ? `Make “${name}” inactive?` : `Make all sessions in “${name}” inactive?`,
    description: one
      ? "A command is still running in this session. Making it inactive ends it."
      : "A command is still running in one of these sessions. Making them inactive ends it.",
    confirmLabel: "Make inactive",
    onConfirm: sleep,
  });
}

/** Close a session, always confirming. When its directory is a linked git
 * worktree, the dialog offers to remove it too (warning when it has
 * uncommitted/untracked changes that a removal would discard). */
export async function closeSessionConfirmed(sessionId: string) {
  const { sessions, removeSession } = useSessions.getState();
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return;

  const candidates = sessionTerminals(session).filter(
    (t) => !t.exited,
  );
  const busy = (
    await Promise.all(candidates.map((t) => terminalBusy(t.id).catch(() => false)))
  ).some(Boolean);

  // Offer removal for any linked worktree (not just ones thel created), but never
  // the main checkout. Detect it live; check for changes so we can warn first.
  const wtInfo = session.cwd && !session.machine
    ? await worktreeInfo(session.cwd).catch(() => null)
    : null;
  const wt = wtInfo?.is_linked ? wtInfo : null;
  const dirty = wt
    ? !!(await gitInfo(session.cwd!).catch(() => null))?.dirty
    : false;

  useUI.getState().requestConfirm({
    title: `Close “${session.name}”?`,
    description:
      [
        busy && "A command is still running in this session. Closing it ends it.",
        wt && session.merged && "Its branch is merged into the default branch.",
      ]
        .filter(Boolean)
        .join(" ") || undefined,
    confirmLabel: "Close session",
    checkbox: wt
      ? {
          label: `Also delete the worktree (${abbreviatePath(wt.path)})`,
          // Pre-check only when clean; deleting a dirty worktree is destructive
          // and should be a deliberate opt-in.
          defaultChecked: !dirty,
          warning: dirty
            ? "This worktree has uncommitted or untracked changes that will be lost."
            : undefined,
        }
      : undefined,
    onConfirm: (deleteWorktree) => {
      removeSession(sessionId);
      if (wt && deleteWorktree) {
        // Remove from the main worktree (git refuses from inside the target) and
        // force when dirty; the warning already told the user changes are lost.
        void removeWorktree(wt.main, wt.path, dirty).catch((e) =>
          toast.error(`Failed to remove worktree: ${e}`),
        );
      }
    },
  });
}

/**
 * Close several sessions after one confirmation, e.g. a whole repo group
 * named `what`. Unlike closing one session it never offers to delete a
 * worktree: that choice is per checkout.
 */
export async function closeSessionsConfirmed(ids: string[], what: string) {
  const { sessions, removeSession } = useSessions.getState();
  const closing = sessions.filter((s) => ids.includes(s.id));
  if (closing.length === 0) return;
  const busy = (
    await Promise.all(
      closing
        .flatMap(sessionTerminals)
        .filter((t) => !t.exited)
        .map((t) => terminalBusy(t.id).catch(() => false)),
    )
  ).some(Boolean);
  const n = closing.length;
  useUI.getState().requestConfirm({
    title: `Close ${n === 1 ? "the session" : `all ${n} sessions`} in “${what}”?`,
    description: [
      busy && "A command is still running in one of them. Closing ends it.",
      "Worktrees stay on disk.",
    ]
      .filter(Boolean)
      .join(" "),
    confirmLabel: n === 1 ? "Close session" : "Close sessions",
    onConfirm: () => closing.forEach((s) => removeSession(s.id)),
  });
}

/** Move sessions to another profile and toast the outcome, naming them `what`. */
export function moveSessionsToProfileToasted(
  ids: string[],
  what: string,
  profile: { id: string; name: string },
) {
  moveSessionsToProfile(ids, profile.id).then(
    () => toast(`Moved ${what} to ${profile.name}`),
    (e) => toast.error(`Could not move ${what} to ${profile.name}: ${e}`),
  );
}

/** Close the active group's active terminal. */
export function closeActiveTerminal() {
  const { sessions, activeSessionId } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  if (g?.activeTerminalId) void closeTerminalConfirmed(g.activeTerminalId);
}

/** Cycle the active terminal within the active split group (+1 next, -1 prev). */
export function cycleTerminal(dir: 1 | -1) {
  const { sessions, activeSessionId, setActiveTerminal } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  if (!s || !g || g.terminals.length === 0) return;
  const i = g.terminals.findIndex((t) => t.id === g.activeTerminalId);
  const next = (i + dir + g.terminals.length) % g.terminals.length;
  setActiveTerminal(s.id, g.terminals[next].id);
}

/** Focus the nth terminal (0-based) of the active split group, if it exists. */
export function focusTerminalByIndex(n: number) {
  const { sessions, activeSessionId, setActiveTerminal } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  const t = g?.terminals[n];
  if (s && t) setActiveTerminal(s.id, t.id);
}

/** Switch to the n-th session (0-based) as the sidebar lists it, skipping folded groups. */
export function focusSessionByIndex(n: number) {
  const { sessions, setActiveSession } = useSessions.getState();
  const order = sessionsInDisplayOrder(
    sessions,
    usePrefs.getState().groupSessionsByRepo,
    useUI.getState().collapsedRepos,
  );
  if (order[n]) setActiveSession(order[n].id);
}

/** Close every terminal in a pane (the active one if omitted), after
 * confirmation. */
export function closeAllTerminals(groupId?: string) {
  const { sessions, activeSessionId } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  if (!s) return;
  const group = s.groups.find((g) => g.id === (groupId ?? s.activeGroupId));
  if (!group) return;
  const ids = group.terminals.map((t) => t.id);
  if (ids.length === 0) return;
  useUI.getState().requestConfirm({
    title: "Close all terminals?",
    description: `This closes all ${ids.length} terminal${
      ids.length === 1 ? "" : "s"
    } in this pane.`,
    confirmLabel: "Close all",
    onConfirm: () => ids.forEach((id) => void closeTerminal(id)),
  });
}

/** Close every terminal in `terminalId`'s pane but that one, after one confirmation. */
export function closeOtherTerminals(terminalId: string) {
  closeTerminalsConfirmed(terminalId, "others");
}

/** Close the terminals after `terminalId` in its pane's tab strip, after one confirmation. */
export function closeTerminalsToRight(terminalId: string) {
  closeTerminalsConfirmed(terminalId, "right");
}

function closeTerminalsConfirmed(terminalId: string, which: "others" | "right") {
  const { sessions } = useSessions.getState();
  const terminals =
    sessions
      .flatMap((s) => s.groups)
      .find((g) => g.terminals.some((t) => t.id === terminalId))?.terminals ?? [];
  const i = terminals.findIndex((t) => t.id === terminalId);
  const ids = (which === "right" ? terminals.slice(i + 1) : terminals)
    .map((t) => t.id)
    .filter((id) => id !== terminalId);
  if (ids.length === 0) return;
  const n = ids.length === 1 ? "terminal" : `${ids.length} terminals`;
  useUI.getState().requestConfirm({
    title: which === "right" ? "Close terminals to the right?" : "Close other terminals?",
    description:
      which === "right"
        ? `This closes the ${n} to the right of this one.`
        : `This closes the other ${n} in this pane.`,
    confirmLabel: which === "right" ? "Close to the right" : "Close others",
    onConfirm: () => ids.forEach((id) => void closeTerminal(id)),
  });
}

/** Cycle the focused split pane within the active session (+1 next, -1 prev). */
export function cyclePane(dir: 1 | -1) {
  const { sessions, activeSessionId, setActiveGroup } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  if (!s) return;
  const ids = layoutLeafIds(s.layout); // visual order
  if (ids.length <= 1) return; // nothing to move between
  const i = ids.indexOf(s.activeGroupId);
  const next = (i + dir + ids.length) % ids.length;
  setActiveGroup(s.id, ids[next]);
}

/**
 * Toggle whether a pane fills the active session's terminal area. Defaults
 * to the active pane; another pane becomes active first. Does nothing in a
 * session with a single pane and nothing maximized.
 */
export function toggleMaximizePane(groupId?: string) {
  const { sessions, activeSessionId, setActiveGroup, setMaximized } =
    useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  if (!s) return;
  if (s.maximized) {
    setMaximized(s.id, false);
    return;
  }
  if (s.groups.length <= 1) return;
  if (groupId && groupId !== s.activeGroupId) setActiveGroup(s.id, groupId);
  setMaximized(s.id, true);
}

/** Flip the active pane's split between side by side and stacked. */
export function flipActiveSplit() {
  const { activeSessionId, flipSplit } = useSessions.getState();
  if (activeSessionId) flipSplit(activeSessionId);
}

/** Make every split in the active session even. */
export function evenActiveSplits() {
  const { activeSessionId, evenSplits } = useSessions.getState();
  if (activeSessionId) evenSplits(activeSessionId);
}

/** Swap the active pane with the next one. */
export function swapActivePane() {
  const { activeSessionId, swapPaneWithNext } = useSessions.getState();
  if (activeSessionId) swapPaneWithNext(activeSessionId);
}

/** Make the pane next to the active one on `side` active, if there is one. */
export function focusPaneOnSide(side: Side) {
  const { sessions, activeSessionId, setActiveGroup } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const next = s && paneOnSide(s.layout, s.activeGroupId, side);
  if (next) setActiveGroup(s.id, next);
}

// How far one key press moves a divider, as a share of its split.
const RESIZE_STEP = 0.05;

/** Move the divider next to the active pane toward `side`. Not while maximized. */
export function resizeActivePane(side: Side) {
  const { sessions, activeSessionId, resizeSplit } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  if (!s || s.maximized) return;
  const nudge = nudgeDivider(s.layout, s.activeGroupId, side, RESIZE_STEP);
  if (nudge) resizeSplit(s.id, nudge.path, nudge.sizes);
}

// What each mounted terminal does for its terminal-only shortcuts, so the
// palette can run them on the active terminal.
const terminalActions = new Map<string, Record<string, () => void>>();

/** Make `actions` (by shortcut id) the terminal-only actions of terminal `id`.
 * Returns the function that removes them. */
export function registerTerminalActions(id: string, actions: Record<string, () => void>) {
  terminalActions.set(id, actions);
  return () => {
    if (terminalActions.get(id) === actions) terminalActions.delete(id);
  };
}

/** Run the terminal-only shortcut `shortcutId` on the active terminal, if it
 * is mounted. */
export function runTerminalAction(shortcutId: string) {
  const id = activeTerminalId();
  if (id) terminalActions.get(id)?.[shortcutId]?.();
}

/** The active group's active terminal id, if any. */
function activeTerminalId(): string | undefined {
  const { sessions, activeSessionId } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  // A view tab has no terminal for these actions to act on.
  return g?.terminals.some((t) => t.id === g.activeTerminalId && !t.view) ? g.activeTerminalId : undefined;
}

/** Close the active session (with the usual confirmation). */
export function closeActiveSession() {
  const { activeSessionId } = useSessions.getState();
  if (activeSessionId) void closeSessionConfirmed(activeSessionId);
}

/** Open the settings dialog (name + icon) of the active session. */
export function openActiveSessionSettings() {
  const { activeSessionId } = useSessions.getState();
  if (activeSessionId) useUI.getState().openSessionSettings(activeSessionId);
}

// Toggle rather than open: the panel is non-modal and has no overlay, so the
// same shortcut is the natural way to dismiss it.
export function toggleActiveSessionUsage() {
  const ui = useUI.getState();
  if (ui.usage) return ui.closeUsage();
  const tab = activeViewTab("usage");
  if (tab) return useSessions.getState().closeTerminal(tab);
  const { activeSessionId } = useSessions.getState();
  if (activeSessionId) showUsage(activeSessionId);
}

/** Toggle the resource usage panel for every session of this profile. */
export function toggleProfileUsage() {
  const ui = useUI.getState();
  if (ui.usage?.sessionId === null) return ui.closeUsage();
  const tab = activeViewTab("usage");
  if (tab) return useSessions.getState().closeTerminal(tab);
  showUsage(null);
}

/** Toggle the notes panel for the active session (same reasoning as usage). */
/** Send what you type to every pane of the active session, or stop. */
export function toggleActiveSessionBroadcast() {
  const { activeSessionId } = useSessions.getState();
  if (activeSessionId) useUI.getState().toggleBroadcast(activeSessionId);
}

export function toggleActiveSessionNotes() {
  const ui = useUI.getState();
  if (ui.sessionNotes) return ui.closeSessionNotes();
  const tab = activeViewTab("notes");
  if (tab) return useSessions.getState().closeTerminal(tab);
  const { activeSessionId } = useSessions.getState();
  if (activeSessionId) showNotes(activeSessionId);
}

/** Start renaming the active terminal's tab label. */
export function renameActiveTerminal() {
  const id = activeTerminalId();
  if (id) useUI.getState().requestTerminalRename(id);
}

/** Open the queued-input dialog for the active terminal. */
export function queueInputForActiveTerminal() {
  const id = activeTerminalId();
  if (id) useInputQueue.getState().setEditing(id);
}

/** Mute or unmute the active terminal's notifications. */
export function toggleActiveTerminalMute() {
  const id = activeTerminalId();
  if (!id) return;
  const { sessions, setMuted } = useSessions.getState();
  const t = sessions.flatMap(sessionTerminals).find((x) => x.id === id);
  if (t) setMuted(id, !t.muted);
}

/** Zoom the active terminal in (+1) or out (-1), one px step per press. */
export function zoomActiveTerminal(delta: 1 | -1) {
  const id = activeTerminalId();
  if (!id) return;
  const { sessions, setZoom } = useSessions.getState();
  const t = sessions.flatMap(sessionTerminals).find((x) => x.id === id);
  if (!t) return;
  const current = t.zoom ?? usePrefs.getState().terminalZoom;
  setZoom(id, clampZoomOffset(current + delta));
}

/** Reset the active terminal to the current default zoom. */
export function resetActiveTerminalZoom() {
  const id = activeTerminalId();
  if (id) useSessions.getState().setZoom(id, usePrefs.getState().terminalZoom);
}

/** Cycle the active session (+1 next, -1 prev), in sidebar order. Folded
 * repo groups and the shut Inactive section are skipped, so cycling doesn't spring one
 * open or start an inactive session; if every
 * session is hidden that way, falls back to the full order. */
export function cycleSession(dir: 1 | -1) {
  const { sessions, activeSessionId, setActiveSession } = useSessions.getState();
  const grouping = usePrefs.getState().groupSessionsByRepo;
  const { collapsedRepos, openInactive } = useUI.getState();
  const order = sessionsInDisplayOrder(sessions, grouping, collapsedRepos, {
    activeId: activeSessionId,
    open: openInactive,
  });
  if (order.length === 0) return;

  const i = order.findIndex((x) => x.id === activeSessionId);
  if (i !== -1) {
    const next = (i + dir + order.length) % order.length;
    setActiveSession(order[next].id);
    return;
  }

  // Active session is in a folded group and not present in `order`. Find the
  // nearest visible session in direction `dir` from its slot in full order.
  const fullOrder = sessionsInDisplayOrder(sessions, grouping, []);
  const fullIndex = fullOrder.findIndex((x) => x.id === activeSessionId);
  if (fullIndex === -1) {
    setActiveSession(order[dir === 1 ? 0 : order.length - 1].id);
    return;
  }

  const visibleIds = new Set(order.map((s) => s.id));
  const len = fullOrder.length;
  for (let k = 1; k < len; k++) {
    const idx = (fullIndex + (dir * k) % len + len) % len;
    const candidate = fullOrder[idx];
    if (visibleIds.has(candidate.id)) {
      setActiveSession(candidate.id);
      return;
    }
  }
}

/** Move the active terminal within its pane one slot left (-1) or right (1). */
export function moveTerminal(dir: 1 | -1) {
  const { sessions, activeSessionId, reorderTerminal } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  if (!s || !g || !g.activeTerminalId) return;
  const i = g.terminals.findIndex((t) => t.id === g.activeTerminalId);
  if (i === -1) return;
  reorderTerminal(s.id, g.id, g.activeTerminalId, i + dir);
}

/** Move the active terminal to the next (1) or previous (-1) pane, wrapping.
 * The moved terminal stays active, now in the target pane. */
export function moveTerminalToPane(dir: 1 | -1) {
  const { sessions, activeSessionId, moveTerminalToGroup } =
    useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s && activeGroupOf(s);
  if (!s || !g || !g.activeTerminalId) return;
  const ids = layoutLeafIds(s.layout); // visual order
  if (ids.length <= 1) return;
  const i = ids.indexOf(g.id);
  const targetId = ids[(i + dir + ids.length) % ids.length];
  const target = s.groups.find((x) => x.id === targetId);
  if (!target) return;
  moveTerminalToGroup(s.id, g.activeTerminalId, targetId, target.terminals.length);
}

/** Move the active session up (-1) or down (1) in the sidebar. Inside a repo
 * group it swaps with its neighbour there and stops at the group's edges: a
 * session cannot leave its repo, so there is nowhere further for it to go. A
 * session in no repo moves at the level of the groups instead, clearing the
 * whole item it passes. Without grouping it is a plain neighbour swap. */
export function moveSession(dir: 1 | -1) {
  const { sessions, activeSessionId, reorderSession, reorderSessionBlock } =
    useSessions.getState();
  if (!activeSessionId) return;
  const grouping = usePrefs.getState().groupSessionsByRepo;

  if (grouping) {
    const items = sidebarItems(sessions);
    const at = items.findIndex((it) =>
      itemSessions(it).some((s) => s.id === activeSessionId),
    );
    if (at === -1) return;
    const item = items[at];
    const covered = itemSessions(item);
    const within = covered.findIndex((s) => s.id === activeSessionId);
    const inside = covered[within + dir];
    if (inside) {
      reorderSessionBlock([activeSessionId], inside.id, dir === 1);
      return;
    }
    // At a group's edge. Taking the group along would move rows the shortcut
    // was never pointed at, so the move stops here; drag the header to move a
    // whole group.
    if (item.t === "group") return;
    const target = items[at + dir];
    if (!target) return;
    reorderSessionBlock([activeSessionId], itemEdgeId(target, dir === 1), dir === 1);
    return;
  }

  const order = sessionsInDisplayOrder(sessions, grouping);
  const i = order.findIndex((x) => x.id === activeSessionId);
  const neighbour = order[i + dir];
  if (i === -1 || !neighbour) return;
  reorderSession(activeSessionId, sessions.findIndex((x) => x.id === neighbour.id));
}

/** Jump to the next terminal that is finished (attention or exited), or if none are,
 * the next working (busy) terminal. Shows a toast if no finished or working terminal exists. */
export function goToNextFinishedOrWorkingTerminal() {
  const { sessions, activeSessionId, setActiveTerminal } = useSessions.getState();
  const all: {
    sessionId: string;
    terminalId: string;
    attention?: boolean;
    exited?: boolean;
    busy?: boolean;
    muted?: boolean;
  }[] = [];

  // Walk the sidebar's order, folded groups included: a finished terminal in
  // one still wants reaching, and switching to it unfolds the group.
  const grouping = usePrefs.getState().groupSessionsByRepo;
  for (const s of sessionsInDisplayOrder(sessions, grouping, [])) {
    for (const t of sessionTerminals(s)) {
      all.push({
        sessionId: s.id,
        terminalId: t.id,
        attention: t.attention,
        exited: t.exited,
        busy: t.busy,
        muted: t.muted,
      });
    }
  }

  if (all.length === 0) {
    toast("No finished or working terminals");
    return;
  }

  const currentSession = sessions.find((s) => s.id === activeSessionId);
  const currentGroup = currentSession && activeGroupOf(currentSession);
  const activeTermId = currentGroup?.activeTerminalId;
  const currentIndex = all.findIndex(
    (item) =>
      item.sessionId === activeSessionId && item.terminalId === activeTermId,
  );

  // Strictly the others: landing back on the active terminal is not a move,
  // and a finished match there would shadow a working one elsewhere. With no
  // active terminal there is nothing to step past, so every one is a
  // candidate.
  const start = Math.max(currentIndex, 0);
  const first = currentIndex >= 0 ? 1 : 0;
  const findNext = (predicate: (item: (typeof all)[number]) => boolean) => {
    for (let i = first; i < all.length; i++) {
      const idx = (start + i) % all.length;
      if (predicate(all[idx])) {
        return all[idx];
      }
    }
    return null;
  };

  // 1. First priority: finished (has attention flag or exited process)
  const nextFinished = findNext((t) => Boolean(t.attention || t.exited));
  if (nextFinished) {
    setActiveTerminal(nextFinished.sessionId, nextFinished.terminalId);
    return;
  }

  // 2. Second priority: working (busy foreground process, not muted)
  const nextWorking = findNext((t) => Boolean(t.busy && !t.muted));
  if (nextWorking) {
    setActiveTerminal(nextWorking.sessionId, nextWorking.terminalId);
    return;
  }

  toast("No finished or working terminals");
}
