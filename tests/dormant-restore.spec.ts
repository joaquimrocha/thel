import { test, gotoApp, expect, createSession } from "./app";
import type { BrowserContext, Page } from "@playwright/test";

const spawned = (page: Page) =>
  page.evaluate(() =>
    Object.keys(((window as never as { __MOCK__: { spawns?: object } }).__MOCK__.spawns ?? {})),
  );

test("a fresh daemon starts only the terminals on screen", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await expect(again.locator("[data-terminal-pane] .xterm")).toBeVisible();
  // Past the background listeners' start.
  await again.waitForTimeout(1000);
  expect(await spawned(again)).toEqual([second]);
  const rows = again.locator("[data-session-list] [data-row-id]");
  await expect(rows).toHaveCount(1);
  const inactive = again.getByRole("button", { name: /^Inactive\s*1$/ });
  await expect(inactive).toHaveAttribute("aria-expanded", "false");
  await inactive.click();
  await expect(rows.nth(1).getByRole("img", { name: "Not started" })).toBeVisible();

  await rows.nth(1).click();
  await expect.poll(() => spawned(again)).toEqual([second, first]);
  await expect(again.getByRole("img", { name: "Not started" })).toHaveCount(0);
  await expect(again.getByRole("button", { name: /^Inactive/ })).toHaveCount(0);
});

test("a daemon that kept running reattaches every terminal", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again);
  await expect.poll(() => spawned(again).then((ids) => ids.sort())).toEqual([first, second].sort());
});

test("a launcher set to start on restore starts its terminals at once", async ({
  page,
  context,
}) => {
  await gotoApp(page);
  const shown = await createSession(page);
  const waiting = await createSession(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Launchers…").click();
  await page.getByRole("button", { name: "Create launcher…" }).click();
  await page.getByPlaceholder("e.g. Claude").fill("server");
  await page.getByPlaceholder(/empty = shell/).fill("npm run dev");
  await page.getByRole("switch", { name: "Start on restore" }).click();
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("button", { name: "Set as default" }).click();
  await page.keyboard.press("Escape");
  const server = await createSession(page);
  await page.locator("[data-session-list] [data-row-id]").first().click();
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await expect.poll(() => spawned(again).then((ids) => ids.sort())).toEqual(
    [shown, server].sort(),
  );
  await again.waitForTimeout(500);
  expect(await spawned(again)).not.toContain(waiting);
});

test("the phone page starts a terminal that waits to be shown, without showing it", async ({ page, context }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  await page.waitForTimeout(500);
  await page.goto("about:blank");

  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await again.waitForTimeout(1000);
  expect(await spawned(again)).toEqual([second]);

  const emit = (ids: string[]) =>
    again.evaluate(
      (p) =>
        (
          window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }
        ).__TAURI_INTERNALS__.__emitEvent("phone-start-terminals", p),
      ids,
    );
  await emit(["not-a-terminal-here"]);
  await emit([first]);
  await expect.poll(() => spawned(again)).toEqual([second, first]);
  await expect(again.getByRole("img", { name: "Not started" })).toHaveCount(0);
  await expect(again.locator(`[data-terminal-pane="${first}"]`)).toHaveCount(0);
  await expect(again.locator(`[data-terminal-pane="${second}"]`)).toBeVisible();
});

const CONVERSATION = "0b5a3a52-6a8e-4c43-9a43-35b1f6f4a0de";

const argsOf = (p: Page, id: string) =>
  p.evaluate(
    (tid) =>
      ((window as never as { __MOCK__: { spawns?: Record<string, { args: string[] }> } })
        .__MOCK__.spawns?.[tid]?.args ?? []).join(" "),
    id,
  );

const report = (p: Page, id: string, source: string, agent = "claude") =>
  p.evaluate(
    ([tid, s, src, a]) =>
      (window as never as {
        __TAURI_INTERNALS__: {
          __agentSessionById: (i: string, s: string, src: string, a: string) => boolean;
        };
      }).__TAURI_INTERNALS__.__agentSessionById(tid, s, src, a),
    [id, CONVERSATION, source, agent],
  );

// Opens a session, lets its terminal report `sources` in order, and returns
// the args that terminal starts with under a fresh daemon.
async function restartedArgs(page: Page, context: BrowserContext, sources: string[], agent?: string) {
  const id = await createSession(page);
  await expect.poll(() => spawned(page)).toContain(id);
  for (const source of sources) expect(await report(page, id, source, agent)).toBe(true);
  await page.waitForTimeout(500);
  await page.goto("about:blank");
  const again = await context.newPage();
  await gotoApp(again, { freshDaemon: true });
  await expect.poll(() => spawned(again)).toContain(id);
  return argsOf(again, id);
}

test("a terminal's Claude conversation resumes under a fresh daemon", async ({ page, context }) => {
  await gotoApp(page);
  expect(await restartedArgs(page, context, ["startup"])).toMatch(
    new RegExp(`^-l -c claude --plugin-dir __THEL_CLAUDE_PLUGIN__ --resume ${CONVERSATION}; exec '.+'$`),
  );
});

test("a Copilot conversation resumes with Copilot", async ({ page, context }) => {
  await gotoApp(page);
  expect(await restartedArgs(page, context, ["turn"], "copilot")).toContain(
    `copilot --plugin-dir __THEL_COPILOT_PLUGIN__ --resume=${CONVERSATION};`,
  );
});

test("a terminal whose Claude was quit starts plainly", async ({ page, context }) => {
  await gotoApp(page);
  expect(await restartedArgs(page, context, ["startup", "end"])).not.toContain("claude");
});

test("a launcher's resume command takes the conversation id", async ({ page, context }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Launchers…").click();
  await page.getByRole("button", { name: "Create launcher…" }).click();
  await page.getByPlaceholder("e.g. Claude").fill("agent");
  await page.getByPlaceholder(/empty = shell/).fill("claude --model opus");
  await page
    .getByRole("textbox", { name: "Resume command" })
    .fill("claude --model opus --resume __AGENT_SESSION_ID__");
  await page.getByRole("button", { name: "Create", exact: true }).click();
  await page.getByRole("button", { name: "Set as default" }).click();
  await page.keyboard.press("Escape");
  expect(await restartedArgs(page, context, ["startup"])).toContain(
    `claude --model opus --resume ${CONVERSATION};`,
  );
});

test("Make inactive ends a session's terminals until it is shown again", async ({ page }) => {
  await gotoApp(page);
  const first = await createSession(page);
  const second = await createSession(page);
  const killed = () =>
    page.evaluate(() => (window as never as { __MOCK__: { killed?: string[] } }).__MOCK__.killed ?? []);
  const shown = () => page.locator("[data-terminal-pane]").first().getAttribute("data-terminal-pane");
  expect(await shown()).toBe(second);
  const rows = page.locator("[data-session-list] [data-row-id]");
  await expect(rows).toHaveCount(2);

  await rows.last().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make inactive" }).click();
  await expect.poll(killed).toEqual([second]);
  await expect.poll(shown).toBe(first);
  await expect(rows).toHaveCount(1);
  const inactive = page.getByRole("button", { name: /^Inactive\s*1$/ });
  await inactive.click();
  await rows.last().click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Close" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Make inactive" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await rows.last().click();
  await expect.poll(shown).toBe(second);
  await expect(page.getByRole("button", { name: /^Inactive/ })).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Not started" })).toHaveCount(0);
});

test("Make inactive asks first while a command runs", async ({ page }) => {
  await gotoApp(page, { terminalBusy: true });
  await createSession(page);
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make inactive" }).click();
  await expect(page.getByText("A command is still running in this session. Making it inactive ends it.")).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("button", { name: /^Inactive/ })).toHaveCount(0);
});

test("with every session inactive, the window says how to start one", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make inactive" }).click();
  await expect(page.getByText("Every session is inactive. Pick one in the sidebar to start it.")).toBeVisible();
});
