import { test, gotoApp, createSession, expect } from "./app";

test("the pane with focus takes most of the room when the setting is on", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page.keyboard.press("Control+Shift+D");
  const groups = page.locator("[data-pane-group]");
  await expect(groups).toHaveCount(2);
  const share = async (i: number) => {
    const area = (await page.locator("[data-session-layer]").boundingBox())!;
    return +((await groups.nth(i).boundingBox())!.width / area.width).toFixed(1);
  };
  await expect.poll(() => share(0)).toBe(0.5);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByText("Grow the split pane with focus").click();
  await page.keyboard.press("Escape");

  // The new pane has focus.
  await expect.poll(() => share(1)).toBe(0.7);
  await page.keyboard.press("Control+Tab");
  await expect.poll(() => share(0)).toBe(0.7);
  await expect.poll(() => share(1)).toBe(0.3);
});
