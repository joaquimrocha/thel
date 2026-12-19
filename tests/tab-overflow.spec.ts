import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

const emitTerminal = (page: Page, id: string, data: string) =>
  page.evaluate(
    ([terminalId, d]) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: { __emitTerminalById: (id: string, d: string) => boolean };
        }
      ).__TAURI_INTERNALS__.__emitTerminalById(terminalId as string, d as string),
    [id, data] as const,
  );

const strip = (page: Page) => page.getByTestId("terminal-tab").first().locator("..");
const scrollLeft = (page: Page) => strip(page).evaluate((el) => el.scrollLeft);

async function manyTabs(page: Page) {
  await page.setViewportSize({ width: 800, height: 600 });
  await gotoApp(page);
  await createSession(page);
  // Bells from a terminal nobody typed into are dropped as startup noise.
  await page.locator(".xterm").first().click();
  await page.keyboard.type("x");
  const first = await page.getByTestId("terminal-tab").first().getAttribute("data-tab-id");
  for (let i = 0; i < 10; i++) {
    await page.getByRole("button", { name: "New terminal in this pane" }).first().click({ force: true });
  }
  await expect(page.getByTestId("terminal-tab")).toHaveCount(11);
  return first!;
}

test("a vertical wheel and the edge arrows scroll a full tab strip", async ({ page }) => {
  await manyTabs(page);
  // The new tab, last, is in view, so only the left has hidden tabs.
  await expect(page.getByTestId("tabs-left")).toBeVisible();
  await expect(page.getByTestId("tabs-right")).toBeDisabled();

  const box = (await strip(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  const before = await scrollLeft(page);
  await page.mouse.wheel(0, -300);
  await expect.poll(() => scrollLeft(page)).toBeLessThan(before);
  await expect(page.getByTestId("tabs-right")).toBeEnabled();

  await page.getByTestId("tabs-right").click();
  await expect.poll(() => scrollLeft(page)).toBeGreaterThan(before - 300);
});

test("a hidden tab that needs attention tints the edge arrow blue", async ({ page }) => {
  const first = await manyTabs(page);
  const left = page.getByTestId("tabs-left");
  await expect(left).not.toHaveAttribute("data-state", "attention");

  await page.waitForTimeout(1000);
  await emitTerminal(page, first, "\x07");
  await expect(left).toHaveAttribute("data-state", "attention");

  await left.click();
  await expect(page.locator(`[data-tab-id="${first}"]`)).toBeInViewport({ ratio: 1 });
  await expect(left).toBeDisabled();
});
