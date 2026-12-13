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
