import { test, createSession, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

const tab = (page: Page, name: string) =>
  page.getByTestId("terminal-tab").filter({ hasText: name });

const mock = (page: Page, key: string) =>
  page.evaluate((k) => (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__[k], key);

async function fromSessionMenu(page: Page, item: string) {
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: item }).click();
}

test("panels open as tabs that persist and never reach the daemon", async ({ page }) => {
  await gotoApp(page);
  const terminal = await createSession(page);
  const panel = page.getByRole("dialog");

  await fromSessionMenu(page, "Notes");
  await panel.getByRole("button", { name: "Open as tab" }).click();
  await expect(panel).toHaveCount(0);
  await expect(tab(page, "Notes")).toBeVisible();
  const notes = page.locator('[data-view="notes"]');
  await notes.getByRole("textbox").fill("kept in a tab");
  await notes.getByRole("button", { name: "Save" }).click();
  await expect(notes.getByText("kept in a tab")).toBeVisible();

  await fromSessionMenu(page, "Resource usage");
  await panel.getByRole("button", { name: "Open as tab" }).click();
  await expect(page.locator('[data-view="usage"]')).toBeVisible();

  await page.keyboard.press("Control+Slash");
  await panel.getByRole("button", { name: "Open as tab" }).click();
  await expect(page.locator('[data-view="shortcuts"]')).toBeVisible();
  await expect(page.getByTestId("terminal-tab")).toHaveCount(4);

  await tab(page, "Notes").click();
  await page.waitForTimeout(600);
  await page.reload();
  await expect(tab(page, "Resource usage")).toBeVisible();
  await expect(tab(page, "Keyboard shortcuts")).toBeVisible();
  await tab(page, "Notes").click();
  await expect(page.locator('[data-view="notes"]').getByText("kept in a tab")).toBeVisible();

  const views = await page
    .getByTestId("terminal-tab")
    .evaluateAll((els, t) => els.map((e) => e.getAttribute("data-tab-id")).filter((id) => id !== t), terminal);
  expect(views).toHaveLength(3);
  await tab(page, "Notes").getByRole("button", { name: "Close tab" }).click();
  await expect(tab(page, "Notes")).toHaveCount(0);
  const spawned = Object.keys(((await mock(page, "spawns")) ?? {}) as object);
  const killed = ((await mock(page, "killed")) ?? []) as string[];
  for (const id of views) {
    expect(spawned).not.toContain(id);
    expect(killed).not.toContain(id);
  }
});

test("with the setting on, panels open as tabs and a tab goes back to a panel", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.panelsAsTabs", "1"));
  await gotoApp(page);
  await createSession(page);

  await page.keyboard.press("Control+Slash");
  await expect(tab(page, "Keyboard shortcuts")).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await tab(page, "Keyboard shortcuts").getByRole("button", { name: "Close tab" }).click();
  await expect(tab(page, "Keyboard shortcuts")).toHaveCount(0);

  await fromSessionMenu(page, "Notes");
  await expect(tab(page, "Notes")).toBeVisible();
  await tab(page, "Notes").dblclick();
  await expect(tab(page, "Notes").getByRole("textbox")).toHaveCount(0);
  await tab(page, "Notes").click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Open as panel" }).click();
  await expect(page.getByRole("dialog").getByText("Notes", { exact: true })).toBeVisible();
  await expect(tab(page, "Notes")).toHaveCount(0);
});
