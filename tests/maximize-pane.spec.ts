import { test, gotoApp, createSession, expect } from "./app";

test("maximizing a pane hides the other panes until restored", async ({ page }) => {
  await gotoApp(page);
  const first = await createSession(page);
  await page.keyboard.press("Control+Shift+D");
  const groups = page.locator("[data-pane-group]");
  const panes = page.locator("[data-terminal-pane]");
  await expect(groups).toHaveCount(2);

  // The shortcut maximizes the active (new) pane.
  await page.keyboard.press("Control+Shift+Enter");
  await expect(groups).toHaveCount(1);
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).not.toHaveAttribute("data-terminal-pane", first);
  const box = (await groups.first().boundingBox())!;
  const area = (await page.locator("[data-session-layer]").boundingBox())!;
  expect(box.width).toBeCloseTo(area.width, 0);

  // Cycling panes keeps the area maximized and shows the other pane.
  await page.keyboard.press("Control+Tab");
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-terminal-pane", first);

  await page.getByRole("button", { name: "Restore pane" }).first().click();
  await expect(groups).toHaveCount(2);

  // The + menu maximizes the pane it belongs to; a split restores.
  await page
    .getByRole("button", { name: "New terminal in this pane" })
    .first()
    .hover({ force: true });
  await page.getByRole("button", { name: "Maximize pane" }).first().click();
  await expect(groups).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-terminal-pane", first);
  await page.keyboard.press("Control+Shift+D");
  await expect(groups).toHaveCount(3);

  // Closing the maximized pane brings the split back, also down to one pane.
  await page.keyboard.press("Control+Shift+Enter");
  await expect(groups).toHaveCount(1);
  await page.keyboard.press("Control+Shift+W");
  await expect(groups).toHaveCount(2);
  await page.keyboard.press("Control+Shift+Enter");
  await expect(groups).toHaveCount(1);
  await page.keyboard.press("Control+Shift+W");
  await expect(groups).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Restore pane" })).toHaveCount(0);
});
