import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const emit = (page: Page, data: string) =>
  page.evaluate(
    (d) => (window as unknown as { __TAURI_INTERNALS__: { __emitTerminal: (i: number, d: string) => void } }).__TAURI_INTERNALS__.__emitTerminal(0, d),
    data,
  );

/** How many pixels of the terminal's image layer are `rgb`. */
const pixels = (page: Page, rgb: number[]) =>
  page.evaluate((rgb) => {
    const layer = document.querySelector<HTMLCanvasElement>(".xterm-image-layer");
    if (!layer?.width) return 0;
    const { data } = layer.getContext("2d")!.getImageData(0, 0, layer.width, layer.height);
    let n = 0;
    for (let i = 0; i < data.length; i += 4)
      if (data[i + 3] === 255 && rgb.every((v, k) => Math.abs(data[i + k] - v) < 3)) n++;
    return n;
  }, rgb);

test("a terminal shows sixel and iTerm2 images", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await expect(page.locator(".xterm-screen").first()).toBeVisible();

  // 60 x 12 red pixels: two bands of full columns.
  await emit(page, '\x1bPq"1;1;60;12#1;2;100;0;0#1!60~-#1!60~\x1b\\');
  await expect.poll(() => pixels(page, [255, 0, 0])).toBe(60 * 12);

  const png = await page.evaluate(() => {
    const c = document.createElement("canvas");
    c.width = c.height = 20;
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "rgb(0,0,255)";
    ctx.fillRect(0, 0, 20, 20);
    return c.toDataURL("image/png").split(",")[1];
  });
  const size = Buffer.from(png, "base64").length;
  await emit(page, `\r\n\r\n\x1b]1337;File=inline=1;size=${size}:${png}\x07`);
  await expect.poll(() => pixels(page, [0, 0, 255])).toBe(20 * 20);
});
