import { expect, test } from "vitest";
import { readFileSync } from "node:fs";

// public/sw.js run against a fake service worker global.
function worker(open: { postMessage: (m: unknown) => void; focus: () => Promise<void> }[]) {
  const on: Record<string, (e: unknown) => void> = {};
  const shown: unknown[] = [];
  const opened: string[] = [];
  const self = {
    addEventListener: (type: string, f: (e: unknown) => void) => (on[type] = f),
    registration: { showNotification: async (...a: unknown[]) => void shown.push(a) },
    clients: { claim: async () => {}, matchAll: async () => open, openWindow: async (u: string) => void opened.push(u) },
  };
  new Function("self", readFileSync("public/sw.js", "utf8"))(self);
  const fire = async (type: string, e: Record<string, unknown>) => {
    let done: Promise<unknown> = Promise.resolve();
    on[type]({ ...e, waitUntil: (p: Promise<unknown>) => (done = p) });
    await done;
  };
  return { fire, shown, opened };
}

test("a push shows its terminal's notification, which opens that terminal", async () => {
  const sent: unknown[] = [];
  let focused = false;
  const w = worker([{ postMessage: (m) => sent.push(m), focus: async () => void (focused = true) }]);
  await w.fire("push", { data: { json: () => ({ title: "api › claude", body: "Asks: pick one", terminal: "t 1" }) } });
  expect(w.shown).toEqual([
    ["api › claude", { body: "Asks: pick one", icon: "/icon-192.png", data: { url: "/#/t/t%201" }, tag: "t 1", renotify: true }],
  ]);
  await w.fire("notificationclick", { notification: { close() {}, data: { url: "/#/t/t%201" } } });
  expect(sent).toEqual([{ open: "/#/t/t%201" }]);
  expect(focused).toBe(true);
});

test("a tap with no page open opens one", async () => {
  const w = worker([]);
  await w.fire("notificationclick", { notification: { close() {}, data: { url: "/#/t/x" } } });
  expect(w.opened).toEqual(["/#/t/x"]);
});
