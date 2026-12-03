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
  await expect(rows).toHaveCount(0);
  await expect(dialog.getByText("This repo has no linked worktrees.")).toBeVisible();
  const removed = await page.evaluate(() => (window as never as MockWindow).__MOCK__.removed);
  expect(removed).toEqual([
    { repoRoot: "/home/test", path: "/home/test.old", force: false },
    { repoRoot: "/home/test", path: "/home/test.older", force: false },
  ]);
});
