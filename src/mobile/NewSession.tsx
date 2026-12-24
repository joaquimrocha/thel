import { useEffect, useState } from "react";
import { Check } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { newSession } from "./api";
import { newSessionPlaces, type PageProfile } from "./sessions";

/** Starts a session from the phone: where, an optional new branch for a
 * worktree there, and what its first tab runs. `place` is the key picked
 * at first, such as the group on screen. Calls `onStarted` with the new
 * session's first tab once it runs. */
export function NewSessionSheet({
  open,
  onOpenChange,
  profile,
  place,
  onList,
  onStarted,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  profile: PageProfile | null;
  place?: string;
  onList: (l: PageProfile[]) => void;
  onStarted: (tab: string) => void;
}) {
  const sessions = profile?.sessions ?? [];
  const places = newSessionPlaces(sessions);
  // Undefined until the user picks: `place` then, as it is on this open.
  const [picked, setPicked] = useState<string>();
  const [branch, setBranch] = useState("");
  const [launcher, setLauncher] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setPicked(undefined);
    setBranch("");
    setLauncher(undefined);
    setError(null);
  }, [open]);
  const where = places.find((p) => p.key === (picked ?? place)) ?? places[0];
  const run = launcher ?? profile?.defaultLauncher ?? "";
  const name = branch.trim();
  const badBranch = /\s/.test(name);

  const create = async () => {
    if (!where || busy || badBranch) return;
    setBusy(true);
    setError(null);
    try {
      const tab = await newSession(
        where.anchor,
        where.repo && name ? name : undefined,
        run || undefined,
        sessions.map((s) => s.id),
        onList,
      );
      onOpenChange(false);
      onStarted(tab);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="max-h-[85dvh] max-w-sm grid-rows-[auto_minmax(0,1fr)_auto] gap-3 rounded-lg">
        <DialogTitle>New session</DialogTitle>
        <div className="-mx-2 min-h-0 space-y-3 overflow-y-auto px-2">
          {places.length === 0 ? (
            <p className="text-sm text-muted-foreground">
              A new session starts beside one of this profile's sessions. Make one in thel's window first.
            </p>
          ) : (
            <>
              <div role="radiogroup" aria-label="Where" className="-mx-2 flex flex-col">
                {places.map((p) => (
                  <button
                    key={p.key}
                    role="radio"
                    aria-checked={p === where}
                    className="flex items-center gap-3 rounded px-2 py-2.5 text-left text-base active:bg-muted"
                    onClick={() => setPicked(p.key)}
                  >
                    <Check className={p === where ? "size-4 shrink-0" : "size-4 shrink-0 opacity-0"} />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    <span className="text-xs text-muted-foreground">{p.repo ? "repo" : "folder"}</span>
                  </button>
                ))}
              </div>
              {where?.repo && (
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">New branch, for a worktree</span>
                  <input
                    value={branch}
                    onChange={(e) => setBranch(e.target.value)}
                    placeholder="Empty: the main checkout"
                    autoCapitalize="off"
                    autoCorrect="off"
                    spellCheck={false}
                    className="w-full rounded border border-border bg-muted px-3 py-2 text-sm outline-none focus:border-primary"
                  />
                  {badBranch && <span className="block text-xs text-destructive">A branch name has no spaces.</span>}
                </label>
              )}
              {(profile?.launchers.length ?? 0) > 0 && (
                <label className="block space-y-1">
                  <span className="text-xs text-muted-foreground">Runs</span>
                  <select
                    value={run}
                    onChange={(e) => setLauncher(e.target.value)}
                    className="w-full rounded border border-border bg-muted px-3 py-2 text-sm"
                  >
                    {!profile?.defaultLauncher && <option value="">Terminal</option>}
                    {profile?.launchers.map((l) => (
                      <option key={l.id} value={l.id}>
                        {l.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
        </div>
        <button
          disabled={!where || busy || badBranch}
          onClick={() => void create()}
          className="rounded bg-primary px-3 py-2 text-sm text-primary-foreground active:opacity-70 disabled:opacity-50"
        >
          {busy ? (where?.repo && name ? "Making the worktree…" : "Starting…") : "Create session"}
        </button>
      </DialogContent>
    </Dialog>
  );
}
