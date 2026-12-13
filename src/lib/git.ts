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

/** How a branch stands against the repo's default branch. `merged` covers
 * merge, squash and rebase merges; a branch with no commits is not merged. */
export interface BranchState {
  merged: boolean;
  ahead: number;
  behind: number;
}

export interface BranchStates {
  // What the branches were compared with, such as "origin/main".
  target: string | null;
  // By branch name; the default branch and unknown names are left out.
  states: Record<string, BranchState>;
}

/** How `names` stand against the default branch of the repo at `cwd`, from
 * the local refs only. */
export const branchStates = (cwd: string, names: string[]) =>
  invoke<BranchStates>("branch_states", { cwd, branches: names });

/** The GitHub page of the repo at `cwd`, from its `origin` remote, else
 * `upstream`; null when neither is on GitHub. */
export const githubUrl = (cwd: string) => invoke<string | null>("github_url", { cwd });

/** What update_base settled on: the base to start a new branch from, and
 * why it isn't the branch brought up to date, when it isn't. */
export interface UpdatedBase {
  base: string;
  note: string | null;
}

/** Fetch, then fast-forward `branch` to its remote copy. Never rejects for a
 * git failure: the note says what was used instead. */
export const updateBase = (repoRoot: string, branch: string) =>
  invoke<UpdatedBase>("update_base", { repoRoot, branch });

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

/** Delete `branch`, only if branch_states says it is merged. */
export const deleteMergedBranch = (repoRoot: string, branch: string) =>
  invoke<void>("delete_merged_branch", { repoRoot, branch });

export const removeWorktree = (repoRoot: string, path: string, force: boolean) =>
  invoke<void>("remove_worktree", { repoRoot, path, force });

/** Create the folder at `path` (absolute) and its parents; `init` also runs git init. */
export const createFolder = (path: string, init: boolean) =>
  invoke<void>("create_folder", { path, init });

/** Fetches GitHub pull request `number` from `source` and returns its head commit. */
export const fetchPull = (cwd: string, source: string, number: number) =>
  invoke<string>("fetch_pull", { cwd, source, number });

/** A GitHub pull request: where to fetch it from, and its number. */
export interface PullRequestRef {
  source: string;
  number: number;
}

const PR_URL = /^https?:\/\/github\.com\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/pull\/(\d+)(?:[/?#].*)?$/;

/**
 * Reads "123", "#123" or a github.com pull request URL; null for anything
 * else. A bare number comes from the `upstream` remote when the repo has one,
 * since a fork's pull requests live there, and from `origin` otherwise.
 * `remotes` are remote-tracking refs as `branches` lists them ("origin/main").
 */
export function parsePullRequest(input: string, remotes: string[]): PullRequestRef | null {
  const s = input.trim();
  const url = PR_URL.exec(s);
  const num = url ? url[3] : /^#?(\d+)$/.exec(s)?.[1];
  const number = Number(num);
  if (!num || number < 1 || number > 0xffffffff) return null;
  if (url) return { source: `https://github.com/${url[1]}/${url[2]}.git`, number };
  const upstream = remotes.some((r) => r.startsWith("upstream/"));
  return { source: upstream ? "upstream" : "origin", number };
}
