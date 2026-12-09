import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const viewportTop = (page: Page, id: string) =>
  page.evaluate(
    (i) =>
      (window as unknown as { __AUTOMATION__: { viewportTops: () => Record<string, number> } })
        .__AUTOMATION__.viewportTops()[i],
    id,
  );

// Only the shown tab is mounted, and coming back rebuilds the terminal from
// the replay, which used to leave it at the bottom.
test("a terminal scrolled up keeps its place across a tab or session switch", async ({ page }) => {
  await gotoApp(page, { snapshotBytes: 20_000 });
  await createSession(page);
  const tabs = page.getByTestId("terminal-tab");
  const id = (await tabs.first().getAttribute("data-tab-id"))!;
  await expect.poll(() => viewportTop(page, id)).toBeGreaterThan(100);
  const bottom = (await viewportTop(page, id))!;
  await page.locator(".xterm-screen").first().hover();
  await page.mouse.wheel(0, -600);
  await expect.poll(() => viewportTop(page, id)).toBeLessThan(bottom);
  const scrolled = await viewportTop(page, id);

  await page.keyboard.press("Control+Shift+T");
  await expect(tabs).toHaveCount(2);
  await expect.poll(() => viewportTop(page, id)).toBeUndefined();
  await tabs.first().click();
  await expect.poll(() => viewportTop(page, id)).toBe(scrolled);

  await createSession(page);
  await expect.poll(() => viewportTop(page, id)).toBeUndefined();
  await page.locator("[data-session-list] [data-row-id]").first().click();
  await expect.poll(() => viewportTop(page, id)).toBe(scrolled);
});

test("a terminal left at the bottom comes back at the bottom", async ({ page }) => {
  await gotoApp(page, { snapshotBytes: 20_000 });
  await createSession(page);
  const tabs = page.getByTestId("terminal-tab");
  const id = (await tabs.first().getAttribute("data-tab-id"))!;
  await expect.poll(() => viewportTop(page, id)).toBeGreaterThan(100);
  const bottom = await viewportTop(page, id);
  await page.keyboard.press("Control+Shift+T");
  await expect(tabs).toHaveCount(2);
  await tabs.first().click();
  await expect.poll(() => viewportTop(page, id)).toBe(bottom);
});
