import { test, gotoApp, expect } from "./app";

const gitRepo = {
  root: "/home/test",
  branches: ["main"],
  worktrees: [
    { path: "/home/test", branch: "main", is_main: true },
    { path: "/home/test.old", branch: "old" },
    { path: "/home/test.older", branch: "older" },
  ],
};

interface MockWindow {
  __MOCK__: { removed?: { repoRoot: string; path: string; force: boolean }[] };
}

test("unused worktrees of a repo are removed from the session's menu", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill("feature");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Worktrees…" }).click();
  const dialog = page.getByRole("dialog", { name: "Worktrees of test" });
  const rows = dialog.getByTestId("worktree-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("Unused");

  await dialog.getByRole("button", { name: "Remove 2 unused" }).click();
  const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog", { name: "Remove 2 unused worktrees?" }));
  await expect(confirm).toContainText("This deletes their folders: test.old, test.older.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(rows).toHaveCount(0);
  await expect(dialog.getByText("This repo has no linked worktrees.")).toBeVisible();
  const removed = await page.evaluate(() => (window as never as MockWindow).__MOCK__.removed);
  expect(removed).toEqual([
    { repoRoot: "/home/test", path: "/home/test.old", force: false },
    { repoRoot: "/home/test", path: "/home/test.older", force: false },
  ]);
});

test("the dialog says which worktrees are merged, and removes just those", async ({ page }) => {
  await gotoApp(page, {
    git: {
      ...gitRepo,
      states: {
        old: { merged: true, ahead: 0, behind: 4 },
        older: { merged: false, ahead: 2, behind: 1 },
      },
    },
  });
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("tab", { name: "Use Worktree" }).click();
  await page.getByRole("button", { name: "Create session" }).click();
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Worktrees…" }).click();
  const dialog = page.getByRole("dialog", { name: "Worktrees of test" });
  const rows = dialog.getByTestId("worktree-row");
  await expect(rows.nth(0)).toContainText("Merged");
  await expect(rows.nth(1)).toContainText("2 ahead, 1 behind");
  await expect(dialog).toContainText("Branches are compared with origin/main.");

  await dialog.getByRole("button", { name: "Fetch" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as never as { __MOCK__: { fetched?: number } }).__MOCK__.fetched))
    .toBe(1);

  await dialog.getByRole("button", { name: "Remove 1 merged" }).click();
  const confirm = page.getByRole("alertdialog").or(page.getByRole("dialog", { name: "Remove the merged worktree?" }));
  await expect(confirm).toContainText("This deletes its folder and its branch: old. The work is in origin/main.");
  await confirm.getByRole("button", { name: "Remove" }).click();
  await expect(rows).toHaveCount(1);
  await expect
    .poll(() => page.evaluate(() => (window as never as { __MOCK__: { deletedBranches?: string[] } }).__MOCK__.deletedBranches))
    .toEqual(["old"]);
  await expect(page.getByText("Removed the worktree and its branch")).toBeVisible();
  await expect(rows).toContainText("older");
  await expect(dialog.getByRole("button", { name: /merged/ })).toHaveCount(0);
});

test("a worktree another profile's session uses is not unused", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "__store__thel-profiles.json",
      JSON.stringify({ profiles: [{ id: "w1", name: "Work" }] }),
    );
    localStorage.setItem(
      "__store__thel-layout-w1.json",
      JSON.stringify({
        layout: {
          sessions: [
            {
              id: "o1",
              name: "other",
              groups: [{ id: "g", terminals: [{ id: "t", title: "sh", cwd: "/home/test.old/src" }] }],
            },
          ],
        },
      }),
    );
  });
  await gotoApp(page, { git: gitRepo });
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill("feature");
  await page.getByRole("button", { name: "Create session" }).click();
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Worktrees…" }).click();
  const dialog = page.getByRole("dialog", { name: "Worktrees of test" });
  const rows = dialog.getByTestId("worktree-row");
  await expect(rows.first()).toContainText("Session other (Work)");
  await expect(dialog.getByRole("button", { name: "Remove 1 unused" })).toBeVisible();
});

test("a worktree the default profile's session uses is not unused in another profile", async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      "__store__thel-profiles.json",
      JSON.stringify({ profiles: [{ id: "w1", name: "Work" }] }),
    );
    localStorage.setItem(
      "__store__thel-layout.json",
      JSON.stringify({
        layout: {
          sessions: [
            {
              id: "o1",
              name: "other",
              groups: [{ id: "g", terminals: [{ id: "t", title: "sh", cwd: "/home/test.old/src" }] }],
            },
          ],
        },
      }),
    );
  });
  await gotoApp(page, { git: gitRepo, label: "profile-w1" });
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill("feature");
  await page.getByRole("button", { name: "Create session" }).click();
  await page.locator("[data-session-list] [data-row-id]").first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Worktrees…" }).click();
  const dialog = page.getByRole("dialog", { name: "Worktrees of test" });
  const rows = dialog.getByTestId("worktree-row");
  await expect(rows.first()).toContainText("Session other (Default)");
  await expect(dialog.getByRole("button", { name: "Remove 1 unused" })).toBeVisible();
});
