import { test, gotoApp, expect } from "./app";

// Switching sessions unmounts one session's panes and mounts the other's. The
// WebGL glyph atlas is shared by every terminal with the same font config, and
// is rebuilt (then re-rasterized glyph by glyph) once its last owner goes. A
// switch must hand it over to the new panes instead.
const SESSIONS = 2;
const SWITCHES = 10;

function seedLayout() {
  const term = (id: string) => ({ id, title: "shell", command: "bash", args: [] });
  const sessions = Array.from({ length: SESSIONS }, (_, i) => ({
    id: `s${i}`,
    name: `session ${i}`,
    groups: [
      { id: `g${i}a`, activeTerminalId: `t${i}-0`, terminals: [term(`t${i}-0`)] },
      { id: `g${i}b`, activeTerminalId: `t${i}-1`, terminals: [term(`t${i}-1`)] },
    ],
    layout: {
      t: "split",
      dir: "row",
      children: [
        { t: "leaf", group: `g${i}a` },
        { t: "leaf", group: `g${i}b` },
      ],
    },
    activeGroupId: `g${i}a`,
  }));
  return { activeSessionId: "s0", sessions };
}

// xterm's WebGL atlas draws glyphs on a 2D canvas it reads back often; count
// those to count atlases built.
function countAtlases() {
  const w = window as unknown as { __atlases: number };
  w.__atlases = 0;
  const getContext = HTMLCanvasElement.prototype.getContext;
  HTMLCanvasElement.prototype.getContext = function (
    this: HTMLCanvasElement,
    type: string,
    opts?: CanvasRenderingContext2DSettings,
  ) {
    if (type === "2d" && opts?.willReadFrequently) w.__atlases++;
    return (getContext as (t: string, o?: unknown) => RenderingContext | null).call(this, type, opts);
  } as typeof getContext;
}

test(`${SWITCHES} session switches keep the glyph atlas`, async ({ page }) => {
  test.setTimeout(60_000);
  await page.addInitScript(countAtlases);
  await page.addInitScript((layout) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  }, seedLayout());
  await gotoApp(page, { snapshotBytes: 64 * 1024 });
  await expect(page.locator(`[data-terminal-pane="t0-1"] .xterm`)).toBeVisible();
  const atlases = () =>
    page.evaluate(() => (window as unknown as { __atlases: number }).__atlases);
  // WebGL attaches a beat after the pane mounts.
  await expect.poll(atlases).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  const before = await atlases();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const taskMs = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "TaskDuration")!.value * 1000;
  };
  const t0 = await taskMs();
  for (let k = 0; k < SWITCHES; k++) {
    const s = (k + 1) % SESSIONS;
    await page.getByText(`session ${s}`, { exact: true }).click();
    await expect(page.locator(`[data-terminal-pane="t${s}-0"] .xterm`)).toBeVisible();
    await expect(page.locator(`[data-terminal-pane="t${s}-1"] .xterm`)).toBeVisible();
    await page.waitForTimeout(300);
  }
  const spent = (await taskMs()) - t0;
  const built = (await atlases()) - before;
  console.log(
    `[switch-bench] ${SWITCHES} switches: ${spent.toFixed(0)}ms main thread, ${built} atlases built`,
  );
  expect(built).toBe(0);
});
