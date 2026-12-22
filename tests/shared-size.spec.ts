import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __fitTerminalById: (id: string, fits: boolean) => boolean };
  __MOCK__: { claims?: string[] };
}

const fit = (page: Page, id: string, fits: boolean) =>
  page.evaluate(([i, f]) => (window as never as MockWindow).__TAURI_INTERNALS__.__fitTerminalById(i as string, f as boolean), [id, fits]);
const claims = (page: Page) => page.evaluate(() => (window as never as MockWindow).__MOCK__.claims ?? []);
const refocus = (page: Page) =>
  page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });

test("a terminal sized for another screen says so, and the window takes it back", async ({ page }) => {
  await gotoApp(page);
  const id = await createSession(page);
  await expect.poll(() => fit(page, id, false)).toBe(true);
  const badge = page.getByText("Sized for another screen");
  await expect(badge).toBeVisible();
  // The other screen keeps the size until the user is back here.
  await page.waitForTimeout(200);
  expect(await claims(page)).toEqual([]);
  // The button's click also counts as a click in the window.
  await page.getByRole("button", { name: "Use this size" }).click();
  await expect.poll(() => claims(page)).toEqual([id, id]);
  // Coming back to the window takes it too, without a click.
  await refocus(page);
  await expect.poll(() => claims(page)).toEqual([id, id, id]);
  // So does a click anywhere in the window, which stayed focused.
  await page.mouse.click(5, 5);
  await expect.poll(() => claims(page)).toEqual([id, id, id, id]);
  await fit(page, id, true);
  await expect(badge).toHaveCount(0);
  await refocus(page);
  await page.mouse.click(5, 5);
  await page.waitForTimeout(200);
  expect(await claims(page)).toEqual([id, id, id, id]);
});
