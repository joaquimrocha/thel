import { GitBranch, ListEnd } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useUI } from "@/store/ui";
import { useSessions, type Session } from "@/store/sessions";
import { useNotifications, type Notification } from "@/store/notifications";
import { useInputQueue } from "@/store/inputQueue";
import { usePrefs } from "@/store/prefs";
import { sessionsInDisplayOrder } from "@/lib/sessionGroups";
import { boardCards, BOARD_COLUMNS, type BoardCard, type BoardColumn } from "@/lib/board";
import { StatusDot, sessionDotState } from "./StatusDot";
import { ago } from "./NotificationsDialog";

const TITLE: Record<BoardColumn, string> = {
  attention: "Needs you",
  working: "Working",
  idle: "Idle",
};
const EMPTY: Record<BoardColumn, string> = {
  attention: "Nothing is waiting for you.",
  working: "Nothing is working.",
  idle: "Nothing is idle.",
};

const NO_SESSIONS: Session[] = [];
const NO_NOTIFICATIONS: Notification[] = [];
const NO_QUEUES: Record<string, string[]> = {};

// Arrow keys walk the cards: up and down in reading order, left and right to
// the next column that has any.
function onArrowKey(e: React.KeyboardEvent<HTMLDivElement>) {
  const step = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
  if (!step) return;
  const columns = [...e.currentTarget.querySelectorAll("[data-board-column]")].map((c) => [
    ...c.querySelectorAll<HTMLElement>("[data-board-card]"),
  ]);
  const cards = columns.flat();
  const at = cards.indexOf(document.activeElement as HTMLElement);
  let next: HTMLElement | undefined;
  if (e.key === "ArrowUp" || e.key === "ArrowDown") {
    next = cards[at < 0 ? 0 : at + step];
  } else {
    const filled = columns.filter((c) => c.length);
    const col = filled.findIndex((c) => c.includes(cards[at]));
    next = filled[col < 0 ? 0 : col + step]?.[0];
  }
  if (!next) return;
  e.preventDefault();
  next.focus();
}

/** Every session of the window on one screen, by what it is doing. */
export function StatusBoardDialog() {
  const open = useUI((s) => s.boardOpen);
  const setOpen = useUI((s) => s.setBoardOpen);
  // Always mounted, so a closed board must not render on every store change.
  const sessions = useSessions((s) => (open ? s.sessions : NO_SESSIONS));
  const notifications = useNotifications((s) => (open ? s.items : NO_NOTIFICATIONS));
  const queues = useInputQueue((s) => (open ? s.queues : NO_QUEUES));
  const grouping = usePrefs((s) => s.groupSessionsByRepo);
  const board = boardCards(sessionsInDisplayOrder(sessions, grouping, []), notifications, queues);
  const first = BOARD_COLUMNS.map((c) => board[c][0]).find(Boolean);

  const go = (card: BoardCard) => {
    const { setActiveSession, setActiveTerminal } = useSessions.getState();
    if (card.terminalId) setActiveTerminal(card.session.id, card.terminalId);
    else setActiveSession(card.session.id);
    setOpen(false);
    useUI.getState().focusTerminal();
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-4xl">
        <DialogHeader>
          <DialogTitle>Status board</DialogTitle>
          <DialogDescription>
            Every session in this window, by what it is doing. Pick one to go to it.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3 sm:grid-cols-3" onKeyDown={onArrowKey}>
          {BOARD_COLUMNS.map((column) => (
            <section
              key={column}
              data-board-column={column}
              aria-label={TITLE[column]}
              className="min-w-0 rounded-lg bg-secondary/40 p-2"
            >
              <h3 className="flex items-center gap-2 px-1 pb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">
                {TITLE[column]}
                <span className="rounded-full bg-background px-1.5 tabular-nums">
                  {board[column].length}
                </span>
              </h3>
              <div className="thin-scrollbar flex max-h-[55vh] flex-col gap-1.5 overflow-y-auto">
                {board[column].length === 0 && (
                  <p className="px-1 py-4 text-center text-xs text-muted-foreground">
                    {EMPTY[column]}
                  </p>
                )}
                {board[column].map((card) => (
                  <button
                    key={card.session.id}
                    data-board-card
                    autoFocus={card === first}
                    onClick={() => go(card)}
                    className={cn(
                      "w-full rounded-md border border-border bg-background px-2.5 py-2 text-left",
                      "hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    )}
                  >
                    <span className="flex items-center gap-2 text-sm">
                      <StatusDot
                        state={sessionDotState(card.session)}
                        icon={card.session.icon}
                        className="size-2"
                      />
                      <span className="min-w-0 flex-1 truncate font-medium">
                        {card.session.name}
                      </span>
                      {card.queued > 0 && (
                        <span
                          className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground"
                          aria-label={`${card.queued} queued input`}
                        >
                          <ListEnd className="size-3.5" />
                          {card.queued}
                        </span>
                      )}
                      {card.at !== undefined && (
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          {ago(card.at)}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block truncate text-xs text-muted-foreground">
                      {card.detail}
                    </span>
                    {card.session.branch && (
                      <span className="mt-0.5 flex items-center gap-1 text-xs text-muted-foreground/80">
                        <GitBranch className="size-3 shrink-0" />
                        <span className="truncate">{card.session.branch}</span>
                        {card.session.dirty && <span aria-label="Uncommitted changes">•</span>}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            </section>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
