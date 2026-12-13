import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

/** Put the newest terminal's shell in `dir`, as the OS would report it. */
async function shellMovesTo(page: Page, dir: string) {
  const id = await page
    .getByTestId("terminal-tab")
    .last()
    .getAttribute("data-tab-id");
  await page.evaluate(
    ([tid, d]) => {
      const mock = (window as unknown as { __MOCK__: Record<string, unknown> })
        .__MOCK__;
      const cwds = (mock.terminalCwds ??= {}) as Record<string, string>;
      cwds[tid!] = d!;
    },
    [id, dir] as const,
  );
}

interface Spawn {
  cwd?: string;
  args?: string[];
}

/** How the newest tab's terminal was spawned. */
async function newestSpawn(page: Page): Promise<Spawn | undefined> {
  const id = await page
    .getByTestId("terminal-tab")
    .last()
    .getAttribute("data-tab-id");
  return page.evaluate(
    (tid) =>
      ((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__
        .spawns as Record<string, Spawn>)?.[tid!],
    id,
  );
}

const newestSpawnCwd = async (page: Page) => (await newestSpawn(page))?.cwd;

test("a new terminal follows the one you were last in", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  expect(await newestSpawnCwd(page)).toBe("/home/test");

  await shellMovesTo(page, "/home/test/projects/thel");
  await page.keyboard.press("Control+Shift+T");

  await expect.poll(() => newestSpawnCwd(page)).toBe("/home/test/projects/thel");
});

test("a split follows it too", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);

  await shellMovesTo(page, "/home/test/elsewhere");
  await page.keyboard.press("Control+Shift+D");

  await expect.poll(() => newestSpawnCwd(page)).toBe("/home/test/elsewhere");
});

// Nothing to read (a platform that won't say, or a terminal that never
// started) leaves the session's own folder as the answer.
test("without an answer the session's folder is used", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);

  await page.keyboard.press("Control+Shift+T");
  await expect.poll(() => newestSpawnCwd(page)).toBe("/home/test");
});

// The terminal follows, but __SESSION_DIR__ still means the session: a launcher
// that anchors itself with it must not drift with whatever a shell cd'd to.
test("__SESSION_DIR__ still resolves to the session's folder", async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "__store__thel-launchers.json",
      JSON.stringify({
        launchers: [
          { id: "l1", name: "anchored", command: "echo __SESSION_DIR__" },
        ],
        defaultLauncherId: "l1",
      }),
    );
  });
  await gotoApp(page);
  await createSession(page);

  await shellMovesTo(page, "/home/test/projects/thel");
  await page.keyboard.press("Control+Shift+T");

  await expect.poll(() => newestSpawnCwd(page)).toBe("/home/test/projects/thel");
  const args = (await newestSpawn(page))?.args?.join(" ") ?? "";
  expect(args).toContain("echo '/home/test'");
});

test("the preference pins new terminals to the session's folder", async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem("thel.newTerminalInSessionDir", "1"),
  );
  await gotoApp(page);
  await createSession(page);

  await shellMovesTo(page, "/home/test/projects/thel");
  await page.keyboard.press("Control+Shift+T");

  await expect.poll(() => newestSpawnCwd(page)).toBe("/home/test");
});

test("a closed terminal reopens in the folder it had got to", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const tabs = page.getByTestId("terminal-tab");
  await page.keyboard.press("Control+Shift+T");
  await expect(tabs).toHaveCount(2);
  await shellMovesTo(page, "/home/test/deep/down");

  await page.keyboard.press("Control+Shift+W");
  await expect(tabs).toHaveCount(1);
  await page.keyboard.press("Control+Shift+Alt+T");
  await expect(tabs).toHaveCount(2);
  expect(await newestSpawnCwd(page)).toBe("/home/test/deep/down");

  // Only what was closed comes back.
  await page.keyboard.press("Control+Shift+Alt+T");
  await expect(tabs).toHaveCount(2);
});

// Each close remembered the terminal while the first waited on its folder,
// so it came back twice.
test("a terminal closed twice in a row reopens once", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const tabs = page.getByTestId("terminal-tab");
  await page.keyboard.press("Control+Shift+T");
  await expect(tabs).toHaveCount(2);
  await page.evaluate(() => {
    (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.cwdDelayMs = 300;
  });

  const close = page.getByRole("button", { name: "Close terminal" }).last();
  await close.click({ force: true });
  await close.click({ force: true });
  await expect(tabs).toHaveCount(1);
  await page.keyboard.press("Control+Shift+Alt+T");
  await expect(tabs).toHaveCount(2);
  await page.keyboard.press("Control+Shift+Alt+T");
  await page.waitForTimeout(300);
  await expect(tabs).toHaveCount(2);
});
