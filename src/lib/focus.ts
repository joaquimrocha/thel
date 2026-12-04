import { getCurrentWindow } from "@tauri-apps/api/window";

// Tracks whether the app window is focused, so notifications fire only when the
// user isn't already looking at thel. The window opens focused.
let focused = true;
const focusGainedCbs = new Set<() => void>();
const focusChangeCbs = new Set<() => void>();

// Update focus state and run the change callbacks, and on a gain the
// focus-gained ones. Both the DOM fallback and Tauri's authoritative events
// funnel through here, so a callback runs once per change no matter which
// source reported it.
function setFocused(next: boolean): void {
  if (next === focused) return;
  focused = next;
  if (next) focusGainedCbs.forEach((cb) => cb());
  focusChangeCbs.forEach((cb) => cb());
}

// When the user last pressed a key, clicked or scrolled in this window. Also
// shared through localStorage, at most every few seconds, so a window counts
// input in the other thel windows too.
const SHARED_INPUT_KEY = "thel.lastInputAt";
const SHARE_EVERY_MS = 5_000;
let lastInputAt = Date.now();
let sharedAt = 0;
const noteInput = () => {
  lastInputAt = Date.now();
  if (lastInputAt - sharedAt < SHARE_EVERY_MS) return;
  sharedAt = lastInputAt;
  try {
    localStorage.setItem(SHARED_INPUT_KEY, String(lastInputAt));
  } catch {
    // storage unavailable: this window's own input still counts
  }
};

function sharedInputAt(): number {
  try {
    return Number(localStorage.getItem(SHARED_INPUT_KEY)) || 0;
  } catch {
    return 0;
  }
}

// DOM focus/blur as a baseline (plain browser / some webviews).
if (typeof window !== "undefined") {
  window.addEventListener("focus", () => setFocused(true));
  window.addEventListener("blur", () => setFocused(false));
  // Capture phase, so xterm handling a key itself can't hide it from us.
  for (const type of ["keydown", "pointerdown", "wheel"]) {
    window.addEventListener(type, noteInput, { capture: true, passive: true });
  }
}

/**
 * Subscribe to the desktop window's focus changes. WebKitGTK doesn't reliably
 * emit DOM focus/blur on OS window focus changes, so on desktop we rely on
 * Tauri's window events, which are authoritative. No-op outside Tauri.
 */
export async function initFocusTracking(): Promise<void> {
  try {
    const w = getCurrentWindow();
    await w.onFocusChanged(({ payload }) => setFocused(payload));
  } catch {
    // not running under Tauri; the DOM listeners above handle it
  }
}

/**
 * Run `cb` whenever the app window regains focus (e.g. alt-tab back). Returns an
 * unsubscribe. Uses the same authoritative source as appFocused, so it fires
 * reliably under WebKitGTK, where a raw DOM `focus` listener may not.
 */
export function onFocusGained(cb: () => void): () => void {
  focusGainedCbs.add(cb);
  return () => {
    focusGainedCbs.delete(cb);
  };
}

/** Run `cb` whenever the app window gains or loses focus, from the same
 * source as onFocusGained. Returns an unsubscribe. */
export function onFocusChange(cb: () => void): () => void {
  focusChangeCbs.add(cb);
  return () => {
    focusChangeCbs.delete(cb);
  };
}

export function appFocused(): boolean {
  return focused;
}

/** Milliseconds since the last key, click or scroll in any thel window, give
 * or take the few seconds other windows wait between reporting it. */
export function msSinceInput(): number {
  return Date.now() - Math.max(lastInputAt, sharedInputAt());
}
