import { test, expect, devices, type Page } from "@playwright/test";

// The phone page on a touch screen, with thel's server faked: the overview
// has nothing in it and each terminal socket records what the page sends.
test.use({ ...devices["Pixel 5"], defaultBrowserType: undefined });

async function openTerminal(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("thel.key", "k");
    const w = window as unknown as { __sent: string[]; WebSocket: unknown };
    w.__sent = [];
    const decoder = new TextDecoder();
    const encoder = new TextEncoder();
    w.WebSocket = class {
      static OPEN = 1;
      readyState = 0;
      binaryType = "";
      onopen?: () => void;
      onmessage?: (e: unknown) => void;
      onclose?: () => void;
      constructor() {
        setTimeout(() => {
          this.readyState = 1;
          this.onopen?.();
          const lines = Array.from({ length: 200 }, (_, i) => `line ${i}\r\n`).join("");
          this.onmessage?.({ data: encoder.encode(lines).buffer });
          (w as unknown as { __out: (s: string) => void }).__out = (s) => this.onmessage?.({ data: encoder.encode(s).buffer });
        }, 0);
      }
      send(d: unknown) {
        if (d instanceof Uint8Array) w.__sent.push(decoder.decode(d));
      }
      close() {}
    };
  });
  await page.route("**/api/**", (r) => r.fulfill({ json: { windows: [], running: [] } }));
  await page.goto("/mobile.html#/t/abc");
  await expect(page.locator(".xterm-helper-textarea")).toHaveCount(1);
  await page.evaluate(() => (document.querySelector(".xterm-helper-textarea") as HTMLTextAreaElement).focus());
}

const sent = (page: Page) => page.evaluate(() => (window as unknown as { __sent: string[] }).__sent.join(""));

// What Gboard does for each letter of a word: a keydown with key code 229,
// the composition growing in the text box, then a keyup. The word's
// composition ends when it is done, here with a picked suggestion.
async function androidType(page: Page, steps: { value: string; type?: string; end?: boolean }[]) {
  await page.evaluate((steps) => {
    const box = document.querySelector(".xterm-helper-textarea") as HTMLTextAreaElement;
    const key = (type: string) => {
      const e = new KeyboardEvent(type, { key: "Unidentified", bubbles: true, cancelable: true });
      Object.defineProperty(e, "keyCode", { value: 229 });
      box.dispatchEvent(e);
    };
    let composing = false;
    for (const s of steps) {
      key("keydown");
      if (!composing) {
        box.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true, data: "" }));
        composing = true;
      }
      box.value = s.value;
      box.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: s.type ?? "insertCompositionText" }));
      if (s.end) {
        box.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: s.value }));
        composing = false;
      }
      key("keyup");
    }
  }, steps);
  // xterm reads the text box on a timer after a key code 229.
  await page.waitForTimeout(50);
}

test("each key typed on an Android keyboard goes out once", async ({ page }) => {
  await openTerminal(page);
  await androidType(page, [{ value: "l" }, { value: "ls" }, { value: "ls", end: true }]);
  expect(await sent(page)).toBe("ls");
});

test("a picked suggestion replaces the word once", async ({ page }) => {
  await openTerminal(page);
  await androidType(page, [{ value: "gti" }, { value: "git ", type: "insertReplacementText", end: true }]);
  expect(await sent(page)).toBe("gti\x7f\x7fit ");
});

test("a key with a key code, as from a hardware keyboard, goes out once", async ({ page }) => {
  await openTerminal(page);
  await page.keyboard.type("pwd");
  await page.keyboard.press("Enter");
  await androidType(page, [{ value: "c" }, { value: "cd", end: true }]);
  expect(await sent(page)).toBe("pwd\rcd");
});

// Drags one finger over the terminal by `dy` px, + up, in `steps` moves.
async function drag(page: Page, dy: number, steps: number) {
  await page.evaluate(
    async ([dy, steps]) => {
      const el = document.querySelector(".xterm-screen")!;
      const at = (y: number) => [new Touch({ identifier: 1, target: el, clientX: 100, clientY: y, pageX: 100, pageY: y })];
      const send = (type: string, y: number) =>
        el.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : at(y), changedTouches: at(y), bubbles: true, cancelable: true }));
      send("touchstart", 400);
      for (let i = 1; i <= steps; i++) {
        send("touchmove", 400 - (dy * i) / steps);
        await new Promise((r) => setTimeout(r, 30));
      }
      // A pause before lifting, so the swipe doesn't fling.
      await new Promise((r) => setTimeout(r, 200));
      send("touchend", 400 - dy);
    },
    [dy, steps],
  );
}

// The number of the "line N" at the top of the screen.
const topLine = (page: Page) =>
  page.evaluate(() => Number(/line (\d+)/.exec(document.querySelector(".xterm-rows")!.children[0].textContent!)?.[1]));

test("a slow drag scrolls the terminal as far as the finger moved, while output comes", async ({ page }) => {
  await openTerminal(page);
  await expect(page.locator(".xterm-rows")).toContainText("line 199");
  const row = await page.evaluate(
    () => document.querySelector(".xterm-screen")!.clientHeight / document.querySelector(".xterm-rows")!.children.length,
  );
  await drag(page, -row * 20, 4);
  const from = await topLine(page);
  // Each new line repaints, which xterm.js's own touch scrolling took as a
  // reason to round its position to a whole row.
  await page.evaluate(() => {
    let n = 0;
    setInterval(() => (window as unknown as { __out: (s: string) => void }).__out(`working ${n++}\r\n`), 20);
  });
  // 2 px a move, far below half a row, as a slow finger gives.
  await drag(page, -row * 6, Math.ceil((row * 6) / 2));
  expect(await topLine(page)).toBe(from - 6);

  await page.getByRole("button", { name: "Jump to the latest output" }).click();
  await expect(page.locator(".xterm-rows")).toContainText("working");
  await expect(page.getByRole("button", { name: "Jump to the latest output" })).toHaveCount(0);
});
