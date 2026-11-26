import { emitTo } from "@tauri-apps/api/event";
import { getAllWindows, getCurrentWindow } from "@tauri-apps/api/window";
import type { QuitChoice } from "./quitPrompt";
import { releaseProfileWindows } from "@/store/profiles";

/** How a window closed from another window's Close all goes. */
export interface CloseOrder {
  choice: Exclude<QuitChoice, "cancel">;
  // Every window is closing: the app is quitting, so each one stays in the
  // list of profiles the next launch reopens. Otherwise the window that sent
  // the order already took them all off that list.
  quit: boolean;
}

const EVENT = "close-window";

// Set right before this window closes on an order, and read by its close
// handler in place of the sessions setting.
let order: CloseOrder | null = null;

/** The order this window is closing on, if any. Read once. */
export function takeCloseOrder(): CloseOrder | null {
  const o = order;
  order = null;
  return o;
}

function closeOn(o: CloseOrder) {
  order = o;
  return getCurrentWindow().close();
}

/** Closes this window when another window's Close all says so. Returns the
 * unlisten promise. */
export function listenForCloseOrders() {
  return getCurrentWindow().listen<CloseOrder>(EVENT, (e) => void closeOn(e.payload));
}

/** The labels of every open window, this one included. */
export async function openWindowLabels(): Promise<string[]> {
  const all = await getAllWindows().catch(() => []);
  return all.length ? all.map((w) => w.label) : [getCurrentWindow().label];
}

/** Close the windows labelled `labels` with `choice` for their terminals.
 * This window goes last, so its order cannot be cut short. */
export async function closeWindows(labels: string[], choice: CloseOrder["choice"]) {
  const all = await openWindowLabels();
  const o = { choice, quit: all.every((l) => labels.includes(l)) };
  const self = getCurrentWindow().label;
  if (!o.quit) await releaseProfileWindows(labels);
  await Promise.allSettled(labels.filter((l) => l !== self).map((l) => emitTo(l, EVENT, o)));
  if (labels.includes(self)) await closeOn(o);
}
