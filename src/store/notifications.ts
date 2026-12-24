import { create } from "zustand";
import { useSessions, sessionTerminals, terminalDisplayTitle } from "./sessions";
import { usePrefs } from "./prefs";
import { systemNotify } from "@/lib/systemNotify";
import { appFocused } from "@/lib/focus";
import { pushToPage } from "@/lib/pageDriving";
import { raisedToTop } from "@/lib/sessionGroups";
import { playChime } from "@/lib/chime";

export type NotificationKind = "bell" | "idle" | "message" | "waiting" | "finished" | "asking";

export function kindLabel(kind: NotificationKind, detail?: string): string {
  switch (kind) {
    case "bell":
      return "Wants input";
    // A notification the program asked for itself (OSC 9/777/99), with its
    // own message text.
    case "message":
      return detail ?? "Notification";
    // A resident agent (claude) that was working went quiet while still in the
    // foreground: its turn ended and it's waiting for you.
    case "waiting":
      return "Waiting for input";
    // An agent's hook said its turn ended.
    case "finished":
      return "Finished";
    // An agent's hook said it shows a permission dialog or a question;
    // detail says which.
    case "asking":
      return detail ?? "Needs your input";
    case "idle":
      return "Command finished";
  }
}

export interface Notification {
  id: string;
  at: number;
  sessionId: string;
  sessionName: string;
  terminalId: string;
  terminalTitle: string;
  kind: NotificationKind;
  detail?: string;
  read: boolean;
}

// Keep history bounded.
const MAX = 200;

interface NotificationsState {
  items: Notification[];
  add: (n: Omit<Notification, "id" | "at" | "read">) => void;
  markAllRead: () => void;
  clearForTerminal: (terminalId: string) => void;
  clear: () => void;
}

export const useNotifications = create<NotificationsState>((set) => ({
  items: [],
  add: (n) =>
    set((s) => ({
      items: [
        { ...n, id: crypto.randomUUID(), at: Date.now(), read: false },
        ...s.items,
      ].slice(0, MAX),
    })),
  markAllRead: () =>
    set((s) => ({ items: s.items.map((i) => ({ ...i, read: true })) })),
  // Drop a terminal's notifications once the user attends to it.
  clearForTerminal: (terminalId) =>
    set((s) => ({ items: s.items.filter((i) => i.terminalId !== terminalId) })),
  clear: () => set({ items: [] }),
}));

// Terminals whose agent reports its turns through hooks, until their
// foreground program ends. Their screen check stays quiet: the hooks say the
// same thing sooner, and tell a finished turn from a question.
const hooked = new Set<string>();

/** Handles a turn `event` ("finished" or "asking") an agent's hook sent for
 * a terminal, with its text. Notifies unless `watched`. */
export function agentEvent(terminalId: string, event: string, message: string, watched: boolean) {
  if (event !== "finished" && event !== "asking") return;
  hooked.add(terminalId);
  if (!watched) notify(terminalId, event, event === "asking" ? message : undefined);
}

/** Whether a terminal's agent reports its turns itself; see agentEvent. */
export function agentHooked(terminalId: string): boolean {
  return hooked.has(terminalId);
}

/** Forget agentEvent's mark once the terminal's foreground program ends. */
export function agentGone(terminalId: string) {
  hooked.delete(terminalId);
}

/** Record a notification for a terminal, resolving its session/terminal names.
 * Raises the terminal's attention dot and, when the window is unfocused, an OS
 * banner. Per-kind and desktop toggles (prefs) and the terminal's own mute gate
 * it centrally, so a disabled kind or a muted terminal raises nothing (no dot,
 * no list entry, no banner). */
export function notify(
  terminalId: string,
  kind: NotificationKind,
  detail?: string,
) {
  if (kind === "waiting" && hooked.has(terminalId)) return;
  const p = usePrefs.getState();
  if (kind === "bell" && !p.notifyBell) return;
  if ((kind === "waiting" || kind === "finished") && !p.notifyAgentWaiting) return;
  if (kind === "asking" && !p.notifyAgentAsking) return;
  if (kind === "idle" && !p.notifyCommandFinished) return;

  const { sessions, setAttention } = useSessions.getState();
  for (const s of sessions) {
    const t = sessionTerminals(s).find((x) => x.id === terminalId);
    if (t) {
      // Swallow a bell from a terminal the user hasn't engaged yet. A re-run
      // program rings once as it goes ready (a shell drawing its prompt, an
      // agent finishing startup) -- restoring ~100 terminals storms these ~15s
      // in, none asked for. Once the user has typed into it, a bell is a real
      // "wants input"/done signal (e.g. Claude finishing a task).
      if (kind === "bell" && !t.interacted) return;
      // A muted terminal is silent whatever it does: no dot, no list entry, no
      // banner. Same idea as muting a browser tab.
      if (t.muted) return;
      setAttention(terminalId, true);
      const chimes =
        kind === "asking" ? p.chimeAsking : kind === "finished" || kind === "waiting" ? p.chimeFinished : true;
      if (p.notifyChime && chimes)
        playChime(kind === "asking" || kind === "bell" ? "attention" : "done", p.chimeVolume);
      if (p.raiseOnAttention) {
        useSessions.setState((st) => ({
          sessions: raisedToTop(st.sessions, s.id, p.groupSessionsByRepo, st.activeSessionId),
        }));
      }
      const title = terminalDisplayTitle(t);
      useNotifications.getState().add({
        sessionId: s.id,
        sessionName: s.name,
        terminalId,
        terminalTitle: title,
        kind,
        detail,
      });
      // Mirror to the OS only when the app isn't focused and desktop
      // notifications are enabled; otherwise the in-app dot/panel is enough.
      // Pass the target so a click jumps to this terminal.
      pushToPage(`${s.name} › ${title}`, kindLabel(kind, detail), terminalId);
      if (!appFocused() && p.notifyDesktop) {
        systemNotify(`${s.name} › ${title}`, kindLabel(kind, detail), {
          sessionId: s.id,
          terminalId,
        });
      }
      return;
    }
  }
}

/** Switch to the terminal a notification was about (the in-app jump and the
 * clicked-OS-banner path share this). Falls back to the session if the exact
 * terminal is gone. No-op if the session was closed. */
export function activateNotification(sessionId: string, terminalId: string) {
  const { sessions, setActiveSession, setActiveTerminal } =
    useSessions.getState();
  const session = sessions.find((s) => s.id === sessionId);
  if (!session) return;
  if (sessionTerminals(session).some((t) => t.id === terminalId)) {
    setActiveTerminal(sessionId, terminalId);
  } else {
    setActiveSession(sessionId);
  }
}
