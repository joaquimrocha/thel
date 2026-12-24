/** A split tree, as thel's window stores it (LayoutNode in the store). */
export type LayoutNode =
  | { t: "leaf"; group: string }
  | { t: "split"; dir: "row" | "col"; children: LayoutNode[]; sizes?: number[] };

/** A tab as a window reports it: started, waiting to be shown, or ended. */
export type TabState = "live" | "dormant" | "exited";

/** A status dot as thel's window draws it (src/components/StatusDot.tsx). */
export type DotState = "none" | "exited" | "dormant" | "running" | "idle" | "busy" | "attention";

/** How a window draws: its theme, and its terminals' font and colours. */
export interface Look {
  dark: boolean;
  fontFamily: string;
  fontSize: number;
  /** A terminal colour scheme id (TERMINAL_SCHEMES in src/lib/theme.ts). */
  scheme: string;
}

/** A launcher a new tab can run: a named command set up in thel. */
export interface PageLauncher {
  id: string;
  name: string;
  /** What it runs; empty for a plain shell. */
  command: string;
}

/** What one open thel window reports (windowReport in src/lib/phone.ts). */
export interface WindowReport {
  profile: { id: string; name: string; color?: string };
  profiles: { id: string; name: string; color?: string }[];
  look?: Look;
  /** The launchers a new tab can run, and the one it runs by default. */
  launchers?: PageLauncher[];
  defaultLauncher?: string | null;
  sessions: {
    id: string;
    name: string;
    dot?: DotState;
    branch?: string | null;
    dirty?: boolean;
    merged?: boolean;
    /** The SSH target of the machine it runs on; none for this computer. */
    machine?: string | null;
    group: { key: string; name: string } | null;
    layout: LayoutNode;
    groups: {
      id: string;
      active: string | null;
      tabs: { id: string; name: string; state: TabState; dot?: DotState; asks?: Asks }[];
    }[];
  }[];
}

/** A terminal the daemon runs (daemon::TerminalInfo). */
export interface Running {
  id: string;
  title: string;
  busy: boolean;
}

/** What the server sends (web.rs Overview). */
export interface Overview {
  windows: WindowReport[];
  running: Running[];
}

/** A tab as the page shows it. */
export interface PageTab {
  id: string;
  name: string;
  busy: boolean;
  running: boolean;
  /** Its program ended; the window shows it until closed. */
  ended: boolean;
  dot: DotState;
  /** What it asks for, while it wants attention and thel notified why. */
  asks: Asks | null;
}

/** What a tab that wants attention asks for, and when it asked (ms since
 * the epoch). */
export interface Asks {
  text: string;
  at: number;
}

/** The tabs that want attention, across `sessions`, the latest request
 * first. */
export function needsYou(sessions: PageSession[]): { session: PageSession; tab: PageTab }[] {
  return sessions
    .flatMap((session) => sessionTabs(session).filter((t) => t.dot === "attention").map((tab) => ({ session, tab })))
    .sort((a, b) => (b.tab.asks?.at ?? 0) - (a.tab.asks?.at ?? 0));
}

/** A pane: its tabs, and the one its window shows. */
export interface PageGroup {
  id: string;
  active: string | null;
  tabs: PageTab[];
}

export interface PageSession {
  id: string;
  name: string;
  dot: DotState;
  branch: string | null;
  dirty: boolean;
  /** The branch is in the repo's default branch. */
  merged: boolean;
  /** Its repo group, or null for a session in no repo. */
  group: { key: string; name: string } | null;
  /** The machine it runs on, or null for thel's own computer. */
  machine: string | null;
  layout: LayoutNode;
  groups: PageGroup[];
}

export interface PageProfile {
  id: string;
  name: string;
  /** Its accent color in thel, if it has one. */
  color: string | null;
  /** A window shows it, so the page knows its sessions. */
  open: boolean;
  /** How its window draws, while open. */
  look: Look | null;
  /** What a new tab can run, while open. */
  launchers: PageLauncher[];
  defaultLauncher: string | null;
  sessions: PageSession[];
}

/** The id of the pseudo profile for running terminals no window shows. */
export const LOOSE = "loose";

/** The profiles in the windows' order, each with its sessions and their tabs'
 * running state. Running terminals no window shows go to one more profile,
 * LOOSE, when there are any. */
export function buildProfiles(o: Overview): PageProfile[] {
  const running = new Map(o.running.map((r) => [r.id, r]));
  const seen = new Set<string>();
  const known = o.windows[0]?.profiles ?? [];
  const all = [...known, ...o.windows.map((w) => w.profile).filter((p) => !known.some((k) => k.id === p.id))];
  const profiles: PageProfile[] = all.map((p) => {
    const windows = o.windows.filter((w) => w.profile.id === p.id);
    const sessions = windows.flatMap((w) =>
      w.sessions.map((s) => ({
        id: s.id,
        name: s.name,
        dot: s.dot ?? "running",
        branch: s.branch ?? null,
        dirty: !!s.dirty,
        merged: !!s.merged,
        group: s.group,
        machine: s.machine ?? null,
        layout: s.layout,
        groups: s.groups.map((g) => ({
          id: g.id,
          active: g.active,
          tabs: g.tabs.map((t) => {
            seen.add(t.id);
            const r = running.get(t.id);
            // This computer's daemon doesn't run another machine's tabs: thel's window tells.
            const live = !!r || (!!s.machine && t.state === "live");
            const dot = t.dot ?? (r ? (r.busy ? "busy" : "running") : live ? "running" : t.state === "exited" ? "exited" : "dormant");
            return { id: t.id, name: t.name || r?.title || "", busy: r?.busy ?? t.dot === "busy", running: live, ended: t.state === "exited", dot, asks: t.asks ?? null };
          }),
        })),
      })),
    );
    return {
      id: p.id,
      name: p.name,
      color: p.color ?? null,
      open: windows.length > 0,
      look: windows[0]?.look ?? null,
      launchers: windows[0]?.launchers ?? [],
      defaultLauncher: windows[0]?.defaultLauncher ?? null,
      sessions,
    };
  });
  const loose = o.running.filter((r) => !seen.has(r.id));
  if (loose.length > 0) {
    const tabs = loose.map((r) => ({ id: r.id, name: r.title, busy: r.busy, running: true, ended: false, dot: (r.busy ? "busy" : "running") as DotState, asks: null }));
    const session: PageSession = {
      id: LOOSE,
      name: "Not in a window",
      dot: tabs.some((t) => t.busy) ? "busy" : "running",
      branch: null,
      dirty: false,
      merged: false,
      group: null,
      machine: null,
      layout: { t: "leaf", group: LOOSE },
      groups: [{ id: LOOSE, active: null, tabs }],
    };
    profiles.push({
      id: LOOSE,
      name: "Not in a window",
      color: null,
      open: true,
      look: o.windows[0]?.look ?? null,
      launchers: [],
      defaultLauncher: null,
      sessions: [session],
    });
  }
  return profiles;
}

export const sessionTabs = (s: PageSession): PageTab[] => s.groups.flatMap((g) => g.tabs);

// Most urgent first: what a group's one dot shows of its sessions.
const URGENCY: DotState[] = ["attention", "busy", "running", "idle", "dormant", "exited", "none"];

/** The dot for a repo group: the most urgent of its active sessions'. */
export function groupDot(sessions: PageSession[]): DotState {
  const dots = sessions.filter(isActive).map((s) => s.dot);
  return URGENCY.find((d) => dots.includes(d)) ?? "dormant";
}

/** A session with a running terminal. The others are inactive. */
export const isActive = (s: PageSession) => sessionTabs(s).some((t) => t.running);

/** A row at a profile's top level: a repo group, or a session in no repo. */
export type Item = { t: "group"; key: string; name: string; sessions: PageSession[] } | { t: "session"; session: PageSession };

/** A profile's top level in sidebar order, with only the active sessions
 * unless `showInactive`. A group with none left is dropped. */
export function profileItems(sessions: PageSession[], showInactive: boolean): Item[] {
  const items: Item[] = [];
  for (const s of sessions) {
    if (!showInactive && !isActive(s)) continue;
    if (!s.group) {
      items.push({ t: "session", session: s });
      continue;
    }
    const g = items.find((i): i is Extract<Item, { t: "group" }> => i.t === "group" && i.key === s.group?.key);
    if (g) g.sessions.push(s);
    else items.push({ t: "group", key: s.group.key, name: s.group.name, sessions: [s] });
  }
  return items;
}

/** The sessions whose name, group or a tab's name has `query`. */
export function searchSessions(sessions: PageSession[], query: string, showInactive: boolean): PageSession[] {
  const q = query.trim().toLowerCase();
  return sessions.filter(
    (s) =>
      (showInactive || isActive(s)) &&
      (s.name.toLowerCase().includes(q) ||
        !!s.group?.name.toLowerCase().includes(q) ||
        sessionTabs(s).some((t) => t.name.toLowerCase().includes(q))),
  );
}

/** A split's child shares: its sizes when they fit, else even. */
export function shares(node: Extract<LayoutNode, { t: "split" }>): number[] {
  const n = node.children.length;
  const sizes = node.sizes;
  if (sizes && sizes.length === n && sizes.every((x) => x > 0)) return sizes;
  return Array.from({ length: n }, () => 1);
}

/** A change to the window's sessions, asked by the browser page (web.rs
 * PageAction), made by doPageAction in src/lib/phone.ts. Names only ids, a
 * split direction, a name, a branch name and a note's text, never what to
 * run or where: a new terminal runs one of the window's terminal launchers,
 * thel's default unless the page names another, and a new session starts
 * beside `session`, on a new worktree when it names a `branch`. */
export type PageAction =
  | { action: "new-tab"; session: string; group: string; launcher?: string }
  | { action: "new-session"; session: string; branch?: string; launcher?: string }
  | { action: "split"; session: string; group: string; dir: "row" | "col"; launcher?: string }
  | { action: "close-tab"; session: string; terminal: string }
  | { action: "rename-tab"; session: string; terminal: string; name: string }
  | { action: "rename-session"; session: string; name: string }
  | { action: "set-note"; session: string; text: string; base: string };

/** Somewhere a new session can start: a repo, named by its group, or the
 * folder of a session in no repo. `anchor` is a session there, which the
 * window starts the new one beside. */
export interface Place {
  key: string;
  name: string;
  anchor: string;
  repo: boolean;
}

/** The places of a profile's sessions, repos first, each once. */
export function newSessionPlaces(sessions: PageSession[]): Place[] {
  const repos = new Map<string, Place>();
  const folders: Place[] = [];
  for (const s of sessions) {
    // Another machine's session: its worktree would be made with this computer's git.
    if (s.id === LOOSE || s.machine) continue;
    if (s.group) {
      if (!repos.has(s.group.key)) repos.set(s.group.key, { key: s.group.key, name: s.group.name, anchor: s.id, repo: true });
    } else folders.push({ key: `s:${s.id}`, name: s.name, anchor: s.id, repo: false });
  }
  return [...repos.values(), ...folders];
}

/** `s` URI-decoded, or null when it isn't valid, as in a hand-typed
 * address. */
export function decoded(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}
