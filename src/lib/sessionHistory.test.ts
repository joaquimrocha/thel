import { test, expect } from "vitest";
import { useSessions, type Session } from "@/store/sessions";
import { goToPreviousSession, endSessionWalk } from "./sessionHistory";

const sess = (id: string): Session => ({
  id,
  name: id,
  groups: [{ id: `g-${id}`, terminals: [], activeTerminalId: undefined }],
  layout: { t: "leaf", group: `g-${id}` },
  activeGroupId: `g-${id}`,
});

test("walks back through visited sessions and commits on release", () => {
  const st = useSessions.getState;
  useSessions.setState({ sessions: ["a", "b", "c", "d"].map(sess) });
  for (const id of ["a", "b", "c"]) st().setActiveSession(id);

  // Single press and release toggles between the last two.
  goToPreviousSession();
  endSessionWalk();
  expect(st().activeSessionId).toBe("b");
  goToPreviousSession();
  endSessionWalk();
  expect(st().activeSessionId).toBe("c");

  // Held: steps further back, wraps, then commits.
  goToPreviousSession();
  goToPreviousSession();
  expect(st().activeSessionId).toBe("a");
  endSessionWalk();
  goToPreviousSession();
  endSessionWalk();
  expect(st().activeSessionId).toBe("c");

  // Closed sessions drop out; never visited ones come last.
  useSessions.setState({ sessions: ["a", "c", "d"].map(sess) });
  goToPreviousSession();
  expect(st().activeSessionId).toBe("a");
  goToPreviousSession();
  expect(st().activeSessionId).toBe("d");
  endSessionWalk();
});

test("a switch made during a walk ends it", () => {
  const st = useSessions.getState;
  useSessions.setState({ sessions: ["a", "b", "c"].map(sess) });
  for (const id of ["a", "b", "c"]) st().setActiveSession(id);

  goToPreviousSession();
  st().setActiveSession("a");
  st().setActiveSession("c");
  endSessionWalk();
  goToPreviousSession();
  endSessionWalk();
  expect(st().activeSessionId).toBe("a");
});
