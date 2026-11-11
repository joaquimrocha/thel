import { test, gotoApp, createSession, expect } from "./app";

test("maximizing a pane hides the other panes until restored", async ({ page }) => {
  await gotoApp(page);
  const first = await createSession(page);
  await page.keyboard.press("Control+Shift+D");
  const groups = page.locator("[data-pane-group]");
  const panes = page.locator("[data-terminal-pane]");
  await expect(groups).toHaveCount(2);

  // Record what the toggle animates.
  await page.evaluate(() => {
    const w = window as never as { __animated: string[] };
    w.__animated = [];
    const orig = Element.prototype.animate;
    Element.prototype.animate = function (...args) {
      const el = this as HTMLElement;
      w.__animated.push(el.dataset.paneGroup ? "group" : el.dataset.terminalPane ? "pane" : "");
      return orig.apply(this, args);
    };
  });
  const animated = () =>
    page.evaluate(() => (window as never as { __animated: string[] }).__animated.splice(0));

  // The shortcut maximizes the active (new) pane.
  await page.keyboard.press("Control+Shift+Enter");
  await expect(groups).toHaveCount(1);
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).not.toHaveAttribute("data-terminal-pane", first);
  const area = (await page.locator("[data-session-layer]").boundingBox())!;
  await expect
    .poll(async () => Math.round((await groups.first().boundingBox())!.width))
    .toBe(Math.round(area.width));
  expect(await animated()).toEqual(["group", "pane"]);

  // Cycling panes keeps the area maximized and shows the other pane.
  await page.keyboard.press("Control+Tab");
  await expect(panes).toHaveCount(1);
  await expect(panes.first()).toHaveAttribute("data-terminal-pane", first);

  await animated();
  await page.getByRole("button", { name: "Restore pane" }).first().click();
  await expect(groups).toHaveCount(2);
  expect(await animated()).toEqual(["group", "pane"]);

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

test("the swap shortcut moves the active pane to the next pane's place", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  await page
    .getByRole("button", { name: "New terminal in this pane" })
    .first()
    .hover({ force: true });
  await page.getByRole("button", { name: "Split right" }).click();
  const panes = page.locator("[data-pane-group]");
  await expect(panes).toHaveCount(2);
  const lefts = async () => {
    const out: Record<string, number> = {};
    for (const p of await panes.all())
      out[(await p.getAttribute("data-pane-group"))!] = (await p.boundingBox())!.x;
    return out;
  };
  const before = await lefts();
  const [first, second] = Object.keys(before).sort((a, b) => before[a] - before[b]);

  await page.keyboard.press("Control+Alt+KeyS");
  await expect
    .poll(async () => {
      const now = await lefts();
      return now[second] < now[first];
    })
    .toBe(true);
});
