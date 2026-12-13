import { useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useSessions, sessionTerminals, terminalDisplayTitle } from "@/store/sessions";
import { useUI } from "@/store/ui";
import {
  useInputQueue,
  enqueueInput,
  removeQueuedInput,
  QUEUE_QUIET_MS,
  holdQueueUntil,
  nextTimeOfDay,
} from "@/store/inputQueue";

const NONE: string[] = [];

const timeOfDay = (at: number) => {
  const d = new Date(at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** Lines to type into a terminal later, one each time it goes quiet. */
export function QueueInputDialog() {
  const id = useInputQueue((s) => s.editing);
  const items = useInputQueue((s) => (id && s.queues[id]) || NONE);
  const title = useSessions((s) => {
    const t = id && s.sessions.flatMap(sessionTerminals).find((x) => x.id === id);
    return t ? terminalDisplayTitle(t) : "";
  });
  const notBefore = useInputQueue((s) => (id ? s.notBefore[id] : undefined));
  const [text, setText] = useState("");

  const add = () => {
    if (!id || !text.trim()) return;
    enqueueInput(id, text);
    setText("");
  };

  return (
    <Dialog
      open={!!id}
      onOpenChange={(o) => {
        if (o) return;
        useInputQueue.getState().setEditing(null);
        setText("");
        useUI.getState().focusTerminal();
      }}
    >
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Queue input for “{title}”</DialogTitle>
          <DialogDescription>
            Each line is typed into the terminal, with Enter, the next time it
            prints nothing for {QUEUE_QUIET_MS / 1000} seconds. One line per
            quiet spell, so an agent gets them a turn at a time.
          </DialogDescription>
        </DialogHeader>

        {items.length > 0 && (
          <ol className="thin-scrollbar flex max-h-48 flex-col gap-1 overflow-y-auto">
            {items.map((item, i) => (
              <li
                // Lines can repeat, and the list only changes at its ends.
                key={`${i}:${item}`}
                data-testid="queued-input"
                className="flex items-center gap-2 rounded-md bg-secondary/60 px-2 py-1 font-mono text-xs"
              >
                <span className="text-muted-foreground">{i + 1}.</span>
                <span className="min-w-0 flex-1 truncate">{item}</span>
                <button
                  onClick={() => id && removeQueuedInput(id, i)}
                  className="rounded text-muted-foreground hover:text-destructive"
                  aria-label={`Remove queued input ${i + 1}`}
                >
                  <X className="size-3.5" />
                </button>
              </li>
            ))}
          </ol>
        )}

        <div className="flex gap-2">
          {/* ponytail: one line per entry; a textarea plus bracketed paste if
              multi-line prompts are wanted. */}
          <input
            autoFocus
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") add();
            }}
            aria-label="Input to queue"
            placeholder="Type a line, then Enter"
            className="min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 py-1.5 font-mono text-sm outline-none focus:ring-1 focus:ring-ring"
          />
          <Button size="sm" onClick={add} disabled={!text.trim()}>
            Queue
          </Button>
        </div>

        {items.length > 0 && (
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            Not before
            <input
              type="time"
              aria-label="Not before"
              value={notBefore ? timeOfDay(notBefore) : ""}
              onChange={(e) =>
                id && holdQueueUntil(id, e.target.value ? nextTimeOfDay(e.target.value) : null)
              }
              className="rounded-md border border-input bg-transparent px-1.5 py-0.5 text-foreground outline-none focus:ring-1 focus:ring-ring"
            />
            {notBefore
              ? `Held until ${new Date(notBefore).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}.`
              : "Hold the queue until a time, like when a usage limit resets."}
          </label>
        )}
      </DialogContent>
    </Dialog>
  );
}
