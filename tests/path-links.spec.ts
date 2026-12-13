import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

// On a Mac host Chromium turns Ctrl+click into a right click and sends no
// click, so there these run as macOS, where the app opens on Cmd+click.
const HOST_MAC = process.platform === "darwin";
const PLATFORM = HOST_MAC ? { platform: "MacIntel" } : {};
const MOD = HOST_MAC ? "Meta" : "Control";

function emit(page: Page, id: string, data: string) {
  return page.evaluate(
    ([id, d]) =>
      (window as unknown as Record<string, any>).__TAURI_INTERNALS__.__emitTerminalById(id, d),
    [id, data],
  );
}

const mock = (page: Page, key: string) =>
  page.evaluate(
    (k) => (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__[k],
    key,
  );

// Ctrl+click (Cmd+click on a Mac) the start of the first row, where a cleared screen prints.
async function ctrlClickFirstCell(page: Page, label = /^src|^~/) {
  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  // The hover label says the link is there, so the click can't land early.
  await expect(page.getByText(label).last()).toBeVisible();
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);
}

test("a path in output opens in the default app, from the terminal's folder", async ({
  page,
}) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await page.evaluate(
    (id) =>
      ((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.terminalCwds = {
        [id]: "/work/app",
      }),
    id,
  );
  await emit(page, id, "\x1b[H\x1b[2Jsrc/main.ts:12:3 error\r\n");

  await ctrlClickFirstCell(page);
  await expect.poll(() => mock(page, "lastOpenedUrl")).toBe("file:///work/app/src/main.ts");
});

test("with an editor set, a path opens there at its line", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem("thel.editorCommand", "code -g {file}:{line}:{col}"),
  );
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await emit(page, id, "\x1b[H\x1b[2J~/notes/todo.txt:4 here\r\n");

  await ctrlClickFirstCell(page);
  await expect
    .poll(() => mock(page, "lastDetached"))
    .toMatchObject({ command: "code", args: ["-g", "/home/test/notes/todo.txt:4:1"] });
  expect(await mock(page, "lastOpenedUrl")).toBeUndefined();
});

test("a path that wraps over several rows opens in full", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  const path = `/${"dir/".repeat(150)}file.ts`;
  await emit(page, id, `\x1b[H\x1b[2J${path}\r\n`);

  await ctrlClickFirstCell(page, /^\/dir\//);
  await expect.poll(() => mock(page, "lastOpenedUrl")).toBe(`file://${path}`);
});

// Claude Code breaks a long path in backticks itself: a newline, then an
// indent, in the same color. A plain line after it must not join.
test("a colored path a TUI broke over rows opens in full", async ({ page }) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  const color = "\x1b[38;2;177;185;249m";
  const head = "/tmp/shots/a-long-fold";
  // To the right edge, so the row ends where the TUI broke it.
  await emit(page, id, `\x1b[H\x1b[2J\x1b[999C\x1b[${head.length - 1}D${color}${head}\x1b[39m\r\n`);
  await emit(page, id, `  ${color}er/units-1280.png\x1b[39m and more\r\n`);
  await emit(page, id, `  ${color}src/other.ts\x1b[39m\r\n`);

  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  // The textarea xterm keeps under the cursor is one cell tall.
  const rowH = (await page.locator(".xterm-helper-textarea").first().boundingBox())!.height;
  await page.mouse.move(box.x + 40, box.y + rowH * 1.5);
  await expect(page.getByText("/tmp/shots/a-long-folder/units-1280.png").last()).toBeVisible();
  await page.keyboard.down(MOD);
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up(MOD);
  await expect
    .poll(() => mock(page, "lastOpenedUrl"))
    .toBe("file:///tmp/shots/a-long-folder/units-1280.png");

  await page.mouse.move(box.x + 40, box.y + rowH * 2.5);
  await expect(page.getByText("src/other.ts").last()).toBeVisible();
});

test("a file the backend says would run is not opened, and the toast says why", async ({
  page,
}) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await page.evaluate(() => {
    (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.openUrlFails =
      "/work/tool would run, not open";
  });
  await emit(page, id, "\x1b[H\x1b[2J~/tool.sh:1 here\r\n");

  await ctrlClickFirstCell(page);
  await expect(page.getByText("/work/tool would run, not open. Set an editor")).toBeVisible();
});

test("a path resolves against the terminal's own folder when the daemon has none", async ({
  page,
}) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await page.evaluate(
    (id) =>
      ((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.terminalCwds = {
        [id]: "",
      }),
    id,
  );
  await emit(page, id, "\x1b[H\x1b[2Jsrc/main.ts:12:3 error\r\n");

  await ctrlClickFirstCell(page);
  await expect.poll(() => mock(page, "lastOpenedUrl")).toBe("file:///home/test/src/main.ts");
});

test("a Markdown path opens in thel's viewer, and with Shift where other files go", async ({
  page,
}) => {
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await page.evaluate(
    (id) =>
      Object.assign((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__, {
        terminalCwds: { [id]: "/work/app" },
        markdown: {
          "/work/app/src/README.md": "# Hello\n\nSee [the guide](../docs/guide.md#start).",
          "/work/app/docs/guide.md": "# Guide",
        },
      }),
    id,
  );
  await emit(page, id, "\x1b[H\x1b[2Jsrc/README.md\r\n");

  await ctrlClickFirstCell(page, /to view, with Shift in the default app$/);
  const view = page.getByTestId("markdown-view");
  await expect(view.getByText("Hello")).toBeVisible();
  expect(await mock(page, "lastOpenedUrl")).toBeUndefined();
  await view.getByRole("link", { name: "the guide" }).click();
  await expect(view.getByText("Guide")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(view).toHaveCount(0);

  const box = (await page.locator(".xterm-screen").first().boundingBox())!;
  await page.mouse.move(box.x + 200, box.y + 200);
  await page.mouse.move(box.x + 4, box.y + 4);
  await expect(page.getByText(/to view, with Shift/).last()).toBeVisible();
  await page.keyboard.down(MOD);
  await page.keyboard.down("Shift");
  await page.mouse.down();
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await page.keyboard.up(MOD);
  await expect.poll(() => mock(page, "lastOpenedUrl")).toBe("file:///work/app/src/README.md");
  await expect(view).toHaveCount(0);
});

test("with panels as tabs, a Markdown path opens in a tab and its links stay there", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.panelsAsTabs", "1"));
  await gotoApp(page, PLATFORM);
  const id = await createSession(page);
  await page.evaluate(
    (id) =>
      Object.assign((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__, {
        terminalCwds: { [id]: "/work/app" },
        markdown: {
          "/work/app/src/README.md": "# Hello\n\nSee [the guide](../docs/guide.md).",
          "/work/app/docs/guide.md": "# Guide",
        },
      }),
    id,
  );
  await emit(page, id, "\x1b[H\x1b[2Jsrc/README.md\r\n");

  await ctrlClickFirstCell(page, /to view/);
  const tabs = page.getByTestId("terminal-tab");
  await expect(tabs.filter({ hasText: "README.md" })).toBeVisible();
  const view = page.locator('[data-view="markdown"]');
  await view.getByRole("link", { name: "the guide" }).click();
  await expect(view.getByText("Guide", { exact: true })).toBeVisible();
  await expect(tabs.filter({ hasText: "guide.md" })).toBeVisible();
  await expect(tabs).toHaveCount(2);
});
