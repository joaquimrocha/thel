import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __MOCK__: { lastOpenedUrl?: string; clipboard?: string; lastDetached?: unknown };
}

async function terminalWith(page: Page, text: string) {
  await gotoApp(page);
  await createSession(page);
  await page.evaluate(
    (t) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, t),
    text,
  );
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.values(
          (window as never as { __AUTOMATION__: { terminals(): Record<string, string> } }).__AUTOMATION__.terminals(),
        ).join(""),
      ),
    )
    .toContain("docs");
  // Hint mode ends when a repaint finds the view moved, so let the repaint
  // for this output happen before a test starts hint mode.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

const mock = (page: Page) => page.evaluate(() => (window as never as MockWindow).__MOCK__);
const labels = (page: Page) => page.locator("[data-hint]");

test("hint mode opens the link whose label is typed", async ({ page }) => {
  await terminalWith(page, "docs at https://example.com/guide and src/app.ts:3\r\n");
  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveText(["a", "s"]);
  await page.keyboard.press("a");
  await expect(labels(page)).toHaveCount(0);
  await expect.poll(async () => (await mock(page)).lastOpenedUrl).toBe("https://example.com/guide");
});

test("Shift copies a hint instead, and other keys end hint mode", async ({ page }) => {
  await terminalWith(page, "docs at https://example.com/guide and src/app.ts:3\r\n");
  await page.keyboard.press("Control+Shift+H");
  await page.keyboard.press("Shift+S");
  await expect.poll(async () => (await mock(page)).clipboard).toBe("src/app.ts:3");

  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(labels(page)).toHaveCount(0);
  expect((await mock(page)).lastOpenedUrl).toBeUndefined();
});

test("scrolling the terminal ends hint mode", async ({ page }) => {
  const filler = Array.from({ length: 80 }, (_, i) => `line ${i}\r\n`).join("");
  await terminalWith(page, `${filler}docs at https://example.com/guide\r\n`);
  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveCount(1);
  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, -300);
  await expect(labels(page)).toHaveCount(0);
});

test("a link that wraps over several rows opens in full", async ({ page }) => {
  const url = `https://example.com/${"a".repeat(400)}`;
  await terminalWith(page, `docs at ${url}\r\n`);
  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveText(["a"]);
  await page.keyboard.press("a");
  await expect.poll(async () => (await mock(page)).lastOpenedUrl).toBe(url);
});

// Labels left up after a click or a tab switch swallowed the next letters
// typed, and could open a link nobody picked.
test("a click or leaving the terminal ends hint mode", async ({ page }) => {
  await terminalWith(page, "docs at https://example.com/guide and src/app.ts:3\r\n");
  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveCount(2);
  await page.locator(".xterm-screen").first().click();
  await expect(labels(page)).toHaveCount(0);

  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveCount(2);
  await page.locator(".xterm-helper-textarea").first().evaluate((t) => (t as HTMLElement).blur());
  await expect(labels(page)).toHaveCount(0);
  expect((await mock(page)).lastOpenedUrl).toBeUndefined();
});

test("output that scrolls a full scrollback ends hint mode", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.scrollback", "100"));
  const filler = Array.from({ length: 300 }, (_, i) => `line ${i}\r\n`).join("");
  await terminalWith(page, `${filler}docs at https://example.com/guide\r\n`);
  await page.keyboard.press("Control+Shift+H");
  await expect(labels(page)).toHaveCount(1);
  await page.evaluate(
    () => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, "more\r\n"),
  );
  await expect(labels(page)).toHaveCount(0);
});
