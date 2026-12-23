import { test, gotoApp, createSession, expect } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __MOCK__: { writes?: string[] };
  __AUTOMATION__: { terminals(): Record<string, string> };
}

async function openTerminal(page: Page, clipboard: string) {
  await gotoApp(page, { clipboard });
  await createSession(page);
}

const written = (page: Page) =>
  page.evaluate(() =>
    ((window as never as MockWindow).__MOCK__.writes ?? []).join(""),
  );
const prompt = (page: Page) =>
  page.getByRole("dialog", { name: "Paste multiple lines?" });

test("a multiline paste waits for confirmation", async ({ page }) => {
  await openTerminal(page, "one\ntwo\n");
  await page.keyboard.press("Control+Shift+V");
  await expect(prompt(page)).toBeVisible();
  expect(await written(page)).not.toContain("one");

  await expect(prompt(page).locator("pre")).toHaveText("one\ntwo");
  await prompt(page).getByRole("button", { name: "Paste" }).click();
  await expect(prompt(page)).toBeHidden();
  await expect.poll(() => written(page)).toContain("one\rtwo\r");
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
});

test("cancelling a multiline paste writes nothing", async ({ page }) => {
  await openTerminal(page, "one\ntwo\n");
  await page.keyboard.press("Control+Shift+V");
  await expect(prompt(page)).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(prompt(page)).toBeHidden();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  expect(await written(page)).not.toContain("one");
});

test("a single line pastes without asking", async ({ page }) => {
  await openTerminal(page, "one line");
  await page.keyboard.press("Control+Shift+V");
  await expect.poll(() => written(page)).toContain("one line");
  await expect(prompt(page)).toBeHidden();
});

test("bracketed paste mode skips the prompt", async ({ page }) => {
  await openTerminal(page, "one\ntwo\n");
  await page.evaluate(() =>
    (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, "\x1b[?2004hready"),
  );
  // xterm parses output a beat later; the text says the mode is on.
  await expect
    .poll(() => page.evaluate(() => Object.values((window as never as MockWindow).__AUTOMATION__.terminals())[0]))
    .toContain("ready");
  await page.keyboard.press("Control+Shift+V");
  await expect.poll(() => written(page)).toContain("\x1b[200~one");
  await expect(prompt(page)).toBeHidden();
});

// Shift+Insert and a middle-click paste come as the page's paste event.
test("a paste event from the page is checked too", async ({ page }) => {
  await openTerminal(page, "");
  await page.locator(".xterm-helper-textarea").evaluate((el) => {
    const data = new DataTransfer();
    data.setData("text/plain", "one\ntwo\nthree\nfour\nfive\nsix\nseven");
    el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true }));
  });
  await expect(prompt(page)).toBeVisible();
  await expect(prompt(page).locator("pre")).toHaveText(
    "one\ntwo\nthree\nfour\nfive\n… and 2 more lines",
  );
  expect(await written(page)).not.toContain("one");
  await prompt(page).getByRole("button", { name: "Paste" }).click();
  await expect.poll(() => written(page)).toContain("one\rtwo\r");
});

test("don't ask again turns the prompt off", async ({ page }) => {
  await openTerminal(page, "one\ntwo\n");
  await page.keyboard.press("Control+Shift+V");
  await prompt(page).getByRole("checkbox", { name: "Don't ask again" }).click();
  await prompt(page).getByRole("button", { name: "Paste" }).click();
  await expect.poll(() => written(page)).toContain("one\rtwo\r");

  await page.keyboard.press("Control+Shift+V");
  await expect.poll(() => written(page)).toContain("one\rtwo\rone\rtwo\r");
  await expect(prompt(page)).toBeHidden();
});
