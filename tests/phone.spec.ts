import type { Page } from "@playwright/test";
import { test, gotoApp, expect, createSession } from "./app";

async function openPhoneTab(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Settings…").click();
  await page.getByRole("tab", { name: "Remote" }).click();
}

const phoneSwitch = (page: Page) =>
  page.getByRole("switch", { name: "Open thel in a web browser" });

test("turning phone access on shows the address, and off hides it", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText("http://box.tail.ts.net:7339/")).toBeVisible();
  await expect(page.getByRole("img", { name: "QR code for http://box.tail.ts.net:7339/" })).toBeVisible();
  await phoneSwitch(page).click();
  await expect(page.getByText("http://box.tail.ts.net:7339/")).toHaveCount(0);
  await expect(page.getByRole("img", { name: /QR code/ })).toHaveCount(0);
});

test("the tab gives this computer's address and its secret", async ({ page }) => {
  await gotoApp(page);
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText("http://127.0.0.1:7339/")).toBeVisible();
  await expect(page.getByLabel("Secret")).toHaveText("0123456789abcdef0123456789abcdef");
  await phoneSwitch(page).click();
  await expect(page.getByLabel("Secret")).toHaveCount(0);
});

type Report = { profile: { id: string }; sessions: { groups: { tabs: { state: string }[] }[]; layout: { t: string } }[] };
const report = (page: Page) =>
  page.evaluate(() => (window as unknown as { __MOCK__: { windowReport?: Report } }).__MOCK__.windowReport ?? null);

test("the window reports its profile, sessions, tabs and splits for the page", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await expect
    .poll(async () => {
      const r = await report(page);
      return r?.sessions[0] ? { profile: r.profile.id, tabs: r.sessions[0].groups[0].tabs.length, leaf: r.sessions[0].layout.t, state: r.sessions[0].groups[0].tabs[0].state } : null;
    })
    .toEqual({ profile: "default", tabs: 1, leaf: "leaf", state: "live" });
});

test("layout reports keep coming while a terminal keeps renaming itself", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const sessionsReported = async () => (await report(page))?.sessions.length ?? 0;
  await expect.poll(sessionsReported).toBe(1);
  // A program that animates its title changes the store every 100 ms, more
  // often than the report waits.
  await page.evaluate(() => {
    let n = 0;
    const w = window as unknown as { __TAURI_INTERNALS__: { __emitTerminal(i: number, d: string): void } };
    setInterval(() => w.__TAURI_INTERNALS__.__emitTerminal(0, `\x1b]0;spin ${n++}\x07`), 100);
  });
  await createSession(page);
  await expect.poll(sessionsReported, { timeout: 4000 }).toBe(2);
});

test("Use HTTPS gets a certificate and switches the address to HTTPS", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText(/^Plain HTTP/)).toBeVisible();
  await page.getByRole("button", { name: "Use HTTPS…" }).click();
  await expect(page.getByText("https://box.tail.ts.net:7339/")).toBeVisible();
  await expect(page.getByText(/^HTTPS until/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Renew" })).toBeVisible();
});

test("a certificate that can't be had says why and keeps HTTP", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" }, certError: "No certificate: the password was not given." });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await page.getByRole("button", { name: "Use HTTPS…" }).click();
  await expect(page.getByText("No certificate: the password was not given.")).toBeVisible();
  await expect(page.getByText("http://box.tail.ts.net:7339/")).toBeVisible();
});

test("a failed start shows why", async ({ page }) => {
  await gotoApp(page, { phone: { error: "Tailscale is not connected (Stopped)" } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText("Tailscale is not connected (Stopped)")).toBeVisible();
});

test("phone access left on starts with the app", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.phoneAccess", "1"));
  await gotoApp(page, { daemonHealth: "ok" });
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __MOCK__: { phoneStarts?: number } }).__MOCK__.phoneStarts))
    .toBeGreaterThan(0);
  await openPhoneTab(page);
  await expect(phoneSwitch(page)).toBeChecked();
  await expect(page.getByText("http://box.tail.ts.net:7339/")).toBeVisible();
});

test("phone access stays off at launch unless turned on", async ({ page }) => {
  await gotoApp(page, { daemonHealth: "ok" });
  await page.waitForTimeout(500);
  expect(
    await page.evaluate(() => (window as unknown as { __MOCK__: { phoneStarts?: number } }).__MOCK__.phoneStarts),
  ).toBeUndefined();
});


test("the page's request opens a closed profile's window, which the report lists", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "__store__thel-profiles.json",
      JSON.stringify({ profiles: [{ id: "default", name: "Default" }, { id: "w1", name: "Work" }], open: [] }),
    ),
  );
  await gotoApp(page);
  await expect
    .poll(async () => (await report(page) as unknown as { profiles?: { id: string }[] } | null)?.profiles?.map((p) => p.id))
    .toEqual(["default", "w1"]);
  type Internals = { __emitEvent(e: string, p: unknown): number; __createdWindows(): string[] };
  const internals = () => (window as never as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
  await page.evaluate(`(${internals.toString()})().__emitEvent("phone-open-profile", "w1")`);
  await expect.poll(() => page.evaluate(`(${internals.toString()})().__createdWindows()`)).toContain("profile-w1");
});
