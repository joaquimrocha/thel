import { test, createSession } from "./app";
import { gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

async function renameActiveSession(page: Page, name: string) {
  await page
    .locator('[data-session-list] [data-row-id]')
    .first()
    .dblclick();
  const dialog = page.getByRole("dialog");
  await dialog.locator("input").first().fill(name);
  await dialog.getByRole("button", { name: "Done" }).click();
}

test("Ctrl+Shift+E focuses the session list; x closes the highlighted one", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  await expect(
    page.locator("[data-session-list] [data-row-id]"),
  ).toHaveCount(2);

  await page.keyboard.press("Control+Shift+E");
  const focused = await page.evaluate(
    () => document.activeElement?.hasAttribute("data-session-list") ?? false,
  );
  expect(focused).toBe(true);

  await page.keyboard.press("x");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Close session" })
    .click();
  await expect(
    page.locator("[data-session-list] [data-row-id]"),
  ).toHaveCount(1);
});

test("palette can search and switch sessions", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await renameActiveSession(page, "Alpha");
  await createSession(page);

  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByText("Sessions")).toBeVisible();
  await page
    .getByPlaceholder("Type a command or search sessions...")
    .fill("Alpha");
  const item = page.getByRole("option", { name: "Alpha" });
  await expect(item).toBeVisible();
  await item.click();
  // Selecting closes the palette.
  await expect(
    page.getByPlaceholder("Type a command or search sessions..."),
  ).toBeHidden();
});

test("palette runs actions once you search, and a: lists only them", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const input = page.getByPlaceholder("Type a command or search sessions...");

  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByText("Actions")).toHaveCount(0);
  await input.fill("a:");
  await expect(page.getByText("Sessions")).toHaveCount(0);
  await expect(page.getByRole("option", { name: /Toggle sidebar/ })).toBeVisible();
  await expect(page.getByRole("option", { name: /^Copy$/ })).toHaveCount(0);

  await input.fill("session settings");
  await page.getByRole("option", { name: /Session settings/ }).click();
  await expect(input).toBeHidden();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("going back from the palette leaves the session history current", async ({ page }) => {
  await gotoApp(page);
  for (let i = 0; i < 3; i++) await createSession(page);
  const rows = page.locator("[data-session-list] [data-row-id]");
  const active = /bg-secondary text-secondary-foreground/;
  await expect(rows.nth(2)).toHaveClass(active);

  // Opened with the mouse, so no modifier is released after the action.
  await page.getByRole("button", { name: "Command palette" }).click();
  await page.getByPlaceholder("Type a command or search sessions...").fill("previously visited");
  await page.getByRole("option", { name: /Previously visited session/ }).click();
  await expect(rows.nth(1)).toHaveClass(active);

  await rows.nth(0).click();
  await expect(rows.nth(0)).toHaveClass(active);
  await page.keyboard.press("Control+Alt+Minus");
  await expect(rows.nth(1)).toHaveClass(active);
});
