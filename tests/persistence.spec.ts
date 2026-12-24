import { test, createSession } from "./app";
import { gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

async function createSavedSession(page: Page) {
  await createSession(page);
  await page.waitForTimeout(700); // let the debounced layout save flush
}

test("a restored terminal auto-reattaches with the daemon", async ({ page }) => {
  await gotoApp(page);
  await createSavedSession(page);
  await page.reload();
  // Restored terminals reattach as they mount (open takes a live tab or
  // respawns at its cwd), so the tab is live rather than waiting on anything.
  await expect(
    page.getByRole("button", { name: "Close terminal" }),
  ).toHaveCount(1);
  await expect(page.locator(".xterm")).toHaveCount(1);
});

// Valid JSON but the wrong shape (a group's terminals isn't an array), so
// hydrateSessions throws mid-restore. Seeded before app code runs.
const CORRUPT_LAYOUT = {
  layout: {
    sessions: [{ id: "s1", name: "Broken", groups: [{ id: "g1", terminals: 5 }] }],
  },
};
const seedCorrupt = (page: Page) =>
  page.addInitScript((data) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify(data));
  }, CORRUPT_LAYOUT);
const storeValue = (page: Page, file: string) =>
  page.evaluate((f) => localStorage.getItem(`__store__${f}`), file);

test("a corrupt saved layout warns and can be left untouched", async ({ page }) => {
  await seedCorrupt(page);
  await gotoApp(page);

  // The failure is surfaced, not swallowed.
  await expect(
    page.getByText("Couldn't restore your saved layout"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  // Opening a session must not overwrite the unreadable file.
  await createSavedSession(page);
  const parsed = JSON.parse((await storeValue(page, "thel-layout.json")) ?? "null");
  expect(parsed?.layout?.sessions?.[0]?.groups?.[0]?.terminals).toBe(5);
});

test("a corrupt saved layout can be set aside to start fresh", async ({ page }) => {
  await seedCorrupt(page);
  await gotoApp(page);

  await page.getByRole("button", { name: "Start fresh" }).click();

  // The unreadable layout is preserved in a sibling file for recovery.
  const backup = JSON.parse(
    (await storeValue(page, "thel-layout.corrupt.json")) ?? "null",
  );
  expect(backup?.layout?.sessions?.[0]?.groups?.[0]?.terminals).toBe(5);

  // Persistence resumed: a new session is now written to the live layout.
  await createSavedSession(page);
  const live = JSON.parse((await storeValue(page, "thel-layout.json")) ?? "null");
  expect(live?.layout?.sessions?.length).toBe(1);
  expect(live?.layout?.sessions?.[0]?.groups?.[0]?.terminals).not.toBe(5);
});

test("Escape cancels an in-progress rename", async ({ page }) => {
  await gotoApp(page);
  await createSavedSession(page);
  // Sessions rename via the settings dialog now; terminal tabs keep the inline
  // editor, so its Escape-to-cancel is what we cover here.
  await page
    .locator('[title="Double-click to rename"]')
    .first()
    .dblclick();
  const input = page.locator("input:focus");
  await input.fill("Discarded");
  await input.press("Escape");
  await expect(
    page.locator('[title="Double-click to rename"]', { hasText: "Discarded" }),
  ).toHaveCount(0);
});

test("a saved view tab this build does not know is left out", async ({ page }) => {
  await page.addInitScript(() => {
    const t = (id: string, extra = {}) => ({ id, title: id, command: "bash", args: [], ...extra });
    localStorage.setItem(
      "__store__thel-layout.json",
      JSON.stringify({
        layout: {
          activeSessionId: "s0",
          sessions: [
            {
              id: "s0",
              name: "app",
              groups: [
                {
                  id: "g0",
                  activeTerminalId: "later",
                  terminals: [t("shell"), t("later", { command: "", view: { kind: "from-a-later-build" } })],
                },
              ],
              layout: { t: "leaf", group: "g0" },
              activeGroupId: "g0",
            },
          ],
        },
      }),
    );
  });
  await gotoApp(page);
  await expect(page.locator('[data-tab-id="shell"]')).toBeVisible();
  await expect(page.locator('[data-tab-id="later"]')).toHaveCount(0);
});
