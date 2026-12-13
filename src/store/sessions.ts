import { create } from "zustand";
import { killTerminalWindow, setMachineLookup, type ListenPort } from "@/lib/pty";
import { useNotes } from "@/store/notes";
import type { TermProgress } from "@/lib/ansi";
import { isInactive } from "@/lib/sessionGroups";

/** What a tab that holds no terminal shows: one of thel's panels. Notes are
 * about the session the tab is in; usage is about one session, or every
 * session of the profile when `session` is null. */
export type TabView =
  | { kind: "notes" }
  | { kind: "usage"; session: string | null }
  | { kind: "shortcuts" }
  | { kind: "markdown"; path: string };

/** Whether two views show the same thing, so a session needs only one tab. */
export const sameView = (a: TabView, b: TabView) =>
  a.kind === b.kind && (a.kind !== "markdown" || a.path === (b as { path: string }).path);

export interface Terminal {
  id: string;
  title: string;
  // Set on a tab that shows one of thel's panels instead of a terminal. Such
  // a tab has no process: nothing opens, kills or listens to it, and its
  // command is empty.
  view?: TabView;
  // The title to fall back to when the user clears a rename.
  defaultTitle?: string;
  // True once the user manually renamed the tab; pins the name so the running
  // program's title (procTitle) no longer overrides it.
  renamed?: boolean;
  // Runtime-only (not persisted): the title the running program set via the OSC
  // title escape (like GNOME Terminal shows). Drives the tab name unless renamed.
  procTitle?: string;
  // Id of the launcher that made it, for its start-on-restore setting.
  launcher?: string;
  // Resolved spawn parameters; set once when the terminal is created.
  command: string;
  args: string[];
  // The launcher's resume command, with __AGENT_SESSION_ID__ left for
  // spawnArgs.
  resumeArgs?: string[];
  // The agent conversation running in the terminal, as thel's agent plugins
  // report it, and the agent's command (claude, copilot, agy; claude when
  // unset). A restart resumes it. A reopened terminal keeps the closed one's.
  agentSession?: string;
  agent?: string;
  cwd?: string;
  exited?: boolean;
  exitCode?: number | null;
  // Runtime-only: wants attention (bell or process exit while not focused).
  attention?: boolean;
  // Runtime-only: how far along the running program says it is, from its OSC
  // 9;4 progress reports (see oscProgress). Undefined means it reported none.
  progress?: TermProgress;
  // Runtime-only: a foreground process is running (vs an idle shell). Driven by
  // the daemon's pushed busy events (see TerminalPane's channel handler).
  busy?: boolean;
  // Runtime-only: TCP listeners in the terminal's process tree, sorted by
  // port, as last pushed by the daemon. Undefined until it pushes any.
  ports?: ListenPort[];
  // Runtime-only: nothing but the shell has run here for a while, so the
  // terminal holds no program's memory. Pushed by the daemon.
  idle?: boolean;
  // Runtime-only: the user has typed into this terminal since it started, so a
  // bell is now a real "wants input"/done signal rather than a re-run program's
  // startup bell (which storms on a 100-terminal restore). Reset on reload since
  // it isn't persisted. See notify().
  interacted?: boolean;
  // Runtime-only: restored, but the daemon runs no process for it, and none
  // starts until a pane shows it. Saves a shell per terminal on a restore.
  // False once a pane started it.
  dormant?: boolean;
  // Per-terminal zoom as a px offset from the system font size; persisted so a
  // terminal reopens at its set zoom. Undefined falls back to the default zoom.
  zoom?: number;
  // Notifications are suppressed for this terminal (like muting a browser tab);
  // persisted, since a noisy terminal stays noisy across restarts. See notify().
  muted?: boolean;
  // Runtime-only: the find bar's state, kept on the terminal rather than in the
  // pane because a background tab has no pane -- only the group's active
  // terminal is mounted -- and the bar has to come back with the tab.
  findOpen?: boolean;
  findQuery?: string;
  findCase?: boolean;
  findRegex?: boolean;
}

/** How a terminal's find bar matches: case-sensitive, and as a regex. */
export type FindFlags = Pick<Terminal, "findCase" | "findRegex">;

// A pane: its own tab strip of terminals and the one currently shown. A session
// has at least one. Panes are stored flat in `groups`; their on-screen
// arrangement is described by the `layout` split tree.
export interface PaneGroup {
  id: string;
  terminals: Terminal[];
  activeTerminalId?: string;
}

// Split direction: "row" lays panes left-to-right (split right), "col" stacks
// them top-to-bottom (split down).
export type SplitDir = "row" | "col";

// Tree arranging a session's panes. A leaf references a PaneGroup by id; a split
// holds children laid out in its direction.
export type LayoutNode =
  | { t: "leaf"; group: string }
  | {
      t: "split";
      dir: SplitDir;
      children: LayoutNode[];
      // Each child's share of the split, in any positive scale. Missing or
      // malformed (wrong length, non-positive) means even shares.
      sizes?: number[];
    };

/** A split's child shares as fractions summing to 1, even unless resized. */
export function splitShares(node: Extract<LayoutNode, { t: "split" }>): number[] {
  const n = node.children.length;
  const s = node.sizes;
  const valid =
    s?.length === n && s.every((x) => Number.isFinite(x) && x > 0);
  if (!valid) return node.children.map(() => 1 / n);
  const total = s.reduce((a, b) => a + b, 0);
  return s.map((x) => x / total);
}

// Neither pane of a drag gets smaller than this share of the whole split.
const MIN_SHARE = 0.1;

/**
 * The share of the first of two panes whose shares add up to `pair`, for a
 * divider dragged to `want`. Each pane keeps MIN_SHARE, or a quarter of the
 * pair when the two are already smaller, so neither ever reaches zero.
 */
export function dividerShare(pair: number, want: number): number {
  const min = Math.min(MIN_SHARE, pair / 4);
  return Math.min(pair - min, Math.max(min, want));
}

/**
 * Set the shares of the split found by following `path` (child indices) from
 * `node`. Returns `node` unchanged when the path does not lead to a split.
 */
export function resizeSplitAt(
  node: LayoutNode,
  path: number[],
  sizes: number[] | undefined,
): LayoutNode {
  if (node.t === "leaf") return node;
  if (path.length === 0) {
    const { sizes: _old, ...rest } = node;
    return sizes ? { ...rest, sizes } : rest;
  }
  const [i, ...more] = path;
  const child = node.children[i];
  if (!child) return node;
  const next = resizeSplitAt(child, more, sizes);
  if (next === child) return node;
  const children = [...node.children];
  children[i] = next;
  return { ...node, children };
}

/** The share of a split that the child holding the focused pane takes when
 * the focused pane grows. */
export const GROWN_SHARE = 0.7;

const grownCache = new WeakMap<LayoutNode, Map<string, LayoutNode>>();

/**
 * The layout as drawn while the focused pane grows: in every split around
 * pane `group`, the child that holds it takes GROWN_SHARE and the others
 * keep their proportions in what is left. A child already larger stays as
 * it is. One result object per layout and pane, so callers can cache on it.
 */
export function growPane(layout: LayoutNode, group: string): LayoutNode {
  let byGroup = grownCache.get(layout);
  if (!byGroup) grownCache.set(layout, (byGroup = new Map()));
  let grown = byGroup.get(group);
  if (!grown) byGroup.set(group, (grown = grow(layout, group) ?? layout));
  return grown;
}

// Undefined when `node` does not hold the pane.
function grow(node: LayoutNode, group: string): LayoutNode | undefined {
  if (node.t === "leaf") return node.group === group ? node : undefined;
  const grownChildren = node.children.map((c) => grow(c, group));
  const at = grownChildren.findIndex(Boolean);
  if (at < 0) return undefined;
  const shares = splitShares(node);
  const rest = (1 - GROWN_SHARE) / (1 - shares[at]);
  const sizes =
    shares[at] >= GROWN_SHARE
      ? shares
      : shares.map((s, i) => (i === at ? GROWN_SHARE : s * rest));
  return { ...node, sizes, children: node.children.map((c, i) => grownChildren[i] ?? c) };
}

/** The layout with every split even. Returns `node` itself when nothing changes. */
export function evenLayout(node: LayoutNode): LayoutNode {
  if (node.t === "leaf") return node;
  const children = node.children.map(evenLayout);
  if (!node.sizes && children.every((c, i) => c === node.children[i])) return node;
  const { sizes: _old, ...rest } = node;
  return { ...rest, children };
}

export interface Session {
  id: string;
  name: string;
  // The directory the session is anchored to (a folder or git worktree); its
  // terminals default to this cwd. repoRoot is set when cwd is inside a repo.
  cwd?: string;
  repoRoot?: string;
  // The repo's main worktree, the same for every worktree of one repo, so the
  // sidebar can group them. repoRoot is the top level of the session's own
  // checkout, which differs per linked worktree. Refreshed from git on load.
  repoMain?: string;
  // A Lucide icon name (kebab-case, e.g. "rocket") shown in the sidebar to tell
  // sessions apart. Replaces the status dot while idle; the dot returns (pulsing)
  // while a command runs.
  icon?: string;
  // First of SESSION_PORT_STEP TCP ports no other session of this window has.
  // Its terminals get it as $THEL_PORT, so two worktrees' dev servers do not
  // fight over one port.
  port?: number;
  // The SSH target of the machine whose daemon runs the session's terminals,
  // as ~/.ssh/config knows it. Absent for this computer. Its cwd is a path
  // there, so the git and folder features that run here skip it.
  machine?: string;
  // Runtime-only (refreshed from git, not persisted).
  branch?: string;
  dirty?: boolean;
  // The branch's work is in the repo's default branch.
  merged?: boolean;
  // The repo's page on GitHub.
  githubUrl?: string;
  // Panes (flat) and the split tree that arranges them. activeGroupId is the
  // focused pane.
  groups: PaneGroup[];
  layout: LayoutNode;
  activeGroupId: string;
  // The active pane fills the whole terminal area, hiding the others.
  // Runtime-only.
  maximized?: boolean;
}

export interface SessionInit {
  name?: string;
  cwd?: string;
  repoRoot?: string;
  repoMain?: string;
  machine?: string;
}

export const SESSION_PORT_BASE = 3100;
export const SESSION_PORT_STEP = 10;

// ponytail: unique within this window only, and never checked against what is
// listening. Ask the daemon for a free block if another profile's sessions or
// outside programs collide.
function freePort(sessions: Session[]): number {
  const taken = new Set(sessions.map((s) => s.port));
  let port = SESSION_PORT_BASE;
  while (taken.has(port)) port += SESSION_PORT_STEP;
  return port;
}

/** The environment for terminal `id`, from the session that holds it. */
export function terminalEnv(id: string): Record<string, string> | undefined {
  const port = useSessions
    .getState()
    .sessions.find((s) => sessionTerminals(s).some((t) => t.id === id))?.port;
  return port ? { THEL_PORT: String(port) } : undefined;
}

// A session with one pane that holds `terminals`.
function newSession(init: SessionInit & { name: string }, terminals: Terminal[] = []): Session {
  const groupId = crypto.randomUUID();
  return {
    id: crypto.randomUUID(),
    name: init.name,
    cwd: init.cwd,
    repoRoot: init.repoRoot,
    repoMain: init.repoMain,
    machine: init.machine,
    groups: [{ id: groupId, terminals, activeTerminalId: terminals[0]?.id }],
    layout: { t: "leaf", group: groupId },
    activeGroupId: groupId,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// How each agent resumes a conversation, its id appended.
const RESUME: Record<string, string> = {
  claude: "claude --plugin-dir __THEL_CLAUDE_PLUGIN__ --resume ",
  copilot: "copilot --plugin-dir __THEL_COPILOT_PLUGIN__ --resume=",
  agy: "agy --resume ",
};

/** The args terminal `t` starts with when the daemon does not run it: with a
 * conversation to resume, its launcher's resume command, or else the agent's
 * own resume in its shell. Only a terminal thel made from a launcher runs a
 * shell that can take that. */
export function spawnArgs(
  t: Pick<Terminal, "id" | "command" | "args" | "launcher" | "resumeArgs" | "agentSession" | "agent">,
): string[] {
  const id = t.agentSession;
  const resume = RESUME[t.agent ?? "claude"];
  if (!id || !UUID.test(id) || !t.launcher || !resume) return t.args;
  if (t.resumeArgs) return t.resumeArgs.map((a) => a.split("__AGENT_SESSION_ID__").join(id));
  // ponytail: the agent's own resume names plugin files on this computer.
  // Resume on another machine only through a launcher's resume command.
  if (terminalMachine(t.id)) return t.args;
  const shell = t.command.replace(/'/g, `'\\''`);
  return ["-l", "-c", `${resume}${id}; exec '${shell}'`];
}

/** Terminal `id`, from whichever session holds it. */
export function findTerminal(id: string): Terminal | undefined {
  for (const s of useSessions.getState().sessions)
    for (const g of s.groups) {
      const t = g.terminals.find((x) => x.id === id);
      if (t) return t;
    }
  return undefined;
}

/**
 * The other terminals on screen in a broadcasting session, or null when
 * `termId` is not on screen in the session `broadcastId` names. Only each
 * pane's active tab counts: background tabs get nothing typed blind.
 */
export function broadcastPeers(
  sessions: Session[],
  broadcastId: string | null,
  termId: string,
): string[] | null {
  const session = sessions.find((s) => s.id === broadcastId);
  const shown = session?.groups.flatMap((g) => g.activeTerminalId ?? []);
  if (!shown?.includes(termId)) return null;
  return shown.filter((id) => id !== termId);
}

/** All terminals in a session, flattened across its split groups. */
/** The session's terminals, without its view tabs (see Terminal.view). */
export function sessionTerminals(s: Session): Terminal[] {
  return s.groups.flatMap((g) => g.terminals.filter((t) => !t.view));
}

/** Every tab of the session, view tabs included. */
export function sessionTabs(s: Session): Terminal[] {
  return s.groups.flatMap((g) => g.terminals);
}

/** The name to show on a tab: a manual rename wins, else the running program's
 * title, else the launcher/command default. */
export function terminalDisplayTitle(t: Terminal): string {
  if (t.renamed) return t.title;
  return t.procTitle?.trim() || t.title;
}

/** The focused split group of a session (falls back to the first). */
export function activeGroupOf(s: Session): PaneGroup | undefined {
  return s.groups.find((g) => g.id === s.activeGroupId) ?? s.groups[0];
}

/** Pane ids in visual (layout) order, used for pane cycling. */
export function layoutLeafIds(node: LayoutNode): string[] {
  return node.t === "leaf" ? [node.group] : node.children.flatMap(layoutLeafIds);
}

/**
 * Flip the split that directly holds `groupId` between side by side and
 * stacked. Returns `node` unchanged when the pane is not inside a split.
 */
// ponytail: a flip can leave a split inside a parent of the same direction,
// which sizes its panes unevenly; flatten it there if that bothers anyone.
export function flipSplitAround(node: LayoutNode, groupId: string): LayoutNode {
  if (node.t === "leaf") return node;
  if (node.children.some((c) => c.t === "leaf" && c.group === groupId)) {
    return { ...node, dir: node.dir === "row" ? "col" : "row" };
  }
  const children = node.children.map((c) => flipSplitAround(c, groupId));
  return children.every((c, i) => c === node.children[i]) ? node : { ...node, children };
}

/** Swap the places of panes `a` and `b` in the tree. */
export function swapLeaves(node: LayoutNode, a: string, b: string): LayoutNode {
  if (node.t === "leaf") {
    if (node.group === a) return { t: "leaf", group: b };
    if (node.group === b) return { t: "leaf", group: a };
    return node;
  }
  return { ...node, children: node.children.map((c) => swapLeaves(c, a, b)) };
}

// Split the target leaf in `dir`, inserting a new leaf beside it. If the
// target's parent already splits in `dir`, insert as a sibling (so repeated
// splits stay evenly sized) instead of nesting another split.
function splitLeaf(
  node: LayoutNode,
  targetId: string,
  dir: SplitDir,
  newId: string,
): LayoutNode {
  if (node.t === "leaf") {
    return node.group === targetId
      ? { t: "split", dir, children: [node, { t: "leaf", group: newId }] }
      : node;
  }
  if (node.dir === dir) {
    const idx = node.children.findIndex(
      (c) => c.t === "leaf" && c.group === targetId,
    );
    if (idx >= 0) {
      const children = [...node.children];
      children.splice(idx + 1, 0, { t: "leaf", group: newId });
      if (!node.sizes) return { ...node, children };
      // The new pane takes half of the one it split off; the rest keep theirs.
      const sizes = splitShares(node);
      sizes.splice(idx, 1, sizes[idx] / 2, sizes[idx] / 2);
      return { ...node, children, sizes };
    }
  }
  return {
    ...node,
    children: node.children.map((c) => splitLeaf(c, targetId, dir, newId)),
  };
}

// Remove a leaf and collapse any split left with a single child.
function removeLeaf(node: LayoutNode, groupId: string): LayoutNode | null {
  if (node.t === "leaf") return node.group === groupId ? null : node;
  const shares = splitShares(node);
  const kept = node.children
    .map((c, i) => ({ child: removeLeaf(c, groupId), share: shares[i] }))
    .filter((k): k is { child: LayoutNode; share: number } => k.child !== null);
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0].child;
  const children = kept.map((k) => k.child);
  // The remaining panes keep their proportions and share the freed space.
  return node.sizes
    ? { ...node, children, sizes: kept.map((k) => k.share) }
    : { ...node, children };
}

export interface SessionState {
  sessions: Session[];
  activeSessionId?: string;
  // False until the saved layout has been loaded; gates the "No sessions" empty
  // state so it doesn't flash before restore on launch.
  hydrated: boolean;

  addSession: (init?: SessionInit) => Session;
  removeSession: (id: string) => void;
  // Drop a session from this window and leave its terminals and notes alone:
  // another profile's window takes it over.
  dropSession: (id: string) => void;
  // Add a session another profile's window handed over. No-op if already here.
  receiveSession: (session: Session) => void;
  setActiveSession: (id: string) => void;
  renameSession: (id: string, name: string) => void;
  setSessionIcon: (id: string, icon: string | undefined) => void;
  // Revert every session using this icon to the default (e.g. it was deleted
  // from the library).
  clearIcon: (svg: string) => void;
  setSessionGit: (
    id: string,
    branch: string | undefined,
    dirty: boolean,
    repoMain: string | undefined,
  ) => void;
  // Set `merged` on the sessions listed, by id.
  setSessionsMerged: (merged: Record<string, boolean>) => void;
  // Set `githubUrl` on every session, from this map by id.
  setSessionsGithub: (urls: Record<string, string>) => void;

  // groupId defaults to the session's active group.
  // Replace a session's panes and split tree, as a saved layout opens them.
  setSessionPanes: (
    sessionId: string,
    panes: Pick<Session, "groups" | "layout" | "activeGroupId">,
  ) => void;
  // Adds `term` to a pane of the session (its active one by default) and
  // shows the session, unless `stay` keeps the window on the one it shows.
  addTerminal: (sessionId: string, term: Terminal, groupId?: string, stay?: boolean) => void;
  // Shows a terminal something else started (`thel session`) without taking
  // the user away from what they look at: into an existing session's active
  // pane, or as a new session. Returns the session that holds it, undefined
  // when the session is not in this window.
  adoptTerminal: (
    term: Terminal,
    place: { sessionId: string } | { name: string; cwd: string },
  ) => string | undefined;
  // Open `term` in a new pane split off `targetGroupId` (or the active pane) in
  // the given direction, and show the session, unless `stay`.
  splitGroup: (
    sessionId: string,
    term: Terminal,
    dir: SplitDir,
    targetGroupId?: string,
    stay?: boolean,
  ) => void;
  renameTerminal: (terminalId: string, title: string) => void;
  setProcTitle: (terminalId: string, title: string) => void;
  closeTerminal: (terminalId: string) => void;
  setActiveTerminal: (sessionId: string, terminalId: string) => void;
  /** Shows `view` in the session: in the tab that already shows it, or in a
   * new tab of the active pane. */
  openView: (sessionId: string, view: TabView, title: string) => void;
  /** Changes what a view tab shows, as when a Markdown link is followed. */
  setView: (terminalId: string, view: TabView, title: string) => void;
  setActiveGroup: (sessionId: string, groupId: string) => void;
  setMaximized: (sessionId: string, maximized: boolean) => void;
  // Flip the active pane's split between side by side and stacked.
  flipSplit: (sessionId: string) => void;
  // Swap the active pane with the next one in visual order, wrapping around.
  // Focus stays on the pane, now in its new place.
  swapPaneWithNext: (sessionId: string) => void;
  // Set the shares of the split at `path` in a session's layout; undefined
  // makes them even again.
  resizeSplit: (sessionId: string, path: number[], sizes: number[] | undefined) => void;
  /** Make every split in the session even. */
  evenSplits: (sessionId: string) => void;
  // Reorder a session in the sidebar / a terminal within its pane. toIndex is
  // clamped; used by drag-and-drop and the move shortcuts.
  reorderSession: (id: string, toIndex: number) => void;
  // Move `ids` as one block, landing just before or just after `anchorId`.
  // The sidebar reorders a whole repo group with this: a group's sessions need
  // not be adjacent in the flat order, and moving them together makes them so.
  // A no-op if the anchor is itself in the block, or is gone.
  reorderSessionBlock: (ids: string[], anchorId: string, after: boolean) => void;
  reorderTerminal: (
    sessionId: string,
    groupId: string,
    terminalId: string,
    toIndex: number,
  ) => void;
  // Move a terminal to another pane in the same session, at toIndex. Collapses
  // the source pane if it ends up empty. Used by cross-pane drag.
  moveTerminalToGroup: (
    sessionId: string,
    terminalId: string,
    toGroupId: string,
    toIndex: number,
  ) => void;
  markExited: (terminalId: string, code: number | null) => void;
  setAttention: (terminalId: string, value: boolean) => void;
  // Drop the attention indicator from every terminal (e.g. the user cleared the
  // notifications panel).
  clearAllAttention: () => void;
  setBusy: (terminalId: string, value: boolean) => void;
  setPorts: (terminalId: string, ports: ListenPort[]) => void;
  setIdle: (terminalId: string, value: boolean) => void;
  // Waking a terminal lets it start, and keeps a later markDormant off it.
  // With `force`, also the ones woken before, as when their machine lost
  // them.
  markDormant: (terminalIds: string[], force?: boolean) => void;
  // Ends the programs of session `id` and leaves its terminals dormant, so
  // they start again, resuming agents, when it is shown. Shows the nearest
  // session that runs something instead, if `id` is on screen.
  sleepSession: (id: string) => void;
  wake: (terminalId: string) => void;
  // What the terminal's Claude Code hooks say of its conversation: `source`
  // is the SessionStart source, or "end" once the user quit Claude.
  reportAgentSession: (terminalId: string, agent: string, session: string, source: string) => void;
  markInteracted: (terminalId: string) => void;
  // zoom = undefined resets the terminal to the default zoom.
  setZoom: (terminalId: string, zoom: number | undefined) => void;
  setMuted: (terminalId: string, muted: boolean) => void;
  // undefined clears the progress bar.
  setProgress: (terminalId: string, progress: TermProgress | undefined) => void;
  setFindOpen: (terminalId: string, open: boolean) => void;
  setFindQuery: (terminalId: string, query: string) => void;
  setFindFlags: (terminalId: string, flags: FindFlags) => void;
}

// Pick the neighbor that slides into a removed item's slot, clamping to the end.
function neighborId<T extends { id: string }>(
  remaining: T[],
  removedIdx: number,
): string | undefined {
  return remaining[Math.min(removedIdx, remaining.length - 1)]?.id;
}

// Apply `update` to every terminal, rebuilding only the groups and sessions
// whose terminals actually change (and returning the same `sessions` array when
// none do). `update` must return the same object it was given when it makes no
// change, so a no-op update doesn't churn every subscriber's identity: a busy
// edge or title change on one terminal re-renders that terminal's session, not
// the whole sidebar/palette.
function updateTerminals(
  sessions: Session[],
  update: (t: Terminal) => Terminal,
): Session[] {
  let sessionsChanged = false;
  const next = sessions.map((ss) => {
    let groupsChanged = false;
    const groups = ss.groups.map((g) => {
      let termsChanged = false;
      const terminals = g.terminals.map((t) => {
        const nt = update(t);
        if (nt !== t) termsChanged = true;
        return nt;
      });
      if (!termsChanged) return g;
      groupsChanged = true;
      return { ...g, terminals };
    });
    if (!groupsChanged) return ss;
    sessionsChanged = true;
    return { ...ss, groups };
  });
  return sessionsChanged ? next : sessions;
}

// Apply a patch to one terminal wherever it lives. Identity-preserving: the
// target is rebuilt only when the patch changes a value, so a redundant update
// (e.g. the same title, or busy:false when already idle) is a no-op.
function patchTerminal(
  sessions: Session[],
  terminalId: string,
  patch: Partial<Terminal>,
): Session[] {
  return updateTerminals(sessions, (t) => {
    if (t.id !== terminalId) return t;
    const current = t as unknown as Record<string, unknown>;
    const changes = patch as Record<string, unknown>;
    for (const k in changes) {
      if (current[k] !== changes[k]) return { ...t, ...patch };
    }
    return t;
  });
}

// patchTerminal as a state update. A patch that changes nothing returns the
// same state, not just the same sessions array, which is what stops zustand
// waking every subscriber, persistence's whole-layout serialize included.
function patched(
  s: SessionState,
  terminalId: string,
  patch: Partial<Terminal>,
): SessionState | Partial<SessionState> {
  const sessions = patchTerminal(s.sessions, terminalId, patch);
  return sessions === s.sessions ? s : { sessions };
}

/** Ids of the sessions closed in this window. A terminal `thel session`
 * started in one just before it closed still comes (see sessionBridge). */
export const closedSessions = new Set<string>();

export const useSessions = create<SessionState>((set, get) => ({
  sessions: [],
  activeSessionId: undefined,
  hydrated: false,

  addSession: (init) => {
    const session = {
      ...newSession({ ...init, name: init?.name ?? `Session ${get().sessions.length + 1}` }),
      port: freePort(get().sessions),
    };
    set((s) => ({
      sessions: [...s.sessions, session],
      activeSessionId: session.id,
    }));
    return session;
  },

  removeSession: (id) => {
    closedSessions.add(id);
    // Kill every terminal's process in the session. The daemon keeps tabs alive
    // on detach, so closing a session must kill them explicitly.
    const session = get().sessions.find((x) => x.id === id);
    if (session) {
      for (const t of sessionTerminals(session)) void killTerminalWindow(t.id);
    }
    // The session is gone, so its notes have nothing left to describe.
    useNotes.getState().removeNote(id);
    get().dropSession(id);
  },

  dropSession: (id) =>
    set((s) => {
      const idx = s.sessions.findIndex((x) => x.id === id);
      const sessions = s.sessions.filter((x) => x.id !== id);
      const activeSessionId =
        s.activeSessionId === id
          ? neighborId(sessions, idx)
          : s.activeSessionId;
      return { sessions, activeSessionId };
    }),

  receiveSession: (session) =>
    set((s) =>
      s.sessions.some((x) => x.id === session.id)
        ? s
        : {
            sessions: [...s.sessions, session],
            activeSessionId: s.activeSessionId ?? session.id,
          },
    ),

  setActiveSession: (id) => set({ activeSessionId: id }),

  renameSession: (id, name) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === id ? { ...ss, name } : ss,
      ),
    })),

  setSessionIcon: (id, icon) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === id ? { ...ss, icon } : ss,
      ),
    })),

  clearIcon: (svg) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.icon === svg ? { ...ss, icon: undefined } : ss,
      ),
    })),

  setSessionGit: (id, branch, dirty, repoMain) =>
    set((s) => {
      // Called every few seconds for the active session, nearly always with
      // what it already holds.
      const same = (ss: Session) =>
        ss.branch === branch && !!ss.dirty === dirty && ss.repoMain === repoMain;
      if (s.sessions.every((ss) => ss.id !== id || same(ss))) return s;
      return {
        sessions: s.sessions.map((ss) =>
          ss.id === id ? { ...ss, branch, dirty, repoMain } : ss,
        ),
      };
    }),

  setSessionsMerged: (merged) =>
    set((s) => {
      if (s.sessions.every((ss) => !(ss.id in merged) || !!ss.merged === merged[ss.id])) return s;
      return {
        sessions: s.sessions.map((ss) =>
          ss.id in merged && !!ss.merged !== merged[ss.id] ? { ...ss, merged: merged[ss.id] } : ss,
        ),
      };
    }),

  setSessionsGithub: (urls) =>
    set((s) => {
      if (s.sessions.every((ss) => ss.githubUrl === urls[ss.id])) return s;
      return {
        sessions: s.sessions.map((ss) => (ss.githubUrl === urls[ss.id] ? ss : { ...ss, githubUrl: urls[ss.id] })),
      };
    }),

  setSessionPanes: (sessionId, panes) =>
    set((s) => ({
      sessions: s.sessions.map((x) => (x.id === sessionId ? { ...x, ...panes } : x)),
    })),

  addTerminal: (sessionId, term, groupId, stay) =>
    set((s) => ({
      activeSessionId: stay ? s.activeSessionId : sessionId,
      sessions: s.sessions.map((ss) => {
        if (ss.id !== sessionId) return ss;
        const gid = groupId ?? ss.activeGroupId;
        return {
          ...ss,
          activeGroupId: gid,
          groups: ss.groups.map((g) =>
            g.id === gid
              ? {
                  ...g,
                  terminals: [...g.terminals, term],
                  activeTerminalId: term.id,
                }
              : g,
          ),
        };
      }),
    })),

  adoptTerminal: (term, place) => {
    const holder = get().sessions.find((s) => sessionTerminals(s).some((t) => t.id === term.id));
    if (holder) return holder.id;
    if ("sessionId" in place) {
      if (!get().sessions.some((s) => s.id === place.sessionId)) return undefined;
      set((s) => ({
        sessions: s.sessions.map((ss) =>
          ss.id !== place.sessionId
            ? ss
            : {
                ...ss,
                groups: ss.groups.map((g) =>
                  g.id === activeGroupOf(ss)?.id
                    ? {
                        ...g,
                        terminals: [...g.terminals, term],
                        activeTerminalId: g.activeTerminalId ?? term.id,
                      }
                    : g,
                ),
              },
        ),
      }));
      return place.sessionId;
    }
    const session = newSession(place, [term]);
    set((s) => ({
      sessions: [...s.sessions, session],
      activeSessionId: s.activeSessionId ?? session.id,
    }));
    return session.id;
  },

  splitGroup: (sessionId, term, dir, targetGroupId, stay) =>
    set((s) => ({
      activeSessionId: stay ? s.activeSessionId : sessionId,
      sessions: s.sessions.map((ss) => {
        if (ss.id !== sessionId) return ss;
        const target = targetGroupId ?? ss.activeGroupId;
        const newGroup: PaneGroup = {
          id: crypto.randomUUID(),
          terminals: [term],
          activeTerminalId: term.id,
        };
        return {
          ...ss,
          groups: [...ss.groups, newGroup],
          layout: splitLeaf(ss.layout, target, dir, newGroup.id),
          activeGroupId: newGroup.id,
          // A split is meant to be seen next to the pane it came from.
          maximized: false,
        };
      }),
    })),

  renameTerminal: (terminalId, title) =>
    set((s) => ({
      sessions: s.sessions.map((ss) => ({
        ...ss,
        groups: ss.groups.map((g) => ({
          ...g,
          terminals: g.terminals.map((t) =>
            t.id === terminalId
              ? // Renaming back to the default un-pins it: the process title resumes.
                { ...t, title, renamed: title !== (t.defaultTitle ?? title) }
              : t,
          ),
        })),
      })),
    })),

  // The running program set its title via the OSC escape. Ignored once the user
  // has pinned a manual name. Runtime-only: not written to the layout file.
  setProcTitle: (terminalId, title) =>
    set((s) => patched(s, terminalId, { procTitle: title })),

  setZoom: (terminalId, zoom) =>
    set((s) => patched(s, terminalId, { zoom })),

  closeTerminal: (terminalId) => {
    // Permanently kill the terminal's daemon tab, which is addressed by id
    // alone, before dropping it from the layout. A view tab has none.
    const isTerminal = get().sessions.some((ss) =>
      ss.groups.some((g) => g.terminals.some((t) => t.id === terminalId && !t.view)),
    );
    if (isTerminal) void killTerminalWindow(terminalId);
    set((s) => ({
      sessions: s.sessions.map((ss) => {
        const gi = ss.groups.findIndex((g) =>
          g.terminals.some((t) => t.id === terminalId),
        );
        if (gi === -1) return ss;
        const group = ss.groups[gi];
        const ti = group.terminals.findIndex((t) => t.id === terminalId);
        const terminals = group.terminals.filter((t) => t.id !== terminalId);

        // The pane keeps other terminals: just update it.
        if (terminals.length > 0) {
          const activeTerminalId =
            group.activeTerminalId === terminalId
              ? neighborId(terminals, ti)
              : group.activeTerminalId;
          const groups = ss.groups.map((g, i) =>
            i === gi ? { ...g, terminals, activeTerminalId } : g,
          );
          return { ...ss, groups };
        }

        // Emptied the pane: remove it and prune the layout.
        const remaining = ss.groups.filter((_, i) => i !== gi);
        const pruned = removeLeaf(ss.layout, group.id);
        if (!pruned || remaining.length === 0) {
          // Last pane in the session: leave one fresh empty pane.
          const fresh: PaneGroup = { id: crypto.randomUUID(), terminals: [] };
          return {
            ...ss,
            groups: [fresh],
            layout: { t: "leaf", group: fresh.id },
            activeGroupId: fresh.id,
            maximized: false,
          };
        }
        const activeGroupId =
          ss.activeGroupId === group.id
            ? layoutLeafIds(pruned)[0]
            : ss.activeGroupId;
        // Closing a pane ends the maximize, so the split shows again.
        return { ...ss, groups: remaining, layout: pruned, activeGroupId, maximized: false };
      }),
    }));
  },

  setActiveTerminal: (sessionId, terminalId) =>
    set((s) => ({
      activeSessionId: sessionId,
      sessions: s.sessions.map((ss) => {
        if (ss.id !== sessionId) return ss;
        const gid =
          ss.groups.find((g) => g.terminals.some((t) => t.id === terminalId))
            ?.id ?? ss.activeGroupId;
        return {
          ...ss,
          activeGroupId: gid,
          groups: ss.groups.map((g) =>
            g.id === gid ? { ...g, activeTerminalId: terminalId } : g,
          ),
        };
      }),
    })),

  openView: (sessionId, view, title) => {
    const s = get().sessions.find((x) => x.id === sessionId);
    if (!s) return;
    const tab = sessionTabs(s).find((t) => t.view && sameView(t.view, view));
    if (!tab) {
      get().addTerminal(sessionId, { id: crypto.randomUUID(), title, defaultTitle: title, command: "", args: [], view });
      return;
    }
    get().setView(tab.id, view, title);
    get().setActiveTerminal(sessionId, tab.id);
  },

  setView: (terminalId, view, title) =>
    set((s) => ({
      sessions: updateTerminals(s.sessions, (t) =>
        t.id === terminalId && t.view ? { ...t, view, title: t.renamed ? t.title : title, defaultTitle: title } : t,
      ),
    })),

  setActiveGroup: (sessionId, groupId) =>
    set((s) => ({
      activeSessionId: sessionId,
      sessions: s.sessions.map((ss) =>
        ss.id === sessionId ? { ...ss, activeGroupId: groupId } : ss,
      ),
    })),

  setMaximized: (sessionId, maximized) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === sessionId ? { ...ss, maximized } : ss,
      ),
    })),

  flipSplit: (sessionId) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === sessionId
          ? { ...ss, layout: flipSplitAround(ss.layout, ss.activeGroupId) }
          : ss,
      ),
    })),

  resizeSplit: (sessionId, path, sizes) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === sessionId
          ? { ...ss, layout: resizeSplitAt(ss.layout, path, sizes) }
          : ss,
      ),
    })),

  evenSplits: (sessionId) =>
    set((s) => ({
      sessions: s.sessions.map((ss) =>
        ss.id === sessionId ? { ...ss, layout: evenLayout(ss.layout) } : ss,
      ),
    })),

  swapPaneWithNext: (sessionId) =>
    set((s) => ({
      sessions: s.sessions.map((ss) => {
        if (ss.id !== sessionId) return ss;
        const ids = layoutLeafIds(ss.layout);
        if (ids.length < 2) return ss;
        const next = ids[(ids.indexOf(ss.activeGroupId) + 1) % ids.length];
        return { ...ss, layout: swapLeaves(ss.layout, ss.activeGroupId, next) };
      }),
    })),

  reorderSession: (id, toIndex) =>
    set((s) => {
      const from = s.sessions.findIndex((x) => x.id === id);
      if (from === -1) return s;
      const to = Math.max(0, Math.min(toIndex, s.sessions.length - 1));
      if (from === to) return s;
      const sessions = [...s.sessions];
      const [moved] = sessions.splice(from, 1);
      sessions.splice(to, 0, moved);
      return { sessions };
    }),

  reorderSessionBlock: (ids, anchorId, after) =>
    set((s) => {
      const inBlock = new Set(ids);
      if (inBlock.has(anchorId)) return s;
      const block = s.sessions.filter((x) => inBlock.has(x.id));
      if (block.length === 0) return s;
      const rest = s.sessions.filter((x) => !inBlock.has(x.id));
      const at = rest.findIndex((x) => x.id === anchorId);
      if (at === -1) return s;
      const sessions = [...rest];
      sessions.splice(after ? at + 1 : at, 0, ...block);
      const same = sessions.every((x, i) => x === s.sessions[i]);
      return same ? s : { sessions };
    }),

  reorderTerminal: (sessionId, groupId, terminalId, toIndex) =>
    set((s) => ({
      sessions: s.sessions.map((ss) => {
        if (ss.id !== sessionId) return ss;
        return {
          ...ss,
          groups: ss.groups.map((g) => {
            if (g.id !== groupId) return g;
            const from = g.terminals.findIndex((t) => t.id === terminalId);
            if (from === -1) return g;
            const to = Math.max(0, Math.min(toIndex, g.terminals.length - 1));
            if (from === to) return g;
            const terminals = [...g.terminals];
            const [moved] = terminals.splice(from, 1);
            terminals.splice(to, 0, moved);
            return { ...g, terminals };
          }),
        };
      }),
    })),

  moveTerminalToGroup: (sessionId, terminalId, toGroupId, toIndex) =>
    set((s) => {
      const ss = s.sessions.find((x) => x.id === sessionId);
      const fromGroup = ss?.groups.find((g) =>
        g.terminals.some((t) => t.id === terminalId),
      );
      if (!ss || !fromGroup || fromGroup.id === toGroupId) return s;
      const moved = fromGroup.terminals.find((t) => t.id === terminalId)!;
      const ti = fromGroup.terminals.findIndex((t) => t.id === terminalId);

      let groups = ss.groups.map((g) => {
        if (g.id === fromGroup.id) {
          const terminals = g.terminals.filter((t) => t.id !== terminalId);
          return {
            ...g,
            terminals,
            activeTerminalId:
              g.activeTerminalId === terminalId
                ? neighborId(terminals, ti)
                : g.activeTerminalId,
          };
        }
        if (g.id === toGroupId) {
          const to = Math.max(0, Math.min(toIndex, g.terminals.length));
          const terminals = [...g.terminals];
          terminals.splice(to, 0, moved);
          return { ...g, terminals, activeTerminalId: terminalId };
        }
        return g;
      });

      // Collapse the source pane if the move emptied it.
      let layout = ss.layout;
      const src = groups.find((g) => g.id === fromGroup.id)!;
      if (src.terminals.length === 0) {
        const pruned = removeLeaf(ss.layout, fromGroup.id);
        if (pruned) {
          groups = groups.filter((g) => g.id !== fromGroup.id);
          layout = pruned;
        }
      }

      return {
        activeSessionId: sessionId,
        sessions: s.sessions.map((x) =>
          x.id === sessionId
            ? {
                ...x,
                groups,
                layout,
                activeGroupId: toGroupId,
                maximized: x.maximized && layout === x.layout,
              }
            : x,
        ),
      };
    }),

  markExited: (terminalId, code) =>
    set((s) =>
      patched(s, terminalId, {
        exited: true,
        exitCode: code,
        busy: false,
        // The daemon kills the tree on exit and pushes no final empty list.
        ports: undefined,
      }),
    ),

  setAttention: (terminalId, value) =>
    set((s) => patched(s, terminalId, { attention: value })),

  clearAllAttention: () =>
    set((s) => ({
      // Only rewrite terminals that actually had it; updateTerminals then leaves
      // untouched groups and sessions at their old identity.
      sessions: updateTerminals(s.sessions, (t) =>
        t.attention ? { ...t, attention: false } : t,
      ),
    })),

  setBusy: (terminalId, value) =>
    // Arrives at the daemon's poll rate.
    set((s) => patched(s, terminalId, { busy: value })),

  setPorts: (terminalId, ports) =>
    set((s) => patched(s, terminalId, { ports })),

  setIdle: (terminalId, value) =>
    set((s) => patched(s, terminalId, { idle: value })),
  sleepSession: (id) => {
    const session = get().sessions.find((x) => x.id === id);
    if (!session) return;
    const live = new Set(sessionTerminals(session).filter((t) => !t.exited && !t.dormant).map((t) => t.id));
    const all = new Set(sessionTerminals(session).map((t) => t.id));
    set((s) => {
      const sessions = updateTerminals(s.sessions, (t) =>
        live.has(t.id)
          ? { ...t, dormant: true, busy: false, idle: undefined, ports: undefined, progress: undefined, attention: false }
          : all.has(t.id) && t.attention
            ? { ...t, attention: false }
            : t,
      );
      if (s.activeSessionId !== id) return { sessions };
      const idx = sessions.findIndex((x) => x.id === id);
      const others = [...sessions.slice(idx + 1), ...sessions.slice(0, idx).reverse()];
      return { sessions, activeSessionId: others.find((x) => !isInactive(x, null))?.id };
    });
    for (const t of live) void killTerminalWindow(t);
  },
  markDormant: (terminalIds, force) =>
    set((s) => {
      const ids = new Set(terminalIds);
      const sessions = updateTerminals(s.sessions, (t) =>
        ids.has(t.id) && (force ? !t.dormant : t.dormant === undefined) ? { ...t, dormant: true } : t,
      );
      return sessions === s.sessions ? s : { sessions };
    }),
  wake: (terminalId) =>
    set((s) => patched(s, terminalId, { dormant: false })),
  reportAgentSession: (terminalId, agent, session, source) =>
    set((s) => {
      const t = s.sessions.flatMap(sessionTerminals).find((x) => x.id === terminalId);
      if (!t || !UUID.test(session) || !(agent in RESUME)) return s;
      // The daemon already dropped an agent started inside another one.
      if (source !== "end") return patched(s, terminalId, { agentSession: session, agent });
      return t.agentSession === session
        ? patched(s, terminalId, { agentSession: undefined, agent: undefined })
        : s;
    }),

  markInteracted: (terminalId) =>
    set((s) => patched(s, terminalId, { interacted: true })),

  setProgress: (terminalId, progress) =>
    set((s) => patched(s, terminalId, { progress })),

  setFindOpen: (terminalId, findOpen) =>
    set((s) => patched(s, terminalId, { findOpen })),

  setFindQuery: (terminalId, findQuery) =>
    set((s) => patched(s, terminalId, { findQuery })),

  setFindFlags: (terminalId, flags) => set((s) => patched(s, terminalId, flags)),

  setMuted: (terminalId, muted) =>
    set((s) => ({
      // Muting also drops the attention it already raised, so the tab stops
      // asking for you the moment you silence it.
      sessions: patchTerminal(s.sessions, terminalId, {
        muted,
        ...(muted ? { attention: false } : {}),
      }),
    })),
}));

/** Drop a session's icon after its stored SVG fails to render, logging once (the
 * cleared icon means the failing render won't recur). */
export function revertBrokenIcon(id: string, svg?: string): void {
  console.warn(`session ${id}: icon failed to render, reverting to default`, svg);
  useSessions.getState().setSessionIcon(id, undefined);
}

/** The SSH target of the machine running terminal `id`; undefined for this
 * computer, or for a terminal no session holds. */
export function terminalMachine(id: string): string | undefined {
  return useSessions
    .getState()
    .sessions.find((s) => s.machine && sessionTerminals(s).some((t) => t.id === id))?.machine;
}

setMachineLookup(terminalMachine);
