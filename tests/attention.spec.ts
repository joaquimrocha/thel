import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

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

const hasTerminalChannel = (page: Page, id: string) =>
  page.evaluate(
    (terminalId) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: {
            __hasTerminalChannel: (id: string) => boolean;
          };
        }
      ).__TAURI_INTERNALS__.__hasTerminalChannel(terminalId),
    id,
  );

async function waitTerminalListener(page: Page, id: string): Promise<void> {
  await expect.poll(() => hasTerminalChannel(page, id)).toBe(true);
  // TerminalPane and the background daemon listener suppress BEL during the
  // initial reattach replay; a pre-settle bell is dropped, not retried. The
  // channel poll above is satisfied by the pane's channel (same id), so this
  // pause must also cover the listener mounting, the mock prompt arriving, and
  // the 250ms settle window. 350ms flaked on slower machines.
  await page.waitForTimeout(1000);
}

// Bells from a terminal the user never typed into are swallowed as startup
// noise, so a test must engage the terminal with a keystroke before a bell
// can flag it.
async function engageActiveTerminal(page: Page) {
  await page.locator(".xterm").first().click();
  await page.keyboard.type("x");
}

async function createBackgroundSession(page: Page): Promise<string> {
  await createSession(page);
  const firstId = await page
    .getByTestId("terminal-tab")
    .first()
    .getAttribute("data-tab-id");
  await engageActiveTerminal(page);
  await createSession(page);
  await waitTerminalListener(page, firstId!);
  return firstId!;
}

const fireWindow = (page: Page, type: "focus" | "blur") =>
  page.evaluate((t) => window.dispatchEvent(new Event(t)), type);

// The dot on the first (background) session row.
const firstSessionDot = (page: Page) =>
  page.locator("[data-session-list] > div").first().locator(".bg-blue-500");

test("a background terminal's bell shows the blue attention dot", async ({
  page,
}) => {
  await gotoApp(page);
  // Two sessions: the second is active, so the first runs in the background.
  const firstId = await createBackgroundSession(page);

  await emitTerminal(page, firstId, "\x07"); // bell on the background terminal
  await expect(firstSessionDot(page)).toBeVisible();
});

test("disabling the bell toggle suppresses the attention dot", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);

  // Turn off "A program rings the terminal bell" in the Notifications tab.
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  await page
    .getByText("A program rings the terminal bell")
    .click();
  await page.keyboard.press("Escape");

  await emitTerminal(page, firstId, "\x07");
  // Give the deferred bell timer time to (not) fire.
  await page.waitForTimeout(1300);
  await expect(firstSessionDot(page)).toBeHidden();
});

test("an OSC 9 notification flags a background terminal", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);

  // What Claude Code's iterm2/auto channel emits on completion.
  await emitTerminal(page, firstId, "\x1b]9;Task complete\x07");
  await expect(firstSessionDot(page)).toBeVisible();
});

test("a terminal reply does not clear the attention dot", async ({ page }) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);

  await emitTerminal(page, firstId, "\x07");
  await expect(firstSessionDot(page)).toBeVisible();

  // A cursor-position query makes xterm reply via onData (as a multiplexer's probes do).
  // That must not be mistaken for the user attending the terminal.
  await emitTerminal(page, firstId, "\x1b[6n");
  await page.waitForTimeout(100);
  await expect(firstSessionDot(page)).toBeVisible();
});

test("clearing all notifications removes the attention dots", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);

  await emitTerminal(page, firstId, "\x07"); // bell on the background terminal
  await expect(firstSessionDot(page)).toBeVisible();

  // Clearing the notifications panel should also drop the attention dot it flagged.
  await page.getByRole("button", { name: "Notifications" }).click();
  await page.getByRole("button", { name: "Clear all" }).click();
  await expect(firstSessionDot(page)).toHaveCount(0);
});

test("the active terminal's dot survives a window refocus, clears on typing", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page); // single, active+visible terminal
  const activeId = await page
    .getByTestId("terminal-tab")
    .first()
    .getAttribute("data-tab-id");
  await waitTerminalListener(page, activeId!);
  await engageActiveTerminal(page);

  // Bell while the window is unfocused, then refocus. The dot must remain so you
  // can still see which terminal wanted you (regression: the visible terminal's
  // dot was wiped the instant the window regained focus).
  await fireWindow(page, "blur");
  await emitTerminal(page, activeId!, "\x07");
  const dot = firstSessionDot(page);
  await expect(dot).toBeVisible();
  await fireWindow(page, "focus");
  await expect(dot).toBeVisible();

  // Typing into the terminal attends it, which clears the dot.
  await page.locator(".xterm").first().click();
  await page.keyboard.type("x");
  await expect(firstSessionDot(page)).toHaveCount(0);
});

test("clicking the terminal clears its attention dot (no typing needed)", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const activeId = await page
    .getByTestId("terminal-tab")
    .first()
    .getAttribute("data-tab-id");
  await waitTerminalListener(page, activeId!);
  await engageActiveTerminal(page);

  await fireWindow(page, "blur");
  await emitTerminal(page, activeId!, "\x07");
  await expect(firstSessionDot(page)).toBeVisible();
  await fireWindow(page, "focus");
  await expect(firstSessionDot(page)).toBeVisible(); // refocus alone keeps it

  // A click into the terminal attends it, clearing the dot without a keystroke.
  await page.locator(".xterm").first().click();
  await expect(firstSessionDot(page)).toHaveCount(0);
});

test("a session that notifies moves to the top when the setting is on", async ({
  page,
}) => {
  await gotoApp(page);
  const rows = page.locator("[data-session-list] [data-row-id]");
  await createSession(page);
  await createSession(page);
  const middleTerminal = await page
    .getByTestId("terminal-tab")
    .first()
    .getAttribute("data-tab-id");
  await engageActiveTerminal(page);
  await createSession(page);
  await waitTerminalListener(page, middleTerminal!);
  const order = await rows.evaluateAll((els) => els.map((e) => e.getAttribute("data-row-id")));
  expect(order).toHaveLength(3);

  // Off by default: the list stays put.
  await emitTerminal(page, middleTerminal!, "\x1b]9;first\x07");
  await page.waitForTimeout(200);
  await expect(rows.first()).toHaveAttribute("data-row-id", order[0]!);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  await page.getByText("Move a session to the top of the list when it notifies").click();
  await page.keyboard.press("Escape");
  await emitTerminal(page, middleTerminal!, "\x1b]9;second\x07");
  await expect(rows.first()).toHaveAttribute("data-row-id", order[1]!);
  // It slides up from where it was, and so does the one it passed.
  await expect(rows.first()).toHaveCSS("transition", /transform 0\.3s/);
  await expect(rows.nth(1)).toHaveCSS("transition", /transform 0\.3s/);
});

const notifyRuns = (page: Page) =>
  page.evaluate(
    () =>
      ((window as unknown as { __MOCK__: { notifyRuns?: unknown[] } }).__MOCK__
        .notifyRuns ?? []) as { command: string; vars: Record<string, string> }[],
  );

async function setNotifyCommand(page: Page, command: string) {
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  await page.getByLabel("Run a command on each notification").fill(command);
}

test("the notification command runs for a notification while you are away", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);
  await setNotifyCommand(page, 'curl -d "$THEL_BODY" ntfy.sh/t');
  await page.keyboard.press("Escape");

  await fireWindow(page, "blur");
  await emitTerminal(page, firstId, "\x1b]9;Task complete\x07");
  await expect.poll(() => notifyRuns(page)).toHaveLength(1);
  const [run] = await notifyRuns(page);
  expect(run.command).toBe('curl -d "$THEL_BODY" ntfy.sh/t');
  expect(run.vars).toMatchObject({
    THEL_KIND: "message",
    THEL_BODY: "Task complete",
    THEL_TERMINAL: firstId,
    THEL_COUNT: "1",
  });
});

test("the notification command waits while you are at thel in away mode", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);
  await setNotifyCommand(page, "true");
  await page.keyboard.press("Escape");

  await emitTerminal(page, firstId, "\x1b]9;Task complete\x07");
  await expect(firstSessionDot(page)).toBeVisible();
  // Well past the 1.2 s a run waits to merge a burst.
  await page.waitForTimeout(3000);
  expect(await notifyRuns(page)).toHaveLength(0);
});

test("the notification command runs while you are at thel in always mode", async ({
  page,
}) => {
  await gotoApp(page);
  const firstId = await createBackgroundSession(page);
  await setNotifyCommand(page, "true");
  await page.getByRole("radio", { name: "Always" }).click();
  await page.keyboard.press("Escape");

  await emitTerminal(page, firstId, "\x1b]9;Task complete\x07");
  await expect.poll(() => notifyRuns(page)).toHaveLength(1);
});

test("testing the notification command shows how it went", async ({ page }) => {
  await gotoApp(page, { notifyTestError: "exited with status 6: curl: (6) Could not resolve host" });
  await setNotifyCommand(page, "curl -d hi nope.invalid");
  await page.getByRole("button", { name: "Test" }).click();
  await expect(page.getByRole("status")).toHaveText(
    "It exited with status 6: curl: (6) Could not resolve host",
  );
});

test("a successful notification command test says so", async ({ page }) => {
  await gotoApp(page);
  await setNotifyCommand(page, "true");
  await expect(page.getByRole("radio", { name: "When I'm away" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await page.getByRole("button", { name: "Test" }).click();
  await expect(page.getByRole("status")).toHaveText("Ran fine (exit status 0).");
});

test("the away minutes field can be cleared and retyped", async ({ page }) => {
  await gotoApp(page);
  await setNotifyCommand(page, "true");
  const minutes = page.getByLabel("Minutes without input");
  await minutes.fill("");
  await expect(minutes).toHaveValue("");
  await minutes.fill("12");
  await minutes.press("Enter");
  await expect(minutes).toHaveValue("12");
  await minutes.fill("500");
  await minutes.blur();
  await expect(minutes).toHaveValue("120");
});

test("the visual bell flashes the terminal only when turned on", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const id = (await page.getByTestId("terminal-tab").first().getAttribute("data-tab-id"))!;
  await waitTerminalListener(page, id);
  // The flash lasts 200ms, so count the animations it starts.
  await page.evaluate(() => {
    const el = document.querySelector("[data-bell-flash]") as HTMLElement;
    const animate = el.animate.bind(el);
    (window as unknown as { flashes: number }).flashes = 0;
    el.animate = (...args) => {
      (window as unknown as { flashes: number }).flashes++;
      return animate(...args);
    };
  });
  const flashes = () => page.evaluate(() => (window as unknown as { flashes: number }).flashes);

  await emitTerminal(page, id, "\x07");
  await page.waitForTimeout(100);
  expect(await flashes()).toBe(0);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.getByText("Flash the terminal on a bell").click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await emitTerminal(page, id, "\x07");
  await expect.poll(flashes).toBe(1);
});
