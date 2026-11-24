import { test } from "./app";
import { gotoApp, expect } from "./app";

async function openSettings(page: import("@playwright/test").Page) {
  await page.keyboard.press("Control+Comma");
  await expect(page.getByRole("tab", { name: "Appearance" })).toBeVisible();
}

test("settings shows every tab", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  for (const name of [
    "Appearance",
    "Terminal",
    "Sessions",
    "Notifications",
    "Profiles",
    "Launchers",
    "Keyboard",
    "About",
  ]) {
    await expect(page.getByRole("tab", { name })).toBeVisible();
  }
});

test("about tab shows the version, git tag, and license", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  await page.getByRole("tab", { name: "About" }).click();
  const content = page.getByTestId("settings-tab-content");
  await expect(content.getByText("Version")).toBeVisible();
  await expect(content.getByText("Git tag")).toBeVisible();
  await expect(content.getByText("Apache-2.0")).toBeVisible();
});

test("appearance tab has theme and title-bar options", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  await expect(page.getByRole("button", { name: "Light" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Dark" })).toBeVisible();
  await expect(
    page.getByText("Use thel's own window decoration"),
  ).toBeVisible();
});

test("copy-toast toggle persists across reload", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  await page.getByRole("tab", { name: "Terminal" }).click();
  const toggle = page.getByRole("switch", { name: "Show a toast when copying" });
  await expect(toggle).toBeChecked(); // default on
  await toggle.click();
  await expect(toggle).not.toBeChecked();

  await page.reload();
  await openSettings(page);
  await page.getByRole("tab", { name: "Terminal" }).click();
  await expect(page.getByRole("switch", { name: "Show a toast when copying" })).not.toBeChecked();
});

test("sessions tab offers the three close behaviours, keep selected", async ({
  page,
}) => {
  await gotoApp(page);
  await openSettings(page);
  await page.getByRole("tab", { name: "Sessions" }).click();
  const group = page.getByRole("radiogroup", { name: "When you close a window" });
  await expect(group.getByRole("radio")).toHaveText([
    "Keep them running",
    "Stop them",
    "Ask each time",
  ]);
  await expect(group.getByRole("radio", { name: "Keep them running" })).toBeChecked();
});

test("choosing ask each time sticks across a reload", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  await page.getByRole("tab", { name: "Sessions" }).click();
  await page.getByRole("radio", { name: "Ask each time" }).click();

  await page.reload();
  await openSettings(page);
  await page.getByRole("tab", { name: "Sessions" }).click();
  await expect(page.getByRole("radio", { name: "Ask each time" })).toBeChecked();
});

test("the notifications dialog opens its settings", async ({ page }) => {
  await gotoApp(page);
  await page.getByRole("button", { name: "Notifications" }).first().click();
  await page.getByRole("button", { name: "Notification settings" }).click();
  await expect(
    page.getByRole("tab", { name: "Notifications", selected: true }),
  ).toBeVisible();
});

test("the sidebar button opens the command palette", async ({ page }) => {
  await gotoApp(page);
  await page.getByRole("button", { name: "Command palette" }).click();
  await expect(
    page.getByPlaceholder("Type a command or search sessions..."),
  ).toBeVisible();
});

test("scrollback lines are kept within the setting's bounds", async ({ page }) => {
  await gotoApp(page);
  await page.keyboard.press("Control+Comma");
  await page.getByRole("tab", { name: "Terminal" }).click();
  const input = page.getByLabel("Scrollback lines");
  await expect(input).toHaveValue("2000");
  await input.fill("99999");
  await input.press("Enter");
  await expect(input).toHaveValue("50000");
  await input.fill("8000");
  await input.press("Tab");
  await expect(input).toHaveValue("8000");
  expect(await page.evaluate(() => localStorage.getItem("thel.scrollback"))).toBe("8000");

  // Clamping to the value already stored still shows the bound, and an
  // empty field keeps the value instead of the default.
  await input.fill("99999");
  await input.press("Enter");
  await input.fill("99999");
  await input.press("Enter");
  await expect(input).toHaveValue("50000");
  await input.fill("");
  await input.press("Tab");
  await expect(input).toHaveValue("50000");
  expect(await page.evaluate(() => localStorage.getItem("thel.scrollback"))).toBe("50000");
});

// The dialog is centered and took each tab's height, so the tab list moved
// up and down while you clicked through it.
test("the tab list stays put across tabs", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  const list = page.getByRole("tablist");
  const at = async () => (await list.boundingBox())!.y;
  // Past the open animation, which scales the dialog.
  await page.waitForTimeout(300);
  const first = await at();
  for (const name of ["Terminal", "Launchers", "Sessions", "About", "Keyboard"]) {
    await page.getByRole("tab", { name }).click();
    expect(await at()).toBeCloseTo(first, 0);
  }
});

test("the terminal tab groups its settings", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  await page.getByRole("tab", { name: "Terminal" }).click();
  const content = page.getByTestId("settings-tab-content");
  for (const name of ["Clipboard", "Look", "Behavior"]) {
    await expect(content.getByRole("heading", { name })).toBeVisible();
  }
});

test("search shows matching settings from every tab", async ({ page }) => {
  await gotoApp(page);
  await openSettings(page);
  const search = page.getByRole("searchbox", { name: "Search settings" });
  const content = page.getByTestId("settings-tab-content");

  await search.fill("scroll");
  await expect(content.getByLabel("Scrollback lines")).toBeVisible();
  await expect(content.getByText("Show a toast when copying")).toHaveCount(0);
  await expect(content.getByRole("heading", { name: "Clipboard" })).toBeHidden();

  // Words match anywhere, across tabs.
  await search.fill("notify bell");
  await expect(content.getByText("A program rings the terminal bell")).toBeVisible();
  await expect(content.getByLabel("Scrollback lines")).toHaveCount(0);

  // A tab's name brings up the whole tab.
  await search.fill("terminal");
  await expect(content.getByText("Show a toast when copying")).toBeVisible();

  // So does a section's name, and a query can match in two tabs.
  await search.fill("clipboard");
  await expect(content.getByText("Copy text when you select it with the mouse")).toBeVisible();
  await search.fill("session");
  await expect(content.getByRole("heading", { name: "Sessions" })).toBeVisible();
  await expect(content.getByRole("heading", { name: "Notifications" })).toBeVisible();

  await search.fill("nothing like this");
  await expect(content.getByText(/No settings match/)).toBeVisible();

  // Picking a tab ends the search.
  await page.getByRole("tab", { name: "Appearance" }).click();
  await expect(search).toHaveValue("");
  await expect(page.getByRole("button", { name: "Light" })).toBeVisible();
});
