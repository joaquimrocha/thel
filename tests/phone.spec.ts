import type { Page } from "@playwright/test";
import { test, gotoApp, expect, createSession } from "./app";

async function openPhoneTab(page: Page) {
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Settings…").click();
  await page.getByRole("tab", { name: "Remote" }).click();
}

const phoneSwitch = (page: Page) =>
  page.getByRole("switch", { name: "Allow remote access to this thel" });

test("turning phone access on shows its settings, and off hides them", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText(/^Plain HTTP/)).toBeVisible();
  await expect(page.getByText("HTTPS prevents that.", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Link a device" })).toBeVisible();
  await phoneSwitch(page).click();
  await expect(page.getByRole("button", { name: "Link a device" })).toHaveCount(0);
});

const askToLink = (page: Page, name: string, code: string) =>
  page.evaluate(
    ([name, code]) => {
      (window as unknown as { __MOCK__: { phoneStatus: { link_request: unknown } } }).__MOCK__.phoneStatus.link_request = { name, code };
    },
    [name, code],
  );

test("a device links in its own dialog with a one-time code and the code it shows, and Remove forgets it", async ({ page }) => {
  await gotoApp(page);
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText("No device linked yet.")).toBeVisible();
  await page.getByRole("button", { name: "Link a device" }).click();
  const dialog = page.getByRole("dialog", { name: "Link a device" });
  const qr = dialog.getByRole("img", { name: "QR code to link a device" });
  await expect(qr).toBeVisible();
  await expect(dialog.getByLabel("Link code")).toHaveText("4829 1736");

  await askToLink(page, "pixel-7", "482913");
  await expect(dialog.getByText("pixel-7 asks to link.")).toBeVisible();
  await expect(dialog.getByLabel("Match code")).toHaveText("482 913");
  await expect(qr).toHaveCount(0);
  await dialog.getByRole("button", { name: "Link", exact: true }).click();
  await expect(dialog.getByText("pixel-7 is linked.")).toBeVisible();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("listitem").filter({ hasText: "pixel-7" })).toBeVisible();

  await page.getByRole("button", { name: "Link a device" }).click();
  await askToLink(page, "stranger", "111111");
  await dialog.getByRole("button", { name: "Refuse" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("stranger")).toHaveCount(0);
  await expect(page.getByRole("listitem")).toHaveCount(1);

  await page.getByRole("listitem").filter({ hasText: "pixel-7" }).getByRole("button", { name: "Remove" }).click();
  await expect(page.getByText("No device linked yet.")).toBeVisible();
});

test("without Tailscale, the dialog links a browser on this computer", async ({ page }) => {
  await gotoApp(page, { phone: { url: null } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByRole("heading", { name: "Tailscale" })).toHaveCount(0);
  await page.getByRole("button", { name: "Link a device" }).click();
  const dialog = page.getByRole("dialog", { name: "Link a device" });
  await expect(dialog.getByRole("tab", { name: "This computer" })).toHaveAttribute("aria-selected", "true");
  await dialog.getByRole("button", { name: "Open in browser" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __MOCK__: { lastOpenedUrl?: string } }).__MOCK__.lastOpenedUrl))
    .toBe("http://127.0.0.1:7339/#link=48291736&here");
  await dialog.getByRole("tab", { name: "Another device" }).click();
  await expect(dialog.getByText("Other devices reach thel over Tailscale.", { exact: false })).toBeVisible();
  await askToLink(page, "Firefox on this computer", "305118");
  await expect(dialog.getByText("Firefox on this computer asks to link.")).toBeVisible();
  await dialog.getByRole("button", { name: "Link", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Firefox on this computer" })).toBeVisible();
});

type Report = { profile: { id: string }; sessions: { merged?: boolean; groups: { tabs: { state: string }[] }[]; layout: { t: string } }[] };
const report = (page: Page) =>
  page.evaluate(() => (window as unknown as { __MOCK__: { windowReport?: Report } }).__MOCK__.windowReport ?? null);

test("the window reports its profile, sessions, tabs and splits for the page", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await expect
    .poll(async () => {
      const r = await report(page);
      return r?.sessions[0] ? { profile: r.profile.id, tabs: r.sessions[0].groups[0].tabs.length, leaf: r.sessions[0].layout.t, state: r.sessions[0].groups[0].tabs[0].state } : null;
    })
    .toEqual({ profile: "default", tabs: 1, leaf: "leaf", state: "live" });
});

test("the report says when a session's branch is merged", async ({ page }) => {
  const session = {
    id: "s0",
    name: "feature",
    cwd: "/repo.feature",
    groups: [{ id: "g0", activeTerminalId: "t0", terminals: [{ id: "t0", title: "shell", command: "bash", args: [] }] }],
    layout: { t: "leaf", group: "g0" },
    activeGroupId: "g0",
  };
  await page.addInitScript((l) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout: l }));
  }, { activeSessionId: "s0", sessions: [session] });
  await gotoApp(page, {
    git: { root: "/repo", branch: "feature", states: { feature: { merged: true, ahead: 0, behind: 1 } } },
  });
  await expect.poll(async () => (await report(page))?.sessions.at(-1)?.merged).toBe(true);
});

test("the window reports its terminal launchers and runs the one the page names", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "__store__thel-launchers.json",
      JSON.stringify({
        launchers: [
          { id: "l1", name: "Shell", command: "" },
          { id: "l2", name: "List", command: "ls -la" },
          { id: "app", name: "Editor", command: "gedit", shell: false },
        ],
        defaultLauncherId: "l1",
      }),
    ),
  );
  await gotoApp(page);
  await createSession(page);
  type Full = { launchers: { id: string; name: string }[]; defaultLauncher: string | null; sessions: { id: string; groups: { id: string; tabs: { id: string }[] }[] }[] };
  const full = async () => (await report(page)) as unknown as Full | null;
  await expect.poll(async () => (await full())?.sessions.length).toBe(1);
  const r = (await full())!;
  expect(r.launchers).toEqual([{ id: "l1", name: "Shell", command: "" }, { id: "l2", name: "List", command: "ls -la" }]);
  expect(r.defaultLauncher).toBe("l1");
  const s = r.sessions[0];
  const emit = (payload: unknown) =>
    page.evaluate(
      (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-action", p),
      payload,
    );
  const tabs = async () => (await full())!.sessions[0].groups[0].tabs.map((t) => t.id);
  await emit({ action: "new-tab", session: s.id, group: s.groups[0].id, launcher: "l2" });
  await expect.poll(async () => (await tabs()).length).toBe(2);
  const added = (await tabs())[1];
  await expect
    .poll(() => page.evaluate((id) => ((window as unknown as { __MOCK__: { spawns?: Record<string, { args?: string[] }> } }).__MOCK__.spawns?.[id]?.args ?? []).join(" "), added))
    .toContain("ls -la");
  // An app launcher or an unknown one starts nothing.
  await emit({ action: "new-tab", session: s.id, group: s.groups[0].id, launcher: "app" });
  await emit({ action: "split", session: s.id, group: s.groups[0].id, dir: "row", launcher: "nope" });
  await page.waitForTimeout(700);
  // Then one named that it runs: it is the only tab added since.
  await emit({ action: "new-tab", session: s.id, group: s.groups[0].id, launcher: "l1" });
  await expect.poll(async () => (await tabs()).length).toBe(3);
  await page.waitForTimeout(300);
  expect(await tabs()).toHaveLength(3);
  expect((await full())!.sessions[0].groups).toHaveLength(1);
});

test("with an app launcher as the default, the page's new tab gets a plain shell", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "__store__thel-launchers.json",
      JSON.stringify({ launchers: [{ id: "app", name: "Editor", command: "gedit", shell: false }], defaultLauncherId: null }),
    ),
  );
  await gotoApp(page);
  await createSession(page);
  await page.keyboard.press("Control+Shift+P");
  await page.getByText("Launchers…").click();
  await page.getByRole("button", { name: "Set as default" }).click();
  await page.keyboard.press("Escape");
  type Full = { defaultLauncher: string | null; sessions: { id: string; groups: { id: string; tabs: { id: string }[] }[] }[] };
  const full = async () => (await report(page)) as unknown as Full | null;
  await expect.poll(async () => (await full())?.sessions.length).toBe(1);
  expect((await full())!.defaultLauncher).toBeNull();
  const s = (await full())!.sessions[0];
  await page.evaluate(
    (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-action", p),
    { action: "new-tab", session: s.id, group: s.groups[0].id },
  );
  await expect.poll(async () => (await full())!.sessions[0].groups[0].tabs.length).toBe(2);
  expect(await page.evaluate(() => (window as unknown as { __MOCK__: { lastDetached?: unknown } }).__MOCK__.lastDetached ?? null)).toBeNull();
  // The new tab runs the same plain shell as the session's first one.
  const [first, added] = (await full())!.sessions[0].groups[0].tabs.map((t) => t.id);
  const spawned = (id: string) =>
    page.evaluate((id) => JSON.stringify((window as unknown as { __MOCK__: { spawns?: Record<string, { args?: string[] }> } }).__MOCK__.spawns?.[id]?.args ?? null), id);
  expect(await spawned(first)).not.toBe("null");
  await expect.poll(() => spawned(added)).toBe(await spawned(first));
});

test("the window makes the page's changes, in a session it isn't showing", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  type Full = { sessions: { id: string; name: string; groups: { id: string; tabs: { id: string; name: string }[] }[] }[] };
  const full = async () => (await report(page)) as unknown as Full | null;
  await expect.poll(async () => (await full())?.sessions.length).toBe(2);
  const first = (await full())!.sessions[0];
  const emit = (payload: unknown) =>
    page.evaluate(
      (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-action", p),
      payload,
    );
  const firstNow = async () => (await full())?.sessions.find((s) => s.id === first.id);
  const active = page.locator("[data-row-id][class*='bg-secondary ']");
  const activeBefore = await active.getAttribute("data-row-id");

  await emit({ action: "new-tab", session: first.id, group: first.groups[0].id });
  await expect.poll(async () => (await firstNow())?.groups[0].tabs.length).toBe(2);
  // It starts though the window doesn't show it.
  const added = (await firstNow())!.groups[0].tabs[1].id;
  await expect
    .poll(() => page.evaluate((id) => id in ((window as unknown as { __MOCK__: { spawns?: object } }).__MOCK__.spawns ?? {}), added))
    .toBe(true);
  await emit({ action: "split", session: first.id, group: first.groups[0].id, dir: "col" });
  await expect.poll(async () => (await firstNow())?.groups.length).toBe(2);
  const tab = first.groups[0].tabs[0].id;
  await emit({ action: "rename-tab", session: first.id, terminal: tab, name: "from-page" });
  await expect.poll(async () => (await firstNow())?.groups[0].tabs[0].name).toBe("from-page");
  await emit({ action: "rename-session", session: first.id, name: "renamed-here" });
  await expect.poll(async () => (await firstNow())?.name).toBe("renamed-here");
  await emit({ action: "close-tab", session: first.id, terminal: tab });
  await expect.poll(async () => (await firstNow())?.groups[0].tabs.map((t) => t.id)).not.toContain(tab);
  // A terminal of another session is no target.
  const second = (await full())!.sessions[1];
  await emit({ action: "close-tab", session: first.id, terminal: second.groups[0].tabs[0].id });
  await page.waitForTimeout(700);
  expect((await full())!.sessions[1].groups[0].tabs).toHaveLength(1);
  expect(await active.getAttribute("data-row-id")).toBe(activeBefore);

  // Closing a pane's only tab, then the session's only one, asks nothing in
  // the window.
  const splitTab = (await firstNow())!.groups[1].tabs[0].id;
  await emit({ action: "close-tab", session: first.id, terminal: splitTab });
  await expect.poll(async () => (await firstNow())?.groups.length).toBe(1);
  const last = (await firstNow())!.groups[0].tabs;
  expect(last).toHaveLength(1);
  await emit({ action: "close-tab", session: first.id, terminal: last[0].id });
  await expect.poll(async () => (await firstNow())?.groups.flatMap((g) => g.tabs).length ?? 0).toBe(0);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByRole("alertdialog")).toHaveCount(0);
  expect((await full())!.sessions.find((s) => s.id === second.id)?.groups[0].tabs).toHaveLength(1);
});

test("layout reports keep coming while a terminal keeps renaming itself", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const sessionsReported = async () => (await report(page))?.sessions.length ?? 0;
  await expect.poll(sessionsReported).toBe(1);
  // A program that animates its title changes the store every 100 ms, more
  // often than the report waits.
  await page.evaluate(() => {
    let n = 0;
    const w = window as unknown as { __TAURI_INTERNALS__: { __emitTerminal(i: number, d: string): void } };
    setInterval(() => w.__TAURI_INTERNALS__.__emitTerminal(0, `\x1b]0;spin ${n++}\x07`), 100);
  });
  await createSession(page);
  await expect.poll(sessionsReported, { timeout: 4000 }).toBe(2);
});

test("Use HTTPS gets a certificate and switches the address to HTTPS", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" }, certDelayMs: 500 });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText(/^Plain HTTP/)).toBeVisible();
  await page.getByRole("button", { name: "Use HTTPS…" }).click();
  await expect(page.getByRole("button", { name: "Waiting for your password…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Getting the certificate…" })).toBeVisible();
  await expect(page.getByText(/^HTTPS until/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Renew" })).toBeVisible();
  await page.getByRole("button", { name: "Link a device" }).click();
  await expect(page.getByRole("button", { name: "https://box.tail.ts.net:7339/" })).toBeVisible();
});

test("a certificate that can't be had says why and keeps HTTP", async ({ page }) => {
  await gotoApp(page, { phone: { url: "http://box.tail.ts.net:7339/" }, certError: "No certificate: the password was not given." });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await page.getByRole("button", { name: "Use HTTPS…" }).click();
  await expect(page.getByText("No certificate: the password was not given.")).toBeVisible();
  await expect(page.getByText(/^Plain HTTP/)).toBeVisible();
});

test("a failed start shows why", async ({ page }) => {
  await gotoApp(page, { phone: { error: "Tailscale is not connected (Stopped)" } });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await expect(page.getByText("Tailscale is not connected (Stopped)")).toBeVisible();
});

test("phone access left on starts with the app", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.phoneAccess", "1"));
  await gotoApp(page, { daemonHealth: "ok" });
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __MOCK__: { phoneStarts?: number } }).__MOCK__.phoneStarts))
    .toBeGreaterThan(0);
  await openPhoneTab(page);
  await expect(phoneSwitch(page)).toBeChecked();
  await expect(page.getByText(/^Plain HTTP/)).toBeVisible();
});

test("phone access stays off at launch unless turned on", async ({ page }) => {
  await gotoApp(page, { daemonHealth: "ok" });
  await page.waitForTimeout(500);
  expect(
    await page.evaluate(() => (window as unknown as { __MOCK__: { phoneStarts?: number } }).__MOCK__.phoneStarts),
  ).toBeUndefined();
});


test("the page's request opens a closed profile's window, which the report lists", async ({ page }) => {
  await page.addInitScript(() =>
    localStorage.setItem(
      "__store__thel-profiles.json",
      JSON.stringify({ profiles: [{ id: "default", name: "Default" }, { id: "w1", name: "Work" }], open: [] }),
    ),
  );
  await gotoApp(page);
  await expect
    .poll(async () => (await report(page) as unknown as { profiles?: { id: string }[] } | null)?.profiles?.map((p) => p.id))
    .toEqual(["default", "w1"]);
  type Internals = { __emitEvent(e: string, p: unknown): number; __createdWindows(): string[] };
  const internals = () => (window as never as { __TAURI_INTERNALS__: Internals }).__TAURI_INTERNALS__;
  await page.evaluate(`(${internals.toString()})().__emitEvent("phone-open-profile", "w1")`);
  await expect.poll(() => page.evaluate(`(${internals.toString()})().__createdWindows()`)).toContain("profile-w1");
});

test("a device that asks to link opens the dialog, even in Settings opened after the scan", async ({ page }) => {
  await gotoApp(page);
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await page.keyboard.press("Escape");
  await expect(phoneSwitch(page)).toHaveCount(0);
  await askToLink(page, "pixel-7", "482913");
  await openPhoneTab(page);
  const dialog = page.getByRole("dialog", { name: "Link a device" });
  await expect(dialog.getByText("pixel-7 asks to link.")).toBeVisible();
  await dialog.getByRole("button", { name: "Link", exact: true }).click();
  await dialog.getByRole("button", { name: "Done" }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "pixel-7" })).toBeVisible();
});

test("the title bar counts connected devices and opens their dialog, which links new ones", async ({ page }) => {
  await gotoApp(page);
  await expect(page.getByRole("button", { name: /^Linked devices/ })).toHaveCount(0);
  await page.evaluate(() => {
    (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.phoneDevices = [
      { id: "a", name: "Firefox on this computer", linked: 1764700000, connected: false },
      { id: "b", name: "pixel-7", linked: 1764780000, connected: true },
    ];
  });
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await page.keyboard.press("Escape");
  const button = page.getByRole("button", { name: "Linked devices, 1 connected" });
  await expect(button).toHaveText("1");
  await expect(button.locator("svg")).toHaveClass(/text-green-500/);
  await button.click();
  const dialog = page.getByRole("dialog", { name: "Linked devices" });
  await expect(dialog.getByRole("listitem").filter({ hasText: "pixel-7" }).getByText("connected")).toBeVisible();
  await expect(dialog.getByRole("listitem").filter({ hasText: "Firefox on this computer" }).getByText(/^linked /)).toBeVisible();
  await dialog.getByRole("button", { name: "Link a device" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "Link a device" }).getByLabel("Link code")).toHaveText("4829 1736");
  await page.keyboard.press("Escape");
  await button.click();
  await dialog.getByRole("button", { name: "Settings" }).click();
  await expect(dialog).toHaveCount(0);
  await expect(phoneSwitch(page)).toBeChecked();
});

test("on HTTPS, a link code requires a passkey unless the switch is off", async ({ page }) => {
  await gotoApp(page);
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  const linkPasskey = () => page.evaluate(() => (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.linkPasskey);
  await page.getByRole("button", { name: "Link a device" }).click();
  const dialog = page.getByRole("dialog", { name: "Link a device" });
  await expect(dialog.getByLabel("Link code")).toBeVisible();
  await expect(dialog.getByRole("switch", { name: "Require a passkey" })).toHaveCount(0);
  expect(await linkPasskey()).toBe(false);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "Use HTTPS…" }).click();
  await expect(page.getByText(/^HTTPS until/)).toBeVisible();
  await page.getByRole("button", { name: "Link a device" }).click();
  const require = dialog.getByRole("switch", { name: "Require a passkey" });
  await expect(require).toBeChecked();
  await expect(dialog.getByLabel("Link code")).toBeVisible();
  expect(await linkPasskey()).toBe(true);
  await require.click();
  await expect.poll(linkPasskey).toBe(false);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Link a device" }).click();
  await expect(require).not.toBeChecked();
});

test("a browser that asks to link opens the dialog without Settings", async ({ page }) => {
  await gotoApp(page);
  await openPhoneTab(page);
  await phoneSwitch(page).click();
  await page.keyboard.press("Escape");
  await askToLink(page, "Chrome on this computer", "305118");
  const dialog = page.getByRole("dialog", { name: "Link a device" });
  await expect(dialog.getByText("Chrome on this computer asks to link.")).toBeVisible();
  await dialog.getByRole("button", { name: "Refuse" }).click();
  await expect(dialog).toHaveCount(0);
});

test("the page's new session starts beside one, on a new worktree when it names a branch", async ({ page }) => {
  const session = {
    id: "s0",
    name: "repo",
    cwd: "/repo",
    groups: [{ id: "g0", activeTerminalId: "t0", terminals: [{ id: "t0", title: "shell", command: "bash", args: [] }] }],
    layout: { t: "leaf", group: "g0" },
    activeGroupId: "g0",
  };
  await page.addInitScript((l) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout: l }));
  }, { activeSessionId: "s0", sessions: [session] });
  await gotoApp(page, { git: { root: "/repo", branches: ["main"], worktrees: [{ path: "/repo", branch: "main", is_main: true }] } });
  type Full = { sessions: { id: string; name: string }[] };
  const full = async () => (await report(page)) as unknown as Full | null;
  await expect.poll(async () => (await full())?.sessions.length).toBe(1);
  // repoMain comes from git, a moment after the window opens.
  await page.waitForTimeout(500);
  const emit = (payload: unknown) =>
    page.evaluate(
      (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-action", p),
      payload,
    );
  await emit({ action: "new-session", session: "s0", branch: "fix-x" });
  await expect.poll(async () => (await full())?.sessions.map((s) => s.name)).toEqual(["repo", "repo.fix-x"]);
  const created = await page.evaluate(() => (window as never as { __MOCK__: { created?: unknown[] } }).__MOCK__.created);
  expect(created).toEqual([{ repoRoot: "/repo", path: "/repo.fix-x", branch: "fix-x", base: "main" }]);
  await emit({ action: "new-session", session: "s0" });
  await expect.poll(async () => (await full())?.sessions.length).toBe(3);
  // The window keeps showing its own session.
  await expect(page.locator("[data-row-id][class*='bg-secondary ']")).toHaveAttribute("data-row-id", "s0");
  await emit({ action: "new-session", session: "s0", launcher: "nope" });
  await page.waitForTimeout(500);
  expect((await full())?.sessions.length).toBe(3);
});

test("an image the page sent pastes its saved path into the terminal", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  type Full = { sessions: { id: string; groups: { tabs: { id: string }[] }[] }[] };
  await expect.poll(async () => ((await report(page)) as unknown as Full | null)?.sessions.length).toBe(1);
  const s = ((await report(page)) as unknown as Full).sessions[0];
  const id = s.groups[0].tabs[0].id;
  const emit = (payload: unknown) =>
    page.evaluate(
      (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-upload", p),
      payload,
    );
  const written = () => page.evaluate((id) => (window as unknown as { __MOCK__: { writesTo?: Record<string, string> } }).__MOCK__.writesTo?.[id] ?? "", id);
  await emit({ session: "elsewhere", terminal: id, path: "/tmp/thel-uploads.x/no.png" });
  await emit({ session: s.id, terminal: id, path: "/tmp/thel-uploads.x/ab12.png" });
  await expect.poll(written).toContain("/tmp/thel-uploads.x/ab12.png ");
  expect(await written()).not.toContain("no.png");
});

test("the window saves the page's notes only over the text the page read", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  type Full = { sessions: { id: string }[] };
  await expect.poll(async () => ((await report(page)) as unknown as Full | null)?.sessions.length).toBe(1);
  const session = ((await report(page)) as unknown as Full).sessions[0].id;
  const emit = (payload: unknown) =>
    page.evaluate(
      (p) => (window as never as { __TAURI_INTERNALS__: { __emitEvent(e: string, p: unknown): number } }).__TAURI_INTERNALS__.__emitEvent("phone-action", p),
      payload,
    );
  const saved = () => page.evaluate((id) => localStorage.getItem(`__note__${id}`), session);
  await emit({ action: "set-note", session, text: "from the phone", base: "" });
  await expect.poll(saved).toBe("from the phone");
  await emit({ action: "set-note", session, text: "stale edit", base: "something else" });
  await page.waitForTimeout(800);
  expect(await saved()).toBe("from the phone");
  await emit({ action: "set-note", session, text: "second edit", base: "from the phone" });
  await expect.poll(saved).toBe("second edit");
});
