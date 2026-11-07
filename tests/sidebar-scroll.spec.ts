import { test, gotoApp, expect } from "./app";

function seed() {
  const sessions = Array.from({ length: 40 }, (_, i) => ({
    id: `s${i}`,
    name: `session ${i}`,
    cwd: "/home/test",
    groups: [
      {
        id: `g${i}`,
        activeTerminalId: `t${i}`,
        terminals: [{ id: `t${i}`, title: "shell", command: "bash", args: [] }],
      },
    ],
    layout: { t: "leaf", group: `g${i}` },
    activeGroupId: `g${i}`,
  }));
  if (!localStorage.getItem("__store__thel-layout.json"))
    localStorage.setItem(
      "__store__thel-layout.json",
      JSON.stringify({ layout: { activeSessionId: "s0", sessions } }),
    );
}

test("selecting a session scrolls its sidebar row into view", async ({ page }) => {
  await page.addInitScript(seed);
  await gotoApp(page);
  const row = page.locator('[data-session-list] [data-row-id="s39"]');
  await expect(row).not.toBeInViewport();

  // Previous session from the first one wraps to the last.
  await page.keyboard.press("Control+Alt+PageUp");
  await expect(row).toBeInViewport();
});
