import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { useUI } from "@/store/ui";
import { showShortcuts } from "@/lib/views";
import { OpenAsTab } from "./OpenAsTab";
import { SHORTCUTS, STATIC_SHORTCUTS, comboToString } from "@/lib/keymap";
import { isMac } from "@/lib/platform";
import { useKeybindings, effectiveCombo } from "@/store/keybindings";
import { Search } from "lucide-react";

export function ShortcutsDialog() {
  const open = useUI((s) => s.helpOpen);
  const setOpen = useUI((s) => s.setHelpOpen);
  return (
    <Dialog open={open} modal={false} onOpenChange={setOpen}>
      <DialogPanel
        widthKey="thel.shortcutsPanelWidth"
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="px-4 pt-3 pr-16">
          <DialogTitle>Keyboard shortcuts</DialogTitle>
          <DialogDescription>{REBIND_HELP}</DialogDescription>
        </div>
        <OpenAsTab
          onClick={() => {
            setOpen(false);
            showShortcuts("tab");
          }}
        />
        <ShortcutsBody autoFocus />
      </DialogPanel>
    </Dialog>
  );
}

const REBIND_HELP = `Click a shortcut to rebind it, then press the new keys (must include ${
  isMac ? "⌘, ⌃, or ⌥" : "Ctrl or Alt"
}). Esc cancels.`;

/** The shortcut list with its search, for the panel and for a tab. */
export function ShortcutsBody({ autoFocus, inTab }: { autoFocus: boolean; inTab?: boolean }) {
  const [query, setQuery] = useState("");
  const overrides = useKeybindings((s) => s.overrides);
  const recordingId = useKeybindings((s) => s.recordingId);
  const setRecording = useKeybindings((s) => s.setRecording);
  const resetBinding = useKeybindings((s) => s.resetBinding);
  const resetAll = useKeybindings((s) => s.resetAll);
  const requestConfirm = useUI((s) => s.requestConfirm);

  useEffect(() => () => setRecording(null), [setRecording]);
  const confirmResetAll = () =>
    requestConfirm({
      title: "Reset all shortcuts?",
      description: "This restores every keyboard shortcut to its default.",
      confirmLabel: "Reset all",
      onConfirm: resetAll,
    });

  // Detect duplicate bindings to warn about conflicts.
  const counts: Record<string, number> = {};
  for (const s of SHORTCUTS) {
    const c = effectiveCombo(s.id);
    if (c) counts[comboToString(c)] = (counts[comboToString(c)] ?? 0) + 1;
  }

  // Filter shortcuts by query
  const q = query.toLowerCase();
  const filteredShortcuts = SHORTCUTS.filter((s) => {
    const combo = effectiveCombo(s.id);
    const comboStr = combo ? comboToString(combo) : "";
    return (
      s.description.toLowerCase().includes(q) ||
      comboStr.toLowerCase().includes(q)
    );
  });
  const filteredStatic = STATIC_SHORTCUTS.filter((s) =>
    s.description.toLowerCase().includes(q) || s.keys.toLowerCase().includes(q)
  );

  return (
    <>
      <div className="border-b border-border px-4 pb-3">
        {inTab && <p className="pt-3 text-sm text-muted-foreground">{REBIND_HELP}</p>}
        <div className="mt-3 flex items-center gap-2 rounded-md border border-border bg-muted px-3 py-2">
          <Search className="size-4 text-muted-foreground" />
          <input
            type="text"
            aria-label="Search shortcuts"
            placeholder="Search shortcuts…"
            value={query}
            onChange={(e) => setQuery(e.currentTarget.value)}
            className="flex-1 bg-transparent outline-none text-sm"
            autoFocus={autoFocus}
          />
        </div>
      </div>
      <div className="thin-scrollbar flex-1 overflow-y-auto px-2 py-2">
        {filteredShortcuts.map((s) => {
          const combo = effectiveCombo(s.id);
          const str = combo ? comboToString(combo) : "";
          const recording = recordingId === s.id;
          const conflict = !!str && counts[str] > 1;
          const overridden = !!overrides[s.id];
          return (
            <div
              key={s.id}
              className="flex items-center gap-2 rounded-md px-2 py-1 text-sm hover:bg-secondary/40"
            >
              <span className="flex-1 truncate">{s.description}</span>
              {conflict && !recording && (
                <span className="shrink-0 text-xs text-amber-500">conflict</span>
              )}
              {overridden && !recording && (
                <button
                  onClick={() => resetBinding(s.id)}
                  className="shrink-0 text-xs text-muted-foreground hover:text-foreground"
                  title="Reset to default"
                >
                  reset
                </button>
              )}
              <button
                onClick={() => setRecording(recording ? null : s.id)}
                className={
                  "min-w-20 shrink-0 rounded border px-2 py-1 text-center font-mono text-xs " +
                  (recording
                    ? "border-ring text-foreground"
                    : "border-border bg-muted text-foreground hover:bg-secondary")
                }
              >
                {recording ? "Press keys…" : str || "Not set"}
              </button>
            </div>
          );
        })}

        {filteredStatic.length > 0 && (
          <>
            <p className="mt-3 border-t border-border px-2 pt-3 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Fixed
            </p>
            {filteredStatic.map((s) => (
              <div
                key={s.description}
                className="flex items-center justify-between gap-4 px-2 py-1 text-sm"
              >
                <span className="text-muted-foreground">{s.description}</span>
                <kbd className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs">
                  {s.keys}
                </kbd>
              </div>
            ))}
          </>
        )}
      </div>

      <div className="flex justify-end border-t border-border px-3 py-2">
        <Button variant="ghost" size="sm" onClick={confirmResetAll}>
          Reset all
        </Button>
      </div>
    </>
  );
}
