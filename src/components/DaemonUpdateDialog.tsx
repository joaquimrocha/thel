import { useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { useUI } from "@/store/ui";
import { handOffDaemon, restartDaemon, type DaemonHealth } from "@/lib/pty";

const LATER_KEY = "thel.daemonUpdateLater";

/** Whether the user put off this build's takeover of a daemon that works with
 * it as it is. */
export const putOff = (health: DaemonHealth) =>
  health.usable && localStorage.getItem(LATER_KEY) === health.build;

/** Shown at startup when a session daemon of another version runs. It either
 * hands its terminals over to this build once the user agrees, or can only be
 * restarted. The window opens no terminals until the user picks. */
export function DaemonUpdateDialog() {
  const health = useUI((s) => s.daemonUpdate);
  const [busy, setBusy] = useState(false);
  if (!health) return null;
  const { exe, error, usable } = health;
  const handsOver = health.state === "confirm" && exe !== null;
  const newer = health.state === "newer";

  const update = async () => {
    setBusy(true);
    try {
      if (handsOver) await handOffDaemon(exe);
      // Even if the kill reports an error, reload and let a fresh daemon spawn.
      else await restartDaemon().catch(() => {});
      window.location.reload();
    } catch (e) {
      setBusy(false);
      const next = usable ? health : { ...health, state: "skew" as const };
      useUI.getState().setDaemonUpdate({ ...next, error: String(e) });
    }
  };

  // Either way the old daemon and its terminals stay as they are.
  const leave = () => {
    if (!usable) return void getCurrentWindow().close();
    localStorage.setItem(LATER_KEY, health.build);
    window.location.reload();
  };

  return (
    <Dialog open onOpenChange={(o) => !o && !busy && leave()}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {handsOver
              ? "Move your terminals to this version?"
              : newer
                ? "Update this copy of thel"
                : "Restart background sessions?"}
          </DialogTitle>
          <DialogDescription>
            {handsOver
              ? "Your terminals still run under the previous version of thel. This version can take them over, and the programs in them keep running."
              : newer
                ? "Your background sessions are managed by a newer version of thel. Close this window and update thel to use them."
                : "Your background sessions are managed by another version of thel, and the two can't talk to each other."}
          </DialogDescription>
        </DialogHeader>
        {handsOver ? (
          <p className="text-sm text-muted-foreground">
            They will run under this program:
            <code className="mt-1 block break-all text-foreground">{exe}</code>
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            Restarting lets this version take over{newer && " without an update"}, but it will{" "}
            <strong>close every terminal still running in the background</strong>.
            Closing this window leaves them running under the other version
            {newer ? "." : "; reopen thel once they're done."}
          </p>
        )}
        {error && (
          <p role="alert" className="break-words text-sm text-destructive">
            The terminals could not be moved: {error}
          </p>
        )}
        <DialogFooter>
          <Button variant="ghost" size="sm" onClick={leave} disabled={busy}>
            {usable ? "Later" : "Close window"}
          </Button>
          <Button variant={newer ? "ghost" : "default"} size="sm" onClick={() => void update()} disabled={busy}>
            {handsOver ? (busy ? "Moving…" : "Move") : busy ? "Restarting…" : "Restart"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
