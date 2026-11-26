import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { useSessions } from "@/store/sessions";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { layoutOfSession } from "@/lib/sessionLayouts";

/** Names a session's panes and launchers as a layout for new sessions. */
export function SaveLayoutDialog() {
  const sessionId = useUI((s) => s.saveLayoutFor);
  const close = () => useUI.getState().setSaveLayoutFor(null);
  const session = useSessions((s) => s.sessions.find((x) => x.id === sessionId));
  const layouts = usePrefs((s) => s.sessionLayouts);
  const [name, setName] = useState("");
  useEffect(() => {
    if (session) setName(session.name);
    // Only when the dialog opens for a session, not as its name changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const trimmed = name.trim();
  const replaces = layouts.some((l) => l.name === trimmed);
  const save = () => {
    if (!session || !trimmed) return;
    usePrefs
      .getState()
      .setSessionLayouts([
        ...layouts.filter((l) => l.name !== trimmed),
        layoutOfSession(session, trimmed),
      ]);
    toast(`Saved layout ${trimmed}`);
    close();
  };

  return (
    <Dialog open={!!session} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>Save layout</DialogTitle>
          <DialogDescription>
            Saves this session's panes and the launcher of each terminal. New
            Session can then open a session the same way.
          </DialogDescription>
        </DialogHeader>
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") save();
          }}
          aria-label="Layout name"
          placeholder="Layout name"
          className="w-full rounded-md border border-input bg-transparent px-2 py-1.5 text-sm outline-none focus:ring-1 focus:ring-ring"
        />
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={close}>
            Cancel
          </Button>
          <Button size="sm" onClick={save} disabled={!trimmed}>
            {replaces ? "Replace layout" : "Save layout"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
