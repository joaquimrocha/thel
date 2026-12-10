import { invoke } from "@tauri-apps/api/core";
import { usePrefs } from "@/store/prefs";
import { appFocused, msSinceInput } from "@/lib/focus";

/** One notification, as the user's notification command receives it. */
export interface NotifyCommandItem {
  title: string;
  kind: string;
  body: string;
  sessionId: string;
  terminalId: string;
  /** The SSH target the session runs on, "" for this computer. */
  machine: string;
}

// A burst (several terminals finishing at once) becomes one run.
const DEBOUNCE_MS = 1200;
// At most one run per this long, so a program printing OSC 9 in a loop can't
// start a process per message or flood the push service.
export const MIN_INTERVAL_MS = 10_000;

let pending: NotifyCommandItem[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let lastRunAt = -Infinity;

/** Whether the user has left every thel window without input for the "away
 * after" minutes. Only counts while a notification command is set, since that is the
 * one thing that needs to know: a terminal on screen stops counting as watched,
 * so it can notify while you are gone. */
export function idleAway(): boolean {
  const p = usePrefs.getState();
  return (
    p.notifyCommand.trim() !== "" &&
    msSinceInput() >= p.notifyAwayMinutes * 60_000
  );
}

/** Queue `item` for the notification command, if one is set and its "when"
 * setting allows it now. Runs are debounced and rate-limited; a run gets the
 * latest item plus how many it stands for. */
export function queueNotifyCommand(item: NotifyCommandItem): void {
  const p = usePrefs.getState();
  if (p.notifyCommand.trim() === "") return;
  if (p.notifyCommandWhen === "away" && appFocused() && !idleAway()) return;
  pending.push(item);
  if (timer !== undefined) return;
  const wait = Math.max(DEBOUNCE_MS, lastRunAt + MIN_INTERVAL_MS - Date.now());
  timer = setTimeout(() => void flush(), wait);
}

async function flush(): Promise<void> {
  const queued = pending;
  pending = [];
  timer = undefined;
  const p = usePrefs.getState();
  const command = p.notifyCommand.trim();
  if (!command || queued.length === 0) return;
  // Queued while this window was unfocused, but you may be in another thel
  // window, which this one can't see by itself.
  if (p.notifyCommandWhen === "away" && !idleAway()) {
    const elsewhere = await invoke<boolean>("any_window_focused").catch(
      () => false,
    );
    if (elsewhere || appFocused()) return;
  }
  const web = await invoke<{ url: string | null; watching: string[] } | undefined>("web_status").catch(() => undefined);
  const page = web?.url ?? null;
  // A terminal on screen on the browser page is watched, as one on screen
  // in a focused window is.
  const items = queued.filter((i) => !web?.watching?.includes(i.terminalId));
  const last = items[items.length - 1];
  if (!last) return;
  lastRunAt = Date.now();
  invoke("run_notify_command", {
    command,
    vars: {
      THEL_TITLE: last.title,
      THEL_KIND: last.kind,
      THEL_BODY: last.body,
      THEL_SESSION: last.sessionId,
      THEL_TERMINAL: last.terminalId,
      THEL_COUNT: String(items.length),
      THEL_MACHINE: last.machine,
      // The browser page lists only this computer's sessions.
      ...(page && !last.machine && { THEL_URL: `${page}#/t/${encodeURIComponent(last.terminalId)}` }),
    },
  }).catch((e) => console.warn("[thel] notification command:", e));
}

/** Runs `command` once with sample values and waits for it. Resolves when it
 * exits 0; rejects with how it failed and the start of its stderr. */
export function testNotifyCommand(command: string): Promise<void> {
  return invoke("test_notify_command", { command });
}
