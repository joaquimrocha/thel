import type { Page } from "@playwright/test";
import { test, gotoApp, appMenuButton, expect } from "./app";
import type { MockConfig } from "./tauri";

// The macOS UI: a native window (traffic lights, no in-app title bar) whose
// app-menu actions live in the system menu bar. The page reports a Mac
// platform; the native menu itself is Rust, so these drive its two ends: what
// the frontend pushes to it (update_app_menu) and the menu-action events a
// selection sends back.

const MAC: MockConfig = { platform: "MacIntel" };

type MenuPush = { profiles: { id: string; name: string }[]; current: string };

const mock = <T>(page: Page, key: string) =>
  page.evaluate(
    (k) => (window as unknown as { __MOCK__: Record<string, unknown> }).__MOCK__[k],
    key,
  ) as Promise<T>;

/** Deliver an event to this window, as the Rust side's emit_to does. */
const emit = (page: Page, event: string, payload?: unknown) =>
  page.evaluate(
    ([e, p]) =>
      (
        window as unknown as {
          __TAURI_INTERNALS__: { __emitEvent: (e: string, p: unknown) => number };
        }
      ).__TAURI_INTERNALS__.__emitEvent(e as string, p),
    [event, payload] as const,
  );

/** Pick an item in the native menu bar. */
const menu = (page: Page, action: string, id?: string) =>
  emit(page, "menu-action", { action, id });

const seedProfiles = (page: Page, profiles: object[]) =>
  page.addInitScript((p) => {
    localStorage.setItem("__store__thel-profiles.json", JSON.stringify({ profiles: p }));
  }, profiles);

const settingsTab = (page: Page, name: string) =>
  page.getByRole("dialog").getByRole("tab", { name });

test("macOS defaults to the native window: decorations on, no title bar or grips", async ({
  page,
}) => {
  await gotoApp(page, MAC);
  await expect.poll(() => mock(page, "decorations")).toBe(true);
  await expect(page.locator("[data-tauri-drag-region]")).toHaveCount(0);
  await expect(page.locator(".cursor-ns-resize")).toHaveCount(0);
});

test("macOS: opting into thel's decoration brings the title bar, without grips", async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem("thel.customTitlebar", "1"));
  await gotoApp(page, MAC);
  await expect.poll(() => mock(page, "decorations")).toBe(false);
  await expect(page.locator("[data-tauri-drag-region]").first()).toBeVisible();
  // macOS resizes a borderless window itself; our grips would eat its edge drags.
  await expect(page.locator(".cursor-ns-resize")).toHaveCount(0);
});

test("macOS: a colored profile shows its accent as a strip over the content", async ({
  page,
}) => {
  await seedProfiles(page, [{ id: "default", name: "Home", color: "#ef4444" }]);
  await gotoApp(page, MAC);
  const strip = page.locator("div.h-\\[3px\\]");
  await expect(strip).toHaveCSS("background-color", "rgb(239, 68, 68)");
});

test("macOS: pushes the profiles to the native menu with the current one", async ({
  page,
}) => {
  await seedProfiles(page, [
    { id: "default", name: "Home" },
    { id: "work", name: "Work" },
  ]);
  await gotoApp(page, MAC);
  await expect
    .poll(async () => (await mock<MenuPush[]>(page, "appMenu"))?.at(-1))
    .toEqual({
      profiles: [
        { id: "default", name: "Home" },
        { id: "work", name: "Work" },
      ],
      current: "default",
    });
});

test("macOS: a profile window reports itself as the menu's current profile", async ({
  page,
}) => {
  await seedProfiles(page, [
    { id: "default", name: "Home" },
    { id: "work", name: "Work" },
  ]);
  await gotoApp(page, { ...MAC, label: "profile-work", spawned: true });
  await expect
    .poll(async () => (await mock<MenuPush[]>(page, "appMenu"))?.at(-1)?.current)
    .toBe("work");
});

// The menu bar is app-wide but each profile window has its own current
// profile, so the window coming to the front re-pushes the list; otherwise the
// check mark stays on whichever window pushed last.
test("macOS: focusing the window re-pushes the native menu", async ({ page }) => {
  await gotoApp(page, MAC);
  await expect.poll(async () => (await mock<MenuPush[]>(page, "appMenu"))?.length).toBeGreaterThan(0);
  const before = (await mock<MenuPush[]>(page, "appMenu")).length;
  await emit(page, "tauri://blur");
  await expect.poll(async () => (await mock<MenuPush[]>(page, "appMenu")).length).toBe(before);
  await emit(page, "tauri://focus");
  await expect.poll(async () => (await mock<MenuPush[]>(page, "appMenu")).length).toBe(before + 1);
});

test("menu bar: Settings… opens Settings", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "settings");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("menu bar: About thel opens Settings on its About tab", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "about");
  await expect(settingsTab(page, "About")).toHaveAttribute("aria-selected", "true");
});

test("menu bar: Manage Profiles… opens Settings on its Profiles tab", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "manage-profiles");
  await expect(settingsTab(page, "Profiles")).toHaveAttribute("aria-selected", "true");
});

test("menu bar: New Profile… opens the new-profile dialog", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "new-profile");
  await expect(page.getByRole("dialog", { name: "New profile" })).toBeVisible();
});

test("menu bar: picking another profile opens its window", async ({ page }) => {
  await seedProfiles(page, [
    { id: "default", name: "Home" },
    { id: "work", name: "Work" },
  ]);
  await gotoApp(page, MAC);
  await menu(page, "switch-profile", "work");
  await expect
    .poll(() =>
      page.evaluate(() =>
        (
          window as unknown as { __TAURI_INTERNALS__: { __createdWindows: () => string[] } }
        ).__TAURI_INTERNALS__.__createdWindows(),
      ),
    )
    .toEqual(["profile-work"]);
});

test("menu bar: an unknown action does nothing", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "no-such-action");
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("macOS: the app menu stays reachable from the sidebar", async ({ page }) => {
  await gotoApp(page, MAC);
  await appMenuButton(page).click();
  await page.getByRole("menuitem", { name: "Settings" }).click();
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("macOS: Cmd shortcuts open the new-session dialog and Settings", async ({ page }) => {
  await gotoApp(page, MAC);
  await page.keyboard.press("Meta+KeyN");
  await expect(page.getByRole("button", { name: "Create session" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.keyboard.press("Meta+Comma");
  await expect(page.getByRole("dialog", { name: "Settings" })).toBeVisible();
});

test("macOS runs the session daemon, so Settings offers its options", async ({ page }) => {
  await gotoApp(page, MAC);
  await menu(page, "settings");
  await settingsTab(page, "Sessions").click();
  await expect(page.getByRole("radiogroup", { name: "When you close a window" })).toBeVisible();
});
