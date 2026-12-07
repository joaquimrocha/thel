import { test, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __MOCK__: { writes?: string[] };
}

async function twoPanes(page: Page) {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  const create = page.getByRole("button", { name: "Create session" });
  await expect(create).toBeEnabled();
  await create.click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.keyboard.press("Control+Shift+D");
  await expect(page.locator(".xterm-helper-textarea")).toHaveCount(2);
}

const writes = (page: Page) =>
  page.evaluate(() => (window as never as MockWindow).__MOCK__.writes ?? []);
const count = async (page: Page, data: string) =>
  (await writes(page)).filter((w) => w === data).length;
const labels = (page: Page) => page.locator("[data-broadcast]");

test("typing reaches every pane while broadcast is on", async ({ page }) => {
  await twoPanes(page);
  await page.keyboard.press("Control+Alt+KeyI");
  await expect(labels(page)).toHaveCount(2);
  await page.keyboard.press("x");
  await expect.poll(() => count(page, "x")).toBe(2);
});

test("broadcast stops on the second toggle", async ({ page }) => {
  await twoPanes(page);
  await page.keyboard.press("Control+Alt+KeyI");
  await expect(labels(page)).toHaveCount(2);
  await page.keyboard.press("Control+Alt+KeyI");
  await expect(labels(page)).toHaveCount(0);
  await page.keyboard.press("x");
  await expect.poll(() => count(page, "x")).toBe(1);
});

test("a terminal's automatic reply is not broadcast", async ({ page }) => {
  await twoPanes(page);
  await page.keyboard.press("Control+Alt+KeyI");
  await expect(labels(page)).toHaveCount(2);
  await page.evaluate(() =>
    (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, "\x1b[c"),
  );
  await expect
    .poll(async () => (await writes(page)).filter((w) => w.startsWith("\x1b[?")).length)
    .toBe(1);
});
