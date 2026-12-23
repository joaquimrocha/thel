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

  // The + menu maximizes the pane it belongs to; a split restores. Hover once
  // the restore has settled, or the button slides out from under the mouse.
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).length,
      ),
    )
    .toBe(0);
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

test("the flip shortcut turns a side-by-side split into a stacked one and back", async ({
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
  const tops = async () =>
    Promise.all([0, 1].map(async (i) => (await panes.nth(i).boundingBox())!.y));

  const [a, b] = await tops();
  expect(a).toBe(b);
  await page.keyboard.press("Control+Alt+KeyR");
  await expect.poll(async () => (await tops())[1] > (await tops())[0]).toBe(true);
  await page.keyboard.press("Control+Alt+KeyR");
  await expect.poll(async () => new Set(await tops()).size).toBe(1);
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

test("dragging a split's divider resizes its panes, keeps the sizes, and double-click evens them", async ({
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
  const widths = async () =>
    (await Promise.all((await panes.all()).map(async (p) => (await p.boundingBox())!)))
      .sort((a, b) => a.x - b.x)
      .map((b) => Math.round(b.width));

  const [even] = await widths();
  const handle = page.getByRole("separator", { name: "Resize panes" });
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await expect(page.locator(".xterm")).toHaveCount(2);
  // Each terminal tells its program the new size once, when the drag ends.
  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const m = w.__TAURI_INTERNALS__ as { invoke: (c: string, a: unknown, o: unknown) => unknown };
    const resizes: unknown[] = (w.__resizes = []);
    const invoke = m.invoke;
    m.invoke = (c, a, o) => {
      if (c === "resize_session") resizes.push(a);
      return invoke(c, a, o);
    };
  });
  const resizes = () => page.evaluate(() => (window as unknown as { __resizes: unknown[] }).__resizes.length);
  await page.mouse.down();
  for (let x = 6; x <= 120; x += 6) {
    await page.mouse.move(box.x + box.width / 2 + x, box.y + box.height / 2);
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  }
  expect(await resizes()).toBe(0);
  await page.mouse.up();
  await expect.poll(async () => (await widths())[0]).toBeGreaterThan(even + 100);
  await expect.poll(resizes).toBe(2);

  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("__store__thel-layout.json") ?? ""))
    .toContain('"sizes"');
  await page.reload();
  await expect(panes).toHaveCount(2);
  await expect.poll(async () => (await widths())[0]).toBeGreaterThan(even + 100);

  await handle.dblclick();
  await expect.poll(async () => Math.abs((await widths())[0] - even)).toBeLessThan(3);

  // The even-splits shortcut does the same for every split at once.
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 120, box.y + box.height / 2, { steps: 4 });
  await page.mouse.up();
  await expect.poll(async () => (await widths())[0]).toBeLessThan(even - 100);
  await page.keyboard.press("Control+Alt+Equal");
  await expect.poll(async () => Math.abs((await widths())[0] - even)).toBeLessThan(3);
});

test("arrow shortcuts move to the pane on that side and move its divider", async ({
  page,
}) => {
  // Linux has no default to move a divider; bind one as a user would.
  await page.addInitScript(() =>
    localStorage.setItem(
      "__store__thel-keybindings.json",
      JSON.stringify({ overrides: { "resize-pane-right": { code: "ArrowRight", ctrl: true, alt: true, shift: true } } }),
    ),
  );
  await gotoApp(page);
  await createSession(page);
  await page
    .getByRole("button", { name: "New terminal in this pane" })
    .first()
    .hover({ force: true });
  await page.getByRole("button", { name: "Split right" }).click();
  const panes = page.locator("[data-pane-group]");
  await expect(panes).toHaveCount(2);
  const byX = async () =>
    (await Promise.all((await panes.all()).map(async (p) => ({ box: (await p.boundingBox())! }))))
      .sort((a, b) => a.box.x - b.box.x);
  const [left, right] = await byX();
  // Terminals render apart from their pane's chrome, so match them by place.
  const focusedSide = async () => {
    const box = await page.locator("[data-terminal-pane]:has(:focus)").boundingBox();
    if (!box) return null;
    return box.x < right.box.x - 1 ? "left" : "right";
  };
  await expect.poll(focusedSide).toBe("right");

  await page.keyboard.press("Control+Alt+Shift+KeyH");
  await expect.poll(focusedSide).toBe("left");
  // Already at the edge: nothing to go to.
  await page.keyboard.press("Control+Alt+Shift+KeyH");
  await expect.poll(focusedSide).toBe("left");
  await page.keyboard.press("Control+Alt+Shift+KeyL");
  await expect.poll(focusedSide).toBe("right");

  const even = Math.round(left.box.width);
  await page.keyboard.press("Control+Alt+Shift+ArrowRight");
  await page.keyboard.press("Control+Alt+Shift+ArrowRight");
  await expect
    .poll(async () => Math.round((await byX())[0].box.width))
    .toBeGreaterThan(even + 20);
});

test("split panes without focus are dimmed unless turned off", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panes = page.locator("[data-terminal-pane]");
  const dimmed = page.locator("[data-terminal-pane][data-dimmed]");
  await expect(dimmed).toHaveCount(0);

  await page
    .getByRole("button", { name: "New terminal in this pane" })
    .first()
    .hover({ force: true });
  await page.getByRole("button", { name: "Split right" }).click();
  await expect(panes).toHaveCount(2);
  await expect(dimmed).toHaveCount(1);
  await expect(dimmed.locator(":focus")).toHaveCount(0);

  // A maximized pane is alone on screen, so nothing is dimmed.
  await page.keyboard.press("Control+Shift+Enter");
  await expect(panes).toHaveCount(1);
  await expect(dimmed).toHaveCount(0);
  await page.keyboard.press("Control+Shift+Enter");
  await expect(dimmed).toHaveCount(1);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByText("Dim split panes without focus").click();
  await expect(dimmed).toHaveCount(0);
});

// A pane that closed under a drag took the divider with it, and with it the
// pointer-up that ends the drag, so terminals stopped taking new sizes.
test("terminals still resize after a pane closes during a divider drag", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page
    .getByRole("button", { name: "New terminal in this pane" })
    .first()
    .hover({ force: true });
  await page.getByRole("button", { name: "Split right" }).click();
  await expect(page.locator(".xterm")).toHaveCount(2);
  const handle = page.getByRole("separator", { name: "Resize panes" });
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x - 40, box.y + box.height / 2, { steps: 4 });

  await page.evaluate(() =>
    (window as unknown as { __TAURI_INTERNALS__: { __exitTerminal(i: number, c: number): void } })
      .__TAURI_INTERNALS__.__exitTerminal(1, 0),
  );
  await expect(handle).toHaveCount(0);
  await page.mouse.up();

  await page.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    const m = w.__TAURI_INTERNALS__ as { invoke: (c: string, a: unknown, o: unknown) => unknown };
    const resizes: unknown[] = (w.__resizes = []);
    const invoke = m.invoke;
    m.invoke = (c, a, o) => {
      if (c === "resize_session") resizes.push(a);
      return invoke(c, a, o);
    };
  });
  const size = page.viewportSize()!;
  await page.setViewportSize({ width: size.width - 200, height: size.height });
  await expect
    .poll(() => page.evaluate(() => ((window as unknown as { __resizes: unknown[] }).__resizes).length))
    .toBeGreaterThan(0);
});
