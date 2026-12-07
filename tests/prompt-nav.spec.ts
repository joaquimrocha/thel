import { test, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

interface MockWindow {
  __MOCK__: { clipboard?: string };
  __TAURI_INTERNALS__: { __emitTerminal(index: number, data: string): void };
  __AUTOMATION__: {
    terminals(): Record<string, string>;
    viewportTops(): Record<string, number>;
  };
}

const lines = (tag: string) =>
  Array.from({ length: 80 }, (_, i) => `${tag} ${i}\r\n`).join("");

async function terminalWithPrompts(page: Page, output: string) {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+N");
  const create = page.getByRole("button", { name: "Create session" });
  await expect(create).toBeEnabled();
  await create.click();
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
  await page.evaluate(
    (t) => (window as never as MockWindow).__TAURI_INTERNALS__.__emitTerminal(0, t),
    output,
  );
  // xterm parses a long write over several frames, so a shortcut pressed
  // at once could act on half of it. A full-screen program's screen has no
  // such last line to wait for.
  if (output.includes("\x1b[?1049h")) return;
  const last = output.replace(/\x1b\][^\x07]*\x07/g, "").trimEnd().split("\r\n").pop()!;
  await expect
    .poll(() =>
      page.evaluate(
        (l) => (Object.values((window as never as MockWindow).__AUTOMATION__.terminals())[0] ?? "").trimEnd().endsWith(l),
        last,
      ),
    )
    .toBe(true);
}

const topLine = (page: Page) =>
  page.evaluate(() => {
    const a = (window as never as MockWindow).__AUTOMATION__;
    const [id, text] = Object.entries(a.terminals())[0];
    return text.split("\n")[a.viewportTops()[id]];
  });

const mark = (name: string) => `\x1b]133;A\x07${name}\r\n`;

test("the prompt shortcuts walk the marked prompts", async ({ page }) => {
  await terminalWithPrompts(
    page,
    mark("first") + lines("a") + mark("second") + lines("b") + mark("third") + lines("c"),
  );

  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect.poll(() => topLine(page)).toBe("third");
  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect.poll(() => topLine(page)).toBe("second");
  await page.keyboard.press("Control+Shift+ArrowDown");
  await expect.poll(() => topLine(page)).toBe("third");
  await page.keyboard.press("Control+Shift+ArrowDown");
  await expect.poll(() => topLine(page)).toMatch(/^c \d+$/);
});

test("the prompt shortcuts say when the shell marks no prompts", async ({ page }) => {
  await terminalWithPrompts(page, lines("a"));
  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect(page.getByText("No prompts to jump to.", { exact: false })).toBeVisible();
});

test("the shortcuts do nothing without prompt marks", async ({ page }) => {
  await terminalWithPrompts(page, lines("a"));
  const before = await topLine(page);
  await page.keyboard.press("Control+Shift+ArrowUp");
  expect(await topLine(page)).toBe(before);
});

test("Home and End shortcuts jump to the ends of the scrollback", async ({ page }) => {
  await terminalWithPrompts(page, "start\r\n" + lines("a"));
  const bottom = await topLine(page);
  // The mock shell's prompt comes first, so the top line ends with it.
  expect(bottom).not.toMatch(/start$/);

  await page.keyboard.press("Control+Shift+Home");
  await expect.poll(() => topLine(page)).toMatch(/start$/);
  await page.keyboard.press("Control+Shift+End");
  await expect.poll(() => topLine(page)).toBe(bottom);
});

const clipboard = (page: Page) =>
  page.evaluate(() => (window as never as MockWindow).__MOCK__.clipboard ?? "");

test("the last command's output is copied from its OSC 133 marks", async ({ page }) => {
  const prompt = "\x1b]133;A\x07$ ";
  const run = (cmd: string, out: string) => `${prompt}${cmd}\r\n\x1b]133;C\x07${out}`;
  await terminalWithPrompts(
    page,
    run("ls", "old.txt\r\n") + run("make", "built a\r\nbuilt b\r\n") + prompt,
  );
  await page.keyboard.press("Control+Alt+Shift+O");
  await expect.poll(() => clipboard(page)).toBe("built a\nbuilt b");
});

test("copying the output of a command that printed nothing says so", async ({ page }) => {
  const prompt = "\x1b]133;A\x07$ ";
  await terminalWithPrompts(page, `${prompt}cd /tmp\r\n\x1b]133;C\x07${prompt}`);
  await page.keyboard.press("Control+Alt+Shift+O");
  await expect(page.getByText("The last command printed nothing.")).toBeVisible();
});

test("copying the last output says so without prompt marks", async ({ page }) => {
  await terminalWithPrompts(page, lines("a"));
  await page.keyboard.press("Control+Alt+Shift+O");
  await expect(page.getByText(/No command output to copy/)).toBeVisible();
  expect(await clipboard(page)).toBe("");
});

test("a finished command's prompt shows its exit status", async ({ page }) => {
  const prompt = "\x1b]133;A\x07$ ";
  const done = (code: number) => `\x1b]133;D;${code}\x07`;
  await terminalWithPrompts(
    page,
    `${prompt}true\r\n\x1b]133;C\x07${done(0)}${prompt}false\r\n\x1b]133;C\x07${done(1)}${prompt}`,
  );
  await expect(page.locator(".xterm-decoration[data-exit='0']")).toHaveAttribute("title", "Succeeded");
  await expect(page.locator(".xterm-decoration[data-exit='1']")).toHaveAttribute(
    "title",
    "Failed with exit status 1",
  );
  await expect(page.locator(".xterm-decoration[data-exit]")).toHaveCount(2);
});

test("scrolling into a command's output pins its prompt at the top", async ({ page }) => {
  const prompt = "\x1b]133;A\x07$ ";
  await terminalWithPrompts(
    page,
    `\r\n${prompt}make\r\n${lines("build")}${prompt}ls\r\n${lines("file")}${prompt}`,
  );
  const sticky = page.locator("[data-sticky-command]");
  await expect(sticky).toHaveCount(0);

  await page.keyboard.press("Control+Shift+Home");
  await expect(sticky).toHaveCount(0);
  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, 600);
  await expect(sticky).toHaveText("$ make");

  await sticky.click();
  await expect.poll(() => topLine(page)).toBe("$ make");
  await expect(sticky).toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
});

// Jumping to a prompt put it on the top row, under the pinned prompt of the
// command before it, and each click on the pinned line went one command back.
test("a prompt on the top row is not covered by an older one", async ({ page }) => {
  const prompt = "\x1b]133;A\x07$ ";
  await terminalWithPrompts(
    page,
    `\r\n${prompt}make\r\n${lines("build")}${prompt}ls\r\n${lines("file")}${prompt}`,
  );
  const sticky = page.locator("[data-sticky-command]");
  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect.poll(() => topLine(page)).toBe("$ ls");
  await expect(sticky).toHaveCount(0);

  await page.mouse.move(600, 300);
  await page.mouse.wheel(0, 100);
  await expect(sticky).toHaveText("$ ls");
  await sticky.click();
  await expect.poll(() => topLine(page)).toBe("$ ls");
  await expect(sticky).toHaveCount(0);
});

test("in a full-screen program the prompt shortcuts reach the program", async ({ page }) => {
  await terminalWithPrompts(page, mark("first") + lines("a") + "\x1b[?1049h");
  await page.keyboard.press("Control+Shift+ArrowUp");
  // xterm encodes Ctrl+Shift+Up as CSI 1;6A.
  await expect
    .poll(() => page.evaluate(() => (window as never as { __MOCK__: { writes?: string[] } }).__MOCK__.writes ?? []))
    .toContain("\x1b[1;6A");
});

test("a bookmarked line is a stop for the prompt shortcuts", async ({ page }) => {
  await terminalWithPrompts(page, lines("a"));
  await page.keyboard.press("Control+Shift+Home");
  const box = (await page.locator(".xterm-screen").boundingBox())!;
  const rows = await page.evaluate(
    () =>
      Object.values(
        (window as never as { __AUTOMATION__: { termOptions(): Record<string, { rows: number }> } })
          .__AUTOMATION__.termOptions(),
      )[0].rows,
  );
  await page.mouse.click(box.x + 40, box.y + (box.height / rows) * 5.5, { button: "right" });
  await page.getByRole("menuitem", { name: "Bookmark this line" }).click();
  await expect(page.locator(".xterm-decoration[data-bookmark]")).toHaveCount(1);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();

  await page.keyboard.press("Control+Shift+End");
  await page.keyboard.press("Control+Shift+ArrowUp");
  await expect.poll(() => topLine(page)).toBe("a 5");

  await page.mouse.click(box.x + 40, box.y + (box.height / rows) * 0.5, { button: "right" });
  await page.getByRole("menuitem", { name: "Remove bookmark" }).click();
  await expect(page.locator(".xterm-decoration[data-bookmark]")).toHaveCount(0);
});

test("the bookmark shortcut toggles the cursor's line", async ({ page }) => {
  await terminalWithPrompts(page, lines("a"));
  await page.keyboard.press("Control+Alt+Shift+M");
  await expect(page.locator(".xterm-decoration[data-bookmark]")).toHaveCount(1);
  await page.keyboard.press("Control+Alt+Shift+M");
  await expect(page.locator(".xterm-decoration[data-bookmark]")).toHaveCount(0);
});
