import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { PageLauncher } from "./sessions";

/** The launchers the sheet offers: those with a command that needs no
 * session value, since it is typed into whatever shell is open. */
export function launcherCommands(launchers: PageLauncher[]): PageLauncher[] {
  return launchers.filter((l) => l.command.trim() !== "" && !/__SESSION_(DIR|ID|NAME)__/.test(l.command));
}

/** The commands sheet: thel's launchers, typed into this terminal. Run
 * presses Enter after, Paste does not. `onClosed` gets the focus back once
 * it closes. */
export function CommandsSheet({
  open,
  onOpenChange,
  launchers,
  onSend,
  onClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  launchers: PageLauncher[];
  onSend: (command: string, run: boolean) => void;
  onClosed: () => void;
}) {
  const list = launcherCommands(launchers);
  const send = (c: string, run: boolean) => {
    onOpenChange(false);
    onSend(c.trim(), run);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[80dvh] max-w-sm grid-rows-[auto_minmax(0,1fr)] gap-3 rounded-lg"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          onClosed();
        }}
      >
        <DialogTitle>Commands</DialogTitle>
        <ul className="-mx-2 overflow-y-auto">
          {list.length === 0 && (
            <li className="px-2 py-2 text-sm text-muted-foreground">
              Add a launcher with a command, such as <code>git status</code>, in thel's{" "}
              <b>Settings &gt; Launchers</b>. It shows here, to type into this terminal.
            </li>
          )}
          {list.map((l) => (
            <li key={l.id} className="flex items-center gap-2 px-2 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm">{l.name}</div>
                <code className="block truncate text-xs text-muted-foreground">{l.command}</code>
              </div>
              <button aria-label={`Paste ${l.name}`} className="rounded border border-border px-2 py-1 text-xs active:bg-muted" onClick={() => send(l.command, false)}>
                Paste
              </button>
              <button aria-label={`Run ${l.name}`} className="rounded bg-primary px-2 py-1 text-xs text-primary-foreground active:opacity-70" onClick={() => send(l.command, true)}>
                Run
              </button>
            </li>
          ))}
        </ul>
      </DialogContent>
    </Dialog>
  );
}
