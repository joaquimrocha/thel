import { useEffect, useState } from "react";
import { toast } from "sonner";
import { GitMerge, RefreshCw, Trash2 } from "lucide-react";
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
import { currentProfileId, useProfiles } from "@/store/profiles";
import { savedSessionDirs } from "@/lib/persistence";
import { useUI } from "@/store/ui";
import {
  branchStates,
  deleteMergedBranch,
  fetchRemote,
  gitInfo,
  listWorktrees,
  removeWorktree,
  type BranchState,
  type Worktree,
} from "@/lib/git";
import { refreshMerged } from "@/lib/launch";
import { cn } from "@/lib/utils";
import { ActionTooltip } from "./ActionTooltip";
import { abbreviatePath } from "@/lib/paths";
import { basename } from "@/lib/launch";

interface Row extends Worktree {
  dirty: boolean;
  state?: BranchState;
}

/** A repo's linked worktrees, to remove the ones no session uses. */
export function WorktreesDialog() {
  const repo = useUI((s) => s.worktreesFor);
  const close = () => useUI.getState().setWorktreesFor(null);
  const sessions = useSessions((s) => s.sessions);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [target, setTarget] = useState<string | null>(null);
  const [fetching, setFetching] = useState(false);
  const profiles = useProfiles((s) => s.profiles);
  const [others, setOthers] = useState<{ name: string; dirs: string[] }[]>([]);

  const load = async (root: string) => {
    const linked = (await listWorktrees(root).catch(() => [])).filter((w) => !w.is_main);
    const names = linked.flatMap((w) => (w.branch ? [w.branch] : []));
    const [states, dirty] = await Promise.all([
      branchStates(root, names).catch(() => null),
      Promise.all(linked.map(async (w) => !!(await gitInfo(w.path).catch(() => null))?.dirty)),
    ]);
    setTarget(states?.target ?? null);
    setRows(
      linked.map((w, i) => ({
        ...w,
        dirty: dirty[i],
        state: w.branch ? states?.states?.[w.branch] : undefined,
      })),
    );
  };

  const fetchAndLoad = async () => {
    if (!repo || fetching) return;
    setFetching(true);
    await fetchRemote(repo).catch((e) => toast.error(`Could not fetch: ${e}`));
    await load(repo);
    setFetching(false);
    void refreshMerged();
  };
  useEffect(() => {
    setRows(null);
    if (repo) void load(repo);
  }, [repo]);
  // Other profiles' windows may be closed while their terminals run on.
  useEffect(() => {
    if (!repo) return;
    let alive = true;
    const own = currentProfileId();
    void Promise.all(
      profiles
        .filter((p) => p.id !== own)
        .map(async (p) =>
          (await savedSessionDirs(p.id)).map((s) => ({ ...s, name: `${s.name} (${p.name})` })),
        ),
    ).then((found) => alive && setOthers(found.flat()));
    return () => {
      alive = false;
    };
  }, [repo, profiles]);

  const inside = (dir: string | undefined, path: string) => !!dir && (dir === path || dir.startsWith(`${path}/`));
  const sessionAt = (path: string) =>
    sessions.find((s) => inside(s.cwd, path) || s.repoRoot === path) ??
    others.find((s) => s.dirs.some((d) => inside(d, path)));
  const unused = (rows ?? []).filter((w) => !w.dirty && !sessionAt(w.path));
  const merged = unused.filter((w) => w.state?.merged);

  // `branches` also deletes each worktree's branch once the worktree is gone.
  const remove = async (list: Row[], force: boolean, branches = false) => {
    if (!repo) return;
    const failed: string[] = [];
    for (const w of list) {
      const gone = await removeWorktree(repo, w.path, force).then(
        () => true,
        (e) => (failed.push(`${basename(w.path)}: ${e}`), false),
      );
      if (gone && branches && w.branch)
        await deleteMergedBranch(repo, w.branch).catch((e) => failed.push(`branch ${w.branch}: ${e}`));
    }
    const n = list.length;
    if (failed.length) toast.error(`Could not remove ${failed.join("; ")}`);
    else if (branches)
      toast(n === 1 ? "Removed the worktree and its branch" : `Removed ${n} worktrees and their branches`);
    else toast(n === 1 ? "Removed the worktree" : `Removed ${n} worktrees`);
    await load(repo);
  };

  const removeMerged = () =>
    useUI.getState().requestConfirm({
      title: merged.length === 1 ? "Remove the merged worktree?" : `Remove ${merged.length} merged worktrees?`,
      description: `${merged.length === 1 ? "This deletes its folder and its branch" : "This deletes their folders and their branches"}: ${merged.map((w) => w.branch).join(", ")}. The work is in ${target ?? "the default branch"}.`,
      confirmLabel: "Remove",
      onConfirm: () => void remove(merged, false, true),
    });

  const removeUnused = () =>
    useUI.getState().requestConfirm({
      title: unused.length === 1 ? "Remove the unused worktree?" : `Remove ${unused.length} unused worktrees?`,
      description: `This deletes ${unused.length === 1 ? "its folder" : "their folders"}: ${unused.map((w) => basename(w.path)).join(", ")}.`,
      confirmLabel: "Remove",
      onConfirm: () => void remove(unused, false),
    });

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
            Removing a worktree deletes its folder and keeps its branch, except
            Remove merged, which deletes merged branches too. Close a session to
            remove the worktree it is in.
            {target && ` Branches are compared with ${target}.`}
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
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate font-medium">{w.branch ?? "(detached)"}</span>
                    {w.state && <StateLabel state={w.state} />}
                  </div>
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
          <ActionTooltip label="Fetch, to see what the remote merged">
            <Button
              variant="ghost"
              size="icon"
              className="sm:mr-auto"
              aria-label="Fetch"
              disabled={fetching}
              onClick={() => void fetchAndLoad()}
            >
              <RefreshCw className={cn("size-4", fetching && "animate-spin")} />
            </Button>
          </ActionTooltip>
          <Button variant="ghost" onClick={close}>
            Done
          </Button>
          {merged.length > 0 && (
            <Button variant="outline" onClick={removeMerged}>
              Remove {merged.length} merged
            </Button>
          )}
          <Button disabled={!unused.length} onClick={removeUnused}>
            Remove {unused.length} unused
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A branch's state against the default branch, in a few words. */
export function StateLabel({ state }: { state: BranchState }) {
  if (state.merged)
    return (
      <span className="flex shrink-0 items-center gap-0.5 text-xs text-purple-500">
        <GitMerge className="size-3" />
        Merged
      </span>
    );
  return (
    <span className="shrink-0 text-xs text-muted-foreground">
      {state.ahead === 0 ? "No commits" : `${state.ahead} ahead`}
      {state.behind > 0 && `, ${state.behind} behind`}
    </span>
  );
}
