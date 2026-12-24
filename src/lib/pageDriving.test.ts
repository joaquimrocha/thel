import { beforeEach, describe, expect, test, vi } from "vitest";

const invoke = vi.fn(async (..._: unknown[]) => undefined);
let heard: ((e: { payload: { until: number } }) => void) | undefined;
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...a: unknown[]) => invoke(...a) }));
vi.mock("@tauri-apps/api/event", () => ({
  listen: async (_: string, f: typeof heard) => {
    heard = f;
    return () => {};
  },
}));

const { listenPageDriving, pageDriving } = await import("./pageDriving");
const { notify } = await import("@/store/notifications");
const { useSessions } = await import("@/store/sessions");
const { usePrefs } = await import("@/store/prefs");

beforeEach(async () => {
  invoke.mockClear();
  await listenPageDriving();
  usePrefs.setState({ notifyAgentAsking: true, notifyDesktop: false });
  useSessions.setState({
    sessions: [
      {
        id: "s1",
        name: "api",
        groups: [{ id: "g1", terminals: [{ id: "t1", title: "claude", command: "claude", args: [] }], activeTerminalId: "t1" }],
        layout: { t: "leaf", group: "g1" },
        activeGroupId: "g1",
      },
    ],
    activeSessionId: "s1",
    hydrated: true,
  });
});

describe("a notification while a page's device drives", () => {
  test("goes to the device too, and stops once a window drives", () => {
    heard!({ payload: { until: Date.now() + 60_000 } });
    expect(pageDriving()).toBe(true);
    notify("t1", "asking", "Pick one");
    expect(invoke).toHaveBeenCalledWith("web_push", { title: "api › claude", body: expect.stringContaining("Pick one"), terminal: "t1" });

    invoke.mockClear();
    heard!({ payload: { until: 0 } });
    expect(pageDriving()).toBe(false);
    notify("t1", "asking", "Pick one");
    expect(invoke).not.toHaveBeenCalledWith("web_push", expect.anything());
  });

  test("stays off for a kind turned off in Settings", () => {
    heard!({ payload: { until: Date.now() + 60_000 } });
    usePrefs.setState({ notifyAgentAsking: false });
    notify("t1", "asking", "Pick one");
    expect(invoke).not.toHaveBeenCalledWith("web_push", expect.anything());
  });
});
