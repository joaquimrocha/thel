import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminalById: (id: string, d: string) => boolean };
}

const emit = (page: Page, id: string, data: string) =>
  page.evaluate(
    ([i, d]) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminalById(i, d),
    [id, data] as const,
  );

const firstSessionDot = (page: Page) =>
  page.locator("[data-session-list] > div").first().locator(".bg-blue-500");

async function addTrigger(page: Page, name: string, pattern: string) {
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  await page.getByRole("button", { name: "Add trigger" }).click();
  const row = page.getByTestId("output-trigger").last();
  await row.getByRole("textbox", { name: "Trigger name" }).fill(name);
  await row.getByRole("textbox", { name: "Trigger pattern" }).fill(pattern);
  await page.keyboard.press("Escape");
}

test("a trigger notifies when a background terminal prints a match", async ({ page }) => {
  await gotoApp(page);
  const first = await createSession(page);
  await createSession(page);
  await addTrigger(page, "Tests", "FAILED|panicked");
  // Past the listener's attach and its replay gate.
  await page.waitForTimeout(1000);

  await emit(page, first, "running 12 tests\r\n");
  await page.waitForTimeout(300);
  await expect(firstSessionDot(page)).toBeHidden();

  await emit(page, first, "test result: \x1b[31mFAILED\x1b[0m. 11 passed; 1 failed\r\n");
  await expect(firstSessionDot(page)).toBeVisible();

  await page.keyboard.press("Control+Shift+O");
  await expect(
    page.getByRole("dialog").getByText("Tests: test result: FAILED. 11 passed; 1 failed"),
  ).toBeVisible();
});

test("triggers survive a reload, and an invalid pattern is marked", async ({ page }) => {
  await gotoApp(page);
  await addTrigger(page, "Broken", "(");
  await page.reload();
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  const row = page.getByTestId("output-trigger");
  await expect(row).toHaveCount(1);
  await expect(row.getByRole("textbox", { name: "Trigger name" })).toHaveValue("Broken");
  await expect(row.getByRole("textbox", { name: "Trigger pattern" })).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  await row.getByRole("button", { name: "Delete trigger" }).click();
  await expect(row).toHaveCount(0);
});
