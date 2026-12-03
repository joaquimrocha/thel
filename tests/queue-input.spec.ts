import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __MOCK__: { writes?: string[] };
  __TAURI_INTERNALS__: { __emitTerminalById: (id: string, d: string) => boolean };
}

const written = (page: Page) =>
  page.evaluate(() => ((window as never as MockWindow).__MOCK__.writes ?? []).join(""));

const emit = (page: Page, id: string, data: string) =>
  page.evaluate(
    ([i, d]) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminalById(i, d),
    [id, data] as const,
  );

test("queued input is typed once the terminal goes quiet", async ({ page }) => {
  await gotoApp(page);
  const id = await createSession(page);

  await page.getByTestId("terminal-tab").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: /Queue input/ }).click();
  const dialog = page.getByRole("dialog", { name: /Queue input for/ });
  const input = dialog.getByRole("textbox", { name: "Input to queue" });
  await input.fill("run the tests");
  await input.press("Enter");
  await input.fill("commit the result");
  await input.press("Enter");
  await expect(dialog.getByTestId("queued-input")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("tab-queue")).toHaveText("2");

  // Output holds the queue back.
  for (let i = 0; i < 4; i++) {
    await page.waitForTimeout(1000);
    await emit(page, id, "working\r\n");
  }
  expect(await written(page)).not.toContain("run the tests");

  await expect.poll(() => written(page), { timeout: 6000 }).toContain("run the tests\r");
  await expect(page.getByTestId("tab-queue")).toHaveText("1");
  expect(await written(page)).not.toContain("commit the result");

  await expect.poll(() => written(page), { timeout: 6000 }).toContain("commit the result\r");
  await expect(page.getByTestId("tab-queue")).toHaveCount(0);
});

test("the shortcut opens the queue and an entry can be removed", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Alt+Enter");
  const dialog = page.getByRole("dialog", { name: /Queue input for/ });
  const input = dialog.getByRole("textbox", { name: "Input to queue" });
  await expect(input).toBeFocused();
  await input.fill("never sent");
  await input.press("Enter");
  await dialog.getByRole("button", { name: "Remove queued input 1" }).click();
  await expect(dialog.getByTestId("queued-input")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("tab-queue")).toHaveCount(0);
  await page.waitForTimeout(3500);
  expect(await written(page)).not.toContain("never sent");
});

test("a new session's first input is queued for its first terminal", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByLabel("First input").fill("fix the login test");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByTestId("tab-queue")).toHaveText("1");
  await expect.poll(() => written(page), { timeout: 8000 }).toContain("fix the login test\r");
  await expect(page.getByTestId("tab-queue")).toHaveCount(0);
});

test("a queue held until a time sends nothing before it", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Alt+Enter");
  const dialog = page.getByRole("dialog", { name: /Queue input for/ });
  const input = dialog.getByRole("textbox", { name: "Input to queue" });
  await input.fill("continue");
  await input.press("Enter");
  await dialog.getByLabel("Not before").fill("23:59");
  await expect(dialog.getByText(/Held until/)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(4500);
  expect(await written(page)).not.toContain("continue");
  await expect(page.getByTestId("tab-queue")).toHaveText("1");
});
