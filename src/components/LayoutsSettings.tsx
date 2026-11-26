import { Star, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { ActionTooltip } from "./ActionTooltip";
import { usePrefs } from "@/store/prefs";
import { layoutSummary } from "@/lib/sessionLayouts";

/** The saved session layouts in Settings > Sessions. */
export function LayoutsSettings() {
  const layouts = usePrefs((s) => s.sessionLayouts);
  const setLayouts = usePrefs((s) => s.setSessionLayouts);
  const defaultName = usePrefs((s) => s.defaultSessionLayout);
  const setDefault = usePrefs((s) => s.setDefaultSessionLayout);
  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Save a session's panes and launchers with Save layout in its sidebar
        menu, then pick the layout in New Session to open another one the
        same way. The starred layout is the one New Session starts with.
      </p>
      {layouts.map((l) => (
        <div key={l.id} data-testid="saved-layout" className="flex items-center gap-2 text-sm">
          <span className="min-w-0 flex-1 truncate">{l.name}</span>
          <span className="text-xs text-muted-foreground">{layoutSummary(l)}</span>
          <ActionTooltip
            label={l.name === defaultName ? "New sessions start with this" : "Start new sessions with this"}
          >
            <button
              aria-label={`Start new sessions with ${l.name}`}
              aria-pressed={l.name === defaultName}
              onClick={() => setDefault(l.name === defaultName ? "" : l.name)}
              className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-foreground"
            >
              <Star className={cn("size-4", l.name === defaultName && "fill-current text-foreground")} />
            </button>
          </ActionTooltip>
          <ActionTooltip label="Delete layout">
            <button
              aria-label={`Delete layout ${l.name}`}
              onClick={() => setLayouts(layouts.filter((x) => x.id !== l.id))}
              className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-destructive"
            >
              <Trash2 className="size-4" />
            </button>
          </ActionTooltip>
        </div>
      ))}
    </div>
  );
}
