import { test, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

const gitRepo = {
  root: "/home/test",
  branches: ["main", "dev"],
  worktrees: [{ path: "/home/test", branch: "main", is_main: true }],
};

interface MockWindow {
  __MOCK__: { spawns?: Record<string, { cwd?: string; args?: string[] }> };
}

const spawned = (page: Page) =>
  page.evaluate(() => Object.values((window as never as MockWindow).__MOCK__.spawns ?? {}));

async function openCreateWorktree(page: Page, branch: string) {
  await page.keyboard.press("Control+Shift+N");
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill(branch);
}

test("a repo's setup command runs in a Setup tab of each new worktree", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openCreateWorktree(page, "feature");
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Setup command").fill("pnpm install && cp $THEL_REPO_DIR/.env .");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const tabs = page.getByTestId("terminal-tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toContainText("Setup");
  // The session's own terminal stays in front.
  await expect(tabs.first()).toHaveClass(/bg-secondary text-secondary-foreground/);
  await expect
    .poll(() => spawned(page))
    .toContainEqual({
      cwd: "/home/test.feature",
      args: [
        "-l",
        "-c",
        expect.stringMatching(
          /^export THEL_REPO_DIR='\/home\/test'; pnpm install && cp \$THEL_REPO_DIR\/\.env \.; exec /,
        ),
      ],
    });

  // The repo remembers it: the next worktree shows it without opening Options.
  await openCreateWorktree(page, "other");
  await expect(page.getByText("Setup: pnpm install && cp $THEL_REPO_DIR/.env .")).toBeVisible();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toContainText("Setup");
});

test("no setup command, no Setup tab; clearing it forgets it", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openCreateWorktree(page, "plain");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("terminal-tab")).toHaveCount(1);

  await openCreateWorktree(page, "one");
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Setup command").fill("make deps");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByTestId("terminal-tab")).toHaveCount(2);

  await openCreateWorktree(page, "two");
  await page.getByRole("button", { name: "Options" }).click();
  await expect(page.getByLabel("Setup command")).toHaveValue("make deps");
  await page.getByLabel("Setup command").fill("");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.getByTestId("terminal-tab")).toHaveCount(1);
  await page.reload();
  await openCreateWorktree(page, "three");
  await expect(page.getByText(/^Setup:/)).toHaveCount(0);
});

test("the Setup tab joins the layout's first pane and leaves focus there", async ({ page }) => {
  // Pane 0 sits on the right, as after a swap.
  await page.addInitScript(() =>
    localStorage.setItem(
      "thel.sessionLayouts",
      JSON.stringify([
        {
          id: "l",
          name: "swapped",
          panes: [["Terminal"], ["Terminal", "Terminal"]],
          layout: { t: "split", dir: "row", children: [{ t: "leaf", group: "1" }, { t: "leaf", group: "0" }] },
        },
      ]),
    ),
  );
  await gotoApp(page, { git: gitRepo });
  await openCreateWorktree(page, "feature");
  await page.getByRole("button", { name: /^Layout: / }).click();
  await page.getByRole("menuitemcheckbox", { name: /swapped/ }).click();
  await page.getByRole("button", { name: "Options" }).click();
  await page.getByLabel("Setup command").fill("make deps");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  const panes = page.locator("[data-pane-group]");
  await expect(panes).toHaveCount(2);
  // Panes render in their groups' order; find them by place.
  const x = async (i: number) => (await panes.nth(i).boundingBox())!.x;
  const [left, right] = (await x(0)) < (await x(1)) ? [panes.nth(0), panes.nth(1)] : [panes.nth(1), panes.nth(0)];
  const tabs = left.getByTestId("terminal-tab");
  await expect(tabs).toHaveCount(3);
  await expect(tabs.last()).toContainText("Setup");
  await expect(tabs.first()).toHaveClass(/bg-secondary text-secondary-foreground/);
  await expect(right.getByTestId("terminal-tab")).toHaveCount(1);
});
