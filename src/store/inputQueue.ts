import { create } from "zustand";
import { writeSession } from "@/lib/pty";
import { inputAgeMs } from "@/lib/activity";
import { useSessions, sessionTerminals } from "./sessions";

/** Silence after which a terminal takes its next queued input. The same wait
 * as the "waiting for input" notification (AGENT_QUIET_MS). */
export const QUEUE_QUIET_MS = 3000;
// Programs that read keys one event at a time (Claude Code, most TUIs) take
// text and Enter arriving in one write for a paste, and insert the line
// break instead of submitting. Enter goes in its own write this much later.
const ENTER_DELAY_MS = 150;

interface QueueState {
  // Input waiting per terminal id, oldest first.
  // ponytail: in memory, so a restart drops what is queued; persist with the
  // layout if queues are ever left overnight across restarts.
  queues: Record<string, string[]>;
  // Epoch ms before which a terminal's queue sends nothing.
  notBefore: Record<string, number>;
  // The terminal whose queue dialog is open (null = closed).
  editing: string | null;
  setEditing: (terminalId: string | null) => void;
}

export const useInputQueue = create<QueueState>((set) => ({
  queues: {},
  notBefore: {},
  editing: null,
  setEditing: (editing) => set({ editing }),
}));

const timers = new Map<string, ReturnType<typeof setTimeout>>();
const lastSent = new Map<string, number>();

const queued = (id: string) => useInputQueue.getState().queues[id] ?? [];

function setQueue(id: string, items: string[]) {
  useInputQueue.setState((s) => {
    const queues = { ...s.queues };
    if (items.length) queues[id] = items;
    else delete queues[id];
    if (items.length) return { queues };
    const notBefore = { ...s.notBefore };
    delete notBefore[id];
    return { queues, notBefore };
  });
  if (!items.length) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    lastSent.delete(id);
  }
}

function arm(id: string) {
  clearTimeout(timers.get(id));
  timers.set(
    id,
    setTimeout(() => {
      // Too soon after the last one, or after a keystroke: wait out another
      // quiet period.
      if (!deliver(id) && queued(id).length) arm(id);
    }, QUEUE_QUIET_MS),
  );
}

// Types the oldest queued input into the terminal. One per quiet period, so
// each input gets a turn of its own.
function deliver(id: string): boolean {
  const [text, ...rest] = queued(id);
  if (text === undefined) return false;
  const live = useSessions
    .getState()
    .sessions.flatMap(sessionTerminals)
    .some((t) => t.id === id && !t.exited);
  if (!live) {
    setQueue(id, []);
    return false;
  }
  if (Date.now() - (lastSent.get(id) ?? 0) < QUEUE_QUIET_MS) return false;
  if (Date.now() < (useInputQueue.getState().notBefore[id] ?? 0)) return false;
  // The user is typing there: the line would land in the middle of theirs.
  // ponytail: a line left half typed for longer still gets the input added
  // to it; track the unsent line if that bites.
  if (inputAgeMs(id) < QUEUE_QUIET_MS) return false;
  setQueue(id, rest);
  lastSent.set(id, Date.now());
  void writeSession(id, text)
    .then(() => new Promise((r) => setTimeout(r, ENTER_DELAY_MS)))
    .then(() => writeSession(id, "\r"))
    .catch(() => {});
  if (rest.length) arm(id);
  return true;
}

/** Queue `text` for terminal `id`: typed into it, then Enter, once it has
 * printed nothing for QUEUE_QUIET_MS. */
export function enqueueInput(id: string, text: string) {
  if (!text.trim()) return;
  setQueue(id, [...queued(id), text]);
  if (!timers.has(id)) arm(id);
}

/** Take the queued input at `index` back out of terminal `id`'s queue. */
export function removeQueuedInput(id: string, index: number) {
  setQueue(
    id,
    queued(id).filter((_, i) => i !== index),
  );
}

/** Hold terminal `id`'s queue until `at` (epoch ms); null sends as usual. */
export function holdQueueUntil(id: string, at: number | null) {
  useInputQueue.setState((s) => {
    const notBefore = { ...s.notBefore };
    if (at === null) delete notBefore[id];
    else notBefore[id] = at;
    return { notBefore };
  });
}

/** The next time the clock reads `hhmm` ("15:05"): today, or tomorrow when
 * that has passed. */
export function nextTimeOfDay(hhmm: string, now = new Date()): number {
  const [h, m] = hhmm.split(":").map(Number);
  const at = new Date(now);
  at.setHours(h, m, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** Terminal `id` printed something visible, so it is not quiet yet. */
export function noteQueueOutput(id: string) {
  if (timers.has(id)) arm(id);
}

/** Terminal `id` finished a turn (a bell, a finished command, an agent gone
 * quiet). Sends its next queued input and returns true if it had one, so the
 * caller can skip telling the user about a turn that is already answered. */
export function queueTurnEnded(id: string): boolean {
  return deliver(id);
}
