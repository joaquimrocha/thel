import { test, gotoApp, expect } from "./app";

// Work the app repeats on a timer or on every frame must not scale with what
// the user isn't looking at, or repeat what changed nothing.

const term = (id: string) => ({ id, title: "shell", command: "bash", args: [] });

function session(i: number, terminals: ReturnType<typeof term>[], extra = {}) {
  return {
    id: `s${i}`,
    name: `session ${i}`,
    groups: [{ id: `g${i}`, activeTerminalId: terminals[0].id, terminals }],
    layout: { t: "leaf", group: `g${i}` },
    activeGroupId: `g${i}`,
    ...extra,
  };
}

// Records each `cmd` invoke's args under window.__calls, from now on.
async function recordCalls(page: import("@playwright/test").Page, cmd: string) {
  await page.evaluate((cmd) => {
    const w = window as unknown as Record<string, unknown>;
    const m = w.__TAURI_INTERNALS__ as { invoke: (c: string, a: unknown, o: unknown) => unknown };
    const calls: unknown[] = [];
    w.__calls = calls;
    const invoke = m.invoke;
    m.invoke = (c, a, o) => {
      if (c === cmd) calls.push(a);
      return invoke(c, a, o);
    };
  }, cmd);
}

const calls = <T>(page: import("@playwright/test").Page) =>
  page.evaluate(() => (window as unknown as { __calls: T[] }).__calls);

test("a window drag sends a resize only when the terminal's size changes", async ({
  page,
}) => {
  await page.addInitScript((layout) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  }, { activeSessionId: "s0", sessions: [session(0, [term("t0")])] });
  await gotoApp(page);
  await expect(page.locator(".xterm").first()).toBeVisible();
  await recordCalls(page, "resize_session");

  // One pixel a frame: most frames leave the cell grid as it was.
  const FRAMES = 100;
  for (let w = 1200; w < 1200 + FRAMES; w++) {
    await page.setViewportSize({ width: w, height: 800 });
    await page.evaluate(
      () => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))),
    );
  }
  const sizes = (await calls<{ cols: number; rows: number }>(page)).map(
    (a) => `${a.cols}x${a.rows}`,
  );
  console.log(`[resize] ${FRAMES} frames: ${sizes.length} resize calls`);
  expect(sizes.length).toBeGreaterThan(0);
  expect(sizes.length).toBeLessThan(FRAMES / 2);
  sizes.forEach((s, i) => expect(s, `call ${i}`).not.toBe(sizes[i - 1]));
});

test("the git refresh tick asks only about the active session", async ({ page }) => {
  const root = "/home/u/repo";
  await page.addInitScript((layout) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  }, {
    activeSessionId: "s0",
    sessions: [0, 1, 2].map((i) => session(i, [term(`t${i}`)], { cwd: `${root}/d${i}` })),
  });
  await gotoApp(page, { git: { root, branch: "main" } });
  await expect(page.locator(".xterm").first()).toBeVisible();
  await recordCalls(page, "git_info");

  // The tick runs every 5 s.
  await expect
    .poll(() => calls<{ cwd: string }>(page).then((c) => c.length), { timeout: 8000 })
    .toBeGreaterThan(0);
  const cwds = (await calls<{ cwd: string }>(page)).map((a) => a.cwd);
  expect(new Set(cwds)).toEqual(new Set([`${root}/d0`]));
});
