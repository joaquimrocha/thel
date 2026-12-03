import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { sessionTabs, type PageProfile } from "./sessions";

/** A tab that finished a command or asks for attention. */
export interface Alert {
  id: string;
  text: string;
}

type Seen = Map<string, { busy: boolean; attention: boolean }>;

/** What changed between two listings: tabs that stopped being busy, or
 * started asking for attention. Both follow the window's dot, so a tab
 * muted in thel stays quiet. The first listing (`prev` null) tells
 * nothing. Returns the alerts and what to compare the next listing with. */
export function tabAlerts(prev: Seen | null, profiles: PageProfile[]): { alerts: Alert[]; seen: Seen } {
  const seen: Seen = new Map();
  const alerts: Alert[] = [];
  for (const s of profiles.flatMap((p) => p.sessions))
    for (const t of sessionTabs(s)) {
      const now = { busy: t.dot === "busy", attention: t.dot === "attention" };
      seen.set(t.id, now);
      const was = prev?.get(t.id);
      if (!was) continue;
      const name = `${t.name || "Terminal"} · ${s.name}`;
      if (now.attention && !was.attention) alerts.push({ id: t.id, text: `${name} needs attention` });
      else if (was.busy && !now.busy && t.running) alerts.push({ id: t.id, text: `${name} finished` });
    }
  return { alerts, seen };
}

// Long enough to read and tap, short enough not to cover the terminal for long.
const SHOW_MS = 8000;

/** The latest tab that finished or asks for attention, other than
 * `current`, the one on screen, for SHOW_MS; and the function that hides
 * it. */
export function useTabAlert(profiles: PageProfile[] | null, current: string | null): [Alert | null, () => void] {
  const seen = useRef<Seen | null>(null);
  const [shown, setShown] = useState<Alert | null>(null);
  useEffect(() => {
    if (!profiles) return;
    const r = tabAlerts(seen.current, profiles);
    seen.current = r.seen;
    const next = r.alerts.filter((a) => a.id !== current).pop();
    if (next) setShown(next);
  }, [profiles, current]);
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(null), SHOW_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return [shown, () => setShown(null)];
}

/** A banner for `alert` that opens its tab on tap. `className` places it:
 * in the terminal's column above the key bar, or fixed over a list. */
export function AlertBanner({ alert, onDismiss, className = "" }: { alert: Alert | null; onDismiss: () => void; className?: string }) {
  if (!alert) return null;
  return (
    <div role="status" className={`z-40 flex items-center gap-2 rounded-lg border border-border bg-background p-1 text-sm shadow-lg ${className}`}>
      <a href={`#/t/${encodeURIComponent(alert.id)}`} onClick={onDismiss} className="min-w-0 flex-1 truncate rounded px-2 py-2 active:bg-muted">
        {alert.text}
      </a>
      <button aria-label="Dismiss" className="rounded p-2 text-muted-foreground active:bg-muted" onClick={onDismiss}>
        <X className="size-4" />
      </button>
    </div>
  );
}
