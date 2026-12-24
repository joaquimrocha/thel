import { test, expect, devices, type Page } from "@playwright/test";

// The phone page's notifications, with thel's server and the browser's
// push service faked.
test.use({ ...devices["Pixel 5"], defaultBrowserType: undefined });

const win = { profile: { id: "p", name: "Default" }, profiles: [{ id: "p", name: "Default" }], sessions: [] };

async function fakeServer(page: Page) {
  const calls: { method: string; body: string }[] = [];
  let on = false;
  await page.route("**/api/**", (r) => {
    const req = r.request();
    if (!req.url().endsWith("/api/push")) return r.fulfill({ json: { windows: [win], running: [] } });
    calls.push({ method: req.method(), body: req.postData() ?? "" });
    if (req.method() === "GET") return r.fulfill({ json: { key: "BAEC", on } });
    on = req.method() === "POST";
    return r.fulfill({ status: 204 });
  });
  return calls;
}

function fakePush(page: Page, permission: NotificationPermission) {
  return page.addInitScript((permission) => {
    localStorage.setItem("thel.key", "k");
    const w = window as unknown as Record<string, unknown>;
    let sub: unknown = null;
    const unsubscribed: string[] = [];
    w.__unsubscribed = unsubscribed;
    const pushManager = {
      getSubscription: async () => sub,
      subscribe: async (o: { applicationServerKey: Uint8Array }) => {
        w.__appKey = [...o.applicationServerKey];
        sub = {
          endpoint: "https://fcm.googleapis.com/fcm/send/abc",
          getKey: (n: string) => new Uint8Array(n === "p256dh" ? [4, 1, 2] : [9]).buffer,
          unsubscribe: async () => (unsubscribed.push("yes"), (sub = null), true),
        };
        return sub;
      },
    };
    const reg = { pushManager };
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register: async () => reg, ready: Promise.resolve(reg), getRegistration: async () => reg, addEventListener() {} },
    });
    w.PushManager = function () {};
    w.Notification = { permission: "default", requestPermission: async () => permission };
  }, permission);
}

test("the page turns this device's notifications on and off", async ({ page }) => {
  const calls = await fakeServer(page);
  await fakePush(page, "granted");
  await page.goto("/mobile.html");
  const hint = page.getByTestId("notify-hint");
  await expect(hint).toContainText("Get thel's notifications here");
  await hint.getByRole("button", { name: "Turn on" }).click();
  await expect(hint).toContainText("for 15 minutes after you last type");
  expect(await page.evaluate(() => (window as unknown as { __appKey: number[] }).__appKey)).toEqual([4, 1, 2]);
  expect(JSON.parse(calls.find((c) => c.method === "POST")!.body)).toEqual({
    endpoint: "https://fcm.googleapis.com/fcm/send/abc",
    p256dh: "040102",
    auth: "09",
  });
  await hint.getByRole("button", { name: "Turn off" }).click();
  // Turn on shows, disabled, while turning off is still under way.
  await expect(hint.getByRole("button", { name: "Turn on" })).toBeEnabled();
  expect(calls.some((c) => c.method === "DELETE")).toBe(true);
  expect(await page.evaluate(() => (window as unknown as { __unsubscribed: string[] }).__unsubscribed)).toEqual(["yes"]);
});

test("a refused permission says notifications are blocked", async ({ page }) => {
  const calls = await fakeServer(page);
  await fakePush(page, "denied");
  await page.goto("/mobile.html");
  await page.getByTestId("notify-hint").getByRole("button", { name: "Turn on" }).click();
  await expect(page.getByTestId("notify-hint")).toContainText("blocked");
  expect(calls.some((c) => c.method === "POST")).toBe(false);
});

test("without HTTPS the page says what notifications need", async ({ page }) => {
  await fakeServer(page);
  await page.addInitScript(() => {
    localStorage.setItem("thel.key", "k");
    Object.defineProperty(window, "isSecureContext", { value: false });
  });
  await page.goto("/mobile.html");
  await expect(page.getByTestId("notify-hint")).toContainText("Use HTTPS");
  await expect(page.getByRole("button", { name: "Turn on" })).toHaveCount(0);
  await page.getByTestId("notify-hint").getByRole("button", { name: "Hide" }).click();
  await page.reload();
  await expect(page.getByRole("searchbox")).toBeVisible();
  await expect(page.getByTestId("notify-hint")).toHaveCount(0);
});
