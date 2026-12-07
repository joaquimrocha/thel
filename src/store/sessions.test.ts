import { test, expect, describe, beforeEach, vi } from "vitest";
import {
  broadcastPeers,
  flipSplitAround,
  resizeSplitAt,
  evenLayout,
  splitShares,
  dividerShare,
  swapLeaves,
  growPane,
  spawnArgs,
  useSessions,
  type LayoutNode,
  type Session,
  type Terminal,
} from "./sessions";
import { isInactive } from "@/lib/sessionGroups";

const term = (id: string, extra: Partial<Terminal> = {}): Terminal => ({
  id,
  title: id,
  command: "bash",
  args: [],
  ...extra,
});

// s1 has two groups (so we can check a sibling group's identity); s2 is a
// separate session (to check an untouched session's identity).
function seed(): Session[] {
  return [
    {
      id: "s1",
      name: "S1",
      groups: [
        { id: "g1", terminals: [term("t1"), term("t2")], activeTerminalId: "t1" },
        { id: "g2", terminals: [term("t3")], activeTerminalId: "t3" },
      ],
      layout: { t: "leaf", group: "g1" },
      activeGroupId: "g1",
    },
    {
      id: "s2",
      name: "S2",
      groups: [{ id: "g4", terminals: [term("t4")], activeTerminalId: "t4" }],
      layout: { t: "leaf", group: "g4" },
      activeGroupId: "g4",
    },
  ];
}

const S = () => useSessions.getState().sessions;
function findTerm(ss: Session[], id: string): Terminal | undefined {
  for (const s of ss)
    for (const g of s.groups) {
      const t = g.terminals.find((x) => x.id === id);
      if (t) return t;
    }
  return undefined;
}

beforeEach(() => {
  useSessions.setState({ sessions: seed(), activeSessionId: "s1", hydrated: true });
});

describe("patchTerminal identity preservation", () => {
  test("a real change rebuilds only the affected session and group", () => {
    const before = S();
    const otherSession = before[1];
    const siblingGroup = before[0].groups[1]; // the group without t1
    useSessions.getState().setBusy("t1", true);
    const after = S();
    expect(after).not.toBe(before); // the array changed
    expect(after[1]).toBe(otherSession); // untouched session kept its identity
    expect(after[0].groups[1]).toBe(siblingGroup); // sibling group too
    expect(findTerm(after, "t1")?.busy).toBe(true);
  });

  test("a redundant patch preserves the whole array identity", () => {
    useSessions.getState().setBusy("t1", true);
    const afterFirst = S();
    useSessions.getState().setBusy("t1", true); // same value
    expect(S()).toBe(afterFirst);

    useSessions.getState().setProcTitle("t1", "same");
    const afterTitle = S();
    useSessions.getState().setProcTitle("t1", "same"); // same title
    expect(S()).toBe(afterTitle);
  });

  test("a redundant busy heartbeat notifies nobody", () => {
    // Persistence subscribes without a selector and serializes the whole
    // layout, so a heartbeat that changed nothing has to stop at the setter.
    useSessions.getState().setBusy("t1", true);
    const woken = vi.fn();
    const unsub = useSessions.subscribe(woken);
    useSessions.getState().setBusy("t1", true);
    expect(woken).not.toHaveBeenCalled();
    unsub();
  });
});

describe("clearAllAttention", () => {
  test("rebuilds only sessions that had a flagged terminal", () => {
    useSessions.getState().setAttention("t1", true); // s1 only
    const before = S();
    const otherSession = before[1];
    useSessions.getState().clearAllAttention();
    const after = S();
    expect(after).not.toBe(before);
    expect(after[1]).toBe(otherSession); // s2 had none → untouched
    expect(findTerm(after, "t1")?.attention).toBe(false);
  });

  test("is a no-op on identity when nothing is flagged", () => {
    const before = S();
    useSessions.getState().clearAllAttention();
    expect(S()).toBe(before);
  });
});

describe("reorderSessionBlock", () => {
  const plain = (id: string): Session => ({
    id,
    name: id,
    groups: [{ id: `g-${id}`, terminals: [] }],
    layout: { t: "leaf", group: `g-${id}` },
    activeGroupId: `g-${id}`,
  });
  const ids = () => S().map((s) => s.id);
  const seedIds = (list: string[]) =>
    useSessions.setState({ sessions: list.map(plain) });

  test("moves a block, keeping the block's own order", () => {
    seedIds(["a", "b", "c", "d"]);
    useSessions.getState().reorderSessionBlock(["a", "b"], "d", true);
    expect(ids()).toEqual(["c", "d", "a", "b"]);
  });

  test("gathers a scattered block at the anchor", () => {
    seedIds(["a", "x", "b", "y"]);
    useSessions.getState().reorderSessionBlock(["a", "b"], "y", false);
    expect(ids()).toEqual(["x", "a", "b", "y"]);
  });

  test("is a no-op on identity when nothing moves", () => {
    seedIds(["a", "b", "c"]);
    const before = S();
    useSessions.getState().reorderSessionBlock(["a"], "b", false);
    expect(S()).toBe(before);
  });

  test("ignores an anchor inside the block, or one that is gone", () => {
    seedIds(["a", "b", "c"]);
    const before = S();
    useSessions.getState().reorderSessionBlock(["a", "b"], "a", true);
    useSessions.getState().reorderSessionBlock(["a"], "nope", true);
    expect(S()).toBe(before);
  });
});

describe("adoptTerminal", () => {
  test("lands in the first group when the active group id is stale", () => {
    useSessions.setState({
      sessions: seed().map((s) => (s.id === "s2" ? { ...s, activeGroupId: "gone" } : s)),
    });
    useSessions.getState().adoptTerminal(term("t9"), { sessionId: "s2" });
    expect(S()[1].groups[0].terminals.map((t) => t.id)).toEqual(["t4", "t9"]);
  });
});

describe("markExited", () => {
  test("drops the exited terminal's listening ports", () => {
    useSessions.getState().setPorts("t1", [{ port: 5173, pid: 42, name: "node" }]);
    useSessions.getState().markExited("t1", 0);
    expect(findTerm(S(), "t1")?.ports).toBeUndefined();
  });
});

describe("moving a session between profiles", () => {
  test("dropSession keeps the terminals alive, receiveSession adds once", async () => {
    const pty = await import("@/lib/pty");
    const kill = vi.spyOn(pty, "killTerminalWindow").mockResolvedValue();
    const s1 = S()[0];
    useSessions.getState().dropSession("s1");
    expect(S().map((s) => s.id)).toEqual(["s2"]);
    expect(useSessions.getState().activeSessionId).toBe("s2");
    expect(kill).not.toHaveBeenCalled();
    useSessions.getState().receiveSession(s1);
    useSessions.getState().receiveSession(s1);
    expect(S().map((s) => s.id)).toEqual(["s2", "s1"]);
    kill.mockRestore();
  });
});

describe("sleepSession", () => {
  test("ends the live terminals, keeps the tabs dormant, and shows a session that runs", async () => {
    const pty = await import("@/lib/pty");
    const kill = vi.spyOn(pty, "killTerminalWindow").mockResolvedValue();
    useSessions.getState().markExited("t3", 0);
    useSessions.getState().setAttention("t3", true);
    useSessions.getState().setBusy("t1", true);
    useSessions.getState().sleepSession("s1");
    expect(kill.mock.calls.map((c) => c[0]).sort()).toEqual(["t1", "t2"]);
    expect(["t1", "t2", "t3"].map((id) => findTerm(S(), id)?.dormant)).toEqual([true, true, undefined]);
    expect(findTerm(S(), "t1")?.busy).toBe(false);
    expect(useSessions.getState().activeSessionId).toBe("s2");
    expect(isInactive(S()[0], "s2")).toBe(true);
    kill.mockRestore();
  });

  test("shows no session when every other one is inactive", async () => {
    const pty = await import("@/lib/pty");
    const kill = vi.spyOn(pty, "killTerminalWindow").mockResolvedValue();
    useSessions.getState().markDormant(["t4"]);
    useSessions.getState().sleepSession("s1");
    expect(useSessions.getState().activeSessionId).toBeUndefined();
    kill.mockRestore();
  });
});

describe("runtime setters that change nothing", () => {
  beforeEach(() => useSessions.setState({ sessions: seed() }));

  test("wake no subscriber", () => {
    const { setProcTitle, setProgress, markInteracted, setSessionGit } = useSessions.getState();
    setProcTitle("t1", "vim");
    setSessionGit("s1", "main", false, "/repo");
    markInteracted("t1");
    const listener = vi.fn();
    const unsubscribe = useSessions.subscribe(listener);
    setProcTitle("t1", "vim");
    setProgress("t1", undefined);
    markInteracted("t1");
    setSessionGit("s1", "main", false, "/repo");
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
  });
});

test("a terminal woken before markDormant lands stays awake", () => {
  useSessions.setState({ sessions: seed() });
  const { wake, markDormant } = useSessions.getState();
  wake("t1");
  markDormant(["t1"]);
  const t1 = S()
    .flatMap((s) => s.groups.flatMap((g) => g.terminals))
    .find((t) => t.id === "t1");
  expect(t1?.dormant).toBe(false);
});

describe("broadcastPeers", () => {
  const session = {
    id: "s",
    groups: [
      { id: "g1", terminals: [], activeTerminalId: "a" },
      { id: "g2", terminals: [], activeTerminalId: "b" },
      { id: "g3", terminals: [] },
    ],
  } as unknown as Session;

  test("lists the other shown terminals", () => {
    expect(broadcastPeers([session], "s", "a")).toEqual(["b"]);
  });

  test("is null when the session is not broadcasting", () => {
    expect(broadcastPeers([session], null, "a")).toBeNull();
    expect(broadcastPeers([session], "other", "a")).toBeNull();
  });

  test("is null for a terminal not on screen", () => {
    expect(broadcastPeers([session], "s", "background")).toBeNull();
  });
});

describe("flipSplitAround", () => {
  const leaf = (group: string) => ({ t: "leaf" as const, group });
  const tree = {
    t: "split" as const,
    dir: "row" as const,
    children: [
      leaf("a"),
      { t: "split" as const, dir: "col" as const, children: [leaf("b"), leaf("c")] },
    ],
  };

  test("flips only the split that holds the pane", () => {
    expect(flipSplitAround(tree, "b")).toEqual({
      ...tree,
      children: [leaf("a"), { t: "split", dir: "row", children: [leaf("b"), leaf("c")] }],
    });
    expect(flipSplitAround(tree, "a").dir).toBe("col");
  });

  test("leaves a lone pane alone", () => {
    const lone = leaf("a");
    expect(flipSplitAround(lone, "a")).toBe(lone);
  });
});

test("swapLeaves trades two panes' places across nested splits", () => {
  const leaf = (group: string) => ({ t: "leaf" as const, group });
  const tree = {
    t: "split" as const,
    dir: "row" as const,
    children: [
      leaf("a"),
      { t: "split" as const, dir: "col" as const, children: [leaf("b"), leaf("c")] },
    ],
  };
  expect(swapLeaves(tree, "a", "c")).toEqual({
    ...tree,
    children: [leaf("c"), { t: "split", dir: "col", children: [leaf("b"), leaf("a")] }],
  });
});

describe("split sizes", () => {
  const leaf = (group: string) => ({ t: "leaf" as const, group });
  const split = (children: ReturnType<typeof leaf>[], sizes?: number[]) => ({
    t: "split" as const,
    dir: "row" as const,
    children,
    ...(sizes ? { sizes } : {}),
  });

  test("shares are even unless the sizes fit the children", () => {
    expect(splitShares(split([leaf("a"), leaf("b")]))).toEqual([0.5, 0.5]);
    expect(splitShares(split([leaf("a"), leaf("b")], [3, 1]))).toEqual([0.75, 0.25]);
    expect(splitShares(split([leaf("a"), leaf("b")], [1]))).toEqual([0.5, 0.5]);
    expect(splitShares(split([leaf("a"), leaf("b")], [1, -1]))).toEqual([0.5, 0.5]);
  });

  test("resizeSplitAt sets and clears a nested split's sizes", () => {
    const tree = {
      t: "split" as const,
      dir: "row" as const,
      children: [leaf("a"), split([leaf("b"), leaf("c")])],
    };
    const resized = resizeSplitAt(tree, [1], [0.3, 0.7]);
    expect(resized).toEqual({
      ...tree,
      children: [leaf("a"), split([leaf("b"), leaf("c")], [0.3, 0.7])],
    });
    expect(resizeSplitAt(resized, [1], undefined)).toEqual(tree);
    expect(resizeSplitAt(tree, [0], [1])).toBe(tree);
  });
});

describe("split sizes through the store", () => {
  beforeEach(() => useSessions.setState({ sessions: [], activeSessionId: undefined }));

  test("a new pane halves the one it split from, and a closed one gives its share back", () => {
    const store = useSessions.getState();
    const s = store.addSession({ name: "x" });
    store.addTerminal(s.id, term("t1"));
    store.splitGroup(s.id, term("t2"), "row");
    const g1 = useSessions.getState().sessions[0].groups[0].id;
    useSessions.getState().resizeSplit(s.id, [], [0.8, 0.2]);
    useSessions.getState().splitGroup(s.id, term("t3"), "row", g1);
    const layout = useSessions.getState().sessions[0].layout;
    expect(layout.t === "split" && splitShares(layout)).toEqual([0.4, 0.4, 0.2]);

    useSessions.getState().closeTerminal("t3");
    const after = useSessions.getState().sessions[0].layout;
    expect(after.t === "split" && splitShares(after).map((x) => +x.toFixed(3))).toEqual([
      0.667, 0.333,
    ]);
  });
});

test("evenLayout drops every split's sizes and keeps an even layout as is", () => {
  const leaf = (group: string): LayoutNode => ({ t: "leaf", group });
  const even: LayoutNode = { t: "split", dir: "row", children: [leaf("a"), leaf("b")] };
  expect(evenLayout(even)).toBe(even);
  const uneven: LayoutNode = {
    t: "split",
    dir: "row",
    sizes: [3, 1],
    children: [leaf("a"), { t: "split", dir: "col", sizes: [1, 4], children: [leaf("b"), leaf("c")] }],
  };
  expect(evenLayout(uneven)).toEqual({
    t: "split",
    dir: "row",
    children: [leaf("a"), { t: "split", dir: "col", children: [leaf("b"), leaf("c")] }],
  });
});

test("a divider drag keeps both panes above zero, even in a small pair", () => {
  expect(dividerShare(1, 0.5)).toBe(0.5);
  expect(dividerShare(1, 0)).toBe(0.1);
  expect(dividerShare(1, 1)).toBe(0.9);
  for (const pair of [0.2, 0.08, 0.01]) {
    for (const want of [-1, 0, pair / 2, pair, 2]) {
      const first = dividerShare(pair, want);
      expect(first).toBeGreaterThan(0);
      expect(pair - first).toBeGreaterThan(0);
    }
  }
});

describe("session ports", () => {
  test("gives each session the lowest block no other session has", () => {
    useSessions.setState({ sessions: [] });
    const store = useSessions.getState();
    const a = store.addSession({ name: "a" });
    const b = store.addSession({ name: "b" });
    expect([a.port, b.port]).toEqual([3100, 3110]);
    store.removeSession(a.id);
    expect(store.addSession({ name: "c" }).port).toBe(3100);
  });
});

describe("growPane", () => {
  const tree: LayoutNode = {
    t: "split",
    dir: "row",
    children: [
      { t: "leaf", group: "a" },
      {
        t: "split",
        dir: "col",
        children: [
          { t: "leaf", group: "b" },
          { t: "leaf", group: "c" },
          { t: "leaf", group: "d" },
        ],
      },
    ],
  };
  const shares = (n: LayoutNode) => (n.t === "split" ? splitShares(n).map((s) => +s.toFixed(2)) : []);

  test("grows every split around the pane and keeps the rest in proportion", () => {
    const grown = growPane(tree, "c");
    expect(shares(grown)).toEqual([0.3, 0.7]);
    expect(shares((grown as Extract<LayoutNode, { t: "split" }>).children[1])).toEqual([0.15, 0.7, 0.15]);
    expect(growPane(tree, "c")).toBe(grown);
  });

  test("leaves splits beside the pane, and a pane already larger, alone", () => {
    const grown = growPane(tree, "a") as Extract<LayoutNode, { t: "split" }>;
    expect(grown.children[1]).toBe(tree.children[1]);
    const wide: LayoutNode = { ...tree, sizes: [9, 1] };
    expect(shares(growPane(wide, "a"))).toEqual([0.9, 0.1]);
    expect(growPane(tree, "gone")).toBe(tree);
  });
});

describe("agent sessions", () => {
  const A = "0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0de";
  const B = "1c6b4b63-7b9f-4d54-8b54-46c2a7a5b1ef";
  const t1 = () => useSessions.getState().sessions[0].groups[0].terminals[0];
  const report = (session: string, source: string, agent = "claude") =>
    useSessions.getState().reportAgentSession("t1", agent, session, source);

  test("a report sets the id, a switch replaces it, and only its own end clears it", () => {
    report("x; rm -rf ~", "startup");
    report(A, "startup", "vim");
    expect(t1().agentSession).toBeUndefined();
    report(A, "startup");
    report(B, "clear");
    expect(t1().agentSession).toBe(B);
    report(A, "end");
    expect(t1().agentSession).toBe(B);
    report(B, "end");
    expect(t1().agentSession).toBeUndefined();
    report(A, "turn", "agy");
    expect([t1().agentSession, t1().agent]).toEqual([A, "agy"]);
  });

  test("only a launcher's terminal resumes, with its resume command if it has one", () => {
    const base = term("t", { command: "/bin/bash", args: [], agentSession: A });
    expect(spawnArgs(base)).toEqual([]);
    const shell = { ...base, launcher: "shell" };
    expect(spawnArgs(shell)).toEqual(["-l", "-c", `claude --plugin-dir __THEL_CLAUDE_PLUGIN__ --resume ${A}; exec '/bin/bash'`]);
    expect(spawnArgs({ ...shell, agentSession: undefined })).toEqual([]);
    expect(spawnArgs({ ...shell, agent: "copilot" })[2]).toBe(
      `copilot --plugin-dir __THEL_COPILOT_PLUGIN__ --resume=${A}; exec '/bin/bash'`,
    );
    expect(spawnArgs({ ...shell, agent: "agy" })[2]).toBe(`agy --resume ${A}; exec '/bin/bash'`);
    expect(
      spawnArgs({ ...shell, resumeArgs: ["-l", "-c", "c -r __AGENT_SESSION_ID__; exec bash"] }),
    ).toEqual(["-l", "-c", `c -r ${A}; exec bash`]);
  });
});
