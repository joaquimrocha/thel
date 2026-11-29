import { test, gotoApp, expect, createSession } from "./app";
import type { Page, CDPSession } from "@playwright/test";

// Frontend memory-leak probes. Each scenario measures the JS heap (after a
// forced GC via CDP) at two checkpoints with identical work between them: a
// leak grows linearly with the work, clean memory plateaus. The Rust daemon is
// not covered here (its buffers are capped in daemon.rs: MAX_SCROLLBACK_BYTES).

async function gcHeapMB(page: Page, cdp: CDPSession): Promise<number> {
  // Let xterm drain its write queue before measuring.
  await page.waitForTimeout(400);
  await cdp.send("HeapProfiler.collectGarbage");
  await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await cdp.send("Performance.getMetrics");
  const used = metrics.find((m) => m.name === "JSHeapUsedSize")?.value ?? 0;
  return used / (1024 * 1024);
}

async function newCdp(page: Page): Promise<CDPSession> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  return cdp;
}

/** Push ~`kb` KB of output into the visible (mounted) terminal, in-page. */
function pump(page: Page, kb: number) {
  return page.evaluate(async (kb) => {
    const t = (window as unknown as Record<string, any>).__TAURI_INTERNALS__;
    const panes = document.querySelectorAll("[data-terminal-pane]");
    const id = panes[panes.length - 1]?.getAttribute("data-terminal-pane");
    if (!id) throw new Error("no mounted terminal pane");
    const line = "output from a long-running process 0123456789abcdef\r\n";
    const chunk = line.repeat(20); // ~1 KB
    for (let i = 0; i < kb; i++) {
      if (!t.__emitTerminalById(id, chunk))
        throw new Error(`no channel for terminal ${id}`);
      if (i % 64 === 0) await new Promise((r) => setTimeout(r, 0));
    }
  }, kb);
}

const tabs = (page: Page) => page.getByTestId("terminal-tab");

test("long-running session: heap plateaus while output streams", async ({
  page,
}) => {
  await gotoApp(page);
  const cdp = await newCdp(page);
  await createSession(page);

  // Warm up (JIT, xterm buffers reach steady state), then baseline.
  await pump(page, 1024);
  const base = await gcHeapMB(page, cdp);

  await pump(page, 4096); // ~4 MB of output
  const h1 = await gcHeapMB(page, cdp);
  await pump(page, 4096); // same again
  const h2 = await gcHeapMB(page, cdp);

  console.log(
    `[memory] long-running: base ${base.toFixed(1)} MB, +4MB out ${h1.toFixed(1)} MB, +8MB out ${h2.toFixed(1)} MB`,
  );
  // Scrollback is capped (2000 lines), so equal extra output must not add
  // equal extra heap.
  expect(h2 - h1).toBeLessThan(4);
});

test("tab churn: open/pump/close terminals returns memory", async ({ page }) => {
  test.setTimeout(180_000);
  await gotoApp(page);
  const cdp = await newCdp(page);
  await createSession(page);

  const cycle = async () => {
    await page.keyboard.press("Control+Shift+T");
    await expect(tabs(page)).toHaveCount(2);
    await pump(page, 256);
    await page.keyboard.press("Control+Shift+W");
    await expect(tabs(page)).toHaveCount(1);
  };

  for (let i = 0; i < 5; i++) await cycle(); // warm-up
  const h1 = await gcHeapMB(page, cdp);
  const CYCLES = Number(process.env.MEM_CYCLES) || 15;
  for (let i = 0; i < CYCLES; i++) await cycle();
  const h2 = await gcHeapMB(page, cdp);

  const perCycleKB = ((h2 - h1) * 1024) / CYCLES;
  console.log(
    `[memory] tab churn: ${h1.toFixed(1)} -> ${h2.toFixed(1)} MB over ${CYCLES} cycles (${perCycleKB.toFixed(0)} KB/cycle)`,
  );
  // Only the visible terminal's xterm stays mounted.
  await expect(page.locator(".xterm")).toHaveCount(1);
  // A leaked xterm Terminal (scrollback + renderer) costs ~1MB+/cycle.
  expect(perCycleKB).toBeLessThan(250);
});

// Close the only session via the shortcut, accepting the confirm dialog. The
// menus have their own probe; this one measures the session.
async function closeActiveSession(page: Page) {
  await page.keyboard.press("Control+Alt+Shift+W");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Close session" })
    .click();
  await expect(page.getByText("No sessions open.")).toBeVisible();
}

test("session churn: create/close plain sessions returns memory", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await gotoApp(page);
  const cdp = await newCdp(page);

  const cycle = async () => {
    await createSession(page);
    await pump(page, 256);
    await closeActiveSession(page);
  };

  for (let i = 0; i < 3; i++) await cycle(); // warm-up
  const h1 = await gcHeapMB(page, cdp);
  const CYCLES = Number(process.env.MEM_CYCLES) || 10;
  for (let i = 0; i < CYCLES; i++) await cycle();
  const h2 = await gcHeapMB(page, cdp);

  const perCycleKB = ((h2 - h1) * 1024) / CYCLES;
  console.log(
    `[memory] session churn: ${h1.toFixed(1)} -> ${h2.toFixed(1)} MB over ${CYCLES} cycles (${perCycleKB.toFixed(0)} KB/cycle)`,
  );
  expect(perCycleKB).toBeLessThan(250);
});

test("worktree session churn: create/close worktree sessions returns memory", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await gotoApp(page, {
    git: {
      root: "/home/test",
      branch: "main",
      branches: ["main", "dev"],
      worktrees: [{ path: "/home/test", branch: "main", is_main: true }],
    },
    // Closing reports the session dir as a linked worktree, exercising the
    // remove-worktree offer in the close dialog (left unchecked).
    worktreeInfo: { is_linked: true, path: "/wt", main: "/home/test" },
  });
  const cdp = await newCdp(page);

  let n = 0;
  const cycle = async () => {
    await page.keyboard.press("Control+Shift+N");
    await page.getByRole("tab", { name: "Create Worktree" }).click();
    await page.getByPlaceholder("my-new-branch").fill(`bench-${n++}`);
    await page.getByRole("button", { name: "Create session" }).click();
    await expect(page.locator(".xterm").first()).toBeVisible();
    await pump(page, 256);
    await closeActiveSession(page);
  };

  for (let i = 0; i < 3; i++) await cycle(); // warm-up
  const h1 = await gcHeapMB(page, cdp);
  const CYCLES = Number(process.env.MEM_CYCLES) || 10;
  for (let i = 0; i < CYCLES; i++) await cycle();
  const h2 = await gcHeapMB(page, cdp);

  const perCycleKB = ((h2 - h1) * 1024) / CYCLES;
  console.log(
    `[memory] worktree churn: ${h1.toFixed(1)} -> ${h2.toFixed(1)} MB over ${CYCLES} cycles (${perCycleKB.toFixed(0)} KB/cycle)`,
  );
  // CI measures 240 to 265 KB a cycle, about 20 KB apart from run to run.
  expect(perCycleKB).toBeLessThan(300);
});

test("launcher churn: launching an app via a launcher stays clean", async ({
  page,
}) => {
  test.setTimeout(180_000);
  await gotoApp(page);
  const cdp = await newCdp(page);
  await createSession(page);

  // Create a launcher that runs a command ("an app").
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Launchers…").click();
  await page.getByRole("button", { name: "Create launcher…" }).click();
  await page.getByPlaceholder("e.g. Claude").fill("AppSim");
  await page.getByPlaceholder(/empty = shell/).fill("appsim --serve");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  // Just after the editor (a dialog stacked on the list) closes, Radix doesn't
  // yet count the list as the top layer and ignores an Escape, leaving the list
  // up where the palette can't open over it. Retry until it closes.
  await expect(async () => {
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0, { timeout: 200 });
  }).toPass();
  await expect(tabs(page)).toHaveCount(1);

  const cycle = async () => {
    await page.keyboard.press("Control+Shift+P");
    await page.getByText("AppSim in current session").click();
    await expect(tabs(page)).toHaveCount(2);
    await pump(page, 256);
    await page.keyboard.press("Control+Shift+W");
    await expect(tabs(page)).toHaveCount(1);
  };

  for (let i = 0; i < 3; i++) await cycle(); // warm-up
  const h1 = await gcHeapMB(page, cdp);
  const CYCLES = Number(process.env.MEM_CYCLES) || 10;
  for (let i = 0; i < CYCLES; i++) await cycle();
  const h2 = await gcHeapMB(page, cdp);

  const perCycleKB = ((h2 - h1) * 1024) / CYCLES;
  console.log(
    `[memory] launcher churn: ${h1.toFixed(1)} -> ${h2.toFixed(1)} MB over ${CYCLES} cycles (${perCycleKB.toFixed(0)} KB/cycle)`,
  );
  expect(perCycleKB).toBeLessThan(250);
});
