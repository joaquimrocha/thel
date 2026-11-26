import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Trash2 } from "lucide-react";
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
import { gitInfo, listWorktrees, removeWorktree, type Worktree } from "@/lib/git";
import { abbreviatePath } from "@/lib/paths";
import { basename } from "@/lib/launch";

interface Row extends Worktree {
  dirty: boolean;
}

/** A repo's linked worktrees, to remove the ones no session uses. */
export function WorktreesDialog() {
  const repo = useUI((s) => s.worktreesFor);
  const close = () => useUI.getState().setWorktreesFor(null);
  const sessions = useSessions((s) => s.sessions);
  const [rows, setRows] = useState<Row[] | null>(null);

  const load = async (root: string) => {
    const linked = (await listWorktrees(root).catch(() => [])).filter((w) => !w.is_main);
    setRows(
      await Promise.all(
        linked.map(async (w) => ({
          ...w,
          dirty: !!(await gitInfo(w.path).catch(() => null))?.dirty,
        })),
      ),
    );
  };
  useEffect(() => {
    setRows(null);
    if (repo) void load(repo);
  }, [repo]);

  const sessionAt = (path: string) =>
    sessions.find((s) => s.cwd === path || s.repoRoot === path);
  const unused = (rows ?? []).filter((w) => !w.dirty && !sessionAt(w.path));

  const remove = async (list: Row[], force: boolean) => {
    if (!repo) return;
    const failed: string[] = [];
    for (const w of list)
      await removeWorktree(repo, w.path, force).catch((e) => failed.push(`${basename(w.path)}: ${e}`));
    if (failed.length) toast.error(`Could not remove ${failed.join("; ")}`);
    else toast(list.length === 1 ? "Removed the worktree" : `Removed ${list.length} worktrees`);
    await load(repo);
  };

  const removeDirty = (w: Row) =>
    useUI.getState().requestConfirm({
      title: `Remove “${basename(w.path)}”?`,
      description: "This worktree has uncommitted or untracked changes that will be lost.",
      confirmLabel: "Remove worktree",
      onConfirm: () => void remove([w], true),
    });

  return (
    <Dialog open={!!repo} onOpenChange={(o) => !o && close()}>
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle>Worktrees of {repo ? basename(repo) : ""}</DialogTitle>
          <DialogDescription>
            Removing a worktree deletes its folder and keeps its branch. Close a
            session to remove the worktree it is in.
          </DialogDescription>
        </DialogHeader>

        {rows && rows.length === 0 && (
          <p className="text-sm text-muted-foreground">This repo has no linked worktrees.</p>
        )}
        <ul className="thin-scrollbar flex max-h-72 flex-col gap-1 overflow-y-auto">
          {(rows ?? []).map((w) => {
            const session = sessionAt(w.path);
            return (
              <li
                key={w.path}
                data-testid="worktree-row"
                className="flex items-center gap-2 rounded-md bg-secondary/60 px-2 py-1.5 text-sm"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate font-medium">{w.branch ?? "(detached)"}</div>
                  <div className="truncate font-mono text-xs text-muted-foreground">
                    {abbreviatePath(w.path)}
                  </div>
                </div>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {session ? `Session ${session.name}` : w.dirty ? "Uncommitted changes" : "Unused"}
                </span>
                <Button
                  variant="ghost"
                  size="icon"
                  disabled={!!session}
                  aria-label={`Remove worktree ${basename(w.path)}`}
                  onClick={() => (w.dirty ? removeDirty(w) : void remove([w], false))}
                >
                  <Trash2 className="size-4" />
                </Button>
              </li>
            );
          })}
        </ul>

        <DialogFooter>
          <Button variant="ghost" onClick={close}>
            Done
          </Button>
          <Button disabled={!unused.length} onClick={() => void remove(unused, false)}>
            Remove {unused.length} unused
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
