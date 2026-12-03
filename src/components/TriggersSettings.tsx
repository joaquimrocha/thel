import { CaseSensitive, Plus, Trash2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ActionTooltip } from "./ActionTooltip";
import { usePrefs } from "@/store/prefs";
import { triggerRegExp, type OutputTrigger } from "@/lib/triggers";

const INPUT =
  "min-w-0 rounded-md border border-input bg-transparent px-2 py-1 text-sm outline-none focus:ring-1 focus:ring-ring";

/** The list of output triggers in Settings > Notifications. */
export function TriggersSettings() {
  const triggers = usePrefs((s) => s.outputTriggers);
  const setTriggers = usePrefs((s) => s.setOutputTriggers);
  const patch = (id: string, p: Partial<OutputTrigger>) =>
    setTriggers(triggers.map((t) => (t.id === id ? { ...t, ...p } : t)));

  return (
    <div className="space-y-2">
      <p className="text-xs text-muted-foreground">
        Notify when a terminal you are not watching prints a line matching a
        regular expression, like <code className="rounded bg-muted px-1 font-mono">error|FAILED</code>{" "}
        or <code className="rounded bg-muted px-1 font-mono">\(y/n\)</code>.
      </p>
      {triggers.map((t) => {
        const invalid = !!t.pattern && !triggerRegExp(t);
        return (
          <div key={t.id} data-testid="output-trigger" className="flex items-center gap-2">
            <input
              value={t.name}
              onChange={(e) => patch(t.id, { name: e.target.value })}
              aria-label="Trigger name"
              placeholder="Name"
              className={cn(INPUT, "w-28")}
            />
            <input
              value={t.pattern}
              onChange={(e) => patch(t.id, { pattern: e.target.value })}
              aria-label="Trigger pattern"
              aria-invalid={invalid}
              title={invalid ? "Not a valid regular expression" : undefined}
              placeholder="Regular expression"
              spellCheck={false}
              className={cn(INPUT, "flex-1 font-mono", invalid && "border-destructive text-destructive")}
            />
            <ActionTooltip label="Match case">
              <button
                aria-label="Match case"
                aria-pressed={!t.ignoreCase}
                onClick={() => patch(t.id, { ignoreCase: !t.ignoreCase })}
                className={cn(
                  "rounded p-1 text-muted-foreground hover:bg-secondary",
                  !t.ignoreCase && "bg-secondary text-foreground",
                )}
              >
                <CaseSensitive className="size-4" />
              </button>
            </ActionTooltip>
            <ActionTooltip label="Delete trigger">
              <button
                aria-label="Delete trigger"
                onClick={() => setTriggers(triggers.filter((x) => x.id !== t.id))}
                className="rounded p-1 text-muted-foreground hover:bg-secondary hover:text-destructive"
              >
                <Trash2 className="size-4" />
              </button>
            </ActionTooltip>
          </div>
        );
      })}
      <Button
        size="sm"
        variant="outline"
        onClick={() =>
          setTriggers([
            ...triggers,
            { id: crypto.randomUUID(), name: "", pattern: "", ignoreCase: true },
          ])
        }
      >
        <Plus className="size-4" /> Add trigger
      </Button>
    </div>
  );
}
