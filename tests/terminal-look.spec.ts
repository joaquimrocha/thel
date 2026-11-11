import { test, gotoApp, expect } from "./app";

interface MockWindow {
  __AUTOMATION__: {
    termOptions(): Record<string, { font: string }>;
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
