import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

async function sessionWithOutput(page: Page, text: string) {
  await gotoApp(page);
  await createSession(page);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(
    (t) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, t),
    text,
  );
}

interface MockWindow {
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __MOCK__: { clipboard?: string };
}

const clipboard = (page: Page) =>
  page.evaluate(() => (window as never as MockWindow).__MOCK__.clipboard);
const hint = (page: Page) => page.locator("[data-copy-mode]");

test("copy mode selects and copies a line with the keyboard", async ({ page }) => {
  // The mock prints "$ " when the session starts, so this lands on row 0.
  await sessionWithOutput(page, "hello world\r\n");

  await page.keyboard.press("Control+Shift+Space");
  await expect(hint(page)).toBeVisible();

  await page.keyboard.press("g"); // top of the buffer
  await page.keyboard.press("Space"); // set the anchor
  await page.keyboard.press("$"); // to the row's last non-blank column
  await page.keyboard.press("y"); // copy and leave

  await expect(hint(page)).toBeHidden();
  expect(await clipboard(page)).toBe("$ hello world");
});

test("copy mode swallows keys instead of typing them", async ({ page }) => {
  await sessionWithOutput(page, "hello\r\n");
  await page.keyboard.press("Control+Shift+Space");
  // 'j' is a motion here, not input; the shell line must not gain a character.
  await page.keyboard.press("j");
  await page.keyboard.press("Escape");
  await expect(hint(page)).toBeHidden();

  await page.keyboard.press("Control+Shift+Space");
  await page.keyboard.press("g");
  await page.keyboard.press("Space");
  await page.keyboard.press("$");
  await page.keyboard.press("Enter");
  expect(await clipboard(page)).toBe("$ hello");
});

test("copy mode picks up the find bar's match, ready to copy", async ({
  page,
}) => {
  await sessionWithOutput(page, "alpha needle omega\r\n");

  await page.keyboard.press("Control+Shift+F");
  await page.keyboard.type("needle");

  // Straight from the query field: the match carries over as the selection.
  await page.keyboard.press("Control+Shift+Space");
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("y");

  await expect(hint(page)).toBeHidden();
  expect(await clipboard(page)).toBe("needle");
});

test("copy mode extends the match instead of starting over", async ({
  page,
}) => {
  await sessionWithOutput(page, "alpha needle omega\r\n");

  await page.keyboard.press("Control+Shift+F");
  await page.keyboard.type("needle");
  await page.keyboard.press("Control+Shift+Space");
  // The cursor sits at the match's end, so a motion grows the selection from
  // there rather than collapsing it.
  await page.keyboard.press("$");
  await page.keyboard.press("y");

  expect(await clipboard(page)).toBe("needle omega");
});

test("find from copy mode lands back in it on the match", async ({ page }) => {
  await sessionWithOutput(page, "alpha beta gamma\r\nbeta delta\r\n");
  await page.keyboard.press("Control+Shift+Space");
  await page.keyboard.press("g");
  await page.keyboard.press("Space"); // start a selection at the top

  await page.keyboard.press("Control+Shift+F");
  const input = page.getByRole("textbox", { name: "Find in terminal output" });
  await expect(input).toBeFocused();
  await input.fill("gamma");
  await page.keyboard.press("Escape");

  await expect(input).toBeHidden();
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Enter");
  expect(await clipboard(page)).toBe("$ alpha beta gamma");
});

test("Escape from find without a match goes back to copy mode as it was", async ({ page }) => {
  await sessionWithOutput(page, "alpha\r\n");
  await page.keyboard.press("Control+Shift+Space");
  await page.keyboard.press("g");
  await page.keyboard.press("Control+Shift+F");
  await page.getByRole("textbox", { name: "Find in terminal output" }).fill("nothing here");
  await page.keyboard.press("Escape");
  await expect(hint(page)).toBeVisible();
  await page.keyboard.press("Space");
  await page.keyboard.press("$");
  await page.keyboard.press("y");
  expect(await clipboard(page)).toBe("$ alpha");
});
