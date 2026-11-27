import { test, gotoApp, expect, createSession } from "./app";

interface MockWindow {
  __TAURI_INTERNALS__: {
    __emitTerminalById: (id: string, d: string) => boolean;
    __busyTerminalById: (id: string, busy: boolean) => boolean;
  };
}

// Every animation frame repaints the whole window, so nothing may loop forever.
test("a busy session's status dot stops pinging", async ({ page }) => {
  await gotoApp(page);
  const id = await createSession(page);
  await page.waitForTimeout(1000);
  // Busy counts only while output is recent, as the daemon's heartbeat has it.
  await page.evaluate((i) => {
    const t = (window as never as MockWindow).__TAURI_INTERNALS__;
    t.__emitTerminalById(i, "compiling\r\n");
    t.__busyTerminalById(i, true);
  }, id);
  const busy = page.locator("[data-session-list]").getByRole("img", { name: "Working" });
  await expect(busy).toBeVisible();
  const looping = () =>
    page.evaluate(() =>
      document.getAnimations().filter((a) => a.effect?.getTiming().iterations === Infinity)
        .length,
    );
  expect(await looping()).toBe(0);
  await expect.poll(() => page.evaluate(() => document.getAnimations().length), {
    timeout: 5000,
  }).toBe(0);
  await expect(busy).toBeVisible();
});
