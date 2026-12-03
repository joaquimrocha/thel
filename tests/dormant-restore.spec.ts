import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const spawned = (page: Page) =>
  page.evaluate(() =>
    Object.keys(((window as never as { __MOCK__: { spawns?: object } }).__MOCK__.spawns ?? {})),
  );

test("a fresh daemon starts only the terminals on screen", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await expect(again.locator("[data-terminal-pane] .xterm")).toBeVisible();
  // Past the background listeners' start.
  await again.waitForTimeout(1000);
  expect(await spawned(again)).toEqual([second]);
  const rows = again.locator("[data-session-list] [data-row-id]");
  await expect(rows.first().getByRole("img", { name: "Not started" })).toBeVisible();

  await rows.first().click();
  await expect.poll(() => spawned(again)).toEqual([second, first]);
  await expect(again.getByRole("img", { name: "Not started" })).toHaveCount(0);
});

test("a daemon that kept running reattaches every terminal", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again);
  await expect.poll(() => spawned(again).then((ids) => ids.sort())).toEqual([first, second].sort());
});

test("the phone page starts a terminal that waits to be shown, without showing it", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await again.waitForTimeout(1000);
  expect(await spawned(again)).toEqual([second]);

  const emit = (ids: string[]) =>
    again.evaluate(
      (p) =>
        (
          window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }
        ).__TAURI_INTERNALS__.__emitEvent("phone-start-terminals", p),
      ids,
    );
  await emit(["not-a-terminal-here"]);
  await emit([first]);
  await expect.poll(() => spawned(again)).toEqual([second, first]);
  await expect(again.getByRole("img", { name: "Not started" })).toHaveCount(0);
  await expect(again.locator(`[data-terminal-pane="${first}"]`)).toHaveCount(0);
  await expect(again.locator(`[data-terminal-pane="${second}"]`)).toBeVisible();
});
