// The status board: every session sorted into what needs the user, what is
// working and what is idle.

import { sessionDotState } from "@/components/StatusDot";
import { sessionTerminals, terminalDisplayTitle, type Session } from "@/store/sessions";
import { kindLabel, type Notification } from "@/store/notifications";

export const BOARD_COLUMNS = ["attention", "working", "idle"] as const;
export type BoardColumn = (typeof BOARD_COLUMNS)[number];

export interface BoardCard {
  session: Session;
  // The terminal a click on the card goes to; the session's current one when
  // unset.
  terminalId?: string;
  // What the session is doing or asking, in a line.
  detail: string;
  // When it asked, for cards that need the user (ms since the epoch).
  at?: number;
  // Lines of queued input across the session's terminals.
  queued: number;
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/**
 * The cards of each column. `notifications` is newest first, as the store
 * keeps it. Sessions that need the user come newest request first; the other
 * columns keep the order of `sessions`.
 */
export function boardCards(
  sessions: Session[],
  notifications: Notification[],
  queues: Record<string, string[]>,
): Record<BoardColumn, BoardCard[]> {
  const board: Record<BoardColumn, BoardCard[]> = { attention: [], working: [], idle: [] };
  for (const session of sessions) {
    const terminals = sessionTerminals(session);
    const queued = terminals.reduce((n, t) => n + (queues[t.id]?.length ?? 0), 0);
    const state = sessionDotState(session);
    if (state === "attention") {
      const asking = terminals.filter((t) => t.attention);
      const last = notifications.find((n) => asking.some((t) => t.id === n.terminalId));
      const target = asking.find((t) => t.id === last?.terminalId) ?? asking[0];
      board.attention.push({
        session,
        terminalId: target.id,
        detail: `${terminalDisplayTitle(target)}: ${
          last ? kindLabel(last.kind, last.detail) : "Needs attention"
        }`,
        at: last?.at,
        queued,
      });
    } else if (state === "busy") {
      const busy = terminals.filter((t) => t.busy && !t.muted && !t.exited);
      board.working.push({
        session,
        terminalId: busy[0]?.id,
        detail: busy.map(terminalDisplayTitle).join(", "),
        queued,
      });
    } else {
      board.idle.push({
        session,
        detail:
          state === "none"
            ? "No terminals"
            : state === "exited"
              ? "Exited"
              : state === "dormant"
                ? "Not started"
                : count(terminals.length, "terminal"),
        queued,
      });
    }
  }
  board.attention.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  return board;
}
