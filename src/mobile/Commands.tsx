import { useState } from "react";
import { Trash2 } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

const KEY = "thel.commands";

/** The quick commands saved on this device, oldest first. */
export function loadCommands(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((c): c is string => typeof c === "string" && c.trim() !== "") : [];
  } catch {
    return [];
  }
}

function saveCommands(list: string[]) {
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Private mode or full storage: the list lasts until the page closes.
  }
}

/** The quick commands sheet: Paste types a command, Run types it and
 * presses Enter. The list is kept in this browser only. `onClosed` gets the
 * focus back once it closes. */
export function CommandsSheet({
  open,
  onOpenChange,
  onSend,
  onClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSend: (command: string, run: boolean) => void;
  onClosed: () => void;
}) {
  const [list, setList] = useState(loadCommands);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState(false);
  const update = (next: string[]) => {
    setList(next);
    saveCommands(next);
  };
  const add = () => {
    const c = draft.trim();
    if (!c) return;
    update([...list.filter((x) => x !== c), c]);
    setDraft("");
  };
  const send = (c: string, run: boolean) => {
    onOpenChange(false);
    onSend(c, run);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[80dvh] max-w-sm grid-rows-[auto_minmax(0,1fr)_auto] gap-3 rounded-lg"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <div className="flex items-center gap-3 pr-8">
          <DialogTitle className="flex-1">Commands</DialogTitle>
          {list.length > 0 && (
            <button className="text-sm text-muted-foreground underline-offset-2 hover:underline" onClick={() => setEditing(!editing)}>
              {editing ? "Done" : "Edit"}
            </button>
          )}
        </div>
        <ul className="-mx-2 overflow-y-auto">
          {list.length === 0 && (
            <li className="px-2 py-2 text-sm text-muted-foreground">
              Save commands you run often, such as <code>git status</code>. They stay in this browser.
            </li>
          )}
          {list.map((c) => (
            <li key={c} className="flex items-center gap-2 px-2 py-1.5">
              <code className="min-w-0 flex-1 truncate text-sm">{c}</code>
              {editing ? (
                <button aria-label={`Remove ${c}`} className="rounded p-2 text-destructive active:bg-muted" onClick={() => update(list.filter((x) => x !== c))}>
                  <Trash2 className="size-4" />
                </button>
              ) : (
                <>
                  <button aria-label={`Paste ${c}`} className="rounded border border-border px-2 py-1 text-xs active:bg-muted" onClick={() => send(c, false)}>
                    Paste
                  </button>
                  <button aria-label={`Run ${c}`} className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground active:opacity-70" onClick={() => send(c, true)}>
                    Run
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder="New command"
            aria-label="New command"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            className="min-w-0 flex-1 rounded border border-border bg-muted px-2 py-1.5 font-mono text-sm outline-none focus:border-primary"
          />
          <button type="submit" disabled={!draft.trim()} className="rounded border border-border px-3 text-sm disabled:opacity-50">
            Add
          </button>
        </form>
      </DialogContent>
    </Dialog>
  );
}
