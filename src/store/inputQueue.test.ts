import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@/lib/pty", () => ({
  writeSession: vi.fn(() => Promise.resolve()),
  killTerminalWindow: vi.fn(() => Promise.resolve()),
  setMachineLookup: vi.fn(),
}));

import { writeSession } from "@/lib/pty";
import { useSessions } from "./sessions";
import { markInput, clearActivity } from "@/lib/activity";
import {
  useInputQueue,
  enqueueInput,
  removeQueuedInput,
  noteQueueOutput,
  queueTurnEnded,
  QUEUE_QUIET_MS,
  holdQueueUntil,
  nextTimeOfDay,
} from "./inputQueue";

const writes = () => vi.mocked(writeSession).mock.calls.map((c) => c[1]);

let id = "";
beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(writeSession).mockClear();
  clearActivity(id);
  useSessions.setState({ sessions: [] });
  useInputQueue.setState({ queues: {}, notBefore: {} });
  const s = useSessions.getState().addSession({ name: "s" });
  id = crypto.randomUUID();
  useSessions.getState().addTerminal(s.id, { id, title: "t", command: "sh", args: [] });
});
afterEach(() => {
  // Drains the queue, which also drops its timer.
  useInputQueue.getState().queues[id]?.forEach(() => removeQueuedInput(id, 0));
  vi.useRealTimers();
});

describe("input queue", () => {
  it("sends nothing before the time it is held until", async () => {
    enqueueInput(id, "continue");
    holdQueueUntil(id, Date.now() + 60_000);
    await vi.advanceTimersByTimeAsync(55_000);
    expect(writes()).toEqual([]);
    expect(queueTurnEnded(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(writes()).toEqual(["continue", "\r"]);
    expect(useInputQueue.getState().notBefore[id]).toBeUndefined();
  });

  it("reads a time of day as its next occurrence", () => {
    const now = new Date(2026, 0, 1, 14, 0);
    expect(nextTimeOfDay("15:05", now)).toBe(new Date(2026, 0, 1, 15, 5).getTime());
    expect(nextTimeOfDay("09:00", now)).toBe(new Date(2026, 0, 2, 9, 0).getTime());
  });

  it("types the text, then Enter, after a quiet spell", async () => {
    enqueueInput(id, "make test");
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS - 1);
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect(writes()).toEqual(["make test", "\r"]);
    expect(useInputQueue.getState().queues[id]).toBeUndefined();
  });

  it("waits while the terminal keeps printing", async () => {
    enqueueInput(id, "next");
    for (let i = 0; i < 5; i++) {
      await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS - 100);
      noteQueueOutput(id);
    }
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS + 500);
    expect(writes()).toEqual(["next", "\r"]);
  });

  it("sends one input per quiet spell, in order", async () => {
    enqueueInput(id, "one");
    enqueueInput(id, "two");
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS + 500);
    expect(writes()).toEqual(["one", "\r"]);
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS + 500);
    expect(writes()).toEqual(["one", "\r", "two", "\r"]);
  });

  it("a finished turn sends at once, but not twice in one spell", async () => {
    enqueueInput(id, "one");
    enqueueInput(id, "two");
    expect(queueTurnEnded(id)).toBe(true);
    expect(queueTurnEnded(id)).toBe(false);
    await vi.advanceTimersByTimeAsync(200);
    expect(writes()).toEqual(["one", "\r"]);
    expect(useInputQueue.getState().queues[id]).toEqual(["two"]);
  });

  it("holds back while the user types in the terminal", async () => {
    enqueueInput(id, "later");
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS - 500);
    markInput(id);
    await vi.advanceTimersByTimeAsync(1000);
    expect(queueTurnEnded(id)).toBe(false);
    expect(writes()).toEqual([]);
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS * 2);
    expect(writes()).toEqual(["later", "\r"]);
  });

  it("reports nothing sent for a terminal with no queue", () => {
    expect(queueTurnEnded(id)).toBe(false);
  });

  it("drops the queue of a terminal that is gone", async () => {
    enqueueInput(id, "lost");
    useSessions.getState().closeTerminal(id);
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS + 500);
    expect(writes()).toEqual([]);
    expect(useInputQueue.getState().queues[id]).toBeUndefined();
  });

  it("takes a removed input back out", async () => {
    enqueueInput(id, "one");
    enqueueInput(id, "two");
    removeQueuedInput(id, 0);
    await vi.advanceTimersByTimeAsync(QUEUE_QUIET_MS + 500);
    expect(writes()).toEqual(["two", "\r"]);
  });
});
