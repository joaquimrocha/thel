import { describe, expect, it } from "vitest";
import {
  buildProfiles,
  groupDot,
  isActive,
  LOOSE,
  newSessionPlaces,
  needsYou,
  profileItems,
  searchSessions,
  shares,
  type Overview,
  type TabState,
  type WindowReport,
} from "./sessions";

const leaf = { t: "leaf" as const, group: "g" };
const session = (id: string, group: string | null, tabs: [string, string, TabState][]) => ({
  id,
  name: id,
  group: group ? { key: `/src/${group}`, name: group } : null,
  layout: leaf,
  groups: [{ id: "g", active: tabs[0]?.[0] ?? null, tabs: tabs.map(([tid, name, state]) => ({ id: tid, name, state })) }],
});
const profiles = [
  { id: "default", name: "Default" },
  { id: "work", name: "Work" },
];
const main: WindowReport = {
  profile: profiles[0],
  profiles,
  sessions: [
    session("api", "backend", [["a1", "vim", "live"], ["a2", "tests", "dormant"]]),
    session("notes", null, [["n1", "", "dormant"]]),
    session("api-fix", "backend", [["f1", "", "exited"]]),
    session("web", "frontend", [["w1", "dev server", "live"]]),
  ],
};
const overview: Overview = {
  windows: [main],
  running: [
    { id: "a1", title: "nvim main.go", busy: true },
    { id: "w1", title: "pnpm dev", busy: false },
    { id: "x9", title: "htop", busy: false },
  ],
};

describe("buildProfiles", () => {
  const built = buildProfiles(overview);

  it("lists every profile, open or not, then the terminals no window shows", () => {
    expect(built.map((p) => [p.id, p.open])).toEqual([
      ["default", true],
      ["work", false],
      [LOOSE, true],
    ]);
    expect(built[2].sessions[0].groups[0].tabs.map((t) => t.id)).toEqual(["x9"]);
  });

  it("marks the tabs the daemon runs, keeping the window's tab names", () => {
    const api = built[0].sessions[0];
    expect(api.groups[0].tabs).toEqual([
      { id: "a1", name: "vim", busy: true, running: true, ended: false, dot: "busy", asks: null },
      { id: "a2", name: "tests", busy: false, running: false, ended: false, dot: "dormant", asks: null },
    ]);
    expect(built[0].sessions[2].groups[0].tabs[0].ended).toBe(true);
    expect(built[0].sessions.map(isActive)).toEqual([true, false, false, true]);
  });
});

describe("buildProfiles with a session on another machine", () => {
  const remote = { ...session("mac-work", null, [["m1", "claude", "live"], ["m2", "", "exited"]]), machine: "mac" };
  remote.groups[0].tabs[0] = { ...remote.groups[0].tabs[0], dot: "busy" } as (typeof remote.groups)[0]["tabs"][0];
  const built = buildProfiles({ windows: [{ ...main, sessions: [remote] }], running: [] });

  it("keeps its machine, and counts a live tab as running though this computer's daemon has none", () => {
    const s = built[0].sessions[0];
    expect(s.machine).toBe("mac");
    expect(s.groups[0].tabs.map((t) => [t.id, t.running, t.busy, t.dot])).toEqual([["m1", true, true, "busy"], ["m2", false, false, "exited"]]);
    expect(isActive(s)).toBe(true);
  });

  it("offers no new session beside it, which would be made with this computer's git", () => {
    expect(newSessionPlaces(built[0].sessions)).toEqual([]);
  });
});

describe("profileItems", () => {
  const sessions = buildProfiles(overview)[0].sessions;

  it("groups sessions by repo in sidebar order, active ones only", () => {
    const items = profileItems(sessions, false);
    expect(items.map((i) => (i.t === "group" ? [i.name, i.sessions.map((s) => s.id)] : i.session.id))).toEqual([
      ["backend", ["api"]],
      ["frontend", ["web"]],
    ]);
  });

  it("shows inactive sessions and their groups when asked", () => {
    const items = profileItems(sessions, true);
    expect(items.map((i) => (i.t === "group" ? [i.name, i.sessions.map((s) => s.id)] : i.session.id))).toEqual([
      ["backend", ["api", "api-fix"]],
      "notes",
      ["frontend", ["web"]],
    ]);
  });
});

describe("searchSessions", () => {
  const sessions = buildProfiles(overview)[0].sessions;
  it("matches a session, its repo group or a tab name", () => {
    expect(searchSessions(sessions, "FRONT", false).map((s) => s.id)).toEqual(["web"]);
    expect(searchSessions(sessions, "vim", false).map((s) => s.id)).toEqual(["api"]);
    expect(searchSessions(sessions, "notes", false)).toEqual([]);
    expect(searchSessions(sessions, "notes", true).map((s) => s.id)).toEqual(["notes"]);
  });
});

describe("shares", () => {
  it("splits evenly unless the sizes fit", () => {
    expect(shares({ t: "split", dir: "row", children: [leaf, leaf], sizes: [3, 1] })).toEqual([3, 1]);
    expect(shares({ t: "split", dir: "row", children: [leaf, leaf], sizes: [3] })).toEqual([1, 1]);
    expect(shares({ t: "split", dir: "col", children: [leaf, leaf], sizes: [0, 1] })).toEqual([1, 1]);
  });
});

describe("groupDot", () => {
  it("shows the most urgent dot of the group's active sessions", () => {
    const [p] = buildProfiles(overview);
    const backend = p.sessions.filter((s) => s.group?.name === "backend");
    expect(groupDot(backend)).toBe("running");
    expect(groupDot(backend.map((s, i) => (i === 0 ? { ...s, dot: "attention" as const } : s)))).toBe("attention");
    expect(groupDot(backend.filter((s) => !isActive(s)))).toBe("dormant");
  });
});

describe("needsYou", () => {
  it("lists the tabs that want attention, the latest request first", () => {
    const tab = (id: string, dot: "attention" | "busy", at?: number) => ({
      id,
      name: id,
      busy: false,
      running: true,
      ended: false,
      dot,
      asks: at === undefined ? null : { text: "Asks", at },
    });
    const session = (id: string, tabs: ReturnType<typeof tab>[]) => ({
      id,
      name: id,
      dot: "running" as const,
      branch: null,
      dirty: false,
      merged: false,
      group: null,
      layout: { type: "leaf", groupId: "g" } as never,
      groups: [{ id: "g", active: null, tabs }],
    });
    const list = needsYou([session("s1", [tab("old", "attention", 1), tab("busy", "busy")]), session("s2", [tab("new", "attention", 2), tab("unsaid", "attention")])]);
    expect(list.map((x) => `${x.session.id}/${x.tab.id}`)).toEqual(["s2/new", "s1/old", "s2/unsaid"]);
  });
});
