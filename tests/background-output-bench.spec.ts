import { test, gotoApp, expect } from "./app";

// A background tab streaming a build log mounts no xterm: its listener only
// scans the output for titles, notifications and activity. Logs what that scan
// costs the main thread for about 20 MB.
const CHUNKS = 1400;

test(`${CHUNKS} output chunks into a background tab`, async ({ page }) => {
  test.setTimeout(120_000);
  const term = (id: string) => ({ id, title: "shell", command: "bash", args: [] });
  await page.addInitScript((layout) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  }, {
    activeSessionId: "s0",
    sessions: [
      {
        id: "s0",
        name: "s",
        groups: [{ id: "g0", activeTerminalId: "t0", terminals: [term("t0"), term("t1")] }],
        layout: { t: "leaf", group: "g0" },
        activeGroupId: "g0",
      },
    ],
  });
  await gotoApp(page);
  await expect(page.locator(".xterm").first()).toBeVisible();
  type Mock = {
    __TAURI_INTERNALS__: {
      __hasTerminalChannel: (id: string) => boolean;
      __emitTerminalById: (id: string, data: string) => boolean;
    };
    __chunks: string[];
  };
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as Mock).__TAURI_INTERNALS__.__hasTerminalChannel("t1"),
      ),
    )
    .toBeTruthy();
  const bytes = await page.evaluate((n) => {
    const out: string[] = [];
    let line = 1;
    for (let k = 0; k < n; k++) {
      let s = "";
      while (s.length < 14000) s += `\x1b[32m${line++}\x1b[0m compiling crate foo v1.0\r\n`;
      out.push(s);
    }
    (window as unknown as Mock).__chunks = out;
    return out.reduce((a, s) => a + s.length, 0);
  }, CHUNKS);

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const taskMs = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "TaskDuration")!.value * 1000;
  };
  const before = await taskMs();
  await page.evaluate(async () => {
    const m = window as unknown as Mock;
    for (let k = 0; k < m.__chunks.length; k++) {
      m.__TAURI_INTERNALS__.__emitTerminalById("t1", m.__chunks[k]);
      if (k % 50 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  });
  console.log(
    `[background-output-bench] ${(bytes / 1e6).toFixed(1)} MB: ${((await taskMs()) - before).toFixed(0)}ms main thread`,
  );
  await expect(page.locator(".xterm")).toHaveCount(1);
});
