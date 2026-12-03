import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __TAURI_INTERNALS__: {
    __emitTerminalById: (id: string, d: string) => boolean;
    __busyTerminalById: (id: string, busy: boolean) => boolean;
  };
}

const emit = (page: Page, id: string, data: string) =>
  page.evaluate(
    ([i, d]) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminalById(i, d),
    [id, data] as const,
  );

const column = (page: Page, name: string) =>
  page.getByRole("dialog", { name: "Status board" }).getByRole("region", { name });

async function renameSession(page: Page, index: number, name: string) {
  await page.locator("[data-session-list] [data-row-id]").nth(index).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Settings" }).click();
  const dialog = page.getByRole("dialog", { name: "Session Settings" });
  await dialog.getByRole("textbox").first().fill(name);
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

test("the board sorts sessions by state and jumps to the one picked", async ({ page }) => {
  await gotoApp(page);
  const asking = await createSession(page);
  const working = await createSession(page);
  await createSession(page);
  await renameSession(page, 0, "asking");
  await renameSession(page, 1, "working");
  await renameSession(page, 2, "resting");
  // Past the listeners' attach and their replay gate.
  await page.waitForTimeout(1000);
  await emit(page, asking, "\x1b]9;Review the plan\x07");
  // Working means busy and printing: the daemon repeats busy as a heartbeat,
  // and each one is judged by how recent the output is.
  const beat = () =>
    page
      .evaluate((id) => {
        const t = (window as never as MockWindow).__TAURI_INTERNALS__;
        t.__emitTerminalById(id, "compiling\r\n");
        t.__busyTerminalById(id, true);
      }, working)
      .catch(() => {});
  const print = setInterval(() => void beat(), 200);

  try {
    await page.keyboard.press("Control+Shift+A");
    await expect(column(page, "Needs you").getByRole("button")).toHaveCount(1);
    await expect(column(page, "Needs you")).toContainText("asking");
    await expect(column(page, "Needs you")).toContainText("Review the plan");
    await expect(column(page, "Working").getByRole("button")).toHaveText(/working/);
    await expect(column(page, "Idle").getByRole("button")).toHaveText(/resting/);

    // The card that needs the user has the focus; arrows reach the others.
    await expect(column(page, "Needs you").getByRole("button")).toBeFocused();
    await page.keyboard.press("ArrowRight");
    await expect(column(page, "Working").getByRole("button")).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("Enter");
  } finally {
    clearInterval(print);
  }
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("active-session-name")).toHaveText("asking");
});

test("an empty board says so, and the shortcut closes it again", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+A");
  const board = page.getByRole("dialog", { name: "Status board" });
  await expect(board.getByText("Nothing is waiting for you.")).toBeVisible();
  await expect(board.getByText("Nothing is working.")).toBeVisible();
  await page.keyboard.press("Control+Shift+A");
  await expect(board).toHaveCount(0);
});
