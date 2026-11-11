import { test, gotoApp, expect } from "./app";

interface MockWindow {
  __AUTOMATION__: {
    termOptions(): Record<
      string,
      { font: string; background: string }
    >;
  };
}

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
