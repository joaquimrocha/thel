import { test } from "./app";
import { gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

async function openNew(page: Page) {
  await page.keyboard.press("Control+Shift+N");
  await expect(
    page.getByText("Anchor a session to a folder or git worktree."),
  ).toBeVisible();
}

const gitRepo = {
  root: "/home/test",
  branches: ["main", "dev"],
  worktrees: [{ path: "/home/test", branch: "main", is_main: true }],
};

test("a non-git folder shows the plain-folder hint and can be created", async ({
  page,
}) => {
  await gotoApp(page);
  await openNew(page);
  await expect(page.getByText("Not a git repository.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create session" }),
  ).toBeEnabled();
});

test("creating a session focuses its new terminal", async ({ page }) => {
  await gotoApp(page);
  await openNew(page);
  await page.getByRole("button", { name: "Create session" }).click();
  // The terminal takes keyboard focus instead of the dialog handing it back to
  // the trigger, so you can type immediately.
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
});

for (const init of [false, true]) {
  test(`a missing folder is created${init ? " with git init" : ""} with its session`, async ({
    page,
  }) => {
    await gotoApp(page, { dirExists: false });
    await openNew(page);
    await page.getByPlaceholder("/path/to/folder").fill("/home/test/new");
    const gitBox = page.getByLabel("Initialize a git repository");
    await expect(gitBox).toBeChecked();
    if (!init) await gitBox.uncheck();
    await page.getByRole("button", { name: "Create folder and session" }).click();
    await expect(page.getByText("No sessions open.")).toBeHidden();
    const folders = await page.evaluate(
      () => (window as Record<string, any>).__MOCK__.folders,
    );
    expect(folders).toEqual([{ path: "/home/test/new", init }]);
  });
}

test("a git repo shows the worktree tabs", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await expect(page.getByText("Git repository")).toBeVisible();
  await expect(page.getByRole("tab", { name: "Use Worktree" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Create Worktree" })).toBeVisible();
});

test("Create Worktree is the tab a git repo opens on", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await expect(
    page.getByRole("tab", { name: "Create Worktree" }),
  ).toHaveAttribute("aria-selected", "true");
  await expect(page.getByPlaceholder("my-new-branch")).toBeVisible();
});

test("resolving a repo while typing leaves the caret in the path", async ({
  page,
}) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  const path = page.getByPlaceholder("/path/to/folder");
  await path.click();
  await path.fill("/home/test");
  // The Create Worktree tab mounts once the repo resolves; its branch field
  // must not steal focus from the path the user is still editing.
  await expect(page.getByPlaceholder("my-new-branch")).toBeVisible();
  await expect(path).toBeFocused();
});

test("create a worktree-backed session calls create_worktree", async ({
  page,
}) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill("feature");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByText("No sessions open.")).toBeHidden();
  const created = await page.evaluate(
    () => (window as Record<string, any>).__MOCK__.created?.length || 0,
  );
  expect(created).toBe(1);
});

test("a duplicate branch is blocked in the create-worktree tab", async ({
  page,
}) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByPlaceholder("my-new-branch").fill("dev");
  await expect(page.getByText(/already exists/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Create session" }),
  ).toBeDisabled();
});

test("a worktree session prefills the repo it came from", async ({ page }) => {
  await gotoApp(page, {
    worktreeInfo: {
      is_linked: true,
      path: "/home/test/thel.my-worktree",
      main: "/home/test/thel",
    },
  });
  await openNew(page);
  await expect(page.getByPlaceholder("/path/to/folder")).toHaveValue("~/thel/");
});

// Only a linked worktree redirects: a plain subdirectory of a repo reports the
// repo root as `main` too, and must still prefill the folder we started from.
test("a non-worktree session prefills its own folder", async ({ page }) => {
  await gotoApp(page, {
    worktreeInfo: {
      is_linked: false,
      path: "/home/test",
      main: "/home/test/thel",
    },
  });
  await openNew(page);
  await expect(page.getByPlaceholder("/path/to/folder")).toHaveValue("~/");
});

// The prefill has to be a real subdirectory: a bare "~" has no segment to
// complete, so it would pass whether or not the trailing slash is there.
test("the completion menu stays shut when the dialog opens", async ({
  page,
}) => {
  await gotoApp(page, {
    worktreeInfo: {
      is_linked: true,
      path: "/home/test/thel.my-worktree",
      main: "/home/test/thel",
    },
    completeDir: ["/home/test/thelma", "/home/test/thelonious"],
  });
  await openNew(page);
  // The dialog focuses the path input, which would otherwise open the menu.
  await expect(page.getByPlaceholder("/path/to/folder")).toBeFocused();
  await expect(page.getByText(/thelonious/)).toHaveCount(0);
});

test("directory autocomplete shows suggestions while typing", async ({
  page,
}) => {
  await gotoApp(page, {
    completeDir: ["/home/test/projects", "/home/test/photos"],
  });
  await openNew(page);
  const path = page.getByPlaceholder("/path/to/folder");
  await path.click();
  await path.fill("/home/test/p");
  await expect(page.getByText(/projects/).first()).toBeVisible();
});

test("Enter selects the highlighted folder completion", async ({ page }) => {
  await gotoApp(page, {
    completeDir: ["/home/test/projects", "/home/test/photos"],
  });
  await openNew(page);
  const path = page.getByPlaceholder("/path/to/folder");
  await path.click();
  await path.fill("/home/test/p");
  await expect(page.getByText(/projects/).first()).toBeVisible();

  await path.press("Enter");
  // Picks the highlighted folder (with a trailing slash) instead of creating
  // the session, so the dialog stays open.
  await expect(path).toHaveValue(/projects\/$/);
  await expect(
    page.getByText("Anchor a session to a folder or git worktree."),
  ).toBeVisible();
});

test("fetching offers a branch that was only pushed upstream", async ({
  page,
}) => {
  await gotoApp(page, {
    git: { ...gitRepo, remotes: ["origin/main"], fetchedRemotes: ["origin/new-feature"] },
  });
  await openNew(page);
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByRole("button", { name: "Options" }).click();

  const base = page.getByPlaceholder("HEAD");
  await base.click();
  await expect(page.getByRole("button", { name: "origin/main" })).toBeVisible();
  await expect(page.getByRole("button", { name: "origin/new-feature" })).toBeHidden();

  await page.getByRole("button", { name: "Fetch remote branches" }).click();
  await base.click();
  const pushed = page.getByRole("button", { name: "origin/new-feature" });
  await expect(pushed).toBeVisible();

  // Picking it makes the fetched branch the base the worktree starts from.
  await pushed.click();
  await expect(base).toHaveValue("origin/new-feature");
  await page.getByPlaceholder("my-new-branch").fill("my-fix");
  await page.getByRole("button", { name: "Create session" }).click();
  const created = await page.evaluate(
    () => (window as Record<string, any>).__MOCK__.created?.[0],
  );
  expect(created.base).toBe("origin/new-feature");
  expect(created.branch).toBe("my-fix");
});

test("a repo with no remote offers no fetch button", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await page.getByRole("tab", { name: "Create Worktree" }).click();
  await page.getByRole("button", { name: "Options" }).click();
  await expect(page.getByPlaceholder("HEAD")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Fetch remote branches" }),
  ).toBeHidden();
});

test("a pull request opens in its own worktree", async ({ page }) => {
  await gotoApp(page, { git: { ...gitRepo, remotes: ["origin/main"] } });
  await openNew(page);
  await page.getByRole("tab", { name: "Pull Request" }).click();
  const input = page.getByPlaceholder(/pull\/123/);

  await input.fill("https://github.com/owner/repo/pull/42/files");
  await expect(page.getByText(/into the branch pr-42/)).toBeVisible();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByText("No sessions open.")).toBeHidden();

  const mock = await page.evaluate(() => (window as Record<string, any>).__MOCK__);
  expect(mock.pulled).toEqual({
    cwd: "/home/test",
    source: "https://github.com/owner/repo.git",
    number: 42,
  });
  expect(mock.created).toEqual([
    { repoRoot: "/home/test", path: "/home/test.pr-42", branch: "pr-42", base: "abc1234" },
  ]);
});

test("a pull request that is not one, or already checked out, is blocked", async ({
  page,
}) => {
  await gotoApp(page, {
    git: {
      ...gitRepo,
      worktrees: [
        ...gitRepo.worktrees,
        { path: "/home/test.pr-7", branch: "pr-7", is_main: false },
      ],
    },
  });
  await openNew(page);
  await page.getByRole("tab", { name: "Pull Request" }).click();
  const input = page.getByPlaceholder(/pull\/123/);
  const create = page.getByRole("button", { name: "Create session" });

  await input.fill("feature");
  await expect(page.getByText(/Enter a pull request number/)).toBeVisible();
  await expect(create).toBeDisabled();

  await input.fill("#7");
  await expect(page.getByText(/already has a worktree/)).toBeVisible();
  await expect(create).toBeDisabled();
});

test("a pull request that fails to fetch says why", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await page.evaluate(() => {
    (window as Record<string, any>).__MOCK__.fetchPullFails = "couldn't find remote ref";
  });
  await openNew(page);
  await page.getByRole("tab", { name: "Pull Request" }).click();
  await page.getByPlaceholder(/pull\/123/).fill("9");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByText(/couldn't find remote ref/)).toBeVisible();
  const created = await page.evaluate(
    () => (window as Record<string, any>).__MOCK__.created,
  );
  expect(created).toBeUndefined();
});

test("a branch that has a worktree points to Use Worktree", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await page.getByPlaceholder("my-new-branch").fill("main");
  await expect(
    page.getByText('Branch "main" already has a worktree. Pick it under Use Worktree.'),
  ).toBeVisible();
});

test("Use Worktree finds a worktree or a branch by name", async ({ page }) => {
  await gotoApp(page, {
    git: {
      root: "/home/test",
      branches: ["main", "dev", "old-fix"],
      remotes: ["origin/main", "origin/pushed"],
      worktrees: [
        { path: "/home/test", branch: "main", is_main: true },
        { path: "/home/test.dev", branch: "dev" },
      ],
    },
  });
  await openNew(page);
  await page.getByRole("tab", { name: "Use Worktree" }).click();
  const search = page.getByLabel("Search worktrees and branches");
  await expect(search).toBeFocused();
  const row = (name: string) => page.getByRole("button", { name: new RegExp(`^${name}`) });
  // Branches with a worktree show once, as the worktree.
  await expect(row("dev")).toHaveCount(1);
  await expect(row("old-fix")).toBeVisible();
  await expect(row("pushed")).toContainText("origin");

  await search.fill("dev");
  await expect(row("dev")).toBeVisible();
  await expect(row("old-fix")).toBeHidden();
  await search.fill("nothing like it");
  await expect(page.getByText("No worktree or branch matches.")).toBeVisible();

  // Picking a branch with no worktree makes one for it.
  await search.fill("fix");
  await row("old-fix").click();
  await page.getByRole("button", { name: "Create session" }).click();
  const created = await page.evaluate(
    () => (window as Record<string, any>).__MOCK__.created?.[0],
  );
  expect(created).toMatchObject({ branch: "old-fix", base: null, path: "/home/test.old-fix" });
});

test("a branch with no worktree points to Use Worktree", async ({ page }) => {
  await gotoApp(page, { git: gitRepo });
  await openNew(page);
  await page.getByPlaceholder("my-new-branch").fill("dev");
  await expect(
    page.getByText('A branch named "dev" already exists. Find it under Use Worktree.'),
  ).toBeVisible();
});

type Mock = { created?: { base: string | null }[]; updated?: { repoRoot: string; branch: string }[] };
const mock = (page: Page) => page.evaluate(() => (window as never as { __MOCK__: Mock }).__MOCK__);

test("a new worktree starts from its base brought up to date", async ({ page }) => {
  await gotoApp(page, { git: { ...gitRepo, remotes: ["origin/main"] } });
  await openNew(page);
  await page.getByPlaceholder("my-new-branch").fill("my-fix");
  const update = page.getByRole("checkbox", { name: "Update main from the remote first" });
  await expect(update).toBeChecked();
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  const m = await mock(page);
  expect(m.updated).toEqual([{ repoRoot: "/home/test", branch: "main" }]);
  expect(m.created?.[0].base).toBe("main");
});

test("a base that could not be updated says why and starts from the remote", async ({ page }) => {
  await gotoApp(page, {
    git: { ...gitRepo, remotes: ["origin/main"], updateNote: "main has uncommitted changes in /home/test. Started from origin/main." },
  });
  await openNew(page);
  await page.getByPlaceholder("my-new-branch").fill("my-fix");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByText("main has uncommitted changes in /home/test.")).toBeVisible();
  expect((await mock(page)).created?.[0].base).toBe("f00dfeed");
});

test("turning the update off is remembered, and no remote means no update", async ({ page }) => {
  await gotoApp(page, { git: { ...gitRepo, remotes: ["origin/main"] } });
  await openNew(page);
  await page.getByRole("checkbox", { name: "Update main from the remote first" }).click();
  await page.getByPlaceholder("my-new-branch").fill("my-fix");
  await page.getByRole("button", { name: "Create session" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect((await mock(page)).updated).toBeUndefined();
  await openNew(page);
  await expect(page.getByRole("checkbox", { name: "Update main from the remote first" })).not.toBeChecked();
});

test("Use Worktree shows how each worktree's branch stands", async ({ page }) => {
  await gotoApp(page, {
    git: {
      ...gitRepo,
      worktrees: [...gitRepo.worktrees, { path: "/home/test.done", branch: "done" }, { path: "/home/test.wip", branch: "wip" }],
      states: { done: { merged: true, ahead: 0, behind: 2 }, wip: { merged: false, ahead: 3, behind: 0 } },
    },
  });
  await openNew(page);
  await page.getByRole("tab", { name: "Use Worktree" }).click();
  await expect(page.getByRole("button", { name: /done.*Merged/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /wip.*3 ahead/ })).toBeVisible();
});
