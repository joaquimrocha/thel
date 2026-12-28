import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useBuildFeatures } from "@/store/buildFeatures";

// When the device that drives stops driving, in ms since the epoch; 0 for none.
let until = 0;

/** Whether a browser page's device drives: the user typed into a terminal
 * there last, in the last 15 minutes (web.rs `drove`). A terminal on screen
 * then still notifies, as the user is not looking at this window. */
export const pageDriving = () => Date.now() < until;

/** Follows which device drives. Resolves to the function that stops. */
export const listenPageDriving = () =>
  listen<{ until: number }>("page-driving", (e) => {
    until = e.payload.until;
  });

// When this window last told thel the user types here, in ms since the epoch.
let told = 0;
// How often a window that keeps typing tells it again while no device drives.
const RETELL_MS = 30_000;

/** The user typed into a terminal in this window, which takes over from a
 * device that drove. */
export function noteWindowTyped() {
  if (!useBuildFeatures.getState().browserAccess) return;
  if (!pageDriving() && Date.now() - told < RETELL_MS) return;
  told = Date.now();
  until = 0;
  void invoke("window_typed").catch(() => {});
}

/** Sends a notification to the device that drives, which gets it if its page
 * turned notifications on (web.rs `push_notification`). */
export function pushToPage(title: string, body: string, terminal: string) {
  if (pageDriving()) void invoke("web_push", { title, body, terminal }).catch(() => {});
}
