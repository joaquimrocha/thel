import { type Store } from "@tauri-apps/plugin-store";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { emitTo } from "@tauri-apps/api/event";
import { handOffTerminal, reclaimTerminal } from "@/lib/pty";
import { debouncedWriter } from "@/lib/persistDebounce";
import { load } from "@/lib/storeFile";
import {
  useSessions,
  sessionTerminals,
  withFreePorts,
  type SessionState,
  type LayoutNode,
  type Session,
  type Terminal,
  type TabView,
} from "@/store/sessions";
import { useUI } from "@/store/ui";
import { useNotes } from "@/store/notes";

// Each profile keeps its own session layout. The default profile keeps the
// original filename so existing layouts are preserved. Computed from the window
// label here (not via the profiles store) to avoid an import cycle.
function profileIdFromWindow(): string {
  const label = getCurrentWindow().label;
  return label === "main" ? "default" : label.replace(/^profile-/, "");
}
function layoutFileFor(id: string): string {
  return id === "default" ? "thel-layout.json" : `thel-layout-${id}.json`;
}
const layoutFile = () => layoutFileFor(profileIdFromWindow());
const KEY = "layout";

// Set when hydrateSessions couldn't read the saved layout. It gates persistence
// off (see startPersistence) so we never overwrite a file we failed to load and
// destroy a possibly-recoverable layout.
let hydrationFailed = false;

// hydrateSessions is a one-shot startup step; guard against a second run (React
// StrictMode double-invokes the effect in dev) so it can't restore twice or
// raise the corrupt-layout prompt twice.
let hydrationStarted = false;

// Whether hydrateSessions found a saved layout, even an empty or unreadable
// one. A first run has none.
let layoutFound = false;

// Settles once hydrateSessions has loaded (or failed to load) the saved layout.
let markHydrated = () => {};
const hydrated = new Promise<void>((resolve) => (markHydrated = resolve));

// Only structural fields are persisted; runtime state (exited/busy/output) is
// intentionally dropped, since a restored terminal's state comes from the daemon
// it reattaches to.
interface PersistedTerminal {
  id: string;
  title: string;
  defaultTitle?: string;
  renamed?: boolean;
  command: string;
  args: string[];
  cwd?: string;
  zoom?: number;
  muted?: boolean;
  view?: TabView;
}

// A saved view as this version knows it, or undefined.
function restoreView(v: unknown): TabView | undefined {
  const o = v as { kind?: unknown; scope?: unknown; path?: unknown; session?: unknown } | null;
  if (o?.kind === "notes")
    return { kind: "notes", scope: o.scope === "repo" || o.scope === "profile" ? o.scope : undefined };
  if (o?.kind === "shortcuts") return { kind: o.kind };
  if (o?.kind === "usage") return { kind: "usage", session: typeof o.session === "string" ? o.session : null };
  if (o?.kind === "markdown" && typeof o.path === "string") return { kind: "markdown", path: o.path };
  return undefined;
}

// One-shot SSH key setup commands (daemon::INSTALL_SCRIPT) run via runLocally
// must never be re-run automatically when restoring a saved layout.
function isKeySetupArgs(args: unknown): boolean {
  return (
    Array.isArray(args) &&
    args.length === 3 &&
    args[0] === "-l" &&
    args[1] === "-c" &&
    typeof args[2] === "string" &&
    args[2].startsWith("'sh' '-c' ") &&
    args[2].includes(" 'thel-key-setup' 'restrict")
  );
}

// Project a live terminal down to just its persisted fields, dropping runtime
// state (busy/attention/exited/procTitle). Used by both serialize and
// clonePersisted so the persisted shape is defined once.
export function toPersistedTerminal(t: Terminal): PersistedTerminal {
  return {
    id: t.id,
    title: t.title,
    defaultTitle: t.defaultTitle,
    renamed: t.renamed,
    command: t.command,
    args: isKeySetupArgs(t.args) ? [] : t.args,
    cwd: t.cwd,
    zoom: t.zoom,
    muted: t.muted,
    view: t.view,
  };
}

interface PersistedGroup {
  id: string;
  terminals: PersistedTerminal[];
  activeTerminalId?: string;
}

interface PersistedSession {
  id: string;
  name: string;
  cwd?: string;
  repoRoot?: string;
  repoMain?: string;
  icon?: string;
  port?: number;
  machine?: string;
  groups?: PersistedGroup[];
  layout?: LayoutNode;
  activeGroupId?: string;
  // Legacy (pre-split) layout: a flat terminal list on the session.
  terminals?: PersistedTerminal[];
  activeTerminalId?: string;
}

interface PersistedLayout {
  sessions: PersistedSession[];
  activeSessionId?: string;
}

export function restoreTerminal(t: PersistedTerminal): Terminal {
  return {
    id: t.id,
    title: t.title,
    defaultTitle: t.defaultTitle ?? t.title,
    renamed: t.renamed,
    command: t.command,
    args: isKeySetupArgs(t.args) ? [] : t.args,
    cwd: t.cwd,
    zoom: t.zoom,
    muted: t.muted,
    view: restoreView(t.view),
  };
}

function restoreSession(s: PersistedSession): Session {
  // Migrate legacy flat layouts into a single split group.
  const groups = (
    s.groups ?? [
      {
        id: crypto.randomUUID(),
        terminals: s.terminals ?? [],
        activeTerminalId: s.activeTerminalId,
      },
    ]
  ).map((g) => {
    // A view tab of a kind this build doesn't know would come back as a
    // terminal with no command.
    const terminals = g.terminals.map(restoreTerminal).filter((t, i) => t.view || !g.terminals[i].view);
    const active = terminals.some((t) => t.id === g.activeTerminalId) ? g.activeTerminalId : terminals[0]?.id;
    return { id: g.id, activeTerminalId: active, terminals };
  });
  // Use the saved split tree, or build a left-to-right row from the panes for
  // layouts saved before splits existed.
  const layout: LayoutNode =
    s.layout ??
    (groups.length === 1
      ? { t: "leaf", group: groups[0].id }
      : {
          t: "split",
          dir: "row",
          children: groups.map((g) => ({ t: "leaf", group: g.id })),
        });
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    repoRoot: s.repoRoot,
    repoMain: s.repoMain,
    icon: s.icon,
    port: s.port,
    machine: s.machine,
    groups,
    layout,
    activeGroupId: s.activeGroupId ?? groups[0].id,
  };
}

function persistSession(s: Session): PersistedSession {
  return {
    id: s.id,
    name: s.name,
    cwd: s.cwd,
    repoRoot: s.repoRoot,
    repoMain: s.repoMain,
    icon: s.icon,
    port: s.port,
    machine: s.machine,
    layout: s.layout,
    activeGroupId: s.activeGroupId,
    groups: s.groups.map((g) => ({
      id: g.id,
      activeTerminalId: g.activeTerminalId,
      terminals: g.terminals.map(toPersistedTerminal),
    })),
  };
}

let storePromise: Promise<Store> | null = null;
function getStore(): Promise<Store> {
  return (storePromise ??= load(layoutFile(), { autoSave: false, defaults: {} }));
}

/**
 * Load the saved layout into the store. Its terminals reattach as they mount:
 * the daemon's `open` is attach-if-alive-else-respawn, so each one comes back to
 * its surviving shell, or to a fresh one at its cwd.
 */
export async function hydrateSessions(): Promise<void> {
  if (hydrationStarted) return;
  hydrationStarted = true;
  // Held outside the try so the failure handler can offer to set it aside.
  let raw: PersistedLayout | undefined;
  try {
    const store = await getStore();
    raw = await store.get<PersistedLayout>(KEY);
    layoutFound = raw !== undefined;
    if (!raw?.sessions?.length) return;
    useSessions.setState({
      activeSessionId: raw.activeSessionId,
      sessions: withFreePorts(raw.sessions.map(restoreSession)),
    });
  } catch (e) {
    console.error("failed to restore layout", e);
    // Keep persistence from overwriting the unreadable file (see
    // startPersistence). Let the user recover it manually or set it aside and
    // start saving again.
    hydrationFailed = true;
    layoutFound = true;
    useUI.getState().requestConfirm({
      title: "Couldn't restore your saved layout",
      description:
        "Your saved session layout couldn't be read. Cancel to leave it untouched so it can be recovered (new sessions won't be saved this run), or start fresh to set it aside and begin saving again.",
      confirmLabel: "Start fresh",
      onConfirm: () => void discardCorruptLayout(raw),
    });
  } finally {
    // Mark hydration done (even when there was nothing to restore) so the
    // "No sessions" empty state can show without flashing during load.
    useSessions.setState({ hydrated: true });
    markHydrated();
  }
}

/** Whether this window's profile had a saved layout when it started, once
 * hydrateSessions has run. */
export async function savedLayoutFound(): Promise<boolean> {
  await hydrated;
  return layoutFound;
}

// Set the unreadable layout aside (copied to a sibling file so it can still be
// recovered by hand), reset the live layout, and resume persistence so the app
// saves again. Best-effort: a file the store plugin can't even open can't be
// reset from here, but the common case (a valid file whose shape drifted) can.
async function discardCorruptLayout(raw: PersistedLayout | undefined): Promise<void> {
  try {
    if (raw !== undefined) {
      const backup = await load(layoutFile().replace(/\.json$/, ".corrupt.json"), {
        autoSave: false,
        defaults: {},
      });
      await backup.set(KEY, raw);
      await backup.save();
    }
    const store = await getStore();
    await store.clear();
    await store.save();
  } catch (e) {
    console.error("failed to set aside corrupt layout", e);
  }
  // Resume saving and write the current (fresh) state right away.
  hydrationFailed = false;
  lastSaved = null;
  writer.schedule(serialize(useSessions.getState()));
}

// Deep-clone a session's layout tree, remapping pane-group ids.
function remapLayout(node: LayoutNode, groupIds: Map<string, string>): LayoutNode {
  if (node.t === "leaf") {
    return { t: "leaf", group: groupIds.get(node.group) ?? node.group };
  }
  return {
    t: "split",
    dir: node.dir,
    children: node.children.map((c) => remapLayout(c, groupIds)),
  };
}

// Build a persisted layout from live sessions with fresh ids, so a copied
// profile is structurally identical but independent (its terminals are new and
// won't reattach to the originals' daemon sessions).
function clonePersisted(sessions: Session[]): PersistedLayout {
  const out = sessions.map((s) => {
    const groupIds = new Map<string, string>();
    const groups = s.groups.map((g) => {
      const gid = crypto.randomUUID();
      groupIds.set(g.id, gid);
      const termIds = new Map<string, string>();
      const terminals = g.terminals.map((t) => {
        const tid = crypto.randomUUID();
        termIds.set(t.id, tid);
        // Fresh id so the copy is independent; the rest is the persisted shape.
        return { ...toPersistedTerminal(t), id: tid };
      });
      return {
        id: gid,
        activeTerminalId: g.activeTerminalId
          ? termIds.get(g.activeTerminalId)
          : undefined,
        terminals,
      };
    });
    return {
      id: crypto.randomUUID(),
      name: s.name,
      cwd: s.cwd,
      repoRoot: s.repoRoot,
      repoMain: s.repoMain,
      icon: s.icon,
      machine: s.machine,
      layout: remapLayout(s.layout, groupIds),
      activeGroupId: groupIds.get(s.activeGroupId),
      groups,
    };
  });
  return { sessions: out, activeSessionId: out[0]?.id };
}

/** A terminal another profile has saved, with the names to show it by. */
export interface SavedTerminal {
  id: string;
  session: string;
  title: string;
}

/** The terminals another profile has saved. Its window may be closed while its
 * terminals keep running in the daemon. Empty when the file can't be read. */
export async function savedTerminals(profileId: string): Promise<SavedTerminal[]> {
  try {
    const store = await load(layoutFileFor(profileId), { autoSave: false, defaults: {} });
    const raw = await store.get<PersistedLayout>(KEY);
    return (raw?.sessions ?? []).flatMap((s) =>
      (s.groups?.flatMap((g) => g.terminals) ?? s.terminals ?? []).filter((t) => !t.view).map((t) => ({
        id: t.id,
        session: s.name,
        title: t.title,
      })),
    );
  } catch {
    return [];
  }
}

/** Another profile's saved sessions, each with the folders it was
 * started in. Empty when the file can't be read. */
export async function savedSessionDirs(profileId: string): Promise<{ name: string; dirs: string[] }[]> {
  try {
    const store = await load(layoutFileFor(profileId), { autoSave: false, defaults: {} });
    const raw = await store.get<PersistedLayout>(KEY);
    return (raw?.sessions ?? []).map((s) => ({
      name: s.name,
      dirs: [s.cwd, s.repoRoot, ...(s.groups?.flatMap((g) => g.terminals) ?? s.terminals ?? []).map((t) => t.cwd)]
        .filter((d): d is string => !!d),
    }));
  } catch {
    return [];
  }
}

/** Copy this window's current session layout into another profile's file. */
export async function copyLayoutToProfile(profileId: string): Promise<void> {
  const sessions = useSessions.getState().sessions;
  if (!sessions.length) return;
  try {
    const store = await load(layoutFileFor(profileId), {
      autoSave: false,
      defaults: {},
    });
    await store.set(KEY, clonePersisted(sessions));
    await store.save();
  } catch (e) {
    console.error("failed to copy layout to profile", e);
  }
}

const MOVE_EVENT = "thel-session-move";

/**
 * Move sessions, live terminals and all, to another profile, in the given
 * order. They go into that profile's layout file, and to its window too when
 * one is open, since an open window would otherwise overwrite the file with
 * its own sessions. Rejects when any of them is not in this window, or, with
 * them all still here, when the file can't be written.
 */
export async function moveSessionsToProfile(
  sessionIds: string[],
  profileId: string,
): Promise<void> {
  const all = useSessions.getState().sessions;
  const sessions = sessionIds.map((id) => all.find((s) => s.id === id));
  if (sessions.length === 0 || sessions.some((s) => !s)) throw new Error("the session is gone");
  const live = sessions as Session[];
  const moved = live.map(persistSession);
  const movedIds = new Set(sessionIds);
  // Written before the sessions leave this window, so a failed write or a
  // quit mid-move can't leave them in neither profile.
  const store = await load(layoutFileFor(profileId), {
    autoSave: false,
    defaults: {},
  });
  const prev = (await store.get<PersistedLayout>(KEY)) ?? { sessions: [] };
  await store.set(KEY, {
    sessions: [...prev.sessions.filter((s) => !movedIds.has(s.id)), ...moved],
    activeSessionId: prev.activeSessionId ?? moved[0].id,
  });
  await store.save();
  for (const id of sessionIds) useSessions.getState().dropSession(id);
  await Promise.all(sessionIds.map((id) => useNotes.getState().releaseNote(id)));
  // Detached before the other window attaches, or this window's detach could
  // land after its attach and cut it off.
  await Promise.all(
    live.flatMap(sessionTerminals).map((t) =>
      handOffTerminal(t.id).catch((e) => console.error("failed to detach", t.id, e)),
    ),
  );
  const label = profileId === "default" ? "main" : `profile-${profileId}`;
  // A closed window reads the sessions from the file when it opens.
  for (const m of moved) {
    await emitTo(label, MOVE_EVENT, m).catch((e) =>
      console.error("failed to hand the session to", label, e),
    );
  }
}

/**
 * Take in sessions other profiles' windows move here. Await it before
 * hydrateSessions: a move sent before the listener is up was written to the
 * layout file before that read, and one sent after waits for the read to
 * finish, so hydration can't replace it. Resolves to an unlisten function.
 */
export async function startSessionMoves(): Promise<() => void> {
  const off = await getCurrentWindow().listen<PersistedSession>(MOVE_EVENT, (e) => {
    const session = restoreSession(e.payload);
    void hydrated.then(() => {
      for (const t of sessionTerminals(session)) reclaimTerminal(t.id);
      useSessions.getState().receiveSession(session);
    });
  });
  return off;
}

function serialize(state: SessionState): PersistedLayout {
  return {
    activeSessionId: state.activeSessionId,
    sessions: state.sessions.map(persistSession),
  };
}

let lastSaved: string | null = null;

async function persist(layout: PersistedLayout): Promise<void> {
  try {
    const store = await getStore();
    await store.set(KEY, layout);
    await store.save();
  } catch (e) {
    console.error("failed to save layout", e);
  }
}

const writer = debouncedWriter(persist, 400);

/** Write any pending layout change immediately (e.g. before the app closes). */
export const flushSessions = writer.flush;

/**
 * Subscribe to store changes and persist them, debounced. Skips writes when no
 * persisted field changed, so high-frequency runtime updates (busy polling, git
 * refresh, attention) don't churn the layout file. Returns unsubscribe.
 */
export function startPersistence(): () => void {
  return useSessions.subscribe((state) => {
    // A failed hydration left the on-disk layout unreadable; don't overwrite it
    // until the user starts fresh (discardCorruptLayout clears this).
    if (hydrationFailed) return;
    const layout = serialize(state);
    const json = JSON.stringify(layout);
    if (json === lastSaved) return;
    lastSaved = json;
    writer.schedule(layout);
  });
}
