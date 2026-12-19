import { create } from "zustand";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { type Store } from "@tauri-apps/plugin-store";
import { copyLayoutToProfile } from "@/lib/persistence";
import { load } from "@/lib/storeFile";
import { useNotes } from "@/store/notes";

// A profile is a named set of sessions. Each profile is shown in its own OS
// window; the default profile lives in the main window and needs no setup.
export interface Profile {
  id: string;
  name: string;
  // Optional accent color used to tint this profile's window.
  color?: string;
}

export interface NewProfileOpts {
  color?: string;
  // Start the new profile as a copy of the current window's session layout.
  copyCurrent?: boolean;
}

export const DEFAULT_PROFILE: Profile = { id: "default", name: "Default" };

// Preset accent colors offered when creating/editing a profile.
export const PROFILE_COLORS = [
  "#ef4444",
  "#f59e0b",
  "#facc15",
  "#10b981",
  "#06b6d4",
  "#3b82f6",
  "#8b5cf6",
  "#ec4899",
  "#64748b",
];

const FILE = "thel-profiles.json";
const KEY = "profiles";
const OPEN_KEY = "open";
const SPAWNED = "spawned";

// The default profile is the main window; others get a profile-<id> window.
const labelFor = (id: string) => (id === "default" ? "main" : `profile-${id}`);
const idFromLabel = (label: string) =>
  label === "main" ? "default" : label.replace(/^profile-/, "");

/** The profile id of the window this code is running in. */
export function currentProfileId(): string {
  return idFromLabel(getCurrentWindow().label);
}

// Windows the app opens itself carry this in their URL; the one the OS launches
// has a bare one. The main window is reused for the default profile, so without
// it a default window opened by hand would read the same saved list as the
// launch and mistake itself for the stub that hands over and goes.
const spawned = new URLSearchParams(location.search).has(SPAWNED);

// Set by vite.config.ts under `tauri dev`, so a dev run opens the main window
// only; Playwright drives the same server without it and still restores.
const singleWindow = !!import.meta.env.VITE_SINGLE_WINDOW;

let storePromise: Promise<Store> | null = null;
const getStore = () =>
  (storePromise ??= load(FILE, { autoSave: false, defaults: {} }));

// Guards the one-time cross-window change subscription (see hydrate).
let synced = false;

// Labels whose window is mid-creation. getByLabel doesn't see a freshly-created
// WebviewWindow until it registers, so two quick switchProfile calls (a
// double-click, or a notification jump racing a manual switch) would otherwise
// both pass the existence check and open duplicate windows for one profile.
const opening = new Set<string>();

/** Whether a profile named `name` already exists (case-insensitive), other
 * than `exceptId`. Names must be unique. */
export function profileNameTaken(
  profiles: Profile[],
  name: string,
  exceptId?: string,
): boolean {
  const n = name.trim().toLowerCase();
  return profiles.some((p) => p.id !== exceptId && p.name.toLowerCase() === n);
}

// The default profile is the implicit main window, but its name/color overrides
// are stored alongside the others so it can be customized too.
async function persistProfiles(profiles: Profile[]) {
  try {
    const store = await getStore();
    await store.set(KEY, profiles);
    await store.save();
  } catch (e) {
    console.error("failed to save profiles", e);
  }
}

// The profiles whose window is currently on screen. Every window adds itself on
// start and drops itself when closed, so whatever survives a quit is what was
// open at the time.
async function readOpen(): Promise<string[]> {
  try {
    const store = await getStore();
    return (await store.get<string[]>(OPEN_KEY)) ?? [];
  } catch (e) {
    console.error("failed to load open profiles", e);
    return [];
  }
}

async function writeOpen(ids: string[]) {
  try {
    const store = await getStore();
    await store.set(OPEN_KEY, ids);
    await store.save();
  } catch (e) {
    console.error("failed to save open profiles", e);
  }
}

// Read once, before the app mounts: the main window has to know whether it is
// staying before it starts anything a discarded window would leave behind.
const startupOpen = readOpen();

/** Whether this window is one the last quit left open. The OS launches the main
 * window either way, so when the default profile wasn't open it exists only to
 * reopen the profiles that were, and then goes. Nothing that starts terminals
 * should run in it until this says it stays. */
export async function windowStays(): Promise<boolean> {
  if (singleWindow || spawned || currentProfileId() !== "default") return true;
  const open = await startupOpen;
  // A first run (or a wiped list) has nothing to restore, so main is the app.
  return open.length === 0 || open.includes("default");
}

/** Register this window as open and, in the main window, reopen the profile
 * windows that were open when the app last quit. Call after hydrate(), which
 * loads the registry this prunes deleted profiles against. */
export async function restoreOpenProfiles() {
  if (singleWindow) return;

  const id = currentProfileId();
  const open = await startupOpen;
  // A window the app opened is here because someone asked for it: it only has
  // to join the list, never to restore anything.
  if (spawned || id !== "default") {
    if (!open.includes(id)) await writeOpen([...open, id]);
    return;
  }
  const { profiles, switchProfile } = useProfiles.getState();
  // A profile deleted since the last run has no window to reopen.
  const restore = open.filter(
    (x) => x !== "default" && profiles.some((p) => p.id === x),
  );
  // Nothing came back to hand over to: better a main window that shouldn't be
  // here than no window at all and no way to reach the app.
  const leaving = !(await windowStays()) && restore.length > 0;
  await writeOpen(leaving ? restore : ["default", ...restore]);
  // Hide first: a main window that's leaving shouldn't flash on screen while
  // the windows it's here to open are still being created.
  if (leaving) await getCurrentWindow().hide().catch(() => {});
  // Awaited, so the windows exist before a leaving main window takes its
  // webview (and the pending creation calls) down with it.
  for (const x of restore) await switchProfile(x);
  if (leaving) await getCurrentWindow().destroy();
}

/** Drop this window from the open list as it closes. The last window is left in
 * place: the app is quitting, and that list is what the next launch restores.
 * Returns whether this window was dropped, so it won't come back. */
export async function releaseProfileWindow(): Promise<boolean> {
  const open = await readOpen();
  if (open.length <= 1) return false;
  await writeOpen(open.filter((x) => x !== currentProfileId()));
  return true;
}

/** The profile id of the window labelled `label`. */
export const profileIdOf = idFromLabel;

/** Drop the windows labelled `labels` from the open list in one write, as
 * they close together. Each of them writing its own copy would let the last
 * write put the others back. */
export async function releaseProfileWindows(labels: string[]): Promise<void> {
  const gone = new Set(labels.map(idFromLabel));
  await writeOpen((await readOpen()).filter((x) => !gone.has(x)));
}

interface ProfilesState {
  profiles: Profile[];
  currentId: string;
  hydrate: () => Promise<void>;
  // Create a profile and open its window.
  createProfile: (name: string, opts?: NewProfileOpts) => Promise<void>;
  // Focus the profile's window, opening it if needed.
  switchProfile: (id: string) => Promise<void>;
  // Management (the default profile can be edited but not removed).
  renameProfile: (id: string, name: string) => Promise<void>;
  setProfileColor: (id: string, color: string | undefined) => Promise<void>;
  removeProfile: (id: string) => Promise<void>;
}

export const useProfiles = create<ProfilesState>((set, get) => ({
  // Default is always present; the rest load from disk on hydrate().
  profiles: [DEFAULT_PROFILE],
  currentId: currentProfileId(),

  hydrate: async () => {
    try {
      const store = await getStore();
      // The default profile always exists and stays first; a stored entry for it
      // carries its name/color overrides.
      const apply = (saved: Profile[] | undefined) => {
        const list = saved ?? [];
        const savedDefault = list.find((p) => p.id === "default");
        set({
          profiles: [
            savedDefault ?? DEFAULT_PROFILE,
            ...list.filter((p) => p.id !== "default"),
          ],
        });
      };
      apply(await store.get<Profile[]>(KEY));
      // The store is shared across profile windows, so a rename/add/remove in one
      // emits a key change the others apply -- keeping every window's list live
      // instead of stale until reload. Subscribe once per window.
      if (!synced) {
        synced = true;
        await store.onKeyChange<Profile[]>(KEY, apply);
      }
    } catch (e) {
      console.error("failed to load profiles", e);
    }
  },

  createProfile: async (name, opts) => {
    const trimmed = name.trim() || "Untitled";
    if (profileNameTaken(get().profiles, trimmed)) return;
    const profile: Profile = {
      id: crypto.randomUUID(),
      name: trimmed,
      color: opts?.color,
    };
    // Persist before opening the window so the new window sees itself in the
    // registry (and its copied layout) when it hydrates.
    const profiles = [...get().profiles, profile];
    set({ profiles });
    await persistProfiles(profiles);
    if (opts?.copyCurrent) await copyLayoutToProfile(profile.id);
    await get().switchProfile(profile.id);
  },

  switchProfile: async (id) => {
    if (id === get().currentId) return;
    const label = labelFor(id);
    if (opening.has(label)) return;
    // Claimed before the first await, or two calls landing together would both
    // get past the existence check below and open a window each.
    opening.add(label);
    try {
      const existing = await WebviewWindow.getByLabel(label);
      if (existing) {
        await existing.setFocus();
        return;
      }
      const profile = get().profiles.find((p) => p.id === id);
      // The new window loads the same app and reads its own label to know which
      // profile (and which session layout) to show.
      const w = new WebviewWindow(label, {
        url: `index.html?${SPAWNED}`,
        title: profile ? `thel — ${profile.name}` : "thel",
        // Created without decorations like the main window, then App.tsx turns
        // them on where the native window is used (macOS, or the native-title-bar
        // preference). Creating them already-decorated skips the off->on toggle
        // that makes macOS actually render the title, leaving a blank title bar.
        decorations: false,
        // Match the app background so the new window doesn't flash white.
        backgroundColor: [9, 9, 11, 255],
        width: 1100,
        height: 720,
        minWidth: 640,
        minHeight: 400,
      });
      // Awaited so a caller knows the window is really there before acting on
      // it, and so the guard above outlives the gap where a lookup can't yet
      // see it.
      await new Promise<void>((resolve) => {
        w.once("tauri://created", () => resolve());
        w.once("tauri://error", () => resolve());
      });
    } catch (e) {
      console.error("failed to switch profile", e);
    } finally {
      // Released either way, so a later re-open still works once this window
      // is closed.
      opening.delete(label);
    }
  },

  renameProfile: async (id, name) => {
    const trimmed = name.trim();
    // Clearing the default's name reverts it to "Default"; other profiles
    // can't be left blank.
    const finalName = trimmed || (id === "default" ? DEFAULT_PROFILE.name : "");
    if (!finalName || profileNameTaken(get().profiles, finalName, id)) return;
    const old = get().profiles.find((p) => p.id === id)?.name;
    const profiles = get().profiles.map((p) =>
      p.id === id ? { ...p, name: finalName } : p,
    );
    set({ profiles });
    if (old && old !== finalName) useNotes.getState().renameLinks(`profile:${old}`, `profile:${finalName}`);
    await persistProfiles(profiles);
  },

  setProfileColor: async (id, color) => {
    const profiles = get().profiles.map((p) =>
      p.id === id ? { ...p, color } : p,
    );
    set({ profiles });
    await persistProfiles(profiles);
  },

  removeProfile: async (id) => {
    // Never remove the default or the profile of the window you're in.
    if (id === "default" || id === get().currentId) return;
    const profiles = get().profiles.filter((p) => p.id !== id);
    set({ profiles });
    await persistProfiles(profiles);
    try {
      const w = await WebviewWindow.getByLabel(labelFor(id));
      await w?.close();
    } catch {
      // window may not be open; ignore
    }
  },
}));
