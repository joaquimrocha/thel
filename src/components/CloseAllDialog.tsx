import { useEffect, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { useProfiles, profileIdOf } from "@/store/profiles";
import { runsDaemon } from "@/lib/platform";
import { openWindowLabels, closeWindows } from "@/lib/closeAll";
import { useUI } from "@/store/ui";

/** Closes every profile window at once, keeping or stopping their sessions. */
export function CloseAllDialog() {
  const open = useUI((s) => s.closeAllOpen);
  const setOpen = useUI((s) => s.setCloseAllOpen);
  const profiles = useProfiles((s) => s.profiles);
  const [labels, setLabels] = useState<string[]>([]);
  const [checked, setChecked] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!open) return;
    void openWindowLabels().then((all) => {
      setLabels(all);
      setChecked(new Set(all));
    });
  }, [open]);

  const name = (label: string) =>
    profiles.find((p) => p.id === profileIdOf(label))?.name ?? label;
  const self = getCurrentWindow().label;
  const picked = labels.filter((l) => checked.has(l));
  const close = (choice: "keep" | "stop") => {
    setOpen(false);
    void closeWindows(picked, choice);
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Close all windows?</DialogTitle>
          <DialogDescription>
            {runsDaemon
              ? "Keep their sessions running in the background, to come back with their screen when you reopen thel, or stop them along with whatever they run."
              : "Their sessions stop along with whatever they run."}
          </DialogDescription>
        </DialogHeader>
        <ul className="space-y-1.5">
          {labels.map((l) => (
            <li key={l}>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={checked.has(l)}
                  onCheckedChange={(on) =>
                    setChecked((c) => {
                      const next = new Set(c);
                      if (on === true) next.add(l);
                      else next.delete(l);
                      return next;
                    })
                  }
                />
                {name(l)}
                {l === self && <span className="text-xs text-muted-foreground">this window</span>}
              </label>
            </li>
          ))}
        </ul>
        <DialogFooter className="flex justify-between">
          <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <div className="flex gap-2">
            <Button variant="outline" size="sm" disabled={!picked.length} onClick={() => close("stop")}>
              Stop sessions
            </Button>
            {runsDaemon && (
              <Button size="sm" disabled={!picked.length} onClick={() => close("keep")}>
                Keep running
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
