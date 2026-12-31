import { test, gotoApp, expect, createSession } from "./app";
import type { Page } from "@playwright/test";

type Mock = Record<string, any>;
const mock = (page: Page) => page.evaluate(() => (window as unknown as { __MOCK__: Mock }).__MOCK__);

const withMachines = (page: Page) =>
  page.addInitScript(() => localStorage.setItem("thel.machines", JSON.stringify(["mac"])));

async function openOnMac(page: Page, folder: string) {
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("button", { name: "Machine: This computer" }).click();
  await page.getByRole("menuitemcheckbox", { name: "mac" }).click();
  await expect(page.getByRole("button", { name: "Browse for folder" })).toHaveCount(0);
  await page.getByLabel("Folder on mac").fill(folder);
}

test("Settings > Machines adds, tests and removes a machine", async ({ page }) => {
  await gotoApp(page, { machineError: "mac: Permission denied (publickey)." });
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();

  const host = page.getByLabel("SSH host");
  await host.fill("-oProxyCommand=x");
  await expect(page.getByRole("button", { name: "Add machine" })).toBeDisabled();
  await host.fill("mac");
  await host.press("Enter");
  await expect(page.getByTestId("machine-row")).toHaveText(/mac/);
  expect(await page.evaluate(() => localStorage.getItem("thel.machines"))).toBe('["mac"]');

  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("status")).toHaveText("mac: Permission denied (publickey).");
  await expect(page.getByTestId("machine-hint")).toHaveText(/SSH setup/);
  await expect(page.getByRole("button", { name: "SSH setup" })).toBeVisible();
  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = undefined));
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("status")).toHaveText("Connected to thel 0.9.0");
  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineVersion = "0.9.0 (1a2b3c4d)"));
  await page.getByRole("button", { name: "Test connection" }).click();
  await expect(page.getByRole("status")).toHaveText("Connected to thel 0.9.0 (1a2b3c4d). This computer runs 0.9.0.");

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "Remove" }).click();
  await expect(page.getByTestId("machine-row")).toHaveCount(0);
});

test("a session on a machine runs its terminals there", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await createSession(page);
  expect((await mock(page)).remoteCalls).toBeUndefined();

  await openOnMac(page, "/Users/me/work/");
  await page.getByRole("button", { name: "Create session" }).click();
  const row = page.locator("[data-session-list] [data-row-id]").filter({ hasText: "work" });
  await expect(row.locator("[data-machine]")).toHaveText("mac");

  const pane = page.locator("[data-terminal-pane]").first();
  await expect(pane.locator(".xterm-helper-textarea")).toBeFocused();
  const id = (await pane.getAttribute("data-terminal-pane"))!;
  const spawn = (await mock(page)).spawns[id];
  expect(spawn).toMatchObject({ machine: "mac", command: "/bin/sh", cwd: "/Users/me/work" });
  expect(spawn.args).toEqual(["-c", 'exec "${SHELL:-/bin/sh}" -l']);

  await page.keyboard.type("x");
  await expect
    .poll(async () => (await mock(page)).remoteCalls)
    .toContainEqual(["write_session", "mac"]);
  // thel session starts terminals on this computer, so it is not told of it.
  await expect
    .poll(async () => (await mock(page)).reported?.map((r: { name: string }) => r.name))
    .toEqual(["~"]);
  // The browser page lists it with its machine, and opens its terminals there.
  await expect
    .poll(async () => (await mock(page)).windowReport?.sessions?.map((r: { name: string; machine: string | null }) => [r.name, r.machine]))
    .toEqual([["~", null], ["work", "mac"]]);

  await expect
    .poll(() =>
      page.evaluate(() => {
        const saved = JSON.parse(localStorage.getItem("__store__thel-layout.json") ?? "{}");
        return saved.layout?.sessions?.map((s: { machine?: string }) => s.machine ?? null);
      }),
    )
    .toEqual([null, "mac"]);
});

test("a machine's session takes only a full path and starts at home without one", async ({
  page,
}) => {
  await withMachines(page);
  await gotoApp(page);
  await openOnMac(page, "~/work");
  await expect(page.getByText("Type the folder's full path on mac, starting with /.")).toBeVisible();
  const create = page.getByRole("button", { name: "Create session" });
  await expect(create).toBeDisabled();

  await page.getByLabel("Folder on mac").fill("");
  await create.click();
  const pane = page.locator("[data-terminal-pane]").first();
  await expect(pane.locator(".xterm")).toBeVisible();
  const id = (await pane.getAttribute("data-terminal-pane"))!;
  expect((await mock(page)).spawns[id].args).toEqual(["-c", 'cd; exec "${SHELL:-/bin/sh}" -l']);
  await expect(page.locator("[data-session-list] [data-row-id]")).toHaveText(/mac/);
});

test("a restored session on a machine reconnects its terminals there", async ({ page }) => {
  await page.addInitScript(() => {
    const term = (id: string) => ({ id, title: "shell", command: "/bin/sh", args: [] });
    const session = (id: string, machine?: string) => ({
      id,
      name: id,
      cwd: "/work",
      machine,
      groups: [{ id: `g${id}`, activeTerminalId: `t${id}`, terminals: [term(`t${id}`)] }],
      layout: { t: "leaf", group: `g${id}` },
      activeGroupId: `g${id}`,
    });
    const layout = { activeSessionId: "local", sessions: [session("local"), session("remote", "mac")] };
    if (!localStorage.getItem("__store__thel-layout.json"))
      localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout }));
  });
  // The local daemon runs nothing, as after a reboot; the Mac's state is
  // unknown until a terminal there is opened.
  await gotoApp(page, { freshDaemon: true });
  await expect
    .poll(async () => (await mock(page)).spawns?.tremote)
    .toMatchObject({ machine: "mac" });
  expect((await mock(page)).spawns.tlocal.machine).toBeUndefined();
});

test("closing a session on a machine kills its terminals there", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  const row = page.locator("[data-session-list] [data-row-id]").filter({ hasText: "work" });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Close session" }).click();
  await expect
    .poll(async () => (await mock(page)).remoteCalls)
    .toContainEqual(["kill_terminal_window", "mac"]);
});

test("a machine that can't be reached is tried again when shown again", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page, { machineError: "mac: Connection timed out" });
  await createSession(page);
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  const opens = async () =>
    ((await mock(page)).remoteCalls ?? []).filter((c: string[]) => c[0] === "create_session").length;
  await expect.poll(opens).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  const failed = await opens();

  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = undefined));
  const rows = page.locator("[data-session-list] [data-row-id]");
  await rows.filter({ hasNotText: "work" }).click();
  await rows.filter({ hasText: "work" }).click();
  await expect.poll(opens).toBeGreaterThan(failed);
});

const loseMac = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { __TAURI_INTERNALS__: { __loseMachine(m: string): number } }).__TAURI_INTERNALS__.__loseMachine(
      "mac",
    ),
  );

test("a lost machine dims its sessions, retries, and reattaches once back", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  const row = page.locator("[data-session-list] [data-row-id]").filter({ hasText: "work" });
  await expect(row.locator("[data-machine]")).toHaveText("mac");
  const opens = async () =>
    ((await mock(page)).remoteCalls ?? []).filter((c: string[]) => c[0] === "create_session").length;
  await expect.poll(opens).toBeGreaterThan(0);

  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = "mac: Network is unreachable"));
  const before = await opens();
  expect(await loseMac(page)).toBeGreaterThan(0);
  const down = page.getByTestId("machine-down");
  await expect(down).toContainText("Reconnecting to mac…");
  await expect(row.locator("[data-machine]")).toHaveText("mac · reconnecting…");
  // The browser page can't open its tabs meanwhile.
  const pageTab = async () => (await mock(page)).windowReport?.sessions?.find((r: { machine: string | null }) => r.machine)?.groups[0].tabs[0].state;
  await expect.poll(pageTab).toBe("dormant");
  // The first retry, a second later, fails and shows why.
  await expect(down).toContainText("mac: Network is unreachable");
  expect(await opens()).toBe(before);

  await expect(down.getByRole("button", { name: "Retry now" })).toBeVisible();
  // The next retry, two seconds after the first, finds it back.
  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = undefined));
  await expect(down).toHaveCount(0);
  await expect(row.locator("[data-machine]")).toHaveText("mac");
  await expect.poll(opens).toBeGreaterThan(before);
  await expect.poll(pageTab).toBe("live");

  // The reattached pane takes typing again.
  const writes = async () =>
    ((await mock(page)).remoteCalls ?? []).filter((c: string[]) => c[0] === "write_session").length;
  const typed = await writes();
  await page.locator("[data-terminal-pane] .xterm").first().click();
  await page.keyboard.type("y");
  await expect.poll(writes).toBeGreaterThan(typed);
});

test("a session closed while its machine is down is killed once it is back", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  const connects = async () =>
    ((await mock(page)).remoteCalls ?? []).filter((c: string[]) => c[0] === "connect_machine").length;
  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = "mac: Network is unreachable"));
  expect(await loseMac(page)).toBeGreaterThan(0);
  await expect(page.getByTestId("machine-down")).toContainText("mac: Network is unreachable");

  const row = page.locator("[data-session-list] [data-row-id]").filter({ hasText: "work" });
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Close session" }).click();
  await expect(row).toHaveCount(0);

  // The daemon queues the kill until it reaches the machine, so the window
  // keeps trying it with no session left there.
  const before = await connects();
  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.machineError = undefined));
  await expect.poll(connects, { timeout: 10_000 }).toBeGreaterThan(before);
});

test("terminals a rebooted machine no longer runs wait until shown", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.locator("[data-terminal-pane] .xterm-helper-textarea")).toBeFocused();
  await page.keyboard.press("Control+Shift+T");
  const tabs = page.getByTestId("terminal-tab");
  await expect(tabs).toHaveCount(2);
  const hidden = (await tabs.first().getAttribute("data-tab-id"))!;
  const opensOf = async (id: string) =>
    Object.keys((await mock(page)).spawns ?? {}).includes(id);
  await expect.poll(() => opensOf(hidden)).toBe(true);

  await page.evaluate(() => {
    const m = (window as unknown as { __MOCK__: Mock }).__MOCK__;
    m.machineRebooted = true;
    m.spawns = {};
  });
  expect(await loseMac(page)).toBe(2);
  await expect(page.getByTestId("machine-down")).toHaveCount(0, { timeout: 10_000 });
  const shown = (await tabs.nth(1).getAttribute("data-tab-id"))!;
  await expect.poll(() => opensOf(shown)).toBe(true);
  await page.waitForTimeout(500);
  expect(await opensOf(hidden)).toBe(false);
});

test("a session on a machine offers nothing that works on this computer's files", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page, { ports: [{ port: 3000, pid: 42, name: "node" }] });
  await openOnMac(page, "/work");
  await page.getByRole("button", { name: "Create session" }).click();
  const row = page.locator("[data-session-list] [data-row-id]").filter({ hasText: "work" });

  await row.click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open folder" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  // A menu opened while this one fades out can miss its own Escape.
  await expect(page.getByRole("menu")).toHaveCount(0);

  await page.getByTestId("terminal-tab").first().click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy folder path" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open folder" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);

  // The port is on the Mac, so the panel names it there and links nowhere.
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Resource usage" }).click();
  const port = page.getByTestId("listen-port");
  await expect(port).toContainText("mac:3000");
  await expect(port.getByRole("button", { name: /localhost/ })).toHaveCount(0);
  await page.keyboard.press("Escape");
});

test("Settings > Machines offers the tailnet's computers", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.machines", JSON.stringify(["me@box.tail0.ts.net"])));
  await gotoApp(page, {
    tailnet: [
      { host: "laptop.tail0.ts.net", name: "laptop", os: "macOS", online: true },
      { host: "box.tail0.ts.net", name: "box", os: "linux", online: true },
      { host: "-oProxyCommand=x", name: "evil", os: "linux", online: true },
    ],
  });
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await page.getByRole("button", { name: "From tailnet" }).click();
  await expect(page.getByTestId("tailnet-machine")).toHaveCount(1);
  await page.getByRole("menuitem", { name: "Use laptop" }).click();
  const host = page.getByLabel("SSH host");
  await expect(host).toHaveValue("laptop.tail0.ts.net");
  await expect(host).toBeFocused();
  await host.press("Enter");
  await expect(page.getByRole("button", { name: "From tailnet" })).toHaveCount(0);
});

test("without Tailscale, Settings > Machines offers nothing", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await expect(page.getByLabel("SSH host")).toBeVisible();
  await expect(page.getByRole("button", { name: "From tailnet" })).toHaveCount(0);
  await expect(page.getByText(/Can't list/)).toHaveCount(0);
});

test("Set up key puts thel's key on the machine from a terminal tab here", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await createSession(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  await page.getByRole("radio", { name: /thel's own key/ }).check();
  await page.getByRole("button", { name: "Set up key" }).click();
  await expect(page.getByRole("tab", { name: "Machines" })).toHaveCount(0);
  expect((await mock(page)).machineSsh.key).toEqual({ kind: "own" });
  const tab = page.getByTestId("terminal-tab").filter({ hasText: "Set up mac" });
  await expect(tab).toBeVisible();
  const id = (await tab.getAttribute("data-tab-id"))!;
  await expect.poll(async () => JSON.stringify((await mock(page)).spawns?.[id])).toContain("thel-key-setup");
  expect((await mock(page)).spawns[id].machine).toBeUndefined();
});

test("SSH setup picks the port and key thel logs in to a machine with", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page, {
    sshKeys: [
      { path: "/home/me/.ssh/id_ed25519", kind: "ssh-ed25519", comment: "me@laptop", touch: false },
      { path: "/home/me/.ssh/id_sk", kind: "sk-ssh-ed25519@openssh.com", comment: "", touch: true },
    ],
  });
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  await expect(dialog.getByRole("radio", { name: /Your SSH setup/ })).toBeChecked();
  const save = dialog.getByRole("button", { name: "Save" });

  await dialog.getByLabel("Port").fill("99999");
  await expect(save).toBeDisabled();
  await dialog.getByLabel("Port").fill("2222");

  await dialog.getByRole("radio", { name: /A key of yours/ }).check();
  await expect(save).toBeDisabled();
  const file = dialog.getByRole("textbox", { name: "Key file" });
  await file.fill("keys/thel");
  await save.click();
  await expect(dialog.getByRole("alert")).toHaveText(/full path/);
  await file.fill("/home/me/.ssh/id_ed25519.pub");
  await expect(dialog.getByText(/public half/)).toBeVisible();
  await expect(save).toBeDisabled();

  await dialog.getByRole("button", { name: "Your keys" }).click();
  await expect(page.getByTestId("ssh-key")).toHaveCount(2);
  await page.getByRole("menuitem", { name: "Use /home/me/.ssh/id_sk" }).click();
  await expect(dialog.getByText(/needs a touch on each login/)).toBeVisible();

  await page.evaluate(() => ((window as unknown as { __MOCK__: Mock }).__MOCK__.pickedFolder = "/home/me/.ssh/work.pub"));
  await dialog.getByRole("button", { name: "Browse…" }).click();
  await expect(file).toHaveValue("/home/me/.ssh/work");
  await save.click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("status")).toHaveText("Connected to thel 0.9.0");
  expect((await mock(page)).machineSsh).toMatchObject({ key: { kind: "file", path: "/home/me/.ssh/work" }, port: 2222 });

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  await expect(file).toHaveValue("/home/me/.ssh/work");
  await expect(dialog.getByLabel("Port")).toHaveValue("2222");
});

test("a build without browser access or SSH key setup hides their controls", async ({ page }) => {
  await withMachines(page);
  await page.addInitScript(() => localStorage.setItem("thel.phoneAccess", "1"));
  await gotoApp(page, {
    buildFeatures: { browserAccess: false, sshKeySetup: false },
    buildFeaturesDelayMs: 100,
    tailnet: [{ host: "box.tail0.ts.net", name: "box", os: "linux", online: true }],
  });
  await expect.poll(async () => (await mock(page)).buildFeaturesResolved).toBe(true);
  await expect(page.getByRole("button", { name: /Linked devices/ })).toHaveCount(0);

  await page.keyboard.press("Control+Comma");
  await expect(page.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Remote" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Machines" }).click();
  await expect(page.getByTestId("machine-row")).toHaveText(/mac/);
  await expect(page.getByRole("button", { name: "From tailnet" })).toHaveCount(0);
  await expect(page.getByText(/Can't list your tailnet/)).toHaveCount(0);

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  await expect(dialog.getByRole("radio", { name: /Your SSH setup/ })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /A key of yours/ })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /thel's own key/ })).toHaveCount(0);
  expect((await mock(page)).webCalls).toBeUndefined();
});

test("browser access controls wait for the build's features before showing", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.phoneAccess", "1"));
  await gotoApp(page, { buildFeatures: { browserAccess: true, sshKeySetup: true }, buildFeaturesDelayMs: 1000 });
  await expect(page.getByRole("button", { name: "New session" }).first()).toBeVisible();
  expect((await mock(page)).buildFeaturesResolved).toBeFalsy();
  await expect(page.getByRole("button", { name: /Linked devices/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Linked devices/ })).toBeVisible();
});

test("a build with SSH key setup but no browser access hides only browser access", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page, {
    buildFeatures: { browserAccess: false, sshKeySetup: true },
    tailnet: [{ host: "box.tail0.ts.net", name: "box", os: "linux", online: true }],
  });
  await page.keyboard.press("Control+Comma");
  await expect(page.getByRole("tab", { name: "Appearance" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Remote" })).toHaveCount(0);
  await page.getByRole("tab", { name: "Machines" }).click();
  await expect(page.getByRole("button", { name: "From tailnet" })).toHaveCount(0);

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  await expect(dialog.getByRole("radio", { name: /thel's own key/ })).toBeVisible();
});

test("a build with browser access but no SSH key setup hides only thel's own key", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page, {
    buildFeatures: { browserAccess: true, sshKeySetup: false },
    tailnet: [{ host: "box.tail0.ts.net", name: "box", os: "linux", online: true }],
  });
  await page.keyboard.press("Control+Comma");
  await expect(page.getByRole("tab", { name: "Remote" })).toBeVisible();
  await page.getByRole("tab", { name: "Machines" }).click();
  await expect(page.getByRole("button", { name: "From tailnet" })).toBeVisible();

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  await expect(dialog.getByRole("radio", { name: /Your SSH setup/ })).toBeVisible();
  await expect(dialog.getByRole("radio", { name: /thel's own key/ })).toHaveCount(0);
});

test("SSH setup saves environment variables for terminals on a machine", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();

  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  const save = dialog.getByRole("button", { name: "Save" });
  await dialog.getByRole("button", { name: "Add variable" }).click();
  const rows = dialog.getByTestId("machine-env-row");
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0).getByLabel("Variable name")).toBeFocused();

  await rows.nth(0).getByLabel("Variable name").fill("1BAD");
  await rows.nth(0).getByLabel("Value of 1BAD").fill("1");
  await expect(dialog.getByText(/does not start with a digit/)).toBeVisible();
  await expect(save).toBeDisabled();

  await rows.nth(0).getByLabel("Variable name").fill("THEL_TERMINAL_ID");
  await expect(dialog.getByText(/reserved for thel/)).toBeVisible();
  await expect(save).toBeDisabled();

  await rows.nth(0).getByLabel("Variable name").fill("EDITOR");
  await rows.nth(0).getByLabel("Value of EDITOR").fill("vim");
  await expect(save).toBeEnabled();

  await dialog.getByRole("button", { name: "Add variable" }).click();
  await rows.nth(1).getByLabel("Variable name").fill("EDITOR");
  await expect(dialog.getByText(/EDITOR is already in the list/)).toBeVisible();
  await expect(save).toBeDisabled();

  await rows.nth(1).getByLabel("Variable name").fill("EMPTY_OK");
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect((await mock(page)).machineSsh.env).toEqual({ EDITOR: "vim", EMPTY_OK: "" });

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByLabel("Variable name")).toHaveValue("EDITOR");
  await expect(rows.nth(0).getByLabel("Value of EDITOR")).toHaveValue("vim");
  await expect(rows.nth(1).getByLabel("Variable name")).toHaveValue("EMPTY_OK");
  await expect(rows.nth(1).getByLabel("Value of EMPTY_OK")).toHaveValue("");

  await dialog.getByRole("button", { name: "Remove EMPTY_OK" }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows.nth(0).getByLabel("Variable name")).toBeFocused();
  await save.click();
  await expect(dialog).toHaveCount(0);
  expect((await mock(page)).machineSsh.env).toEqual({ EDITOR: "vim" });
});

test("SSH setup can reuse the user's SSH config shared connection", async ({ page }) => {
  await withMachines(page);
  await gotoApp(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Machines" }).click();
  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();

  const dialog = page.getByRole("dialog", { name: "SSH setup for mac" });
  const shared = dialog.getByRole("checkbox", { name: /Use your SSH config's shared connection/ });
  await expect(shared).not.toBeChecked();
  await shared.check();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await mock(page)).machineSsh.useSshControlPath).toBe(true);

  await page.getByRole("button", { name: "More for mac" }).click();
  await page.getByRole("menuitem", { name: "SSH setup" }).click();
  await expect(shared).toBeChecked();

  // Switching to an explicit key file hides the option and clears it on save.
  await dialog.getByRole("radio", { name: /A key of yours/ }).check();
  await expect(shared).toHaveCount(0);
  await dialog.getByRole("textbox", { name: "Key file" }).fill("/home/me/.ssh/id_ed25519");
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toHaveCount(0);
  expect((await mock(page)).machineSsh.useSshControlPath).toBe(false);
});
