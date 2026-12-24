import { test, createSession } from "./app";
import { gotoApp, expect } from "./app";
import type { Page } from "@playwright/test";

const rows = (page: Page) => page.locator("[data-session-list] [data-row-id]");

async function openNotes(page: Page, row: ReturnType<typeof rows>) {
  await row.click({ button: "right" });
  await page.getByRole("menuitem", { name: "Notes" }).click();
}

// Typing saves after a debounce and "Save" only leaves the editor, so a
// reload right after it can beat the write. Wait for it to reach the mock disk.
async function noteOnDisk(page: Page, text: string) {
  await expect
    .poll(() =>
      page.evaluate(() =>
        Object.keys(localStorage)
          .filter((k) => k.startsWith("__note__"))
          .map((k) => localStorage.getItem(k)),
      ),
    )
    .toContain(text);
}

test("a saved note marks the row, and the mark opens the panel", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const mark = rows(page).first().getByTestId("notes-indicator");
  await expect(mark).toHaveCount(0);

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("remember this");
  await panel.getByRole("button", { name: "Save" }).click();
  await expect(mark).toBeVisible();

  await panel.getByRole("button", { name: "Close" }).click();
  await expect(panel).toBeHidden();
  await mark.click();
  await expect(panel.getByText("remember this")).toBeVisible();

  await noteOnDisk(page, "remember this");
  await page.reload();
  await expect(rows(page).first().getByTestId("notes-indicator")).toBeVisible();
});

test("notes are written as markdown and render on save", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  // A session with no notes opens straight into the editor.
  const editor = panel.getByRole("textbox");
  await expect(editor).toBeVisible();
  await editor.fill("## Plan\n\n- [ ] ship it");

  await panel.getByRole("button", { name: "Save" }).click();
  await expect(panel.getByText("Plan")).toBeVisible();
  const box = panel.getByRole("checkbox");
  await expect(box).not.toBeChecked();

  // Ticking a rendered checkbox writes the change back into the markdown.
  await box.check();
  await expect(box).toBeChecked();
  await panel.getByRole("button", { name: "Edit" }).click();
  await expect(editor).toHaveValue("## Plan\n\n- [x] ship it");
});

test("Enter continues a checklist and Ctrl+S saves", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  const editor = panel.getByRole("textbox");
  await editor.fill("- [x] first");
  await editor.press("End");
  await editor.press("Enter");
  await editor.type("second");
  await expect(editor).toHaveValue("- [x] first\n- [ ] second");

  // Enter on the empty item that follows ends the list.
  await editor.press("Enter");
  await editor.press("Enter");
  await expect(editor).toHaveValue("- [x] first\n- [ ] second\n");

  await editor.press("Control+s");
  await expect(editor).toBeHidden();
  await expect(panel.getByRole("checkbox")).toHaveCount(2);

  // The rendered view takes focus on save, so Ctrl+Enter goes back to editing.
  await page.keyboard.press("Control+Enter");
  await expect(editor).toBeVisible();
});

test("Escape leaves the editor before it closes the panel", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  const editor = panel.getByRole("textbox");
  await editor.fill("half a thought");

  await editor.press("Escape");
  await expect(editor).toBeHidden();
  await expect(panel).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
});

test("notes survive closing and reopening the panel", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("remember this");
  // The shortcut is suppressed while an input has focus, so leave the editor
  // first; that is also how the panel behaves for real.
  await panel.getByRole("button", { name: "Save" }).click();
  await page.keyboard.press("Control+Alt+N");
  await expect(panel).toBeHidden();

  await page.keyboard.press("Control+Alt+N");
  await expect(panel.getByText("remember this")).toBeVisible();
  // The panel takes focus as it opens, so its keys work without a click first.
  await page.keyboard.press("Control+Enter");
  await expect(panel.getByRole("textbox")).toBeFocused();

  // Nothing is kept in memory across a restart: this comes back off disk.
  await noteOnDisk(page, "remember this");
  await page.reload();
  await openNotes(page, rows(page).first());
  await expect(panel.getByText("remember this")).toBeVisible();
});

test("closing a session takes its notes with it", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("scratch");
  await panel.getByRole("button", { name: "Save" }).click();

  await rows(page).first().click({ button: "right" });
  await page.getByRole("menuitem", { name: "Close" }).click();
  await page.getByRole("button", { name: "Close session" }).click();
  await expect(rows(page)).toHaveCount(0);

  // A new session reuses no ids, so its notes start empty.
  await createSession(page);
  await openNotes(page, rows(page).first());
  await expect(panel.getByRole("textbox")).toHaveValue("");
});

test("selecting text in the rendered notes does not open the editor", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const editor = panel.getByRole("textbox");

  await openNotes(page, rows(page).first());
  await editor.fill("some copyable words here");
  await panel.getByRole("button", { name: "Save" }).click();

  // Double-clicking a word is how you select it; the editor must stay away so
  // the selection survives long enough to be copied.
  await panel.getByText("some copyable words here").dblclick();
  await expect(editor).toBeHidden();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toContain(
    "copyable",
  );

  // The keyboard still gets into the editor.
  await page.keyboard.press("Control+Enter");
  await expect(editor).toBeVisible();
});

test("the notes panel resizes from its left edge and keeps its width", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const width = async () => Math.round((await panel.boundingBox())!.width);
  await openNotes(page, rows(page).first());
  await expect(panel).toBeVisible();
  const start = await width();

  const handle = panel.getByRole("separator", { name: "Resize panel" });
  // Waits for the panel to finish sliding in.
  await handle.hover();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 - 120, box.y + 200, { steps: 4 });
  await page.mouse.up();
  await expect.poll(width).toBe(start + 120);

  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await expect.poll(width).toBe(start + 104);

  await page.reload();
  await openNotes(page, rows(page).first());
  await expect.poll(width).toBe(start + 104);

  await handle.dblclick();
  await expect.poll(width).toBe(start);
  await page.reload();
  await openNotes(page, rows(page).first());
  await expect.poll(width).toBe(start);
});

test("a [[session]] link opens that session's notes", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await rows(page).nth(0).dblclick();
  await panel.locator("input").first().fill("api");
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel).toBeHidden();

  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("see [[API|the api]] and [[nope]]");
  await panel.getByRole("button", { name: "Save" }).click();

  // A name no session has stays plain text.
  await expect(panel.getByText("nope")).toHaveAttribute("title", "No session named nope");
  await panel.getByRole("link", { name: "the api" }).click();
  await expect(panel.getByText("api ·")).toBeVisible();
  // The linked session has no notes yet, so it opens into the editor.
  await expect(panel.getByRole("textbox")).toHaveValue("");

  // Its footer names the session that links here, and leads back to it.
  await expect(panel.getByText("Linked from")).toBeVisible();
  await panel.getByText("Linked from").getByRole("button").click();
  await expect(panel.getByRole("link", { name: "the api" })).toBeVisible();
  await expect(panel.getByText("Linked from")).toBeHidden();
});

test("typing [[ offers session names to link", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await rows(page).nth(0).dblclick();
  await panel.locator("input").first().fill("api");
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel).toBeHidden();

  await openNotes(page, rows(page).nth(1));
  const editor = panel.getByRole("textbox");
  const names = panel.getByRole("listbox", { name: "Notes to link" });
  await editor.pressSequentially("see [[A");
  await expect(names.getByRole("option", { name: "api" })).toBeVisible();

  // Escape drops the list before it leaves the editor.
  await editor.press("Escape");
  await expect(names).toBeHidden();
  await expect(editor).toBeVisible();

  await editor.pressSequentially("p");
  await editor.press("Enter");
  await expect(editor).toHaveValue("see [[api]]");
  await expect(names).toBeHidden();
});

test("the mind map draws the note's headings and lists", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("# Plan\n\nprose\n\n- ship it\n  - test it");
  await panel.getByRole("button", { name: "Save" }).click();

  await panel.getByRole("button", { name: "Mind map" }).click();
  const map = panel.getByRole("group", { name: "Mind map of the notes" });
  // A note under one title starts from it, not from the session's name.
  await expect(map.locator("[data-map-node]")).toHaveText(["Plan", "ship it", "test it"]);
  await expect(map.locator("path")).toHaveCount(2);

  await panel.getByRole("button", { name: "Text" }).click();
  await expect(panel.getByText("prose")).toBeVisible();
});

test("a code block in the notes copies with one click", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("```\nmake test\n```");
  await panel.getByRole("button", { name: "Save" }).click();

  await panel.getByText("make test").hover();
  await panel.getByRole("button", { name: "Copy code" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __MOCK__: { clipboard?: string } }).__MOCK__.clipboard,
      ),
    )
    .toBe("make test");
});

test("the graph shows linked sessions and opens their notes", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await rows(page).nth(0).dblclick();
  await panel.locator("input").first().fill("api");
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel).toBeHidden();

  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("see [[api]]");
  await panel.getByRole("button", { name: "Save" }).click();

  await panel.getByRole("button", { name: "Graph" }).click();
  const graph = panel.getByRole("img", { name: "Graph of linked notes" });
  await expect(graph.getByRole("button")).toHaveCount(2);
  await expect(graph.locator("line")).toHaveCount(1);

  await graph.getByRole("button", { name: "api" }).click();
  await expect(panel.getByText("api ·")).toBeVisible();
});

test("the palette finds sessions by what their notes say", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("# Plan\n- fix the flaky login test");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("button", { name: "Close" }).click();

  const input = page.getByPlaceholder("Type a command or search sessions...");
  await page.keyboard.press("Control+Shift+P");
  await input.fill("n:flaky");
  await expect(page.getByText("Sessions", { exact: true })).toHaveCount(0);
  const hit = page.getByRole("option", { name: /fix the flaky login test/ });
  await expect(hit).toBeVisible();

  await hit.click();
  await expect(input).toBeHidden();
  await expect(panel.getByText("fix the flaky login test")).toBeVisible();
});

test("a #tag finds every note that has it", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).nth(0));
  await panel.getByRole("textbox").fill("- check the login #bug");
  await panel.getByRole("button", { name: "Close" }).click();
  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("- retry is flaky #bug");
  await panel.getByRole("button", { name: "Save" }).click();

  await panel.getByRole("button", { name: "#bug" }).click();
  await expect(page.getByPlaceholder("Type a command or search sessions...")).toHaveValue(
    "n:#bug",
  );
  await expect(page.getByRole("option", { name: /#bug/ })).toHaveCount(2);
});

test("![[session]] shows that session's notes in place", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await rows(page).nth(0).dblclick();
  await panel.locator("input").first().fill("api");
  await panel.getByRole("button", { name: "Done" }).click();
  await expect(panel).toBeHidden();

  await openNotes(page, rows(page).nth(0));
  await panel.getByRole("textbox").fill("- [ ] ship the api");
  await panel.getByRole("button", { name: "Close" }).click();

  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("# Today\n\n![[api]]");
  await panel.getByRole("button", { name: "Save" }).click();

  const embed = panel.getByRole("region", { name: "Notes of api" });
  await expect(embed.getByText("ship the api")).toBeVisible();
  // Ticking a box in the embed edits the embedded session's own notes.
  await embed.getByRole("checkbox").check();
  await embed.getByRole("button", { name: "api" }).click();
  await expect(panel.getByText("api ·")).toBeVisible();
  await expect(panel.getByRole("checkbox")).toBeChecked();
});

test("renaming a session keeps the links to it working", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const rename = async (n: number, name: string) => {
    await rows(page).nth(n).dblclick();
    await panel.locator("input").first().fill(name);
    await panel.getByRole("button", { name: "Done" }).click();
    await expect(panel).toBeHidden();
  };

  await rename(0, "api");
  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("see [[api]] and [[API|the api]]");
  await panel.getByRole("button", { name: "Close" }).click();

  await rename(0, "backend");
  await openNotes(page, rows(page).nth(1));
  await expect(panel.getByRole("link", { name: "backend" })).toBeVisible();
  await expect(panel.getByRole("link", { name: "the api" })).toHaveAttribute(
    "title",
    "Notes of backend",
  );
  await panel.getByRole("button", { name: "Edit" }).click();
  await expect(panel.getByRole("textbox")).toHaveValue(
    "see [[backend]] and [[backend|the api]]",
  );
});

test("a code block pastes into the session's terminal without Enter", async ({
  page,
}) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const written = () =>
    page.evaluate(() =>
      ((window as unknown as { __MOCK__: { writes?: string[] } }).__MOCK__.writes ?? []).join(
        "",
      ),
    );

  await openNotes(page, rows(page).first());
  await panel.getByRole("textbox").fill("```\nmake test\n```");
  await panel.getByRole("button", { name: "Save" }).click();

  await panel.getByText("make test").hover();
  await panel.getByRole("button", { name: "Paste into terminal" }).click();
  await expect.poll(written).toContain("make test");
  expect(await written()).not.toMatch(/make test[\r\n]/);
  await expect(page.locator(".xterm-helper-textarea")).toBeFocused();
});

test("sessions of one repo share its repo note", async ({ page }) => {
  const session = (id: string, name: string, cwd: string) => ({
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
  });
  const layout = {
    activeSessionId: "s0",
    sessions: [
      session("s0", "thel", "/work/thel"),
      session("s1", "feature", "/work/thel.feature"),
      session("s2", "scratch", "/home/u/scratch"),
    ],
  };
  await page.addInitScript((l) => {
    localStorage.setItem("__store__thel-layout.json", JSON.stringify({ layout: l }));
  }, layout);
  await gotoApp(page, { git: { root: "/work/thel" } });
  const panel = page.getByRole("dialog");
  const row = (name: string) => rows(page).filter({ hasText: name });

  await openNotes(page, row("thel"));
  await panel.getByRole("button", { name: "Repo" }).click();
  await expect(panel.getByText("thel repo · shared by its sessions")).toBeVisible();
  await panel.getByRole("textbox").fill("release on friday");
  await panel.getByRole("button", { name: "Save" }).click();
  // The session's own notes are a different note.
  await panel.getByRole("button", { name: "Session" }).click();
  await expect(panel.getByRole("textbox")).toHaveValue("");
  await panel.getByRole("button", { name: "Close" }).click();

  await openNotes(page, row("feature"));
  await panel.getByRole("button", { name: "Repo" }).click();
  await expect(panel.getByText("release on friday")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  // A session outside any repo has no repo note, but can link to one.
  await openNotes(page, row("scratch"));
  await expect(panel.getByRole("button", { name: "Repo" })).toHaveCount(0);
  // Typing [[ offers the repo note next to the sessions.
  const editor = panel.getByRole("textbox");
  await editor.pressSequentially("plan in [[the");
  const names = panel.getByRole("listbox", { name: "Notes to link" });
  await expect(names.getByRole("option")).toHaveText(["thel", "thel repo"]);
  await names.getByRole("option", { name: "thel repo" }).click();
  await expect(editor).toHaveValue("plan in [[repo:thel]]");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("link", { name: "repo:thel" }).click();
  await expect(panel.getByText("release on friday")).toBeVisible();

  // The repo note lists the session that links to it, and so does a session
  // the repo note links to.
  await panel.getByText("Linked from").getByRole("button", { name: "scratch" }).click();
  await expect(panel.getByText("scratch · Markdown")).toBeVisible();
  await panel.getByRole("link", { name: "repo:thel" }).click();
  await panel.getByRole("button", { name: "Edit" }).click();
  await panel.getByRole("textbox").fill("release on friday, ask [[feature]]");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("link", { name: "feature" }).click();
  await panel
    .getByText("Linked from")
    .getByRole("button", { name: "thel repo" })
    .click();
  await expect(panel.getByText("thel repo · shared by its sessions")).toBeVisible();

  // The graph draws the repo note as a node of its own.
  await panel.getByRole("button", { name: "Graph" }).click();
  const graph = panel.getByRole("img", { name: "Graph of linked notes" });
  await expect(graph.getByRole("button")).toHaveCount(3);
  await graph.getByRole("button", { name: "scratch" }).click();
  await expect(panel.getByText("scratch · Markdown")).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  // The palette finds repo notes under n: only.
  const input = page.getByPlaceholder("Type a command or search sessions...");
  const hit = page.getByRole("option", { name: /thel repo.*release on friday/ });
  await page.keyboard.press("Control+Shift+P");
  await input.fill("friday");
  await expect(page.getByText("No results.")).toBeVisible();
  await input.fill("n:friday");
  await hit.click();
  await expect(panel.getByText("thel repo · shared by its sessions")).toBeVisible();

  // ![[repo:thel]] shows the repo note in place.
  await panel.getByRole("button", { name: "Close" }).click();
  await openNotes(page, row("scratch"));
  await panel.getByRole("button", { name: "Edit" }).click();
  await panel.getByRole("textbox").fill("![[repo:thel]]");
  await panel.getByRole("button", { name: "Save" }).click();
  const embed = panel.getByRole("region", { name: "Notes of thel repo" });
  await expect(embed.getByText("release on friday")).toBeVisible();
});

test("the window's sessions share its profile note", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  await createSession(page);
  const panel = page.getByRole("dialog");

  await openNotes(page, rows(page).nth(0));
  await panel.getByRole("button", { name: "Profile" }).click();
  await expect(panel.getByText("Default profile · shared by this window's sessions")).toBeVisible();
  await panel.getByRole("textbox").fill("ssh keys rotate in march");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("button", { name: "Close" }).click();

  // Another session reaches it from its footer and through a link.
  await openNotes(page, rows(page).nth(1));
  await panel.getByRole("textbox").fill("see [[profile:Default]]");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("link", { name: "profile:Default" }).click();
  await expect(panel.getByText("ssh keys rotate in march")).toBeVisible();

  await panel.getByRole("button", { name: "Graph" }).click();
  const graph = panel.getByRole("img", { name: "Graph of linked notes" });
  await expect(graph.getByRole("button", { name: "Default profile" })).toBeVisible();
  await panel.getByRole("button", { name: "Close" }).click();

  await page.keyboard.press("Control+Shift+P");
  await page.getByPlaceholder("Type a command or search sessions...").fill("n:rotate");
  await page.getByRole("option", { name: /Default profile/ }).click();
  await expect(panel.getByText("Default profile · shared by this window's sessions")).toBeVisible();
});

test("Ctrl+F finds text in a note, from the editor and the mind map too", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const count = (text: string) => expect(panel.getByText(text, { exact: true })).toBeVisible();
  const painted = () =>
    page.evaluate(() => [...(CSS.highlights.get("page-find") ?? [])].map(String));

  await openNotes(page, rows(page).first());
  const editor = panel.getByPlaceholder(/first step/);
  const input = panel.getByRole("textbox", { name: "Find in this note" });
  await expect(editor).toBeFocused();
  await page.keyboard.press("Control+f");
  await expect(input).toHaveCount(0);

  await editor.fill(`- [ ] deploy **the** api\n${"\nfiller\n".repeat(80)}\n- [ ] deploy the web`);
  await page.keyboard.press("Control+f");
  await expect(input).toBeFocused();
  await expect(editor).toHaveCount(0);
  await input.fill("Deploy the");
  await count("1/2");
  expect(await painted()).toEqual(["deploy the", "deploy the"]);
  await input.press("Enter");
  await count("2/2");
  await expect(panel.getByText("deploy the web")).toBeInViewport();

  // The note changing keeps the match and the place.
  await panel.getByRole("checkbox").last().check();
  await count("2/2");
  await expect(panel.getByText("deploy the web")).toBeInViewport();

  // Editing closes the bar and clears its marks.
  await panel.getByRole("button", { name: "Edit" }).click();
  await expect(input).toHaveCount(0);
  expect(await painted()).toEqual([]);
  await editor.fill("# Plan\n\ndeploy");
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("button", { name: "Mind map" }).click();
  await page.keyboard.press("Control+Shift+F");
  await expect(input).toBeFocused();
  await input.fill("deploy");
  await count("1/1");

  // Esc closes the bar, then the panel.
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
});

test("find in a notes tab follows text that changes under it", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("thel.panelsAsTabs", "1"));
  await gotoApp(page);
  await createSession(page);
  await openNotes(page, rows(page).first());
  const notes = page.locator('[data-view="notes"]');
  await notes.getByRole("textbox").fill("- [ ] one\n- [ ] one more");
  await page.keyboard.press("Control+f");
  await notes.getByRole("textbox", { name: "Find in this note" }).fill("one");
  await expect(notes.getByText("1/2", { exact: true })).toBeVisible();

  // Stands in for a change from outside, such as an embedded note loading.
  await page.evaluate(() => {
    const p = document.querySelector('[data-view="notes"] li span span')!.firstChild as Text;
    p.data = "none, one";
  });
  await expect(notes.getByText(/^\d\/3$/)).toBeVisible();
});

test("links and tags in the mind map work as in the text", async ({ page }) => {
  await gotoApp(page);
  await createSession(page);
  const panel = page.getByRole("dialog");
  const map = panel.getByRole("group", { name: "Mind map of the notes" });

  await openNotes(page, rows(page).first());
  await panel
    .getByRole("textbox")
    .fill(
      "# Plan\n\n- see [the docs](https://example.com/a) and #infra\n- in [[profile:Default|shared]]\n- not [[nowhere]]",
    );
  await panel.getByRole("button", { name: "Save" }).click();
  await panel.getByRole("button", { name: "Mind map" }).click();

  await expect(map.locator("[data-map-node]")).toHaveText([
    "Plan",
    "see the docs and #infra",
    "in shared",
    "not nowhere",
  ]);
  await expect(map.getByRole("link")).toHaveCount(2);
  // No label is cut short, by a part of a pixel either.
  expect(
    await map.locator("[data-map-node]").evaluateAll((els) =>
      els
        .filter((e) => {
          const text = document.createRange();
          text.selectNodeContents(e);
          return text.getBoundingClientRect().right > e.getBoundingClientRect().right - 7;
        })
        .map((e) => e.textContent),
    ),
  ).toEqual([]);

  await map.getByRole("link", { name: "the docs" }).click();
  await expect
    .poll(() =>
      page.evaluate(
        () => (window as unknown as { __MOCK__: { lastOpenedUrl?: string } }).__MOCK__.lastOpenedUrl,
      ),
    )
    .toBe("https://example.com/a");

  await map.getByRole("button", { name: "#infra" }).click();
  await expect(page.getByPlaceholder(/session/i).first()).toHaveValue("n:#infra");
  await page.keyboard.press("Escape");

  await map.getByRole("link", { name: "shared" }).press("Enter");
  await expect(panel.getByText(/Default profile · shared by/)).toBeVisible();
});

test("profile notes open from the app menu, the palette and a shortcut", async ({ page }) => {
  await gotoApp(page);
  const item = page.getByRole("menuitem", { name: "Profile notes" });
  await page.getByTestId("app-menu").click();
  await expect(item).toBeDisabled();
  await page.keyboard.press("Escape");

  await createSession(page);
  const panel = page.getByRole("dialog");
  const shown = panel.getByText(/Default profile · shared by/);
  await page.getByTestId("app-menu").click();
  await item.click();
  await expect(shown).toBeVisible();
  await expect(panel.getByRole("textbox")).toBeFocused();
  // Shortcuts are off while typing, so leave the editor first.
  await panel.getByRole("textbox").fill("accounts");
  await panel.getByRole("button", { name: "Save" }).click();
  await noteOnDisk(page, "accounts");
  await page.keyboard.press("Control+Alt+Shift+N");
  await expect(panel).toHaveCount(0);

  await page.keyboard.press("Control+Shift+P");
  await page.getByRole("combobox").fill("profile notes");
  await page.getByRole("option", { name: /Profile notes/ }).click();
  await expect(shown).toBeVisible();

  // The session's own notes switch over rather than close.
  await panel.getByRole("button", { name: "Session", exact: true }).click();
  await expect(shown).toHaveCount(0);
  await panel.getByRole("textbox").fill("mine");
  await panel.getByRole("button", { name: "Save" }).click();
  await page.keyboard.press("Control+Alt+Shift+N");
  await expect(shown).toBeVisible();

  // Moved to a tab, they stay the profile's, also after a restart.
  await panel.getByRole("button", { name: "Open as tab" }).click();
  const tab = page.locator('[data-view="notes"]');
  const profile = tab.getByRole("button", { name: "Profile", exact: true });
  await expect(profile).toHaveAttribute("aria-pressed", "true");
  await page.waitForTimeout(600);
  await page.reload();
  await expect(profile).toHaveAttribute("aria-pressed", "true");
  await page.keyboard.press("Control+Alt+Shift+N");
  await expect(tab).toHaveCount(0);
});
