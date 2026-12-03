import { invoke } from "@tauri-apps/api/core";

export interface GitInfo {
  repo_root: string;
  branch: string;
  dirty: boolean;
  // The repo's main checkout, as in WorktreeInfo.
  main: string;
}

export interface Worktree {
  path: string;
  branch: string | null;
  head: string;
  is_main: boolean;
  detached: boolean;
}

export const gitInfo = (cwd: string) => invoke<GitInfo | null>("git_info", { cwd });

export interface WorktreeInfo {
  is_linked: boolean;
  path: string;
  main: string;
}

export const worktreeInfo = (cwd: string) =>
  invoke<WorktreeInfo | null>("worktree_info", { cwd });

export const listWorktrees = (cwd: string) =>
  invoke<Worktree[]>("list_worktrees", { cwd });

export interface Branches {
  branches: string[];
  remotes: string[];
  default_branch: string | null;
  has_remote: boolean;
}

export const branches = (cwd: string) =>
  invoke<Branches>("branches", { cwd });

export const fetchRemote = (cwd: string) =>
  invoke<void>("fetch_remote", { cwd });

/** Create a worktree at `path` on a new `branch` started from `base`, or with
 * no `base`, on the existing `branch` (a remote-only one gets a local branch
 * that tracks it). Resolves to the worktree's path. */
export const createWorktree = (
  repoRoot: string,
  path: string,
  branch: string,
  base?: string,
) => invoke<string>("create_worktree", { repoRoot, path, branch, base: base ?? null });

export const removeWorktree = (repoRoot: string, path: string, force: boolean) =>
  invoke<void>("remove_worktree", { repoRoot, path, force });

/** Create the folder at `path` (absolute) and its parents; `init` also runs git init. */
export const createFolder = (path: string, init: boolean) =>
  invoke<void>("create_folder", { path, init });
