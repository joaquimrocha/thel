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

test("a notification plays the chime, at the volume set, unless turned off", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __chimes: number[] };
    w.__chimes = [];
    // The volume of each chime started, from the gain it goes through.
    const connect = AudioNode.prototype.connect;
    AudioBufferSourceNode.prototype.start = function (this: AudioBufferSourceNode & { __gain?: number }) {
      w.__chimes.push(Math.round((this.__gain ?? -1) * 100) / 100);
    };
    AudioNode.prototype.connect = function (this: AudioNode, to: AudioNode, ...rest: number[]) {
      if (this instanceof AudioBufferSourceNode && to instanceof GainNode)
        (this as AudioBufferSourceNode & { __gain?: number }).__gain = to.gain.value;
      return (connect as (...a: unknown[]) => AudioNode).call(this, to, ...rest);
    } as typeof connect;
  });
  const chimes = () => page.evaluate(() => (window as unknown as { __chimes: number[] }).__chimes);
  await gotoApp(page);
  await createSession(page);
  const background = await page.getByTestId("terminal-tab").first().getAttribute("data-tab-id");
  await engageActiveTerminal(page);
  await createSession(page);
  await waitTerminalListener(page, background!);

  await emitTerminal(page, background!, "\x1b]9;first\x07");
  await expect.poll(chimes).toEqual([0.6]);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  await page.getByText("Play a chime for each notification").click();
  await expect(page.getByLabel("Chime volume")).toHaveCount(0);
  await page.keyboard.press("Escape");
  // Past the gap that folds a burst into one chime.
  await page.waitForTimeout(2100);
  await emitTerminal(page, background!, "\x1b]9;second\x07");
  await page.waitForTimeout(300);
  expect(await chimes()).toEqual([0.6]);
});

test("a question and a bell play the attention chime, also right after another chime", async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __played: string[] };
    w.__played = [];
    const names = new WeakMap<ArrayBuffer, string>();
    const sounds = new WeakMap<AudioBuffer, string>();
    const read = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const data = await read.call(this);
      names.set(data, this.url.includes("chime-attention") ? "attention" : "done");
      return data;
    };
    const decode = AudioContext.prototype.decodeAudioData;
    AudioContext.prototype.decodeAudioData = async function (data: ArrayBuffer) {
      const name = names.get(data)!;
      const sound = await decode.call(this, data);
      sounds.set(sound, name);
      return sound;
    };
    AudioBufferSourceNode.prototype.start = function () {
      w.__played.push(sounds.get(this.buffer!)!);
    };
  });
  const played = () => page.evaluate(() => (window as unknown as { __played: string[] }).__played.slice().sort());
  await gotoApp(page);
  await createSession(page);
  const background = (await page.getByTestId("terminal-tab").first().getAttribute("data-tab-id"))!;
  await engageActiveTerminal(page);
  await createSession(page);
  await waitTerminalListener(page, background);

  await emitTerminal(page, background, "\x07");
  await expect.poll(played).toEqual(["attention"]);
  await page.waitForTimeout(2100);
  await page.evaluate((id) => {
    const mock = (window as unknown as { __TAURI_INTERNALS__: { __agentNotifyById: (i: string, e: string, m: string) => void } })
      .__TAURI_INTERNALS__;
    mock.__agentNotifyById(id, "finished", "");
    mock.__agentNotifyById(id, "asking", "Needs permission");
    mock.__agentNotifyById(id, "asking", "Asks a question");
  }, background);
  await expect.poll(played).toEqual(["attention", "attention", "done"]);
  // The second question came too soon after the first to play again.
  await page.waitForTimeout(300);
  expect(await played()).toHaveLength(3);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Notifications" }).click();
  const preview = page.getByRole("button", { name: "Play the chime for questions and bells" });
  await preview.click();
  await preview.click();
  await expect.poll(async () => (await played()).length).toBe(5);
});

test("an agent's hooks tell a finished turn from a question", async ({ page }) => {
  const hook = (id: string, event: string, message: string) =>
    page.evaluate(
      ([i, e, m]) =>
        (
          window as unknown as {
            __TAURI_INTERNALS__: { __agentNotifyById: (id: string, event: string, message: string) => boolean };
          }
        ).__TAURI_INTERNALS__.__agentNotifyById(i, e, m),
      [id, event, message] as const,
    );
  await gotoApp(page);
  const id = await createBackgroundSession(page);
  await hook(id, "asking", "Asks a question");
  await hook(id, "finished", "Finished");
  await expect(firstSessionDot(page)).toBeVisible();
  await page.getByRole("button", { name: "Notifications" }).click();
  const list = page.getByRole("dialog");
  await expect(list.getByText("Asks a question")).toBeVisible();
  await expect(list.getByText("Finished")).toBeVisible();
});

test("the window tells the page what a tab that wants attention asks", async ({ page }) => {
  await gotoApp(page);
  const id = await createBackgroundSession(page);
  await page.evaluate(
    (i) =>
      (window as unknown as { __TAURI_INTERNALS__: { __agentNotifyById: (id: string, event: string, message: string) => boolean } }).__TAURI_INTERNALS__.__agentNotifyById(
        i,
        "asking",
        "Needs permission for Bash",
      ),
    id,
  );
  type Tab = { id: string; asks?: { text: string; at: number } };
  const asks = () =>
    page.evaluate(
      (i) =>
        (window as unknown as { __MOCK__: { windowReport?: { sessions: { groups: { tabs: Tab[] }[] }[] } } }).__MOCK__.windowReport?.sessions
          .flatMap((s) => s.groups.flatMap((g) => g.tabs))
          .find((t) => t.id === i)?.asks?.text,
      id,
    );
  await expect.poll(asks).toBe("Needs permission for Bash");
});
