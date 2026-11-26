import { test, gotoApp, expect, createSession } from "./app";

interface MockWindow {
  __MOCK__: { envs?: Record<string, Record<string, string> | undefined> };
}

test("each session's terminals get a port of their own", async ({ page }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  const envs = await page.evaluate(() => (window as never as MockWindow).__MOCK__.envs ?? {});
  expect(envs[first]).toEqual({ THEL_PORT: "3100" });
  expect(envs[second]).toEqual({ THEL_PORT: "3110" });

  await page.locator("[data-session-list] [data-row-id]").last().click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy port 3110" })).toBeVisible();
});
