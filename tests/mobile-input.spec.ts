import { test, expect, devices, type Page } from "@playwright/test";

// The phone page on a touch screen, with thel's server faked: the overview
// has nothing in it and each terminal socket records what the page sends.
test.use({ ...devices["Pixel 5"], defaultBrowserType: undefined });

async function openTerminal(page: Page) {
  await page.addInitScript(() => {
    // Without WebGL the terminal draws its rows as text the tests can read.
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, id: string, ...rest: unknown[]) {
      return id === "webgl2" ? null : getContext.call(this, id, ...rest);
    } as typeof getContext;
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
          (w as unknown as { __text: (s: string) => void }).__text = (s) => this.onmessage?.({ data: s });
        }, 0);
      }
      send(d: unknown) {
        if (d instanceof Uint8Array) w.__sent.push(decoder.decode(d));
        else ((w as unknown as { __texts?: string[] }).__texts ??= []).push(d as string);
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

const boxText = (page: Page) =>
  page.evaluate(() => (document.querySelector(".xterm-helper-textarea") as HTMLTextAreaElement).value);

test("a key bar key mid-word starts the keyboard's next word afresh", async ({ page }) => {
  await openTerminal(page);
  await androidType(page, [{ value: "l" }, { value: "ls" }]);
  await page.getByRole("button", { name: "Tab" }).click();
  expect(await boxText(page)).toBe("");
  await androidType(page, [{ value: "c" }, { value: "cd", end: true }]);
  expect(await sent(page)).toBe("ls\tcd");
});

test("starting the next word afresh sends no focus reports", async ({ page }) => {
  await openTerminal(page);
  await page.evaluate(() => (window as unknown as { __out: (s: string) => void }).__out("\x1b[?1004h"));
  await androidType(page, [{ value: "l" }, { value: "ls" }]);
  await page.getByRole("button", { name: "Tab" }).click();
  await androidType(page, [{ value: "c" }, { value: "cd", end: true }]);
  // xterm reports the focus once, when the program turns reports on.
  expect(JSON.stringify(await sent(page))).toBe(JSON.stringify("\x1b[Ils\tcd"));
});

test("a letter typed with Ctrl leaves the keyboard's box empty", async ({ page }) => {
  await openTerminal(page);
  await page.getByRole("button", { name: "Ctrl" }).click();
  await androidType(page, [{ value: "c", end: true }]);
  expect(await sent(page)).toBe("\x03");
  expect(await boxText(page)).toBe("");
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

  // Mid-drag, the screen follows the finger by less than a row.
  await page.waitForTimeout(300);
  const shift = await page.evaluate(async (px) => {
    const el = document.querySelector<HTMLElement>(".xterm-screen")!;
    const at = (y: number) => [new Touch({ identifier: 1, target: el, clientX: 100, clientY: y, pageX: 100, pageY: y })];
    const send = (type: string, y: number) =>
      el.dispatchEvent(new TouchEvent(type, { touches: at(y), changedTouches: at(y), bubbles: true, cancelable: true }));
    send("touchstart", 400);
    // The first move only sets where the drag starts.
    send("touchmove", 400);
    send("touchmove", 400 + px);
    await new Promise(requestAnimationFrame);
    return new DOMMatrix(getComputedStyle(el).transform).m42;
  }, Math.round(row / 3));
  expect(shift).toBeCloseTo(Math.round(row / 3) - row, 0);

  await page.getByRole("button", { name: "Jump to the latest output" }).click();
  await expect(page.locator(".xterm-rows")).toContainText("working");
  await expect(page.getByRole("button", { name: "Jump to the latest output" })).toHaveCount(0);
});

test("a fling never shows the terminal a row back", async ({ page }) => {
  await openTerminal(page);
  await expect(page.locator(".xterm-rows")).toContainText("line 199");
  const back = await page.evaluate(async () => {
    const el = document.querySelector<HTMLElement>(".xterm-screen")!;
    const rows = document.querySelector(".xterm-rows")!;
    const h = el.clientHeight / rows.children.length;
    // How far down the buffer the screen shows, in pixels.
    const pos = () =>
      Number(/line (\d+)/.exec(rows.children[0].textContent!)?.[1]) * h - new DOMMatrix(getComputedStyle(el).transform).m42;
    const seen: number[] = [];
    let on = true;
    const sample = () => {
      // After the frame's callbacks, so as it is painted.
      setTimeout(() => seen.push(pos()), 0);
      if (on) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    const at = (y: number) => [new Touch({ identifier: 1, target: el, clientX: 100, clientY: y, pageX: 100, pageY: y })];
    const send = (type: string, y: number) =>
      el.dispatchEvent(new TouchEvent(type, { touches: type === "touchend" ? [] : at(y), changedTouches: at(y), bubbles: true, cancelable: true }));
    send("touchstart", 200);
    for (let i = 0; i <= 6; i++) {
      send("touchmove", 200 + i * 20);
      await new Promise((r) => setTimeout(r, 16));
    }
    send("touchend", 320);
    await new Promise((r) => setTimeout(r, 1500));
    on = false;
    return seen.filter((p, i) => i > 0 && p > seen[i - 1] + 0.5).length;
  });
  expect(back).toBe(0);
});

test("a tap on the terminal brings the keyboard back", async ({ page }) => {
  await openTerminal(page);
  const focused = await page.evaluate(async () => {
    const box = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
    box.blur();
    const el = document.querySelector(".xterm-screen")!;
    const at = [new Touch({ identifier: 1, target: el, clientX: 100, clientY: 300, pageX: 100, pageY: 300 })];
    el.dispatchEvent(new TouchEvent("touchstart", { touches: at, changedTouches: at, bubbles: true, cancelable: true }));
    el.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: at, bubbles: true, cancelable: true }));
    return document.activeElement === box;
  });
  expect(focused).toBe(true);
});

// Putting the keyboard away leaves the text box focused, where a plain
// focus() would do nothing. The tap has to focus it afresh, in the shell's
// screen and in a full-screen program's.
test("a tap brings back a keyboard put away while the terminal kept focus", async ({ page }) => {
  await openTerminal(page);
  const tap = () =>
    page.evaluate(() => {
      const box = document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea")!;
      let refocused = false;
      box.addEventListener("blur", () => box.addEventListener("focus", () => (refocused = true), { once: true }), {
        once: true,
      });
      const el = document.querySelector(".xterm-screen")!;
      const at = [new Touch({ identifier: 1, target: el, clientX: 100, clientY: 300, pageX: 100, pageY: 300 })];
      el.dispatchEvent(new TouchEvent("touchstart", { touches: at, changedTouches: at, bubbles: true, cancelable: true }));
      el.dispatchEvent(new TouchEvent("touchend", { touches: [], changedTouches: at, bubbles: true, cancelable: true }));
      return refocused && document.activeElement === box;
    });
  expect(await tap()).toBe(true);
  await page.evaluate(() => (window as unknown as { __out: (s: string) => void }).__out("\x1b[?1049h"));
  // A touch right after the first tap's settling would count as stopping a fling.
  await page.waitForTimeout(300);
  expect(await tap()).toBe(true);
});

test("the image button sends the picked image for the terminal", async ({ page }) => {
  await openTerminal(page);
  const uploads: { url: string; size: number }[] = [];
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [{ id: "s1", name: "work", group: null, layout: { type: "leaf", groupId: "g" }, groups: [{ id: "g", active: "abc", tabs: [{ id: "abc", name: "claude", state: "live" }] }] }],
  };
  await page.unroute("**/api/**");
  await page.route("**/api/**", (r) => {
    if (r.request().url().includes("/api/upload/")) {
      uploads.push({ url: new URL(r.request().url()).pathname, size: r.request().postDataBuffer()?.length ?? 0 });
      return r.fulfill({ status: 204 });
    }
    return r.fulfill({ json: { windows: [win], running: [{ id: "abc", title: "claude", busy: true }] } });
  });
  const button = page.getByRole("button", { name: "Send an image" });
  await expect(button).toBeVisible({ timeout: 6000 });
  const picker = page.waitForEvent("filechooser");
  await button.click();
  await (await picker).setFiles({ name: "shot.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]) });
  await expect.poll(() => uploads).toEqual([{ url: "/api/upload/s1/abc", size: 7 }]);
});

test("the top of the page lists the tabs that need you, with what they ask", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.key", "k"));
  const tab = (id: string, name: string, dot: string, asks?: object) => ({ id, name, state: "live", dot, asks });
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [
      { id: "s1", name: "api", group: null, layout: { type: "leaf", groupId: "g1" }, groups: [{ id: "g1", active: "a", tabs: [tab("a", "claude", "attention", { text: "Asks a question", at: Date.now() - 120000 })] }] },
      { id: "s2", name: "web", group: null, layout: { type: "leaf", groupId: "g2" }, groups: [{ id: "g2", active: "b", tabs: [tab("b", "vim", "busy")] }] },
    ],
  };
  await page.route("**/api/**", (r) => r.fulfill({ json: { windows: [win], running: [{ id: "a", title: "claude", busy: false }, { id: "b", title: "vim", busy: true }] } }));
  await page.goto("/mobile.html");
  const needs = page.getByRole("region", { name: "Needs you" });
  await expect(needs.getByRole("button")).toHaveCount(1);
  await expect(needs.getByText("Asks a question, 2m ago")).toBeVisible();
  await needs.getByRole("button").click();
  await expect(page).toHaveURL(/#\/t\/a$/);
});

test("a session on another machine shows with its machine, and its terminal opens", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.key", "k"));
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [{ id: "s1", name: "work", machine: "mac", group: null, layout: { t: "leaf", group: "g" }, groups: [{ id: "g", active: "m1", tabs: [{ id: "m1", name: "claude", state: "live" }] }] }],
  };
  await page.route("**/api/**", (r) => r.fulfill({ json: { windows: [win], running: [] } }));
  await page.goto("/mobile.html");
  const row = page.getByRole("button").filter({ hasText: "work" });
  await expect(row.locator("[data-machine]")).toHaveText("mac");
  await row.click();
  const tab = page.getByRole("link").filter({ hasText: "claude" });
  await expect(tab.getByRole("img", { name: "Not started" })).toHaveCount(0);
  await tab.click();
  await expect(page).toHaveURL(/#\/t\/m1$/);
  await expect(page.getByRole("button", { name: "Send an image" })).toHaveCount(0);
});

test("a broken address shows the page's top instead of failing", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.key", "k"));
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [{ id: "s1", name: "api", group: null, layout: { type: "leaf", groupId: "g" }, groups: [{ id: "g", active: "a", tabs: [{ id: "a", name: "claude", state: "live" }] }] }],
  };
  await page.route("**/api/**", (r) => r.fulfill({ json: { windows: [win], running: [{ id: "a", title: "claude", busy: false }] } }));
  await page.goto("/mobile.html#/s/%E0");
  await expect(page.getByText("api", { exact: true })).toBeVisible();
});

test("a session's Notes screen edits its notes through thel, and keeps an edit made there", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.key", "k"));
  let note = "plan:\n";
  let refuse = false;
  const win = {
    profile: { id: "p", name: "Default" },
    profiles: [{ id: "p", name: "Default" }],
    sessions: [{ id: "s1", name: "work", group: null, layout: { type: "leaf", groupId: "g" }, groups: [{ id: "g", active: "abc", tabs: [{ id: "abc", name: "claude", state: "live" }] }] }],
  };
  await page.route("**/api/**", (r) => {
    const url = new URL(r.request().url());
    if (url.pathname === "/api/notes/s1") return r.fulfill({ json: { text: note } });
    if (url.pathname === "/api/action") {
      const a = r.request().postDataJSON() as { text: string; base: string };
      if (refuse) note = "changed in thel";
      else if (a.base === note) note = a.text;
      return r.fulfill({ status: 204 });
    }
    return r.fulfill({ json: { windows: [win], running: [{ id: "abc", title: "claude", busy: false }] } });
  });
  await page.goto("/mobile.html#/s/s1");
  await page.getByRole("button", { name: "Session menu" }).click();
  await expect(page.getByRole("dialog").getByRole("button", { name: "New session" })).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Notes" }).click();
  const box = page.getByRole("textbox", { name: "Notes" });
  await expect(box).toHaveValue("plan:\n");
  await box.fill("plan:\n- ship it\n");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect(note).toBe("plan:\n- ship it\n");

  refuse = true;
  await box.fill("mine");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText(/changed in thel meanwhile/)).toBeVisible();
  await expect(box).toHaveValue("mine");
  refuse = false;
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("Saved.")).toBeVisible();
  expect(note).toBe("mine");
});

test("Ctrl+W deletes a word in the terminal and never closes the page", async ({ page }) => {
  await openTerminal(page);
  await page.keyboard.press("Control+w");
  await expect.poll(() => sent(page)).toContain("\x17");
  const stopped = await page.evaluate(() => {
    (document.activeElement as HTMLElement).blur();
    const e = new KeyboardEvent("keydown", { key: "w", ctrlKey: true, bubbles: true, cancelable: true });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  });
  expect(stopped).toBe(true);
  const asks = await page.evaluate(() => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  });
  expect(asks).toBe(true);
});

test("a terminal sized for another screen says so, and the page takes it back", async ({ page }) => {
  await openTerminal(page);
  const texts = () => page.evaluate(() => ((window as unknown as { __texts?: string[] }).__texts ?? []).filter((t) => t.includes("use")));
  await page.evaluate(() => (window as unknown as { __text: (s: string) => void }).__text('{"fits":false}'));
  await expect(page.getByText("Sized for another screen")).toBeVisible();
  await page.getByRole("button", { name: "Use this size" }).click();
  await expect.poll(texts).toEqual(['{"use":true}']);
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect.poll(texts).toHaveLength(2);
  await page.evaluate(() => (window as unknown as { __text: (s: string) => void }).__text('{"fits":true}'));
  await expect(page.getByText("Sized for another screen")).toHaveCount(0);
});
