import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

// The link modifier is Ctrl, but Chromium on a Mac host turns Ctrl+click into
// a right-click (as macOS does), so the click never reaches the link. There the
// page runs as macOS and uses Cmd, the modifier thel binds on a Mac.
const HOST_MAC = process.platform === "darwin";
const PLATFORM = HOST_MAC ? { platform: "MacIntel" } : {};
const MOD = HOST_MAC ? "Meta" : "Control";

/** Push output into the visible terminal. */
function emit(page: Page, data: string) {
  return page.evaluate((d) => {
    const t = (window as unknown as Record<string, any>).__TAURI_INTERNALS__;
    const panes = document.querySelectorAll("[data-terminal-pane]");
    const id = panes[panes.length - 1]?.getAttribute("data-terminal-pane");
    if (!id) throw new Error("no mounted terminal pane");
    if (!t.__emitTerminalById(id, d))
      throw new Error(`no channel for terminal ${id}`);
  }, data);
}

/** An OSC 8 hyperlink, the sequence `ls --hyperlink` emits. */
const osc8 = (uri: string, text: string) =>
  `\x1b]8;;${uri}\x07${text}\x1b]8;;\x07`;

/** Put the pointer over the first cell, where a cleared screen starts. */
async function hoverFirstCell(page: Page) {
  const box = await page.locator(".xterm-screen").first().boundingBox();
  if (!box) throw new Error("no terminal screen");
  await page.mouse.move(box.x + 4, box.y + 4);
  // The link provider resolves asynchronously; give it a frame to latch on.
  await page.waitForTimeout(200);
}

const openedUrl = (page: Page) =>
  page.evaluate(
    () =>
      (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__
        .lastOpenedUrl as string | undefined,
  );

// `ls --hyperlink` wraps each name in OSC 8. xterm parses the sequence but does
// nothing with it unless a link handler is set, and drops non-http schemes
// unless told otherwise, so a file listing's links were dead on arrival.
test("an OSC 8 hyperlink opens its target", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  // Home + clear, so the link starts at the first cell.
  await emit(page, `\x1b[H\x1b[2J${osc8("file:///home/u/notes.txt", "notes.txt")}`);

  await hoverFirstCell(page);
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);

  await expect.poll(() => openedUrl(page)).toBe("file:///home/u/notes.txt");
});

// systemd's --help output points at its man pages with OSC 8 man: links, which
// the desktop opener handles as readily as http.
test("a man: hyperlink opens too", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(
    page,
    `\x1b[H\x1b[2J${osc8("man:systemd-analyze(1)", "systemd-analyze(1)")}`,
  );

  await hoverFirstCell(page);
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);

  await expect.poll(() => openedUrl(page)).toBe("man:systemd-analyze(1)");
});

// A link that won't open used to do nothing at all, which reads as thel being
// broken rather than the scheme being unhandled.
test("a link that won't open says so", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await page.evaluate(() => {
    (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.openUrlFails = true;
  });
  await emit(page, `\x1b[H\x1b[2J${osc8("weird:thing", "a link")}`);

  await hoverFirstCell(page);
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);

  await expect(page.getByText("Couldn't open that link")).toBeVisible();
});

// xterm fires a link on any mouseup over it, so reading output with the pointer
// resting on a URL, or right-clicking one to reach the menu, launched a browser.
test("a bare click does not open a link", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(page, "\x1b[H\x1b[2Jhttps://example.com/plain ");

  await hoverFirstCell(page);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(300);
  expect(await openedUrl(page)).toBeUndefined();

  // The modifier is what opens it.
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);
  await expect.poll(() => openedUrl(page)).toBe("https://example.com/plain");
});

// A terminal has no status bar, and the underline alone reads as "click me"
// when a plain click no longer opens anything.
test("hovering a link shows where it goes", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(page, `\x1b[H\x1b[2J${osc8("https://example.com/target", "a link")}`);

  const hint = page.getByText("https://example.com/target");
  await expect(hint).toHaveCount(0);

  await hoverFirstCell(page);
  await expect(hint).toBeVisible();
  await expect(hint).toContainText("click to open");

  // It goes away with the pointer.
  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height - 4);
  await expect(hint).toHaveCount(0);
});

// The badge sat in the pane's bottom corner, on top of the prompt being typed.
test("a link's target shows next to the link, not over the prompt", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  // A link on row 10, then the prompt lands at the bottom row.
  await emit(
    page,
    `\x1b[H\x1b[2J\x1b[10;1H${osc8("https://example.com/mid", "a link")}\x1b[999;1H$ `,
  );
  const screen = (await page.locator(".xterm-screen").first().boundingBox())!;

  // Find the link's row by hovering down the first column.
  const badge = page.locator("[data-link-target]");
  let y = screen.y + 2;
  while (y < screen.y + screen.height && (await badge.count()) === 0) {
    await page.mouse.move(screen.x + 4, y);
    await page.waitForTimeout(30);
    y += 4;
  }
  await expect(badge).toContainText("https://example.com/mid");
  const b = (await badge.boundingBox())!;
  // Just above the pointer, and far from the bottom row.
  // The link row's top: the highest point that still shows the badge.
  let top = y;
  while (top > screen.y) {
    await page.mouse.move(screen.x + 4, top - 1);
    await page.waitForTimeout(30);
    if ((await badge.count()) === 0) break;
    top -= 1;
  }
  // Clear of the hovered row by a few pixels, so it hides none of the link.
  expect(top - (b.y + b.height)).toBeGreaterThanOrEqual(6);
  expect(top - (b.y + b.height)).toBeLessThan(40);
  expect(b.y + b.height).toBeLessThan(screen.y + screen.height - 40);

  // A link on the top row has no room above, so the badge goes below it.
  await page.mouse.move(screen.x + screen.width / 2, screen.y + screen.height - 4);
  await emit(page, `\x1b[H\x1b[2J${osc8("https://example.com/top", "a link")}`);
  await hoverFirstCell(page);
  await expect(badge).toContainText("https://example.com/top");
  const t = (await badge.boundingBox())!;
  expect(t.y).toBeGreaterThan(screen.y + 4);
  expect(t.y).toBeLessThan(screen.y + 60);
});

// Opening the menu is itself what made the link "leave", so the item that reads
// the live hover never rendered.
test("the menu offers to copy the link under the pointer", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(page, `\x1b[H\x1b[2J${osc8("https://example.com/copy-me", "a link")}`);

  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.waitForTimeout(200);
  await page.mouse.click(box.x + 4, box.y + 4, { button: "right" });

  await page.getByRole("menuitem", { name: "Copy URL" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__
            .clipboard,
      ),
    )
    .toBe("https://example.com/copy-me");
});

// Away from a link there is nothing to copy, so the item stays out of the way.
test("the copy-link item is absent off a link", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(page, "\x1b[H\x1b[2Jplain output, no url here");

  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.click(box.x + 4, box.y + 4, { button: "right" });

  await expect(page.getByRole("menuitem", { name: "Paste" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Copy URL" })).toHaveCount(0);
});

test("right-clicking a link opens the menu, not the link", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  await createSession(page);
  await emit(page, `\x1b[H\x1b[2J${osc8("https://example.com/osc", "the link")}`);

  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.waitForTimeout(200);
  await page.mouse.click(box.x + 4, box.y + 4, { button: "right" });

  await expect(page.getByRole("menuitem", { name: "Paste" })).toBeVisible();
  expect(await openedUrl(page)).toBeUndefined();
});
