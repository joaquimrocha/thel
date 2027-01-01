import { test, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

const screen = (page: Page) => page.getByTestId("initial-screen");
const sessionCli = (page: Page) =>
  page.evaluate(() => (window as never as { __MOCK__: { sessionCli?: boolean } }).__MOCK__.sessionCli);

test("the first run shows the initial screen once, with the thel session consent", async ({ page }) => {
  await gotoApp(page, { firstRun: true });
  await expect(screen(page)).toContainText("Welcome to thel");
  await screen(page).getByRole("button", { name: "Next" }).click();
  await expect(screen(page)).toContainText("Know what every terminal is doing");
  await screen(page).getByRole("button", { name: "Next" }).click();
  await expect(screen(page)).toContainText("Command palette");
  await screen(page).getByRole("button", { name: "Next" }).click();
  await expect(screen(page)).toContainText("Use thel from your phone");
  await screen(page).getByRole("button", { name: "Next" }).click();
  await expect(screen(page)).toContainText("Let agents drive thel");
  await expect.poll(() => sessionCli(page)).toBe(false);
  await screen(page).getByRole("switch", { name: /use thel session/ }).click();
  await expect.poll(() => sessionCli(page)).toBe(true);
  await screen(page).getByRole("button", { name: "Get started" }).click();
  await expect(screen(page)).toBeHidden();

  await page.reload();
  await expect(page.getByTestId("app-menu")).toBeVisible();
  await page.waitForTimeout(500);
  await expect(screen(page)).toBeHidden();
});

test("an install that saved a layout before doesn't show it", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout: { sessions: [] } })),
  );
  await gotoApp(page, { firstRun: true });
  await page.waitForTimeout(500);
  await expect(screen(page)).toBeHidden();
});

test("Settings opens the initial screen on its first page", async ({ page }) => {
  await gotoApp(page);
  await expect(screen(page)).toBeHidden();
  await page.keyboard.press("Control+Comma");
  const settings = page.getByRole("dialog", { name: "Settings" });
  await settings.getByRole("tab", { name: "About" }).click();
  await settings.getByRole("button", { name: "Show initial screen" }).click();
  await expect(settings).toBeHidden();
  await expect(screen(page)).toContainText("Welcome to thel");
  await page.keyboard.press("Control+Comma");
  await expect(settings).toBeHidden();
  await screen(page).getByRole("button", { name: /Go to page 3/ }).click();
  await expect(screen(page)).toContainText("Keyboard first");
  await page.keyboard.press("Escape");
  await expect(screen(page)).toBeHidden();
});

test("the phone page turns remote access on and checks off each step as it is done", async ({ page }) => {
  await gotoApp(page, { firstRun: true });
  await screen(page).getByRole("button", { name: /Use thel from your phone/ }).click();
  const steps = screen(page).getByRole("list", { name: "Remote access steps" });
  await expect(steps).toHaveCount(0);
  await screen(page).getByRole("switch", { name: "Allow remote access to this thel" }).click();
  const step = (name: string) => steps.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });
  await expect(step("Tailscale on this computer and your phone")).toHaveAttribute("data-done", "true");
  await expect(step("Use HTTPS")).not.toHaveAttribute("data-done");
  await expect(step("Link your phone")).not.toHaveAttribute("data-done");

  await page.evaluate(() => {
    const st = (window as never as { __MOCK__: { phoneStatus: Record<string, unknown> } }).__MOCK__.phoneStatus;
    st.https_until = 1803982272;
    st.devices = [
      { id: "a", name: "Firefox on this computer", linked: 1, connected: true, passkey: false, here: true, notifies: false },
      { id: "b", name: "pixel", linked: 1, connected: true, passkey: false, here: false, notifies: true },
    ];
  });
  await expect(step("Use HTTPS")).toHaveAttribute("data-done", "true");
  await expect(step("Link your phone")).toHaveAttribute("data-done", "true");
  await expect(step("Notifications on the phone")).toHaveAttribute("data-done", "true");
});

test("without Tailscale connected, the phone page says how to get it and offers no link", async ({ page }) => {
  await gotoApp(page, { firstRun: true, phone: { url: null } });
  await screen(page).getByRole("button", { name: /Use thel from your phone/ }).click();
  await screen(page).getByRole("switch", { name: "Allow remote access to this thel" }).click();
  await expect(screen(page)).toContainText("Install it on both");
  await expect(screen(page).getByRole("button", { name: "Link a device" })).toHaveCount(0);
});

test("a browser on this computer doesn't count as a linked phone, and Link a device opens the dialog", async ({ page }) => {
  await gotoApp(page, { firstRun: true });
  await page.evaluate(() => {
    (window as never as { __MOCK__: Record<string, unknown> }).__MOCK__.phoneDevices = [
      { id: "a", name: "Firefox on this computer", linked: 1, connected: true, passkey: false, here: true, notifies: false },
    ];
  });
  await screen(page).getByRole("button", { name: /Use thel from your phone/ }).click();
  await screen(page).getByRole("switch", { name: "Allow remote access to this thel" }).click();
  await screen(page).getByRole("button", { name: "Link a device" }).click();
  await expect(screen(page)).toBeHidden();
  await expect(page.getByRole("dialog", { name: "Link a device" })).toBeVisible();
});

test("a build without browser access has no phone page", async ({ page }) => {
  await gotoApp(page, { firstRun: true, buildFeatures: { browserAccess: false } });
  await expect(screen(page)).toContainText("Welcome to thel");
  await expect(screen(page).getByRole("button", { name: /Use thel from your phone/ })).toHaveCount(0);
});
