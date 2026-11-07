import { useSessions } from "@/store/sessions";

// Session ids, most recently visited first. Closed sessions are pruned lazily.
let mru: string[] = [];
// Position in `walkOrder` while the shortcut's modifiers are held, Alt+Tab
// style; null when not walking.
let walkIndex: number | null = null;
let walkOrder: string[] = [];

function visit(id: string | undefined) {
  if (!id) return;
  mru = [id, ...mru.filter((x) => x !== id)];
}

visit(useSessions.getState().activeSessionId);
useSessions.subscribe((s, prev) => {
  if (s.activeSessionId === prev.activeSessionId) return;
  // A switch the walk did not make, like a click with the modifiers still
  // held, ends the walk where it had got to.
  if (walkIndex !== null && s.activeSessionId !== walkOrder[walkIndex]) {
    visit(walkOrder[walkIndex]);
    walkIndex = null;
  }
  if (walkIndex === null) visit(s.activeSessionId);
});

/**
 * Switch to the previously visited session. Repeated calls before
 * {@link endSessionWalk} step further back through the history, wrapping
 * around; sessions not visited yet come last. The walk only reorders the
 * history once it ends.
 */
export function goToPreviousSession() {
  const { sessions, setActiveSession } = useSessions.getState();
  if (walkIndex === null) {
    const live = new Set(sessions.map((s) => s.id));
    mru = mru.filter((id) => live.has(id));
    const unvisited = sessions.map((s) => s.id).filter((id) => !mru.includes(id));
    walkOrder = [...mru, ...unvisited];
    walkIndex = 0;
  }
  if (walkOrder.length < 2) return;
  walkIndex = (walkIndex + 1) % walkOrder.length;
  setActiveSession(walkOrder[walkIndex]);
}

/** Commit the walk: the session it landed on becomes the most recent. */
export function endSessionWalk() {
  if (walkIndex === null) return;
  walkIndex = null;
  visit(useSessions.getState().activeSessionId);
}
