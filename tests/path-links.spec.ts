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
  await emit(page, id, "\x1b[H\x1b[2J~/notes/todo.md:4 here\r\n");

  await ctrlClickFirstCell(page);
  await expect
    .poll(() => mock(page, "lastDetached"))
    .toMatchObject({ command: "code", args: ["-g", "/home/test/notes/todo.md:4:1"] });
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
