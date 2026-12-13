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
  await expect(page.getByText("Sessions", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("option", { name: /Toggle sidebar/ })).toBeVisible();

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

test("palette finds a terminal by its tab name, and t: lists only terminals", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const tabs = page.getByTestId("terminal-tab");
  await page.getByRole("button", { name: "New terminal in this pane" }).first().click({ force: true });
  await expect(tabs).toHaveCount(2);
  await tabs.first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Rename" }).click();
  const rename = page.locator("input:focus");
  await rename.fill("build watcher");
  await rename.press("Enter");
  await createSession(page);

  const input = page.getByPlaceholder("Type a command or search sessions...");
  await page.keyboard.press("Control+Shift+P");
  await expect(page.getByText("Terminals")).toHaveCount(0);
  await input.fill("t:");
  await expect(page.getByText("Sessions", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("option")).toHaveCount(3);

  await input.fill("t:watcher");
  await page.getByRole("option", { name: /build watcher/ }).click();
  await expect(input).toBeHidden();
  await expect(tabs).toHaveCount(2);
  await expect(tabs.first()).toHaveClass(/bg-secondary text-secondary-foreground/);
});

test("palette search ignores ids, and Ctrl+Alt+F lists terminals", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const input = page.getByPlaceholder("Type a command or search sessions...");
  await page.keyboard.press("Control+Alt+F");
  await expect(input).toHaveValue("t:");
  await expect(page.getByRole("option")).toHaveCount(2);
  // Digits found in order in nearly every UUID, and in no name.
  await input.fill("t:0123");
  await expect(page.getByRole("option")).toHaveCount(0);
  await input.fill("s:0123");
  await expect(page.getByRole("option")).toHaveCount(0);
});

test("Ctrl+Alt+digit switches to that session in the sidebar's order", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  await createSession(page);
  const rows = page.locator("[data-session-list] [data-row-id]");
  await expect(rows).toHaveCount(3);
  const active = /bg-secondary text-secondary-foreground/;

  await page.keyboard.press("Control+Alt+1");
  await expect(rows.nth(0)).toHaveClass(active);
  await page.keyboard.press("Control+Alt+3");
  await expect(rows.nth(2)).toHaveClass(active);
  // No ninth session: nothing changes.
  await page.keyboard.press("Control+Alt+9");
  await expect(rows.nth(2)).toHaveClass(active);
});
