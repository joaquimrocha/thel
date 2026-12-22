import { test, gotoApp, expect } from "./app";

type SkewMock = { closed?: boolean; restartedDaemon?: boolean; handedOffTo?: string };

const mock = (page: Parameters<typeof gotoApp>[0]) =>
  page.evaluate(
    () => (window as unknown as { __MOCK__: SkewMock }).__MOCK__,
  );

// An incompatible daemon from a previous version holds the socket, so this build
// gets no terminals until the user chooses. "Close window" is the way out that
// leaves the old daemon (and every terminal it is still running) alone, so it
// must not restart the daemon on the way.
test("skew: closing the window keeps the previous version's sessions", async ({
  page,
}) => {
  await gotoApp(page, { daemonHealth: { state: "skew" } });

  await expect(page.getByText("Restart background sessions?")).toBeVisible();
  await page.getByRole("button", { name: "Close window" }).click();

  const state = await mock(page);
  expect(state.closed).toBe(true);
  expect(state.restartedDaemon).toBeFalsy();
});

test("a daemon that needs a yes moves the terminals to the named program", async ({ page }) => {
  await gotoApp(page, { daemonHealth: { state: "confirm", exe: "/opt/new/thel" } });

  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("/opt/new/thel")).toBeVisible();
  // The page reloads after the move, which clears the mock.
  const reloaded = page.waitForEvent("load");
  await dialog.getByRole("button", { name: "Move" }).click();
  await reloaded;
});

test("a failed move says why and offers the restart", async ({ page }) => {
  await gotoApp(page, {
    daemonHealth: { state: "confirm", exe: "/opt/new/thel" },
    handOffError: "it can't read the state",
  });

  await page.getByRole("button", { name: "Move" }).click();
  await expect(page.getByRole("alert")).toContainText("it can't read the state");
  await expect(page.getByText("close every terminal still running")).toBeVisible();
  await expect(page.getByRole("button", { name: "Restart" })).toBeEnabled();
  expect((await mock(page)).restartedDaemon).toBeFalsy();
});

test("Later keeps a daemon that still works, and is not asked again", async ({ page }) => {
  await gotoApp(page, { daemonHealth: { state: "confirm", exe: "/opt/new/thel", usable: true } });

  const reloaded = page.waitForEvent("load");
  await page.getByRole("button", { name: "Later" }).click();
  await reloaded;
  await expect(page.locator("aside").first()).toBeVisible();
  await expect(page.getByText("Move your terminals to this version?")).toHaveCount(0);
});

test("an older window is told to update rather than restart a newer daemon", async ({ page }) => {
  await gotoApp(page, { daemonHealth: { state: "newer" } });

  await expect(page.getByText("Update this copy of thel")).toBeVisible();
  await page.getByRole("button", { name: "Close window" }).click();
  const state = await mock(page);
  expect(state.closed).toBe(true);
  expect(state.restartedDaemon).toBeFalsy();
});
