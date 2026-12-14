import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const clipboard = (page: Page) =>
  page.evaluate(() => (window as unknown as { __MOCK__: { clipboard?: string } }).__MOCK__.clipboard);

test("a session's and a terminal's IDs can be seen and copied", async ({ page }) => {
  await gotoApp(page);
  const terminal = await createSession(page);

  const tab = page.getByTestId("terminal-tab");
  await tab.click({ button: "right" });
  const copyTerminal = page.getByRole("menuitem", { name: /Copy terminal ID/ });
  await expect(copyTerminal).toContainText(terminal.slice(0, 8));
  await copyTerminal.click();
  await expect.poll(() => clipboard(page)).toBe(terminal);
  await expect(page.getByText("Copied terminal ID")).toBeVisible();

  const row = page.locator("[data-row-id]").first();
  const session = (await row.getAttribute("data-row-id"))!;
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: /Copy session ID/ }).click();
  await expect.poll(() => clipboard(page)).toBe(session);

  await page.evaluate(() => ((window as unknown as { __MOCK__: { clipboard?: string } }).__MOCK__.clipboard = ""));
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: /^Settings/ }).click();
  await expect(page.getByTestId("session-id")).toHaveText(session);
  await page.getByRole("button", { name: "Copy session ID" }).click();
  await expect.poll(() => clipboard(page)).toBe(session);
});
