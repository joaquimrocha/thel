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

// A field: {{name}}. Not ${name}, which shells use.
const FIELD = /\{\{\s*([\w-]+)\s*\}\}/g;

/** The names of a command's `{{name}}` fields, each once, in order. */
export function commandFields(command: string): string[] {
  return [...new Set([...command.matchAll(FIELD)].map((m) => m[1]))];
}

/** The command with each `{{name}}` field replaced by its value. */
export function fillCommand(command: string, values: Record<string, string>): string {
  return command.replace(FIELD, (field, name: string) => values[name] ?? field);
}

/** The quick commands sheet: Paste types a command, Run types it and
 * presses Enter. A command's `{{name}}` fields are asked for first. The
 * list is kept in this browser only. `onClosed` gets the focus back once
 * it closes. */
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
  const [filling, setFilling] = useState<{ command: string; run: boolean; values: Record<string, string> } | null>(null);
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
    if (commandFields(c).length > 0) {
      setFilling({ command: c, run, values: {} });
      return;
    }
    onOpenChange(false);
    onSend(c, run);
  };
  const close = (o: boolean) => {
    if (!o) setFilling(null);
    onOpenChange(o);
  };
  if (filling) {
    const names = commandFields(filling.command);
    return (
      <Dialog open={open} onOpenChange={close}>
        <DialogContent
          className="max-w-sm gap-3 rounded-lg"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            onClosed();
          }}
        >
          <DialogTitle>{filling.run ? "Run" : "Paste"}</DialogTitle>
          <form
            className="grid gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              const c = fillCommand(filling.command, Object.fromEntries(names.map((n) => [n, filling.values[n] ?? ""])));
              close(false);
              onSend(c, filling.run);
            }}
          >
            <code className="break-all text-sm text-muted-foreground">{fillCommand(filling.command, filling.values)}</code>
            {names.map((n, i) => (
              <label key={n} className="grid gap-1 text-sm">
                {n}
                <input
                  autoFocus={i === 0}
                  value={filling.values[n] ?? ""}
                  onChange={(e) => setFilling({ ...filling, values: { ...filling.values, [n]: e.target.value } })}
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck={false}
                  className="rounded border border-border bg-muted px-2 py-1.5 font-mono text-sm outline-none focus:border-primary"
                />
              </label>
            ))}
            <div className="flex justify-end gap-2">
              <button type="button" className="rounded border border-border px-3 py-1 text-sm" onClick={() => setFilling(null)}>
                Back
              </button>
              <button type="submit" className="rounded bg-primary px-3 py-1 text-sm text-primary-foreground">
                {filling.run ? "Run" : "Paste"}
              </button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Dialog open={open} onOpenChange={close}>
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
              Save commands you run often, such as <code>git status</code>. A field such as{" "}
              <code>{"{{branch}}"}</code> is asked for each time. They stay in this browser, in plain text: keep
              passwords and tokens out.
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
