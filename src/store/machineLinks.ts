import { create } from "zustand";
import { connectMachine, liveOn } from "@/lib/pty";
import { sessionTerminals, useSessions } from "@/store/sessions";

// The first retry's wait, doubled after each failure up to MAX_WAIT_MS.
const FIRST_WAIT_MS = 1000;
const MAX_WAIT_MS = 120_000;

interface MachineLinks {
  // Machines whose link broke, with the last error ("" when none came).
  down: Record<string, string>;
  // Bumped each time a machine comes back, so its terminals remount and
  // reattach with their screens.
  epoch: Record<string, number>;
}

/** The state of the links to other machines, by SSH target. */
export const useMachineLinks = create<MachineLinks>(() => ({ down: {}, epoch: {} }));

const retries = new Map<string, { timer?: number; failures: number; trying: boolean }>();

/** Marks `machine` unreachable and starts retrying it, with `error` to show. */
export function machineLost(machine: string, error = "") {
  const { down } = useMachineLinks.getState();
  if (machine in down && !error) return;
  useMachineLinks.setState({ down: { ...down, [machine]: error || down[machine] || "" } });
  if (!retries.has(machine)) {
    retries.set(machine, { failures: 0, trying: false });
    schedule(machine);
  }
}

function schedule(machine: string) {
  const r = retries.get(machine);
  if (!r) return;
  window.clearTimeout(r.timer);
  const wait = Math.min(FIRST_WAIT_MS * 2 ** r.failures, MAX_WAIT_MS);
  r.timer = window.setTimeout(() => void retryMachine(machine), wait);
}

/** The terminals of this window's sessions on `machine`. */
function terminalsOn(machine: string) {
  return useSessions
    .getState()
    .sessions.filter((s) => s.machine === machine)
    .flatMap(sessionTerminals);
}

/** Tries `machine` now rather than at its next turn. */
export async function retryMachine(machine: string) {
  const r = retries.get(machine);
  if (!r || r.trying) return;
  window.clearTimeout(r.timer);
  r.trying = true;
  try {
    // Kept up even once no session uses the machine: the connect is what
    // kills the tabs closed while it was down.
    await connectMachine(machine);
    const terminals = terminalsOn(machine);
    // After a reboot there, the terminals it no longer runs wait until shown,
    // as after one here, instead of all starting again at once.
    const ids = terminals.filter((t) => !t.exited).map((t) => t.id);
    const live = new Set(await liveOn(machine, ids).catch(() => ids));
    const { sessions, activeSessionId, markDormant } = useSessions.getState();
    const shown = new Set(
      sessions.find((s) => s.id === activeSessionId)?.groups.flatMap((g) => g.activeTerminalId ?? []),
    );
    markDormant(
      ids.filter((id) => !live.has(id) && !shown.has(id)),
      true,
    );
    retries.delete(machine);
    const { down, epoch } = useMachineLinks.getState();
    const { [machine]: _, ...still } = down;
    useMachineLinks.setState({ down: still, epoch: { ...epoch, [machine]: (epoch[machine] ?? 0) + 1 } });
  } catch (e) {
    r.trying = false;
    r.failures++;
    useMachineLinks.setState((s) => ({ down: { ...s.down, [machine]: String(e) } }));
    schedule(machine);
  }
}

// Back on the network, or awake again: no point waiting out the backoff.
if (typeof window !== "undefined") {
  const retryAll = () => {
    for (const m of retries.keys()) void retryMachine(m);
  };
  window.addEventListener("online", retryAll);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") retryAll();
  });
}
