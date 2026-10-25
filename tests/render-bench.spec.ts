import { test, gotoApp, expect } from "./app";

// A background tab retitling itself, as an agent's spinner title does several
// times a second, must not re-render the sidebar, the tab strips, the panes or
// the listeners: none of them draw that title.
const SESSIONS = 6;
const TABS = 4;
const N = 300;

function seedLayout() {
  const sessions = Array.from({ length: SESSIONS }, (_, i) => {
    const terminals = Array.from({ length: TABS }, (_, j) => ({
      id: `t${i}-${j}`,
      title: "shell",
      command: "bash",
      args: [],
    }));
    return {
      id: `s${i}`,
      name: `session ${i}`,
      groups: [{ id: `g${i}`, activeTerminalId: `t${i}-0`, terminals }],
      layout: { t: "leaf", group: `g${i}` },
      activeGroupId: `g${i}`,
    };
  });
  return { activeSessionId: "s0", sessions };
}

// Counts function-component renders by name through the devtools hook React
// looks for at load. A fiber rendered when its props or state object changed
// since the last commit that showed it.
function countRenders() {
  const seen = new WeakMap<object, { p: unknown; s: unknown }>();
  const counts: Record<string, number> = {};
  type Fiber = {
    tag: number;
    type: { displayName?: string; name?: string; type?: unknown; render?: unknown } | null;
    memoizedProps: unknown;
    memoizedState: unknown;
    alternate: Fiber | null;
    child: Fiber | null;
    sibling: Fiber | null;
  };
  const walk = (f: Fiber | null) => {
    for (; f; f = f.sibling) {
      // Function, forwardRef, memo and simple memo components.
      if ([0, 11, 14, 15].includes(f.tag)) {
        const rec = seen.get(f) ?? (f.alternate ? seen.get(f.alternate) : undefined);
        if (!rec || rec.p !== f.memoizedProps || rec.s !== f.memoizedState) {
          const t = (f.type?.type ?? f.type?.render ?? f.type) as Fiber["type"];
          const name = t?.displayName || t?.name || "?";
          counts[name] = (counts[name] ?? 0) + 1;
          const r = { p: f.memoizedProps, s: f.memoizedState };
          seen.set(f, r);
          if (f.alternate) seen.set(f.alternate, r);
        }
      }
      walk(f.child);
    }
  };
  const w = window as unknown as Record<string, unknown>;
  w.__renders = counts;
  const renderers = new Map();
  w.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
    supportsFiber: true,
    renderers,
    inject: (r: unknown) => (renderers.set(1, r), 1),
    onScheduleFiberRoot: () => {},
    onCommitFiberRoot: (_id: number, root: { current: Fiber }) => walk(root.current.child),
    onCommitFiberUnmount: () => {},
    onPostCommitFiberRoot: () => {},
    checkDCE: () => {},
  };
}

test("a background tab's title churn re-renders nothing it isn't drawn in", async ({
  page,
}) => {
  await page.addInitScript((layout) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  }, seedLayout());
  await page.addInitScript(countRenders);
  await gotoApp(page);
  await expect(page.locator(".xterm").first()).toBeVisible();
  type Mock = {
    __TAURI_INTERNALS__: {
      __hasTerminalChannel: (id: string) => boolean;
      __emitTerminalById: (id: string, data: string) => boolean;
    };
    __renders: Record<string, number>;
  };
  await expect
    .poll(() =>
      page.evaluate(() =>
        (window as unknown as Mock).__TAURI_INTERNALS__.__hasTerminalChannel("t3-2"),
      ),
    )
    .toBeTruthy();

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const taskMs = async () => {
    const { metrics } = await cdp.send("Performance.getMetrics");
    return metrics.find((m) => m.name === "TaskDuration")!.value * 1000;
  };
  await page.evaluate(() => {
    const c = (window as unknown as Mock).__renders;
    for (const k in c) delete c[k];
  });
  const before = await taskMs();
  await page.evaluate(async (n) => {
    const m = window as unknown as Mock;
    for (let i = 0; i < n; i++) {
      m.__TAURI_INTERNALS__.__emitTerminalById("t3-2", `\x1b]0;${"⠂⠐⠠⠄"[i % 4]} working\x07`);
      await new Promise((r) => requestAnimationFrame(() => setTimeout(r, 0)));
    }
  }, N);
  const spent = (await taskMs()) - before;
  const renders = await page.evaluate(() => (window as unknown as Mock).__renders);
  console.log(
    `[render-bench] ${N} background title changes: ${spent.toFixed(0)}ms main thread`,
    renders,
  );
  for (const name of [
    "SessionSidebar",
    "SessionRow",
    "TerminalTabs",
    "TerminalPane",
    "CommandPalette",
    "TerminalArea",
    "DaemonBackgroundListeners",
    "DaemonTerminalListener",
  ])
    expect(renders[name] ?? 0, name).toBe(0);
});
