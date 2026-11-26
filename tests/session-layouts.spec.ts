import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const panes = (page: Page) => page.locator("[data-pane-group]");
const tabs = (page: Page) => page.getByTestId("terminal-tab");

async function saveLayout(page: Page, name: string) {
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Save layout…" }).click();
  const dialog = page.getByRole("dialog", { name: "Save layout" });
  await dialog.getByRole("textbox", { name: "Layout name" }).fill(name);
  await dialog.getByRole("button", { name: "Save layout" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test("a saved layout opens a new session with the same panes and tabs", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  // Two panes, the second with two terminals.
  await page.keyboard.press("Control+Shift+D");
  await expect(panes(page)).toHaveCount(2);
  await page.keyboard.press("Control+Shift+T");
  await expect(tabs(page)).toHaveCount(3);
  await saveLayout(page, "agent and shells");

  // New Session has no layout picker until a layout exists; now it does.
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Layout: One terminal" }).click();
  await page.getByRole("menuitemcheckbox", { name: /agent and shells/ }).click();
  await expect(page.getByRole("button", { name: "Layout: agent and shells" })).toBeVisible();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await expect(page.locator("[data-session-list] [data-row-id]")).toHaveCount(2);
  await expect(panes(page)).toHaveCount(2);
  await expect(tabs(page)).toHaveCount(3);
  await expect(panes(page).first().getByTestId("terminal-tab")).toHaveCount(1);
  await expect(panes(page).last().getByTestId("terminal-tab")).toHaveCount(2);

  // The picker starts from the layout the last session used.
  await page.keyboard.press("Control+Shift+N");
  await expect(page.getByRole("button", { name: "Layout: agent and shells" })).toBeVisible();
  await page.getByRole("button", { name: "Layout: agent and shells" }).click();
  await page.getByRole("menuitemcheckbox", { name: /One terminal/ }).click();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(panes(page)).toHaveCount(1);
  await expect(tabs(page)).toHaveCount(1);

  // One terminal counts as a choice too, and it survives a reload.
  await page.reload();
  await page.keyboard.press("Control+Shift+N");
  await expect(page.getByRole("button", { name: "Layout: One terminal" })).toBeVisible();
});

test("saved layouts persist, replace by name and delete in Settings", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await saveLayout(page, "solo");
  await page.keyboard.press("Control+Shift+D");
  await expect(panes(page)).toHaveCount(2);
  // Same name: the dialog offers to replace.
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Save layout…" }).click();
  const dialog = page.getByRole("dialog", { name: "Save layout" });
  await dialog.getByRole("textbox", { name: "Layout name" }).fill("solo");
  await dialog.getByRole("button", { name: "Replace layout" }).click();

  await page.reload();
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Sessions" }).click();
  const saved = page.getByTestId("saved-layout");
  await expect(saved).toHaveCount(1);
  await expect(saved).toContainText("solo");
  await expect(saved).toContainText("2 panes, 2 terminals");
  await page.getByRole("button", { name: "Delete layout solo" }).click();
  await expect(saved).toHaveCount(0);
});

test("New Session starts with the starred layout", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page.keyboard.press("Control+Shift+D");
  await expect(panes(page)).toHaveCount(2);
  await saveLayout(page, "pair");

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Sessions" }).click();
  const star = page.getByRole("button", { name: "Start new sessions with pair" });
  await star.click();
  await expect(star).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Escape");

  await page.keyboard.press("Control+Shift+N");
  await expect(page.getByRole("button", { name: "Layout: pair" })).toBeVisible();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator("[data-session-list] [data-row-id]")).toHaveCount(2);
  await expect(panes(page)).toHaveCount(2);

  // The star wins over the layout the last session used.
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Layout: pair" }).click();
  await page.getByRole("menuitemcheckbox", { name: /One terminal/ }).click();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Control+Shift+N");
  await expect(page.getByRole("button", { name: "Layout: pair" })).toBeVisible();
});
