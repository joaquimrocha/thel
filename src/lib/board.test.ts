import { describe, it, expect } from "vitest";
import { boardCards } from "./board";
import type { Session, Terminal } from "@/store/sessions";
import type { Notification } from "@/store/notifications";

const term = (id: string, patch: Partial<Terminal> = {}): Terminal => ({
  id,
  title: id,
  command: "sh",
  args: [],
  ...patch,
});

const session = (name: string, terminals: Terminal[]): Session => ({
  id: name,
  name,
  groups: [{ id: `${name}-g`, terminals }],
  layout: { t: "leaf", group: `${name}-g` },
  activeGroupId: `${name}-g`,
});

const note = (terminalId: string, at: number, patch: Partial<Notification> = {}): Notification => ({
  id: `${terminalId}-${at}`,
  at,
  sessionId: "",
  sessionName: "",
  terminalId,
  terminalTitle: "",
  kind: "waiting",
  read: false,
  ...patch,
});

describe("status board", () => {
  it("sorts sessions into needing the user, working and idle", () => {
    const board = boardCards(
      [
        session("idle", [term("i1"), term("i2")]),
        session("building", [term("b1", { busy: true }), term("b2")]),
        session("asking", [term("a1", { busy: true }), term("a2", { attention: true })]),
        session("empty", []),
      ],
      [note("a2", 5)],
      {},
    );
    expect(board.attention.map((c) => c.session.name)).toEqual(["asking"]);
    expect(board.working.map((c) => c.session.name)).toEqual(["building"]);
    expect(board.idle.map((c) => [c.session.name, c.detail])).toEqual([
      ["idle", "2 terminals"],
      ["empty", "No terminals"],
    ]);
  });

  it("says what the session asks and points at the terminal asking", () => {
    const board = boardCards(
      [session("s", [term("t1", { attention: true }), term("t2", { attention: true })])],
      [note("t2", 9, { kind: "message", detail: "Tests: FAILED" }), note("t1", 3)],
      {},
    );
    expect(board.attention[0]).toMatchObject({
      terminalId: "t2",
      detail: "t2: Tests: FAILED",
      at: 9,
    });
  });

  it("still lists a session whose notifications were cleared", () => {
    const board = boardCards([session("s", [term("t1", { attention: true })])], [], {});
    expect(board.attention[0]).toMatchObject({ terminalId: "t1", detail: "t1: Needs attention" });
  });

  it("puts the newest request first", () => {
    const board = boardCards(
      [
        session("old", [term("o", { attention: true })]),
        session("new", [term("n", { attention: true })]),
      ],
      [note("n", 20), note("o", 10)],
      {},
    );
    expect(board.attention.map((c) => c.session.name)).toEqual(["new", "old"]);
  });

  it("names the working terminals, leaving muted ones out", () => {
    const board = boardCards(
      [
        session("s", [
          term("claude", { busy: true }),
          term("server", { busy: true, muted: true }),
          term("make", { busy: true }),
        ]),
      ],
      [],
      { make: ["a", "b"], claude: ["c"] },
    );
    expect(board.working[0]).toMatchObject({
      terminalId: "claude",
      detail: "claude, make",
      queued: 3,
    });
  });
});
