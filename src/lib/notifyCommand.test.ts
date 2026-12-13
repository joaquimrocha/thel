import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// run_notify_command calls; any_window_focused answers from `otherWindow`.
const calls: { cmd: string; args: { vars: Record<string, string> } }[] = [];
const otherWindow = { focused: false };
const web = { url: null as string | null, watching: [] as string[] };
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args: { vars: Record<string, string> }) => {
    if (cmd === "any_window_focused") return Promise.resolve(otherWindow.focused);
    if (cmd === "web_status") return Promise.resolve({ url: web.url, watching: web.watching });
    calls.push({ cmd, args });
    return Promise.resolve();
  },
}));

const prefs = {
  notifyCommand: 'curl -d "$THEL_BODY" ntfy.sh/x',
  notifyCommandWhen: "away" as "away" | "always",
  notifyAwayMinutes: 5,
};
vi.mock("@/store/prefs", () => ({ usePrefs: { getState: () => prefs } }));

const focus = { focused: true, idleMs: 0 };
vi.mock("@/lib/focus", () => ({
  appFocused: () => focus.focused,
  msSinceInput: () => focus.idleMs,
}));

const item = (body: string) => ({
  title: "s › t",
  kind: "message",
  body,
  sessionId: "s",
  terminalId: "t",
  machine: "",
});

beforeEach(() => {
  vi.useFakeTimers();
  calls.length = 0;
  prefs.notifyCommand = 'curl -d "$THEL_BODY" ntfy.sh/x';
  prefs.notifyCommandWhen = "away";
  focus.focused = true;
  focus.idleMs = 0;
  otherWindow.focused = false;
  web.url = null;
  web.watching = [];
});

afterEach(async () => {
  // Drain whatever a test left queued, and outlast the rate limit, so the next
  // test starts from a fresh module state.
  await vi.advanceTimersByTimeAsync(60_000);
  vi.useRealTimers();
});

// The module keeps its queue and rate limit across calls, so each test gets a
// fresh copy.
const load = async () => {
  vi.resetModules();
  return import("./notifyCommand");
};

describe("notification command", () => {
  it("does nothing while you are at thel in away mode", async () => {
    const { queueNotifyCommand } = await load();
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toHaveLength(0);
  });

  it("runs when the window is unfocused", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(1);
    expect(calls[0].cmd).toBe("run_notify_command");
    expect(calls[0].args.vars).toMatchObject({
      THEL_BODY: "a",
      THEL_COUNT: "1",
      THEL_KIND: "message",
      THEL_MACHINE: "",
    });
  });

  it("links the tab on the page while browser access is on", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls[0].args.vars).not.toHaveProperty("THEL_URL");
    web.url = "https://box.tail1.ts.net:7339/";
    queueNotifyCommand({ ...item("b"), terminalId: "t 1" });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls[1].args.vars.THEL_URL).toBe("https://box.tail1.ts.net:7339/#/t/t%201");
  });

  it("names the machine of a remote session, with no page link", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    web.url = "https://box.tail1.ts.net:7339/";
    queueNotifyCommand({ ...item("a"), machine: "mac" });
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls[0].args.vars.THEL_MACHINE).toBe("mac");
    expect(calls[0].args.vars).not.toHaveProperty("THEL_URL");
  });

  it("skips a terminal on screen on the browser page", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    web.watching = ["t"];
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(0);
    queueNotifyCommand(item("b"));
    queueNotifyCommand({ ...item("c"), terminalId: "u" });
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.vars).toMatchObject({ THEL_BODY: "c", THEL_TERMINAL: "u", THEL_COUNT: "1" });
  });

  it("runs when focused but idle past the away minutes", async () => {
    const { queueNotifyCommand, idleAway } = await load();
    focus.idleMs = 5 * 60_000 - 1;
    expect(idleAway()).toBe(false);
    focus.idleMs = 5 * 60_000;
    expect(idleAway()).toBe(true);
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(1);
  });

  it("never counts as away without a command", async () => {
    const { idleAway } = await load();
    prefs.notifyCommand = "  ";
    focus.idleMs = 60 * 60_000;
    expect(idleAway()).toBe(false);
  });

  it("runs while you are at thel in always mode", async () => {
    const { queueNotifyCommand } = await load();
    prefs.notifyCommandWhen = "always";
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(1);
  });

  it("merges a burst into one run with the latest item and a count", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    queueNotifyCommand(item("a"));
    queueNotifyCommand(item("b"));
    queueNotifyCommand(item("c"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(1);
    expect(calls[0].args.vars).toMatchObject({
      THEL_BODY: "c",
      THEL_COUNT: "3",
    });
  });

  it("runs at most once per ten seconds under a flood", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    for (let i = 0; i < 100; i++) {
      queueNotifyCommand(item(String(i)));
      await vi.advanceTimersByTimeAsync(200);
    }
    // 20 s of messages every 200 ms: runs at 1.2 s, then 10 s after that.
    expect(calls).toHaveLength(2);
    expect(calls[0].args.vars).toMatchObject({ THEL_BODY: "5", THEL_COUNT: "6" });
    expect(calls[1].args.vars).toMatchObject({ THEL_BODY: "55", THEL_COUNT: "50" });
  });

  it("does nothing while you are in another thel window", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    otherWindow.focused = true;
    queueNotifyCommand(item("a"));
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(0);
  });

  it("skips a queued run when the command was cleared meanwhile", async () => {
    const { queueNotifyCommand } = await load();
    focus.focused = false;
    queueNotifyCommand(item("a"));
    prefs.notifyCommand = "";
    await vi.advanceTimersByTimeAsync(1_200);
    expect(calls).toHaveLength(0);
  });
});
