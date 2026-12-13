import { cn } from "@/lib/utils";
import type { DotState } from "./sessions";

// The classes thel's StatusDot gives each state.
const DOT: Record<DotState, { label: string; dot: string; ping?: string }> = {
  none: { label: "No terminals", dot: "bg-transparent" },
  exited: { label: "Exited", dot: "border border-muted-foreground/60" },
  dormant: { label: "Not started", dot: "border border-muted-foreground/40" },
  running: { label: "Running", dot: "bg-emerald-500" },
  idle: { label: "Idle", dot: "bg-zinc-500" },
  busy: { label: "Working", dot: "bg-amber-600 dark:bg-amber-500", ping: "bg-amber-500 dark:bg-amber-400" },
  attention: { label: "Needs attention", dot: "bg-blue-500" },
};

/** A status dot as thel's window draws it; `large` for touch lists. */
export function Dot({ state, large = false }: { state: DotState; large?: boolean }) {
  const s = DOT[state] ?? DOT.running;
  return (
    <span role="img" aria-label={s.label} className={cn("relative flex shrink-0", large ? "size-2" : "size-1.5")}>
      {s.ping && (
        <span
          className={cn(
            "absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 [animation-iteration-count:3] motion-reduce:animate-none",
            s.ping,
          )}
        />
      )}
      <span className={cn("relative inline-flex h-full w-full rounded-full", s.dot)} />
    </span>
  );
}
