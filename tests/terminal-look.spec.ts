import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __AUTOMATION__: {
    termOptions(): Record<
      string,
      {
        style: string;
        blink: boolean;
        font: string;
        lineHeight: number;
        optionIsMeta: boolean;
        minContrast: number;
        background: string;
      }
    >;
  };
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
}

const cursors = (page: Page) =>
  page.evaluate(() =>
    Object.values((window as never as MockWindow).__AUTOMATION__.termOptions()).map(
      ({ style, blink }) => ({ style, blink }),
    ),
  );

test("the cursor settings reshape open terminals and persist", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await expect.poll(() => cursors(page)).toEqual([{ style: "block", blink: true }]);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "bar" }).click();
  await page.getByText("Blink the cursor").click();
  await expect.poll(() => cursors(page)).toEqual([{ style: "bar", blink: false }]);

  await page.reload();
  await expect.poll(() => cursors(page)).toEqual([{ style: "bar", blink: false }]);
});

test("a program's cursor reset goes back to the cursor setting", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Create session" }).click();
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByRole("button", { name: "bar" }).click();
  await page.keyboard.press("Escape");
  const emit = (data: string) =>
    page.evaluate(
      (d) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, d),
      data,
    );
  await emit("\x1b[3 q");
  await expect.poll(() => cursors(page)).toEqual([{ style: "underline", blink: true }]);
  await emit("\x1b[0 q");
  await expect.poll(() => cursors(page)).toEqual([{ style: "bar", blink: true }]);
});

test("the font setting changes open terminals, and blank goes back to the system font", async ({
  page,
}) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const family = () =>
    page.evaluate(
      () => Object.values((window as never as MockWindow).__AUTOMATION__.termOptions())[0].font,
    );
  const system = await family();

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  const field = page.getByLabel("Terminal font");
  await field.fill("Fira Code");
  await field.press("Enter");
  await expect.poll(family).toMatch(/^"Fira Code", /);

  await field.fill("");
  await field.blur();
  await expect.poll(family).toBe(system);
});

test("a color scheme recolors open terminals and the space around them", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const background = () =>
    page.evaluate(
      () =>
        Object.values((window as never as MockWindow).__AUTOMATION__.termOptions())[0]
          .background,
    );
  await expect.poll(background).toBe("#1e1e1e");

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  const colors = page.getByRole("button", { name: "Terminal colors" });
  await expect(colors).toContainText("Adwaita Dark");
  await colors.click();
  await page.getByRole("menuitemcheckbox", { name: "Solarized Light" }).click();
  await expect(colors).toContainText("Solarized Light");
  await expect.poll(background).toBe("#fdf6e3");
  await expect(page.locator("[data-session-layer]").locator("..")).toHaveCSS(
    "background-color",
    "rgb(253, 246, 227)",
  );

  await page.reload();
  await expect.poll(background).toBe("#fdf6e3");
});

test("line spacing stretches open terminals and persists", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const lineHeight = () =>
    page.evaluate(
      () =>
        Object.values((window as never as MockWindow).__AUTOMATION__.termOptions())[0]
          .lineHeight,
    );
  await expect.poll(lineHeight).toBe(1);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await expect(page.getByRole("button", { name: "Decrease line spacing" })).toBeDisabled();
  await page.getByRole("button", { name: "Increase line spacing" }).click();
  await page.getByRole("button", { name: "Increase line spacing" }).click();
  await expect.poll(lineHeight).toBe(1.2);

  await page.reload();
  await expect.poll(lineHeight).toBe(1.2);
});

test("on macOS, Option can be made to send Meta", async ({ page }) => {
  await page.addInitScript(() =>
    Object.defineProperty(navigator, "platform", { get: () => "MacIntel" }),
  );
  await gotoApp(page);
  await page.keyboard.press("Meta+KeyN");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  const meta = () =>
    page.evaluate(
      () =>
        Object.values((window as never as MockWindow).__AUTOMATION__.termOptions())[0]
          .optionIsMeta,
    );
  await expect.poll(meta).toBe(false);

  await page.keyboard.press("Meta+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByText("Use Option as Meta").click();
  await expect.poll(meta).toBe(true);
});

test("the Option setting is not offered off macOS", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await expect(page.getByText("Blink the cursor")).toBeVisible();
  await expect(page.getByText("Use Option as Meta")).toHaveCount(0);
});

test("the contrast setting makes xterm adjust hard-to-read colors", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const ratio = () =>
    page.evaluate(
      () =>
        Object.values((window as never as MockWindow).__AUTOMATION__.termOptions())[0]
          .minContrast,
    );
  await expect.poll(ratio).toBe(4.5);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByText("Adjust text colors that are hard to read").click();
  await expect.poll(ratio).toBe(1);
});
