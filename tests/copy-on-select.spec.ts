import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __MOCK__: { clipboard?: string };
}

async function terminalWithOutput(page: Page) {
  await gotoApp(page);
  await createSession(page);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(() =>
    (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, "hello world\r\n"),
  );
}

async function dragOverFirstRow(page: Page) {
  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 6, { steps: 5 });
  await page.mouse.up();
}

const clipboard = (page: Page) =>
  page.evaluate(() => (window as never as MockWindow).__MOCK__.clipboard ?? "");

test("a mouse selection is copied when the setting is on", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.copyOnSelect", "1"));
  await terminalWithOutput(page);
  await dragOverFirstRow(page);
  await expect.poll(() => clipboard(page)).toContain("$ hel");
});

test("a mouse selection is not copied by default", async ({ page }) => {
  await terminalWithOutput(page);
  await page.evaluate(() => {
    (window as never as MockWindow).__MOCK__.clipboard = "untouched";
  });
  await dragOverFirstRow(page);
  // A copy is async: give one a frame and a task to land before checking.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => setTimeout(done, 50))));
  expect(await clipboard(page)).toBe("untouched");
  await page.keyboard.press("Control+Shift+C");
  await expect.poll(() => clipboard(page)).toContain("$ hel");
});

test("copy all output takes the whole buffer and keeps the selection", async ({ page }) => {
  await terminalWithOutput(page);
  await dragOverFirstRow(page);
  await page.keyboard.press("Control+Alt+Shift+KeyA");
  await expect.poll(() => clipboard(page)).toBe("$ hello world");
  await page.evaluate(() => {
    (window as never as MockWindow).__MOCK__.clipboard = "";
  });
  await page.keyboard.press("Control+Shift+C");
  await expect.poll(() => clipboard(page)).toContain("$ hel");
});

test("the selection is sent to another pane, pasted but not run", async ({ page }) => {
  await terminalWithOutput(page);
  const first = (await page.locator("[data-tab-id]").first().getAttribute("data-tab-id"))!;
  await page.keyboard.press("Control+Shift+D");
  await expect(page.locator("[data-tab-id]")).toHaveCount(2);
  const second = (await page.locator("[data-tab-id]").nth(1).getAttribute("data-tab-id"))!;

  await dragOverFirstRow(page);
  await page.locator(".xterm-screen").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Send selection to" }).click();
  await page.getByRole("menuitem", { name: /pane 2/ }).click();

  const writesTo = () =>
    page.evaluate(() => (window as never as { __MOCK__: { writesTo?: Record<string, string> } }).__MOCK__.writesTo ?? {});
  await expect.poll(async () => (await writesTo())[second] ?? "").toContain("$ hel");
  expect((await writesTo())[second]).not.toContain("\r");
  expect((await writesTo())[first] ?? "").not.toContain("$ hel");
  await expect(page.locator(".xterm-helper-textarea").nth(1)).toBeFocused();
});
