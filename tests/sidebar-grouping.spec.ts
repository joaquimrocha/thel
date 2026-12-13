import { test, gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

// Two checkouts of one repo (the main one and a linked worktree) and a folder
// outside any repo.
const layout = {
  activeSessionId: "s0",
  sessions: [
    session("s0", "thel", "/work/thel"),
    session("s1", "feature", "/work/thel.feature"),
    session("s2", "notes", "/home/u/notes"),
  ],
};

function session(id: string, name: string, cwd: string) {
  return {
    id,
    name,
    cwd,
    groups: [
      {
        id: `g-${id}`,
        activeTerminalId: `t-${id}`,
        terminals: [{ id: `t-${id}`, title: "shell", command: "bash", args: [] }],
      },
    ],
    layout: { t: "leaf", group: `g-${id}` },
    activeGroupId: `g-${id}`,
  };
}

async function open(
  page: Page,
  grouping?: boolean,
  l: typeof layout = layout,
  branch?: string,
  git: Record<string, unknown> = {},
) {
  await page.addInitScript(
    ([l, g]) => {
      localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout: l }));
      if (g) localStorage.setItem("thel.groupSessionsByRepo", "1");
    },
    [l, grouping] as const,
  );
  await gotoApp(page, { git: { root: "/work/thel", branch, ...git } });
}

const rows = (page: Page) => page.locator("[data-session-list] [data-row-id]");
const header = (page: Page) => page.getByRole("button", { name: "thel repo" });
const group = (page: Page) => page.locator("[data-repo-group='/work/thel']");

test("off by default; the settings switch groups a repo's worktrees under it", async ({
  page,
}) => {
  await open(page);
  await expect(rows(page)).toHaveCount(3);
  await expect(header(page)).toHaveCount(0);

  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Sessions" }).click();
  await page.getByLabel("Group sessions by repo").click();
  await page.keyboard.press("Escape");

  await expect(header(page)).toBeVisible();
  // Expanded: the sessions are visible, so no need for a count.
  await expect(header(page)).not.toContainText("2");
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);
  // The non-repo session stays a plain row after the groups.
  await expect(rows(page).last()).toContainText("notes");
  await expect(group(page).locator("[data-row-id='s2']")).toHaveCount(0);
});

test("folding a group hides its rows and shows a count; expanding drops it", async ({
  page,
}) => {
  await open(page, true);
  await expect(header(page)).toHaveAttribute("aria-expanded", "true");
  await expect(group(page)).not.toContainText("2");
  await header(page).click();
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");
  await expect(group(page)).toContainText("2");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText("notes");

  await page.reload();
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");
  await expect(rows(page)).toHaveCount(1);
});

test("switching to a session in a folded group unfolds it", async ({ page }) => {
  await open(page, true);
  await header(page).click();
  await expect(rows(page)).toHaveCount(1);

  await page.keyboard.press("Control+Shift+P");
  await page
    .getByPlaceholder("Type a command or search sessions...")
    .fill("feature");
  // The palette picks the match a render after the input changes; Enter
  // before that activates nothing.
  await expect(page.getByRole("option", { name: /feature/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Enter");

  await expect(header(page)).toHaveAttribute("aria-expanded", "true");
  await expect(rows(page)).toHaveCount(3);
  await expect(page.locator("[data-row-id='s1']")).toHaveClass(/bg-secondary/);
});

test("the icon rail keeps the grouped order", async ({ page }) => {
  // Interleaved: the non-repo session sits between the repo's two worktrees,
  // so grouping visibly reorders the list.
  await open(page, true, {
    activeSessionId: "s0",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s2", "notes", "/home/u/notes"),
      session("s1", "feature", "/work/thel.feature"),
    ],
  });
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);

  await page.keyboard.press("Control+Shift+B");
  const icons = page.locator("[data-session-rail] button");
  await expect(icons).toHaveCount(3);
  expect(
    await icons.evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))),
  ).toEqual(["thel", "feature", "notes"]);
  // A thin line separates the repo group from the ungrouped icons.
  await expect(
    page.locator("[data-session-rail] [role='separator']"),
  ).toHaveCount(1);
});

test("keyboard navigation skips the rows of a folded group", async ({ page }) => {
  await open(page, true);
  await header(page).click();
  await page.keyboard.press("Control+Shift+E");
  await page.keyboard.press("Enter");
  // The only visible row is the ungrouped session, so Enter lands there.
  await expect(page.locator("[data-row-id='s2']")).toHaveClass(/bg-secondary/);
});

test("cycling sessions skips a folded group instead of springing it open", async ({
  page,
}) => {
  await open(page, true, {
    activeSessionId: "s3",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
      session("s3", "other", "/home/u/other"),
    ],
  });
  await header(page).click();
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");

  // From the last visible row, next wraps to the first visible row, not into
  // the folded group.
  await page.keyboard.press("Control+Alt+PageDown");
  await expect(page.locator("[data-row-id='s2']")).toHaveClass(/bg-secondary/);
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");

  // And back the other way.
  await page.keyboard.press("Control+Alt+PageUp");
  await expect(page.locator("[data-row-id='s3']")).toHaveClass(/bg-secondary/);
  await expect(header(page)).toHaveAttribute("aria-expanded", "false");
});

test("cycling still works when every group is folded", async ({ page }) => {
  await open(page, true, {
    activeSessionId: "s0",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
    ],
  });
  await header(page).click();
  await expect(rows(page)).toHaveCount(0);

  // Nothing is on screen to land on, so cycling falls back to the full list
  // and unfolds the group it lands in.
  await page.keyboard.press("Control+Alt+PageDown");
  await expect(header(page)).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("[data-row-id='s1']")).toHaveClass(/bg-secondary/);
});

test("an ungrouped session sits where it is, not below every group", async ({
  page,
}) => {
  await open(page, true, {
    activeSessionId: "s2",
    sessions: [
      session("s2", "notes", "/home/u/notes"),
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
    ],
  });
  // It leads the sidebar because it leads the session list.
  await expect(rows(page)).toHaveText([/notes/, /thel/, /feature/]);
  await expect(group(page).locator("[data-row-id='s2']")).toHaveCount(0);
});

test("moving an ungrouped session hops a whole group at a time", async ({
  page,
}) => {
  await open(page, true, {
    activeSessionId: "s2",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
    ],
  });
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);

  // One press clears the group, rather than burying the row inside it.
  await page.keyboard.press("Control+Alt+Shift+PageUp");
  await expect(rows(page)).toHaveText([/notes/, /thel/, /feature/]);
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);

  // Already at the top, so this is a no-op.
  await page.keyboard.press("Control+Alt+Shift+PageUp");
  await expect(rows(page)).toHaveText([/notes/, /thel/, /feature/]);

  await page.keyboard.press("Control+Alt+Shift+PageDown");
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);
});

test("moving a grouped session stops at the group's edge", async ({ page }) => {
  await open(page, true, {
    activeSessionId: "s1",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
    ],
  });
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);

  // Inside the group the row still swaps with its neighbour.
  await page.keyboard.press("Control+Alt+Shift+PageUp");
  await expect(group(page).locator("[data-row-id]")).toHaveText([/feature/, /thel/]);

  // Now at the group's top, and it cannot leave the repo, so pressing again
  // does nothing. It must not take the group with it.
  await page.keyboard.press("Control+Alt+Shift+PageUp");
  await expect(group(page).locator("[data-row-id]")).toHaveText([/feature/, /thel/]);
  await expect(rows(page)).toHaveText([/feature/, /thel/, /notes/]);

  // Same at the bottom edge, where the loose session sits just beyond.
  await page.keyboard.press("Control+Alt+Shift+PageDown");
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);
  await page.keyboard.press("Control+Alt+Shift+PageDown");
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);
});

test("dragging a grouped session past the group leaves the group put", async ({
  page,
}) => {
  await open(page, true, {
    activeSessionId: "s0",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
    ],
  });
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);

  // The group's first row is where the group is drawn, so letting it land
  // beyond the loose session used to carry the whole group down with it.
  const first = page.locator("[data-row-id='s0']");
  const notes = page.locator("[data-row-id='s2']");
  const dt = await page.evaluateHandle(() => new DataTransfer());
  await first.dispatchEvent("dragstart", { dataTransfer: dt });
  const box = (await notes.boundingBox())!;
  await notes.dispatchEvent("dragover", {
    dataTransfer: dt,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height * 0.85,
  });
  await first.dispatchEvent("dragend", { dataTransfer: dt });

  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);
});

test("dragging a group header moves the whole group", async ({ page }) => {
  await open(page, true, {
    activeSessionId: "s2",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
    ],
  });
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);

  // The header row is the group's drag handle. Cross the loose row's midpoint
  // rather than using dragTo, which drops at the centre.
  const head = page.locator("[data-repo-group='/work/thel'] > div").first();
  const notes = page.locator("[data-row-id='s2']");
  const drag = async (frac: number) => {
    // The previous drop's 150ms slide moves the row but not the wrapper the
    // midpoint is measured on; a box read mid-slide lands on the wrong side.
    await expect(notes).toHaveCSS("transform", "none");
    const dt = await page.evaluateHandle(() => new DataTransfer());
    await head.dispatchEvent("dragstart", { dataTransfer: dt });
    const box = (await notes.boundingBox())!;
    await notes.dispatchEvent("dragover", {
      dataTransfer: dt,
      clientX: box.x + box.width / 2,
      clientY: box.y + box.height * frac,
    });
    await head.dispatchEvent("dragend", { dataTransfer: dt });
  };

  await drag(0.85);
  await expect(rows(page)).toHaveText([/notes/, /thel/, /feature/]);
  // Both sessions travelled together, so the group is still whole.
  await expect(group(page).locator("[data-row-id]")).toHaveText([/thel/, /feature/]);

  await drag(0.15);
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);
});

test("dragging over a group's first row does not fling the row past the group", async ({
  page,
}) => {
  // The bug: `after` came from the hovered *row's* midpoint, so nudging one
  // pixel down the group's first row sent the dragged session clear of the
  // whole group. The group's own midpoint decides now.
  await open(page, true, {
    activeSessionId: "s2",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "notes", "/home/u/notes"),
    ],
  });
  await expect(rows(page)).toHaveText([/thel/, /feature/, /notes/]);

  const notes = page.locator("[data-row-id='s2']");
  const first = page.locator("[data-row-id='s0']");
  const dt = await page.evaluateHandle(() => new DataTransfer());
  await notes.dispatchEvent("dragstart", { dataTransfer: dt });

  // Just below the first row's midpoint, but still well above the group's.
  const box = (await first.boundingBox())!;
  await first.dispatchEvent("dragover", {
    dataTransfer: dt,
    clientX: box.x + box.width / 2,
    clientY: box.y + box.height * 0.6,
  });
  await expect(rows(page)).toHaveText([/notes/, /thel/, /feature/]);
  await notes.dispatchEvent("dragend", { dataTransfer: dt });
});

test("a dragged row does not light up the rows it crosses", async ({ page }) => {
  await open(page, true);
  const notes = page.locator("[data-row-id='s2']");
  const other = page.locator("[data-row-id='s1']");

  // Hovering with no drag in flight highlights, as usual.
  await other.hover();
  await expect(other).toHaveClass(/hover:bg-secondary/);

  const dt = await page.evaluateHandle(() => new DataTransfer());
  await notes.dispatchEvent("dragstart", { dataTransfer: dt });
  // While dragging, the hover style is off, so crossing a row leaves no trail.
  await expect(other).not.toHaveClass(/hover:bg-secondary/);
  await notes.dispatchEvent("dragend", { dataTransfer: dt });

  // A real pointer move re-arms it.
  await page.mouse.move(5, 5);
  await other.hover();
  await expect(other).toHaveClass(/hover:bg-secondary/);
});

test("a row hides the branch name when it matches, but keeps the branch icon", async ({
  page,
}) => {
  await open(
    page,
    true,
    {
      activeSessionId: "s0",
      sessions: [
        session("s0", "thel", "/work/thel"),
        session("s1", "thel.feature", "/work/thel.feature"),
      ],
    },
    "feature",
  );
  // s1's displayed name is "feature" (the group prefix dropped) and its
  // branch is also "feature": the icon still marks it as a branch, but the
  // name isn't repeated.
  const row = page.locator("[data-row-id='s1']");
  await expect(row.locator("[data-branch-icon]")).toBeVisible();
  await expect(row.locator("[data-branch-name]")).toHaveCount(0);

  // s0's branch is also "feature" but its name is "thel": still different,
  // so the branch line spells it out.
  const s0 = page.locator("[data-row-id='s0']");
  await expect(s0.locator("[data-branch-name]")).toHaveText("feature");
});

test("a grouped row drops the repo name its session is prefixed with", async ({
  page,
}) => {
  await open(page, true, {
    activeSessionId: "s0",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "thel.feature", "/work/thel.feature"),
      session("s2", "thel.notes", "/home/u/notes"),
    ],
  });
  // The header already says "thel", so only the part after it is left; the
  // session named exactly after the repo keeps its name, and an ungrouped one
  // is untouched.
  await expect(group(page).locator("[data-row-id]")).toHaveText([
    /^thel/,
    /^feature/,
  ]);
  await expect(rows(page).last()).toContainText("thel.notes");
});

test("a group's + button opens a new session anchored to its repo root", async ({
  page,
}) => {
  await open(page, true);
  await page.getByLabel("New session in thel").click({ force: true });
  await expect(
    page.getByText("Anchor a session to a folder or git worktree."),
  ).toBeVisible();
  await expect(page.getByPlaceholder("/path/to/folder")).toHaveValue("/work/thel/");
});

test("a group's menu closes all its sessions after one confirmation", async ({ page }) => {
  await open(page, true);
  await expect(rows(page)).toHaveCount(3);
  await header(page).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "New session here" })).toBeVisible();
  // One profile only: nowhere to move to.
  await expect(page.getByRole("menuitem", { name: "Move to profile" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Close all sessions" }).click();

  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Close all 2 sessions in “thel”?");
  await dialog.getByRole("button", { name: "Close sessions" }).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toHaveText(/notes/);
});

test("a session's menu duplicates it into a new session in the same folder", async ({
  page,
}) => {
  await open(page);
  await rows(page).filter({ hasText: "notes" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Duplicate" }).click();

  await expect(rows(page)).toHaveCount(4);
  await expect(rows(page).filter({ hasText: "notes" })).toHaveCount(2);
});

test("a session's menu copies its path and opens its folder", async ({ page }) => {
  await open(page);
  const notes = rows(page).filter({ hasText: "notes" });
  await notes.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy path" }).click();
  await expect(page.getByText("Copied path")).toBeVisible();
  const mock = () =>
    page.evaluate(
      () => (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__,
    );
  expect((await mock()).clipboard).toBe("/home/u/notes");

  await notes.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open folder" }).click();
  await expect.poll(async () => (await mock()).lastOpenedUrl).toBe("file:///home/u/notes");
});

test("the sidebar menu toggles grouping and collapses the panel", async ({
  page,
}) => {
  await open(page);
  await expect(header(page)).toHaveCount(0);

  // Hovering the menu button is enough to reach the options.
  await page.getByRole("button", { name: "Sidebar menu" }).hover();
  const menu = page.getByRole("menu", { name: "Sidebar menu" });
  await expect(menu).toBeVisible();

  await menu
    .getByRole("menuitemcheckbox", { name: "Group sessions by repo" })
    .click();
  await expect(header(page)).toBeVisible();

  await menu.getByRole("menuitem", { name: /Collapse sidebar/ }).click();
  await expect(page.locator("[data-session-list]")).toBeHidden();
});

test("Ctrl+Alt+B toggles the sidebar menu", async ({ page }) => {
  await open(page);
  const menu = page.getByRole("menu", { name: "Sidebar menu" });
  await expect(menu).toBeHidden();

  await page.keyboard.press("Control+Alt+B");
  await expect(menu).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  // The rail's menu takes over once the sidebar is collapsed.
  await page.keyboard.press("Control+Shift+B");
  await expect(page.locator("[data-session-list]")).toBeHidden();
  await page.keyboard.press("Control+Alt+B");
  await expect(menu).toBeVisible();
});

test("a failed copy of a session's path says so", async ({ page }) => {
  await open(page);
  await page.evaluate(() => {
    (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__.clipboardFails = true;
  });
  await rows(page).filter({ hasText: "notes" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy path" }).click();
  await expect(page.getByText("Could not copy the path: clipboard unavailable")).toBeVisible();
  await expect(page.getByText("Copied path")).toBeHidden();
});

test("a group's menu makes all its sessions inactive", async ({ page }) => {
  await open(page, true);
  await expect(group(page).locator("[data-row-id]")).toHaveCount(2);
  await header(page).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Make all inactive" }).click();
  await expect(group(page)).toHaveCount(0);
  const killed = () =>
    page.evaluate(() => (window as never as { __MOCK__: { killed?: string[] } }).__MOCK__.killed ?? []);
  await expect.poll(killed).toContain("t-s0");
  await page.getByRole("button", { name: /^Inactive\s*2$/ }).click();
  const folded = page.locator("[data-inactive-group='/work/thel']");
  await expect(folded).toContainText("thel");
  await expect(folded.locator("[data-row-id]")).toHaveCount(0);
  await folded.getByRole("button", { name: /^thel\s*2$/ }).click();
  await expect(folded.locator("[data-row-id]")).toHaveCount(2);
  const sectionMenu = page.getByRole("button", { name: "Inactive options" });
  await sectionMenu.click();
  await page.getByRole("menuitem", { name: "Collapse all" }).click();
  await expect(folded.locator("[data-row-id]")).toHaveCount(0);
  await expect(page.getByRole("menu")).toHaveCount(0);
  await sectionMenu.click();
  await page.getByRole("menuitem", { name: "Expand all" }).click();
  await expect(folded.locator("[data-row-id]")).toHaveCount(2);

  await folded.locator("[data-row-id='s1']").click();
  await expect(group(page).locator("[data-row-id]")).toHaveCount(1);
  await expect(folded.locator("[data-row-id='s0']")).toHaveCount(1);
  const own = group(page).getByRole("button", { name: /^Inactive\s*1$/ });
  await own.click();
  await expect(group(page).locator("[data-row-id='s0']")).toHaveCount(1);
  await expect(folded.getByText("thel", { exact: true })).toHaveCount(2);
  await expect(page.locator("[data-row-id='s0']")).toHaveCount(1);
  await own.click();
  await header(page).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Make all inactive" })).toBeVisible();
});

test("a session whose branch is merged shows a merge mark", async ({ page }) => {
  await open(page, false, layout, "feature", {
    states: { feature: { merged: true, ahead: 0, behind: 3 } },
  });
  const feature = page.locator("[data-row-id='s1']");
  await expect(feature.getByLabel("Merged")).toBeVisible();
  await expect(feature.locator("[data-branch-icon]")).toHaveAttribute("aria-label", "Merged");
  await expect(rows(page).filter({ hasText: "notes" }).getByLabel("Merged")).toHaveCount(0);
});

test("a session in a GitHub repo can open the repo's page", async ({ page }) => {
  const url = "https://github.com/o/thel";
  await open(page, false, layout, "feature", { github: url });
  await rows(page).filter({ hasText: "notes" }).click({ button: "right" });
  await expect(page.getByRole("menuitem", { name: "Copy path" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Open on GitHub" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.locator("[data-row-id='s1']").click({ button: "right" });
  await page.getByRole("menuitem", { name: "Open on GitHub" }).click();
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __MOCK__: { lastOpenedUrl?: string } }).__MOCK__.lastOpenedUrl))
    .toBe(url);
});
