import { test, expect, describe } from "vitest";
import { terminalDotState, sessionDotState } from "./StatusDot";
import type { Session, Terminal } from "@/store/sessions";

const term = (id: string, extra: Partial<Terminal> = {}): Terminal => ({
  id,
  title: id,
  command: "bash",
  args: [],
  ...extra,
});

const session = (terminals: Terminal[]): Session => ({
  id: "s1",
  name: "S1",
  groups: [{ id: "g1", terminals, activeTerminalId: terminals[0]?.id }],
  layout: { t: "leaf", group: "g1" },
  activeGroupId: "g1",
});

describe("a terminal running only its shell for a while", () => {
  test("shows idle unless it is busy, exited or wants attention", () => {
    expect(terminalDotState(term("t1", { idle: true }))).toBe("idle");
    expect(terminalDotState(term("t1", { idle: true, busy: true }))).toBe("busy");
    expect(terminalDotState(term("t1", { idle: true, exited: true }))).toBe("exited");
    expect(terminalDotState(term("t1", { idle: true, attention: true }))).toBe("attention");
  });

  test("makes its session idle only when every live terminal is", () => {
    expect(sessionDotState(session([term("t1", { idle: true })]))).toBe("idle");
    expect(
      sessionDotState(session([term("t1", { idle: true }), term("t2")])),
    ).toBe("running");
    expect(
      sessionDotState(session([term("t1", { idle: true }), term("t2", { exited: true })])),
    ).toBe("idle");
  });
});

describe("a muted terminal doesn't pulse", () => {
  test("its own dot shows running, not busy", () => {
    expect(terminalDotState(term("t1", { busy: true }))).toBe("busy");
    expect(terminalDotState(term("t1", { busy: true, muted: true }))).toBe(
      "running",
    );
  });

  test("it doesn't pulse the session it belongs to", () => {
    expect(sessionDotState(session([term("t1", { busy: true })]))).toBe("busy");
    expect(
      sessionDotState(session([term("t1", { busy: true, muted: true })])),
    ).toBe("running");
  });

  test("an unmuted sibling still pulses the session", () => {
    const s = session([
      term("t1", { busy: true, muted: true }),
      term("t2", { busy: true }),
    ]);
    expect(sessionDotState(s)).toBe("busy");
  });
});

describe("a restored terminal nothing has started yet", () => {
  test("is dormant, and so is a session of only such terminals", () => {
    expect(terminalDotState(term("t1", { dormant: true }))).toBe("dormant");
    expect(sessionDotState(session([term("t1", { dormant: true })]))).toBe("dormant");
  });

  test("leaves the session to its started terminals", () => {
    const s = session([term("t1", { dormant: true }), term("t2", { idle: true })]);
    expect(sessionDotState(s)).toBe("idle");
    const busy = session([term("t1", { dormant: true }), term("t2", { busy: true })]);
    expect(sessionDotState(busy)).toBe("busy");
  });
});
