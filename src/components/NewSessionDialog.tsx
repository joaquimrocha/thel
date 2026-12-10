import { useEffect, useRef, useState } from "react";
import { open } from "@tauri-apps/plugin-dialog";
import {
  Folder,
  GitBranch,
  Check,
  ChevronRight,
  ChevronDown,
  LayoutPanelLeft,
  Monitor,
  RefreshCw,
  Server,
} from "lucide-react";
import { cn, inputClass } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  DialogClose,
} from "@/components/ui/dialog";
import { homeDir, dirExists } from "@/lib/pty";
import {
  listWorktrees,
  gitInfo,
  branches,
  fetchRemote,
  fetchPull,
  parsePullRequest,
  createWorktree,
  createFolder,
  updateBase,
  branchStates,
  type BranchState,
  worktreeInfo,
  type Worktree,
} from "@/lib/git";
import { createSessionInDir, basename, sessionNameForDir } from "@/lib/launch";
import { abbreviatePath, expandPath } from "@/lib/paths";
import { useUI } from "@/store/ui";
import { useSessions } from "@/store/sessions";
import { usePrefs } from "@/store/prefs";
import { layoutSummary } from "@/lib/sessionLayouts";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
import {
  Tabs,
  TabsList,
  TabsTrigger,
  TabsContent,
} from "@/components/ui/tabs";
import { ActionTooltip } from "./ActionTooltip";
import { PathInput } from "./PathInput";
import { BranchInput } from "./BranchInput";
import { StateLabel } from "./WorktreesDialog";
import { toast } from "sonner";

// Branches Use Worktree lists before it asks for a search, to keep a repo
// with thousands of them quick to open.
const MAX_BRANCHES = 50;

type GitTab = "create" | "use" | "pr";

const stripTrailingSlash = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p);

export function NewSessionDialog() {
  const open_ = useUI((s) => s.newSessionOpen);
  const newSessionDir = useUI((s) => s.newSessionDir);
  const setOpen = useUI((s) => s.setNewSessionOpen);
  const focusTerminal = useUI((s) => s.focusTerminal);

  const [pathInput, setPathInput] = useState("");
  // The SSH target the session runs on; "" for this computer.
  const [machine, setMachine] = useState("");
  const machines = usePrefs((s) => s.machines);
  const [cwd, setCwd] = useState<string | null>(null);
  const [repoRoot, setRepoRoot] = useState<string | null>(null);
  const [worktrees, setWorktrees] = useState<Worktree[]>([]);
  const [branchList, setBranchList] = useState<string[]>([]);
  const [remoteList, setRemoteList] = useState<string[]>([]);
  const [hasRemote, setHasRemote] = useState(false);
  const [fetching, setFetching] = useState(false);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [fetched, setFetched] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  // A branch with no worktree, picked under Use Worktree to get one.
  const [pickedBranch, setPickedBranch] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const [notFound, setNotFound] = useState(false);
  const [gitInit, setGitInit] = useState(true);

  const [tab, setTab] = useState<GitTab>("create");
  // The branch field only grabs focus once the user picks the tab, so that a
  // repo resolving while they type a path doesn't pull the caret out of it.
  const [tabPicked, setTabPicked] = useState(false);
  const [showOpts, setShowOpts] = useState(false);
  const [newBranch, setNewBranch] = useState("");
  const [prInput, setPrInput] = useState("");
  const [base, setBase] = useState("");
  const [wtPath, setWtPath] = useState("");
  const [wtPathEdited, setWtPathEdited] = useState(false);
  const [creating, setCreating] = useState(false);
  // What a slow create is doing, for the button.
  const [stage, setStage] = useState<string | null>(null);
  const updateFirst = usePrefs((s) => s.updateBaseFirst);
  const [states, setStates] = useState<Record<string, BranchState>>({});
  const [error, setError] = useState<string | null>(null);
  const layouts = usePrefs((s) => s.sessionLayouts);
  // Starts from the starred layout, else the one the last session used.
  const [layoutId, setLayoutId] = useState<string | null>(null);
  useEffect(() => {
    if (!open_) return;
    const { sessionLayouts, defaultSessionLayout, lastSessionLayout } = usePrefs.getState();
    const named = (name: string) => sessionLayouts.find((l) => l.name === name);
    setLayoutId((named(defaultSessionLayout) ?? named(lastSessionLayout))?.id ?? null);
  }, [open_]);
  const layout = layouts.find((l) => l.id === layoutId);
  // Setup commands belong to the repo, whichever of its worktrees is picked.
  const repoMain = worktrees.find((w) => w.is_main)?.path ?? repoRoot;
  const savedSetup = usePrefs((s) => (repoMain ? s.worktreeSetup[repoMain] : undefined)) ?? "";
  const [setup, setSetup] = useState("");
  const [firstInput, setFirstInput] = useState("");
  useEffect(() => {
    if (open_) setFirstInput("");
  }, [open_]);
  useEffect(() => setSetup(savedSetup), [savedSetup, open_]);

  const typeTimer = useRef<number>();
  // Guards against out-of-order resolution when the user keeps typing.
  const loadReq = useRef(0);

  // Anchor to a directory: select it and load its git state (if any). Paths
  // arrive with a trailing slash from the default and from completions; strip
  // it so the anchored path compares equal to the ones git reports.
  const clearBranches = () => {
    setBranchList([]);
    setRemoteList([]);
    setHasRemote(false);
    setFetchError(null);
  };

  // Load a repo's branches; the fetch button reloads through here as well.
  const loadBranches = async (root: string) => {
    const b = await branches(root).catch(() => null);
    if (!b) {
      clearBranches();
      return null;
    }
    setBranchList(b.branches);
    setRemoteList(b.remotes);
    setHasRemote(b.has_remote);
    return b;
  };

  const loadDir = async (raw: string) => {
    const dir = stripTrailingSlash(raw);
    const req = ++loadReq.current;
    setTab("create");
    setTabPicked(false);
    setNewBranch("");
    setBase("");
    setWtPathEdited(false);
    setError(null);
    setPickedBranch(null);
    setQuery("");
    const reset = () => {
      setCwd(null);
      setSelected(null);
      setRepoRoot(null);
      setWorktrees([]);
      clearBranches();
    };
    if (!dir) {
      setNotFound(false);
      reset();
      return;
    }
    // Validate the folder exists before anchoring to it.
    const exists = await dirExists(dir).catch(() => false);
    if (req !== loadReq.current) return; // a newer request superseded this one
    if (!exists) {
      setNotFound(true);
      reset();
      return;
    }
    setNotFound(false);
    setCwd(dir);
    setSelected(dir);
    const info = await gitInfo(dir).catch(() => null);
    if (req !== loadReq.current) return;
    if (info) {
      setRepoRoot(info.repo_root);
      const [wts, b] = await Promise.all([
        listWorktrees(info.repo_root).catch(() => []),
        loadBranches(info.repo_root),
      ]);
      setWorktrees(wts);
      void branchStates(info.repo_root, wts.flatMap((w) => (w.branch ? [w.branch] : [])))
        .then((r) => req === loadReq.current && setStates(r?.states ?? {}))
        .catch(() => {});
      // Default the base to the repo's main branch (falls back to HEAD on use).
      setBase(b?.default_branch ?? "");
    } else {
      setRepoRoot(null);
      setWorktrees([]);
      clearBranches();
    }
  };

  // On open, reset and default the suggested directory to the path of the
  // session we were just in, falling back to $HOME. A linked worktree resolves
  // to the repo it came from, so a new session starts from the project rather
  // than from a sibling branch's checkout.
  useEffect(() => {
    if (!open_) return;
    setPathInput("");
    setCwd(null);
    setRepoRoot(null);
    setWorktrees([]);
    setStates({});
    clearBranches();
    setSelected(null);
    setTab("create");
    setTabPicked(false);
    setShowOpts(false);
    setNewBranch("");
    setPrInput("");
    setBase("");
    setWtPath("");
    setWtPathEdited(false);
    setError(null);
    setPickedBranch(null);
    setQuery("");
    setNotFound(false);
    setGitInit(true);
    setMachine("");
    let cancelled = false;
    void (async () => {
      let start: string | null | undefined = newSessionDir;
      if (newSessionDir) {
        useUI.setState({ newSessionDir: null });
      }
      if (!start) {
        const { sessions, activeSessionId } = useSessions.getState();
        const prev = sessions.find((s) => s.id === activeSessionId);
        if (prev?.machine) {
          setMachine(prev.machine);
          setPathInput(prev.cwd ?? "");
          return;
        }
        start = prev?.cwd ?? (await homeDir().catch(() => null));
      }
      if (cancelled || !start) return;
      const wt = await worktreeInfo(start).catch(() => null);
      if (cancelled) return;
      const dir = wt?.is_linked ? wt.main : start;
      // Trailing slash: it reads as a folder, and it keeps the completion menu
      // shut when the dialog hands the input focus (there's no partial segment
      // left to complete).
      setPathInput(abbreviatePath(dir) + "/");
      await loadDir(dir);
    })();
    return () => {
      cancelled = true;
      // Cancel a pending path debounce so a stale loadDir can't clobber the
      // freshly-loaded directory after the dialog closes and reopens.
      window.clearTimeout(typeTimer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open_]);

  // Another machine's folders can't be checked from here, so its path is
  // only typed. A new one starts this computer's at the home folder.
  const pickMachine = (m: string) => {
    window.clearTimeout(typeTimer.current);
    loadReq.current++;
    setMachine(m);
    setError(null);
    setNotFound(false);
    setCwd(null);
    setSelected(null);
    setRepoRoot(null);
    setWorktrees([]);
    clearBranches();
    setPickedBranch(null);
    setPathInput("");
    if (!m)
      void homeDir().then((h) => {
        if (!h) return;
        setPathInput(abbreviatePath(h) + "/");
        void loadDir(h);
      });
  };
  const remotePath = stripTrailingSlash(pathInput.trim());
  const remotePathBad = !!machine && !!remotePath && !remotePath.startsWith("/");

  // Typing a path is the primary way to choose a folder; resolve it (debounced).
  const onType = (v: string) => {
    setPathInput(v);
    window.clearTimeout(typeTimer.current);
    typeTimer.current = window.setTimeout(() => void loadDir(expandPath(v.trim())), 400);
  };

  const pickFolder = async () => {
    const home = (await homeDir()) ?? undefined;
    const dir = await open({ directory: true, defaultPath: home });
    if (!dir || Array.isArray(dir)) return;
    setPathInput(abbreviatePath(dir));
    await loadDir(dir);
  };

  // Pull down refs so a branch pushed since the last fetch can be used as a
  // base. Reloads the list even when the fetch reports an error, since a fetch
  // can bring refs down and still exit non-zero.
  const fetchRefs = async () => {
    if (!repoRoot || fetching) return;
    setFetching(true);
    setFetchError(null);
    try {
      await fetchRemote(repoRoot);
      setFetched(true);
      setTimeout(() => setFetched(false), 2000);
    } catch (e) {
      setFetchError(String(e));
    }
    await loadBranches(repoRoot);
    setFetching(false);
  };

  // Default worktree location: a sibling of the project dir, "PROJECT.branch".
  const branchPath = (branch: string) =>
    `${repoRoot}.${branch.replace(/\//g, "-") || "<branch>"}`;
  const derivedPath = repoRoot ? branchPath(newBranch.trim()) : "";
  const shownPath = wtPathEdited ? wtPath : abbreviatePath(derivedPath);

  // Only a local branch can be brought up to date; a remote one or a commit
  // is used as typed.
  const baseBranch = base.trim();
  const canUpdate = hasRemote && branchList.includes(baseBranch);
  const willUpdate = canUpdate && updateFirst;

  // Creating a session also creates the worktree when the Create Worktree tab
  // is active. If the user filled the create fields but switched back to Use
  // Worktree, we honor the selection instead and create nothing.
  const creatingWorktree = !!repoRoot && tab === "create";
  const fromPr = !!repoRoot && tab === "pr";

  // Catch the common conflicts before calling git, with clear feedback. The
  // backend error still covers anything we don't pre-check (e.g. the path
  // exists as a non-worktree directory, or an invalid base).
  const trimmedBranch = newBranch.trim();
  const targetWtPath = wtPathEdited ? expandPath(wtPath.trim()) : derivedPath.trim();
  const existingWtForBranch = worktrees.find((w) => w.branch === trimmedBranch);
  const branchTaken = !!trimmedBranch && branchList.includes(trimmedBranch);
  const pathTaken = worktrees.some((w) => w.path === targetWtPath);
  const blockReason =
    branchTaken && existingWtForBranch
      ? `Branch "${trimmedBranch}" already has a worktree. Pick it under Use Worktree.`
      : branchTaken
        ? `A branch named "${trimmedBranch}" already exists. Find it under Use Worktree.`
        : pathTaken
          ? "A worktree already exists at this location."
          : null;

  // A pull request gets the branch pr-N in the worktree PROJECT.pr-N.
  const pr = parsePullRequest(prInput, remoteList);
  const prBranch = pr ? `pr-${pr.number}` : "";
  const prPath = repoRoot && pr ? `${repoRoot}.${prBranch}` : "";
  const prWorktree = worktrees.find((w) => w.branch === prBranch);
  const prBlock = !pr
    ? prInput.trim() && "Enter a pull request number or a github.com pull request URL."
    : prWorktree
      ? `Pull request #${pr.number} already has a worktree. Pick it under Use Worktree.`
      : branchList.includes(prBranch)
        ? `A branch named "${prBranch}" already exists.`
        : worktrees.some((w) => w.path === prPath)
          ? "A worktree already exists at this location."
          : null;

  const canConfirm = machine
    ? !remotePathBad && !creating
    : notFound
    ? !!pathInput.trim() && !creating
    : creatingWorktree
      ? !!trimmedBranch && !creating && !blockReason
      : fromPr
        ? !!pr && !creating && !prBlock
        : !!selected || (!!pickedBranch && !creating);

  const done = () => {
    usePrefs.getState().setLastSessionLayout(layout?.name ?? "");
    setOpen(false);
  };

  const confirm = async () => {
    if (machine) {
      if (remotePathBad || creating) return;
      await createSessionInDir({
        layout,
        firstInput,
        cwd: remotePath,
        machine,
        name: remotePath ? basename(remotePath) || "/" : machine,
      });
      done();
      return;
    }
    if (notFound) {
      // The path field, not the last debounced load, so a click right after
      // typing creates what the field shows.
      const dir = stripTrailingSlash(expandPath(pathInput.trim()));
      if (!dir || creating) return;
      window.clearTimeout(typeTimer.current);
      setCreating(true);
      setError(null);
      try {
        await createFolder(dir, gitInit);
        // The new folder can sit inside an existing repo, so ask git either way.
        const info = await gitInfo(dir).catch(() => null);
        await createSessionInDir({
          layout,
          firstInput,
          cwd: dir,
          repoRoot: info?.repo_root,
          name: sessionNameForDir(dir),
        });
        done();
      } catch (e) {
        setError(String(e));
      } finally {
        setCreating(false);
      }
      return;
    }
    if (creatingWorktree) {
      if (!trimmedBranch || creating || blockReason) return;
      await inNewWorktree(targetWtPath, trimmedBranch, base.trim() || "HEAD", willUpdate);
      return;
    }
    if (pickedBranch && !selected) {
      if (creating) return;
      await inNewWorktree(branchPath(pickedBranch), pickedBranch);
      return;
    }
    if (fromPr) {
      if (!pr || creating || prBlock) return;
      setCreating(true);
      setError(null);
      try {
        const head = await fetchPull(repoRoot!, pr.source, pr.number);
        const created = await createWorktree(repoRoot!, prPath, prBranch, head);
        await createSessionInDir({
          cwd: created,
          repoRoot: repoRoot!,
          name: basename(created),
        });
        setOpen(false);
      } catch (e) {
        setError(String(e));
      } finally {
        setCreating(false);
      }
      return;
    }
    if (!selected) return;
    await createSessionInDir({
      layout,
      firstInput,
      cwd: selected,
      repoRoot: repoRoot ?? undefined,
      name: sessionNameForDir(selected),
    });
    done();
  };

  // A session in a worktree made at `path` for `branch`, a new one started
  // from `base`, or with no base, the existing one.
  const inNewWorktree = async (path: string, branch: string, base?: string, update = false) => {
    setCreating(true);
    setError(null);
    try {
      if (update && base) {
        setStage(`Updating ${base}…`);
        const r = await updateBase(repoRoot!, base);
        if (r.note) toast.warning(r.note);
        base = r.base;
      }
      setStage(null);
      const created = await createWorktree(repoRoot!, path, branch, base);
      if (repoMain) usePrefs.getState().setWorktreeSetup(repoMain, setup);
      await createSessionInDir({
        layout,
        firstInput,
        cwd: created,
        repoRoot: repoRoot!,
        name: basename(created),
        setup: repoMain ? { command: setup, repo: repoMain } : undefined,
      });
      done();
    } catch (e) {
      setError(String(e));
    } finally {
      setCreating(false);
      setStage(null);
    }
  };

  const folderIsWorktree = worktrees.some((w) => w.path === cwd);
  // Radix switches tabs on mousedown, whose default then focuses the tab, so
  // the search box takes focus a frame later.
  useEffect(() => {
    if (tab !== "use" || !tabPicked) return;
    const f = requestAnimationFrame(() => searchRef.current?.focus());
    return () => cancelAnimationFrame(f);
  }, [tab, tabPicked]);

  // What Use Worktree lists: worktrees, then branches that have none, local
  // ones first, then ones only a remote has, by the name they get here.
  const q = query.trim().toLowerCase();
  const matches = (...texts: (string | null)[]) =>
    !q || texts.some((t) => t?.toLowerCase().includes(q));
  const shownWorktrees = worktrees.filter((w) => matches(w.branch, w.path));
  const checkedOut = new Set(worktrees.map((w) => w.branch));
  const local = new Set(branchList);
  const freeBranches = [
    ...branchList.filter((b) => !checkedOut.has(b)).map((name) => ({ name, remote: "" })),
    ...remoteList
      .map((r) => ({ name: r.slice(r.indexOf("/") + 1), remote: r.slice(0, r.indexOf("/")) }))
      .filter((r) => !local.has(r.name) && !checkedOut.has(r.name)),
  ].filter((b) => matches(b.name));

  // Enter in any text field creates the session (the default action), when
  // enabled. Scoped to inputs so it doesn't fire the worktree-list buttons or
  // the branch autocomplete.
  const onKeyDown = (e: React.KeyboardEvent) => {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      e.target instanceof HTMLInputElement &&
      canConfirm &&
      !creating
    ) {
      e.preventDefault();
      void confirm();
    }
  };

  return (
    <Dialog open={open_} onOpenChange={setOpen}>
      <DialogContent
        onKeyDown={onKeyDown}
        // Don't hand focus back to the trigger button on close; focus the active
        // terminal instead (the one just created), so you can type right away.
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          focusTerminal();
        }}
      >
        <DialogHeader>
          <DialogTitle>New session</DialogTitle>
          <DialogDescription>
            Anchor a session to a folder or git worktree.
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 space-y-4">
          <div className="flex items-center gap-2">
            {(machines.length > 0 || machine) && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button
                    variant="outline"
                    aria-label={`Machine: ${machine || "This computer"}`}
                    className="max-w-40 shrink-0 justify-start font-normal"
                  >
                    {machine ? <Server className="size-4 opacity-60" /> : <Monitor className="size-4 opacity-60" />}
                    <span className="truncate">{machine || "This computer"}</span>
                    <ChevronDown className="ml-auto size-4 opacity-60" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {["", ...new Set([...machines, ...(machine ? [machine] : [])])].map((m) => (
                    <DropdownMenuCheckboxItem
                      key={m}
                      checked={m === machine}
                      onSelect={() => m !== machine && pickMachine(m)}
                    >
                      {m || "This computer"}
                    </DropdownMenuCheckboxItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {machine ? (
              <input
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                placeholder="/Users/you/work"
                aria-label={`Folder on ${machine}`}
                spellCheck={false}
                className={cn(inputClass, "flex-1 font-mono")}
              />
            ) : (
              <>
                <PathInput value={pathInput} onChange={onType} />
                <ActionTooltip label="Browse for folder">
                  <Button
                    variant="ghost"
                    size="icon"
                    onClick={pickFolder}
                    aria-label="Browse for folder"
                  >
                    <Folder className="size-4" />
                  </Button>
                </ActionTooltip>
              </>
            )}
          </div>

          {machine && (
            <p className={cn("text-sm", remotePathBad ? "text-destructive" : "text-muted-foreground")}>
              {remotePathBad
                ? `Type the folder's full path on ${machine}, starting with /.`
                : `A folder on ${machine}, or empty for its home folder.`}
            </p>
          )}

          {cwd && repoRoot && (
            <div className="space-y-3 rounded-md border border-border p-3">
              <div className="flex items-center gap-1.5 text-sm font-medium">
                <GitBranch className="size-4" /> Git repository
              </div>

              <Tabs
                value={tab}
                onValueChange={(v) => {
                  setTab(v as GitTab);
                  setError(null);
                  setTabPicked(true);
                }}
                className="space-y-3"
              >
                <TabsList className="w-full">
                  <TabsTrigger value="create" className="flex-1">
                    Create Worktree
                  </TabsTrigger>
                  <TabsTrigger value="use" className="flex-1">
                    Use Worktree
                  </TabsTrigger>
                  <TabsTrigger value="pr" className="flex-1">
                    Pull Request
                  </TabsTrigger>
                </TabsList>

                <TabsContent value="create" className="space-y-3">
                  <Field label="Branch">
                    <input
                      autoFocus={tabPicked}
                      placeholder="my-new-branch"
                      value={newBranch}
                      onChange={(e) => setNewBranch(e.target.value)}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </Field>

                  {canUpdate && (
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={updateFirst}
                        onCheckedChange={(v) => usePrefs.getState().setUpdateBaseFirst(v === true)}
                      />
                      <span>
                        Update <code className="font-mono text-xs">{baseBranch}</code> from the remote first
                      </span>
                    </label>
                  )}

                  <div>
                    <button
                      type="button"
                      onClick={() => setShowOpts((v) => !v)}
                      className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
                    >
                      <ChevronRight
                        className={cn("size-3.5 transition-transform", showOpts && "rotate-90")}
                      />
                      Options
                    </button>
                    {showOpts && (
                      <div className="mt-2 space-y-3">
                        <div className="flex items-end gap-2">
                          <div className="min-w-0 flex-1">
                            <Field label="Base">
                              <BranchInput
                                value={base}
                                onChange={setBase}
                                options={[...branchList, ...remoteList]}
                                placeholder="HEAD"
                              />
                            </Field>
                          </div>
                          {hasRemote && (
                            <ActionTooltip label="Fetch remote branches">
                              <Button
                                variant="ghost"
                                size="icon"
                                onClick={fetchRefs}
                                disabled={fetching}
                                aria-label="Fetch remote branches"
                              >
                                {fetched ? (
                                  <Check className="size-4" />
                                ) : (
                                  <RefreshCw
                                    className={cn(
                                      "size-4",
                                      fetching && "animate-spin",
                                    )}
                                  />
                                )}
                              </Button>
                            </ActionTooltip>
                          )}
                        </div>
                        {fetchError && (
                          <p className="break-words text-xs text-destructive">
                            {fetchError}
                          </p>
                        )}
                        <Field label="Location">
                          <input
                            value={shownPath}
                            onChange={(e) => {
                              setWtPath(e.target.value);
                              setWtPathEdited(true);
                            }}
                            spellCheck={false}
                            className={cn(inputClass, "font-mono text-xs")}
                          />
                        </Field>
                        <Field label="Setup command">
                          <input
                            value={setup}
                            onChange={(e) => setSetup(e.target.value)}
                            placeholder="pnpm install && cp $THEL_REPO_DIR/.env ."
                            spellCheck={false}
                            className={cn(inputClass, "font-mono text-xs")}
                          />
                          <span className="block text-xs text-muted-foreground">
                            Runs in a Setup tab of each new worktree of this
                            repo. $THEL_REPO_DIR is the main checkout, and
                            $THEL_PORT a port only this session has.
                          </span>
                        </Field>
                      </div>
                    )}
                    {!showOpts && setup.trim() && (
                      <p className="mt-1 truncate pl-[18px] text-xs text-muted-foreground">
                        Setup: <code className="font-mono">{setup}</code>
                      </p>
                    )}
                  </div>

                  {(blockReason || error) && (
                    <p className="break-words text-xs text-destructive">
                      {blockReason || error}
                    </p>
                  )}
                </TabsContent>

                <TabsContent value="pr" className="space-y-3">
                  <Field label="Pull request">
                    <input
                      autoFocus={tabPicked}
                      placeholder="123 or https://github.com/owner/repo/pull/123"
                      value={prInput}
                      onChange={(e) => setPrInput(e.target.value)}
                      spellCheck={false}
                      className={inputClass}
                    />
                  </Field>
                  {pr && !prBlock && (
                    <p className="break-words text-xs text-muted-foreground">
                      Fetches it from {pr.source} into the branch {prBranch} at{" "}
                      <span className="font-mono">{abbreviatePath(prPath)}</span>.
                    </p>
                  )}
                  {(prBlock || error) && (
                    <p className="break-words text-xs text-destructive">
                      {prBlock || error}
                    </p>
                  )}
                </TabsContent>

                <TabsContent value="use" className="space-y-2">
                  <input
                    ref={searchRef}
                    placeholder="Search worktrees and branches"
                    aria-label="Search worktrees and branches"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    spellCheck={false}
                    className={inputClass}
                  />
                  <div className="thin-scrollbar max-h-48 space-y-1 overflow-y-auto rounded-md border border-border p-1">
                    {!q && !folderIsWorktree && cwd && (
                      <SelectRow
                        selected={selected === cwd}
                        onSelect={() => {
                          setSelected(cwd);
                          setPickedBranch(null);
                        }}
                        primary="Selected folder"
                        secondary={abbreviatePath(cwd)}
                      />
                    )}
                    {shownWorktrees.map((w) => (
                      <SelectRow
                        key={w.path}
                        selected={selected === w.path}
                        onSelect={() => {
                          setSelected(w.path);
                          setPickedBranch(null);
                        }}
                        primary={w.branch ?? "(detached)"}
                        secondary={abbreviatePath(w.path)}
                        badge={w.is_main ? "main" : undefined}
                        state={w.branch ? states[w.branch] : undefined}
                      />
                    ))}
                    {freeBranches.length > 0 && (
                      <p className="px-2 pb-0.5 pt-1.5 text-xs text-muted-foreground">
                        Branches with no worktree, which get one here
                      </p>
                    )}
                    {freeBranches.slice(0, MAX_BRANCHES).map((b) => (
                      <SelectRow
                        key={`${b.remote}/${b.name}`}
                        selected={!selected && pickedBranch === b.name}
                        onSelect={() => {
                          setPickedBranch(b.name);
                          setSelected(null);
                        }}
                        primary={b.name}
                        secondary={abbreviatePath(branchPath(b.name))}
                        badge={b.remote || undefined}
                      />
                    ))}
                    {freeBranches.length > MAX_BRANCHES && (
                      <p className="px-2 py-1 text-xs text-muted-foreground">
                        {freeBranches.length - MAX_BRANCHES} more. Search to find them.
                      </p>
                    )}
                    {shownWorktrees.length === 0 && freeBranches.length === 0 && (
                      <p className="px-2 py-1.5 text-sm text-muted-foreground">
                        No worktree or branch matches.
                      </p>
                    )}
                  </div>
                  {error && (
                    <p className="break-words text-xs text-destructive">{error}</p>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          )}

          {notFound && (
            <div className="space-y-2">
              <p className="text-sm text-muted-foreground">
                This folder doesn't exist yet.
              </p>
              <label className="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={gitInit}
                  onCheckedChange={(v) => setGitInit(v === true)}
                />
                Initialize a git repository
              </label>
              {error && (
                <p className="break-words text-xs text-destructive">{error}</p>
              )}
            </div>
          )}

          {cwd && !repoRoot && (
            <p className="text-sm text-muted-foreground">
              Not a git repository. The session will use this folder.
            </p>
          )}

          {(cwd || notFound || machine) && (
            <Field label="First input">
              <input
                value={firstInput}
                onChange={(e) => setFirstInput(e.target.value)}
                placeholder="Fix the flaky login test"
                spellCheck={false}
                className={inputClass}
              />
              <span className="block text-xs text-muted-foreground">
                Typed into the first terminal, with Enter, once it has started
                and gone quiet. For a coding agent, this is its task.
              </span>
            </Field>
          )}
        </div>

        <DialogFooter>
          {layouts.length > 0 && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  variant="outline"
                  aria-label={`Layout: ${layout?.name ?? "One terminal"}`}
                  className="mr-auto max-w-56 justify-start font-normal"
                >
                  <LayoutPanelLeft className="size-4 opacity-60" />
                  <span className="truncate">{layout?.name ?? "One terminal"}</span>
                  <ChevronDown className="ml-auto size-4 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-72">
                {[null, ...layouts].map((l) => (
                  <DropdownMenuCheckboxItem
                    key={l?.id ?? "none"}
                    checked={(l?.id ?? null) === layoutId}
                    onSelect={() => setLayoutId(l?.id ?? null)}
                  >
                    <span className="truncate">{l?.name ?? "One terminal"}</span>
                    {l && (
                      <span className="ml-auto pl-2 text-xs text-muted-foreground">
                        {layoutSummary(l)}
                      </span>
                    )}
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
          <DialogClose asChild>
            <Button variant="ghost">Cancel</Button>
          </DialogClose>
          <Button onClick={confirm} disabled={!canConfirm}>
            {creating
              ? (stage ?? "Creating…")
              : notFound
                ? "Create folder and session"
                : "Create session"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <label className="block space-y-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      {children}
    </label>
  );
}

function SelectRow({
  selected,
  onSelect,
  primary,
  secondary,
  badge,
  state,
}: {
  selected: boolean;
  onSelect: () => void;
  primary: string;
  secondary: string;
  badge?: string;
  state?: BranchState;
}) {
  return (
    <button
      onClick={onSelect}
      className={cn(
        "flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-sm",
        selected ? "bg-accent text-accent-foreground" : "hover:bg-accent/50",
      )}
    >
      <Check className={cn("size-4 shrink-0", selected ? "opacity-100" : "opacity-0")} />
      <span title={primary} className="min-w-0 truncate font-medium">
        {primary}
      </span>
      {badge && (
        <span className="shrink-0 rounded bg-muted px-1 text-xs text-muted-foreground">
          {badge}
        </span>
      )}
      {state && <StateLabel state={state} />}
      <span
        title={secondary}
        className="min-w-0 flex-1 truncate text-right font-mono text-xs text-muted-foreground"
      >
        {secondary}
      </span>
    </button>
  );
}
