import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

// Find bar, per-terminal mute, and the OSC progress bar: all three hang off a
// terminal's tab, so they share a spec.

const emitTerminal = (page: Page, id: string, data: string) =>
  page.evaluate(
    ([terminalId, d]) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: {
            __emitTerminalById: (id: string, d: string) => boolean;
          };
        }
      ).__TAURI_INTERNALS__.__emitTerminalById(
        terminalId as string,
        d as string,
      ),
    [id, data] as const,
  );

const setBusy = (page: Page, id: string, busy: boolean) =>
  page.evaluate(
    ([terminalId, b]) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: {
            __busyTerminalById: (id: string, busy: boolean) => boolean;
          };
        }
      ).__TAURI_INTERNALS__.__busyTerminalById(terminalId as string, b as boolean),
    [id, busy] as const,
  );

async function activeTerminalId(page: Page): Promise<string> {
  const id = await page
    .getByTestId("terminal-tab")
    .first()
    .getAttribute("data-tab-id");
  return id!;
}

const findInput = (page: Page) =>
  page.getByRole("textbox", { name: "Find in terminal output" });

test("find searches the terminal's output and reports a miss", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "the needle is in this haystack\r\n");

  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Shift+F");
  await expect(findInput(page)).toBeFocused();

  await page.keyboard.type("needle");
  await expect(findInput(page)).not.toHaveClass(/text-destructive/);

  // A term that isn't on screen anywhere reads as a miss.
  await findInput(page).fill("nothing-matches-this");
  await expect(findInput(page)).toHaveClass(/text-destructive/);

  await page.keyboard.press("Escape");
  await expect(findInput(page)).toBeHidden();
});

// The shortcut's key event must leave focus in the query field, so a key typed
// right after it, before the next render, can't reach the shell instead.
test("the find shortcut focuses the query before it returns", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const focused = await page.evaluate(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    ta.focus();
    ta.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "F",
        code: "KeyF",
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    return document.activeElement?.getAttribute("aria-label");
  });
  expect(focused).toBe("Find in terminal output");
});

test("find can match case and use a regular expression", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "the needle is in this haystack\r\n");
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Shift+F");
  const miss = /text-destructive/;
  const matchCase = page.getByRole("button", { name: "Match case" });
  const regex = page.getByRole("button", { name: "Use regular expression" });

  await findInput(page).fill("NEEDLE");
  await expect(findInput(page)).not.toHaveClass(miss);
  await matchCase.click();
  await expect(matchCase).toHaveAttribute("aria-pressed", "true");
  await expect(findInput(page)).toHaveClass(miss);
  await findInput(page).press("Alt+KeyC");
  await expect(matchCase).toHaveAttribute("aria-pressed", "false");
  await expect(findInput(page)).not.toHaveClass(miss);

  await findInput(page).fill("ne+dle\\s+is");
  await expect(findInput(page)).toHaveClass(miss);
  await findInput(page).press("Alt+KeyR");
  await expect(regex).toHaveAttribute("aria-pressed", "true");
  await expect(findInput(page)).not.toHaveClass(miss);
  // Half typed, so not a regex yet: a miss, not an error.
  await findInput(page).fill("needle(");
  await expect(findInput(page)).toHaveClass(miss);
});

test("find counts the matches and highlights each one", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "pin one, pin two, pin three\r\n");
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Shift+F");
  const bar = findInput(page).locator("..");

  await findInput(page).fill("pin");
  await expect(bar.getByText(/^\d\/3$/)).toBeVisible();
  // Three highlights, plus the current match's own outline on top of one.
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(4);
  const first = await bar.getByText(/^\d\/3$/).textContent();
  await findInput(page).press("Enter");
  await expect(bar.getByText(/^\d\/3$/)).not.toHaveText(first!);

  await findInput(page).fill("pinned");
  await expect(bar.getByText("0/0")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(0);
});

// The search addon kept the last query's highlights and count when only
// the options changed.
test("toggling a find option recounts the matches", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "pin one, pan two, PIN three\r\n");
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Shift+F");
  const bar = findInput(page).locator("..");

  await findInput(page).fill("p.n");
  await expect(bar.getByText("0/0")).toBeVisible();
  await findInput(page).press("Alt+KeyR");
  await expect(bar.getByText(/^\d\/3$/)).toBeVisible();
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(4);
  await findInput(page).press("Alt+KeyC");
  await expect(bar.getByText(/^\d\/2$/)).toBeVisible();
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(3);
});

test("find says 1000+ past the matches it counts", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "pin\r\n".repeat(1100));
  await page.locator(".xterm").first().click();
  await page.keyboard.press("Control+Shift+F");
  const bar = findInput(page).locator("..");

  await findInput(page).fill("pin");
  await expect(bar.getByText(/^(\d+\/)?1000\+$/)).toBeVisible();
});

test("a tab can be muted and unmuted from its own bell button", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const tab = page.getByTestId("terminal-tab").first();

  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Mute notifications" }).click();

  const unmute = page.getByRole("button", { name: "Unmute notifications" });
  await expect(unmute).toBeVisible();
  await unmute.click();
  await expect(unmute).toBeHidden();
});

test("an OSC 9;4 progress report draws a bar on the tab", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);

  await emitTerminal(page, id, "\x1b]9;4;1;40\x07");
  await expect(page.getByTestId("tab-progress")).toHaveAttribute(
    "data-progress",
    "40",
  );

  await emitTerminal(page, id, "\x1b]9;4;0\x07");
  await expect(page.getByTestId("tab-progress")).toBeHidden();
});

test("a command that ends without clearing its progress loses the bar", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);

  await setBusy(page, id, true);
  await emitTerminal(page, id, "\x1b]9;4;1;60\x07");
  await expect(page.getByTestId("tab-progress")).toBeVisible();

  // Killed mid-run: no 9;4;0 ever arrives, so going idle has to clear it.
  await setBusy(page, id, false);
  await expect(page.getByTestId("tab-progress")).toBeHidden();
});

test("the find field keeps taking focus, however it is opened", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "the needle is in this haystack\r\n");
  const term = page.locator(".xterm").first();

  await term.click();
  await page.keyboard.press("Control+Shift+F");
  await expect(findInput(page)).toBeFocused();

  // Clicking away and asking again refocuses the bar that is already open.
  await term.click();
  await page.keyboard.press("Control+Shift+F");
  await expect(findInput(page)).toBeFocused();

  // Clicking the field itself must reach it, not the xterm canvas beneath.
  await term.click();
  await findInput(page).click();
  await expect(findInput(page)).toBeFocused();

  // And its buttons: the close button ends the bar with one click.
  await page.getByRole("button", { name: "Close find" }).click();
  await expect(findInput(page)).toBeHidden();

  // The right-click menu leaves focus in the field too, despite the menu
  // wanting to hand focus back to its trigger.
  await term.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Find" }).click();
  await expect(findInput(page)).toBeFocused();
  await page.keyboard.type("needle");
  await expect(findInput(page)).toHaveValue("needle");
});

test("the find bar survives a trip to another tab", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const term = page.locator(".xterm").first();

  await term.click();
  await page.keyboard.press("Control+Shift+F");
  await page.keyboard.type("needle");

  // A second tab, then back: the bar and its query are still there. The
  // shortcut has to come from the terminal, since app shortcuts stay out of
  // the way while a text field has the keyboard.
  await term.click();
  await page.keyboard.press("Control+Shift+T");
  await expect(page.getByTestId("terminal-tab")).toHaveCount(2);
  await page.getByTestId("terminal-tab").first().click();
  await expect(findInput(page)).toHaveValue("needle");
});

test("a tab's menu closes the other terminals in its pane", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const tabs = page.locator('[data-testid="terminal-tab"]');
  const newTerminal = page.getByRole("button", { name: "New terminal in this pane" }).first();
  await newTerminal.click({ force: true });
  await newTerminal.click({ force: true });
  await expect(tabs).toHaveCount(3);

  await tabs.nth(1).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close others" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "This closes the other 2 terminals in this pane.",
  );
  await page.getByRole("button", { name: "Close others" }).click();
  await expect(tabs).toHaveCount(1);

  await tabs.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Close others" })).toHaveCount(0);
});

test("a tab's menu closes the terminals to its right", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const tabs = page.locator('[data-testid="terminal-tab"]');
  const newTerminal = page.getByRole("button", { name: "New terminal in this pane" }).first();
  await newTerminal.click({ force: true });
  await newTerminal.click({ force: true });
  await expect(tabs).toHaveCount(3);
  const first = await tabs.nth(0).textContent();

  await tabs.nth(0).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close to the right" }).click();
  await expect(page.getByRole("dialog")).toContainText(
    "This closes the 2 terminals to the right of this one.",
  );
  await page.getByRole("button", { name: "Close to the right" }).click();
  await expect(tabs).toHaveCount(1);
  await expect(tabs).toHaveText(first!);

  await tabs.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Close to the right" })).toHaveCount(0);
});

test("a tab's menu copies or opens the folder its terminal is in now", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const tab = page.locator('[data-testid="terminal-tab"]');
  const id = (await tab.getAttribute("data-tab-id"))!;
  await page.evaluate(
    (t) => ((window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.terminalCwds = { [t]: "/srv/my app" }),
    id,
  );
  const mock = () =>
    page.evaluate(() => (window as unknown as { __MOCK__: { clipboard?: string; lastOpenedUrl?: string } }).__MOCK__);

  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy folder path" }).click();
  await expect.poll(async () => (await mock()).clipboard).toBe("/srv/my app");

  await tab.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open folder" }).click();
  await expect.poll(async () => (await mock()).lastOpenedUrl).toBe("file:///srv/my%20app");
});

test("the palette runs a terminal's own actions on the active terminal", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = await activeTerminalId(page);
  await emitTerminal(page, id, "\r\nhello from the build\r\n");
  const palette = page.getByPlaceholder("Type a command or search sessions...");

  await page.keyboard.press("Control+Shift+P");
  await palette.fill("copy all output");
  await page.getByRole("option", { name: /Copy all output/ }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __MOCK__: { clipboard?: string } }).__MOCK__.clipboard,
      ),
    )
    .toContain("hello from the build");

  await page.keyboard.press("Control+Shift+P");
  await palette.fill("find in terminal output");
  await page.getByRole("option", { name: /Find in terminal output/ }).click();
  await expect(findInput(page)).toBeFocused();
});
