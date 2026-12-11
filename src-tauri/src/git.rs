use std::collections::HashMap;
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Serialize;

/// Run `git -C <cwd> <args>` and return trimmed stdout, or None on failure.
/// `--no-optional-locks` keeps status and diff from taking index.lock for their
/// optional refresh, which would fail a `git commit` running in the session.
fn git(cwd: &str, args: &[&str]) -> Option<String> {
    let out = Command::new("git")
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(cwd)
        .args(args)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_string())
}

#[derive(Serialize)]
pub struct GitInfo {
    repo_root: String,
    branch: String,
    dirty: bool,
    /// The main checkout, as in WorktreeInfo.
    main: String,
}

/// Branch + dirty state for a directory, or None if it isn't inside a repo.
#[tauri::command]
pub async fn git_info(cwd: String) -> Option<GitInfo> {
    crate::blocking(move || {
        let (repo_root, main) = toplevel_and_main(&cwd)?;
        let (branch, dirty) = git(&cwd, &["status", "--porcelain=v2", "--branch"])
            .map(|s| branch_and_dirty(&s))
            .unwrap_or_else(|| ("HEAD".into(), false));
        Some(GitInfo {
            repo_root,
            branch,
            dirty,
            main,
        })
    })
    .await
}

/// The top level of the checkout `cwd` is in, and the repo's main checkout.
/// The main one is found the way `git worktree list` finds it: the common git
/// dir, resolved, without a trailing `/.git`.
fn toplevel_and_main(cwd: &str) -> Option<(String, String)> {
    let out = git(cwd, &["rev-parse", "--show-toplevel", "--git-common-dir"])?;
    let (top, common) = out.split_once('\n')?;
    let common = std::fs::canonicalize(std::path::Path::new(cwd).join(common)).ok()?;
    let common = common.to_string_lossy();
    let main = common.strip_suffix("/.git").unwrap_or(&common).to_string();
    Some((top.to_string(), main))
}

/// The branch ("HEAD" when detached) and whether anything changed, from
/// `git status --porcelain=v2 --branch`: headers start with `#`, every other
/// line is a changed or untracked path.
fn branch_and_dirty(status: &str) -> (String, bool) {
    let head = status
        .lines()
        .find_map(|l| l.strip_prefix("# branch.head "))
        .filter(|h| *h != "(detached)")
        .unwrap_or("HEAD");
    (head.to_string(), status.lines().any(|l| !l.starts_with('#')))
}

#[derive(Serialize)]
pub struct Worktree {
    path: String,
    branch: Option<String>,
    head: String,
    is_main: bool,
    detached: bool,
}

/// All worktrees of the repo containing `cwd` (the first entry is the main one).
#[tauri::command]
pub async fn list_worktrees(cwd: String) -> Vec<Worktree> {
    crate::blocking(move || {
        let Some(out) = git(&cwd, &["worktree", "list", "--porcelain"]) else {
            return vec![];
        };
        let mut res = Vec::new();
        for (i, block) in out.split("\n\n").enumerate() {
            let mut path = None;
            let mut head = String::new();
            let mut branch = None;
            let mut detached = false;
            for line in block.lines() {
                if let Some(p) = line.strip_prefix("worktree ") {
                    path = Some(p.to_string());
                } else if let Some(h) = line.strip_prefix("HEAD ") {
                    head = h.to_string();
                } else if let Some(b) = line.strip_prefix("branch ") {
                    branch = Some(b.trim_start_matches("refs/heads/").to_string());
                } else if line == "detached" {
                    detached = true;
                }
            }
            if let Some(path) = path {
                res.push(Worktree {
                    path,
                    branch,
                    head,
                    is_main: i == 0,
                    detached,
                });
            }
        }
        res
    })
    .await
}

#[derive(Serialize)]
pub struct WorktreeInfo {
    /// cwd sits in a linked worktree (not the repo's main checkout).
    is_linked: bool,
    /// Top-level of the worktree containing cwd (the one a removal targets).
    path: String,
    /// The repo's main worktree. `git worktree remove` must run from here: git
    /// refuses to remove the worktree you're currently inside.
    main: String,
}

/// Whether `cwd` is in a linked git worktree, plus the paths needed to remove
/// it. None when cwd isn't in a repo. ponytail: plain path compare; canonicalize
/// if symlinked checkouts ever mismatch.
#[tauri::command]
pub async fn worktree_info(cwd: String) -> Option<WorktreeInfo> {
    crate::blocking(move || {
        let (top, main) = toplevel_and_main(&cwd)?;
        Some(WorktreeInfo {
            is_linked: top != main,
            path: top,
            main,
        })
    })
    .await
}

#[derive(Serialize)]
pub struct Branches {
    /// Local branch names, most recently committed first.
    branches: Vec<String>,
    /// Remote-tracking branches ("origin/main"), most recently committed first.
    remotes: Vec<String>,
    /// The repo's main/default branch, whatever it's named.
    default_branch: Option<String>,
    /// The repo has a remote, so there is something to fetch from.
    has_remote: bool,
}

/// Short names of the refs under `pattern`, most recently committed first.
fn ref_names(cwd: &str, pattern: &str) -> Vec<String> {
    git(
        cwd,
        &["for-each-ref", "--sort=-committerdate", "--format=%(refname:short)", pattern],
    )
    .map(|s| s.lines().map(|l| l.to_string()).collect())
    .unwrap_or_default()
}

#[tauri::command]
pub async fn branches(cwd: String) -> Branches {
    crate::blocking(move || {
        let branches = ref_names(&cwd, "refs/heads");
        // Every remote-tracking branch shortens to "<remote>/<branch>". The one ref
        // that comes back without a slash is refs/remotes/<remote>/HEAD, a symref
        // onto the default branch rather than a branch to start from.
        let remotes: Vec<String> = ref_names(&cwd, "refs/remotes")
            .into_iter()
            .filter(|r| r.contains('/'))
            .collect();
        let default_branch = detect_default_branch(&cwd, &branches);
        let has_remote = git(&cwd, &["remote"])
            .map(|s| !s.is_empty())
            .unwrap_or(false);
        Branches {
            branches,
            remotes,
            default_branch,
            has_remote,
        }
    })
    .await
}

/// Fetch from the repo's remote so a branch pushed since the last fetch can be
/// used as a base.
///
/// A plain `git fetch`, which takes the remote the current branch tracks and
/// falls back to origin. Deliberately not `--all`, so that one unreachable
/// remote among several doesn't fail a fetch the others answered, and not
/// `--prune`: deleting remote-tracking refs is not what a button offering to
/// find new branches should do behind the user's back.
///
/// Runs on the blocking pool so the window stays responsive during the fetch.
/// `GIT_TERMINAL_PROMPT=0` keeps git from waiting on a password prompt that a
/// windowed app has no terminal to show. A credential helper still runs, so an
/// https remote works when the helper is on the app's PATH; when it isn't, the
/// error says so instead of hanging.
/// ponytail: no timeout, so an unreachable host takes git's own; add one if
/// that wait turns out to be long enough to matter.
#[tauri::command]
pub async fn fetch_remote(cwd: String) -> Result<(), String> {
    crate::blocking(move || fetch(&cwd, None)).await
}

/// `git fetch` in `cwd`, as fetch_remote describes. With `timeout`, a fetch
/// still running then is killed and reported as failed.
fn fetch(cwd: &str, timeout: Option<Duration>) -> Result<(), String> {
    let mut child = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .arg("fetch")
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    // Read stderr meanwhile, so a fetch that says a lot doesn't stall on a
    // full pipe.
    let mut stderr = child.stderr.take().expect("piped");
    let reader = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = std::io::Read::read_to_string(&mut stderr, &mut s);
        s
    });
    if let Some(timeout) = timeout {
        let end = Instant::now() + timeout;
        while child.try_wait().map_err(|e| e.to_string())?.is_none() {
            if Instant::now() >= end {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("git fetch took over {} seconds.", timeout.as_secs()));
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    let status = child.wait().map_err(|e| e.to_string())?;
    let err = reader.join().unwrap_or_default().trim().to_string();
    if status.success() {
        return Ok(());
    }
    Err(if err.is_empty() {
        "git fetch failed.".into()
    } else {
        err
    })
}

/// Fetch GitHub pull request `number` from `source`, a remote name or a
/// repository URL, and return the commit its head points at.
///
/// Fetches into a ref of thel's own, read and then deleted, so no branch or
/// remote-tracking ref changes, and another fetch can't swap the answer as
/// it can FETCH_HEAD's.
/// Prompts and the main thread are handled as in `fetch_remote`.
#[tauri::command]
pub async fn fetch_pull(cwd: String, source: String, number: u32) -> Result<String, String> {
    crate::blocking(move || {
        let own = format!("refs/thel/pull/{number}");
        let refspec = format!("+refs/pull/{number}/head:{own}");
        let out = Command::new("git")
            .arg("-C")
            .arg(&cwd)
            // `--` so a source beginning with `-` can't be read as an option.
            .args(["fetch", "--no-tags", "--", &source, &refspec])
            .env("GIT_TERMINAL_PROMPT", "0")
            .output()
            .map_err(|e| e.to_string())?;
        if !out.status.success() {
            let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("Couldn't fetch pull request #{number}.")
            } else {
                err
            });
        }
        let head = git(&cwd, &["rev-parse", &own]);
        // Best effort: a ref left behind is replaced by the next fetch.
        let _ = git(&cwd, &["update-ref", "-d", &own]);
        head.ok_or_else(|| format!("Couldn't fetch pull request #{number}."))
    })
    .await
}

fn detect_default_branch(cwd: &str, branches: &[String]) -> Option<String> {
    // Prefer the remote's default (origin/HEAD -> e.g. "origin/main").
    if let Some(s) = git(cwd, &["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]) {
        return Some(s.strip_prefix("origin/").unwrap_or(&s).to_string());
    }
    // Otherwise the first conventional name that exists locally.
    for cand in ["main", "master", "trunk", "develop"] {
        if branches.iter().any(|b| b == cand) {
            return Some(cand.to_string());
        }
    }
    // Last resort: the current branch (unless detached).
    git(cwd, &["rev-parse", "--abbrev-ref", "HEAD"]).filter(|b| b != "HEAD")
}

/// How a branch stands against the repo's default branch.
#[derive(Serialize, Clone, Copy, Debug, PartialEq)]
pub struct BranchState {
    /// Its work is in the default branch: merged, squashed or rebased in.
    /// A branch with no commits of its own is not merged.
    merged: bool,
    /// Commits it has that the default branch lacks, and the other way round.
    ahead: u32,
    behind: u32,
}

#[derive(Serialize)]
pub struct BranchStates {
    /// What the branches were compared with: the remote's copy of the default
    /// branch when there is one ("origin/main"), since merges usually happen
    /// there, else the local one. None when the repo has no default branch.
    target: Option<String>,
    /// By branch name. The default branch itself, and names that don't
    /// resolve, are left out.
    states: HashMap<String, BranchState>,
}

/// How each of `branches` stands against the default branch of the repo at
/// `cwd`. Reads only the local refs: a fetch first brings in what the remote
/// merged.
#[tauri::command]
pub async fn branch_states(cwd: String, branches: Vec<String>) -> BranchStates {
    crate::blocking(move || branch_states_sync(&cwd, branches)).await
}

fn branch_states_sync(cwd: &str, branches: Vec<String>) -> BranchStates {
    let local = ref_names(cwd, "refs/heads");
    let Some(default) = detect_default_branch(cwd, &local) else {
        return BranchStates { target: None, states: HashMap::new() };
    };
    let remote = format!("origin/{default}");
    let target = if rev(cwd, &format!("refs/remotes/{remote}")).is_some() {
        remote
    } else {
        default.clone()
    };
    let Some(target_oid) = rev(cwd, &target) else {
        return BranchStates { target: None, states: HashMap::new() };
    };
    // A merge into the local default branch counts before it is pushed.
    let local_oid = rev(cwd, &format!("refs/heads/{default}")).filter(|o| *o != target_oid);
    let states = branches
        .into_iter()
        .filter(|b| *b != default)
        .filter_map(|b| {
            let tip = rev(cwd, &format!("refs/heads/{b}"))?;
            let mut state = cached_state(cwd, &target_oid, &b, &tip)?;
            if let Some(local) = local_oid.as_deref().filter(|_| !state.merged) {
                state.merged = cached_state(cwd, local, &b, &tip).is_some_and(|s| s.merged);
            }
            Some((b, state))
        })
        .collect();
    BranchStates { target: Some(target), states }
}

/// The GitHub page of the repo at `cwd`, from its `origin` remote, else its
/// `upstream`. None when neither is on GitHub. Reads only the local config.
#[tauri::command]
pub async fn github_url(cwd: String) -> Option<String> {
    crate::blocking(move || {
        ["origin", "upstream"]
            .into_iter()
            .find_map(|r| github_repo(&git(&cwd, &["remote", "get-url", r])?))
    })
    .await
}

/// `https://github.com/OWNER/REPO` for a GitHub remote URL, in its HTTPS,
/// `git@github.com:` or `ssh://` form.
fn github_repo(url: &str) -> Option<String> {
    let path = ["https://github.com/", "http://github.com/", "git@github.com:", "ssh://git@github.com/"]
        .into_iter()
        .find_map(|p| url.strip_prefix(p))?;
    let path = path.trim_end_matches('/');
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    let ok = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    (ok(owner) && ok(repo)).then(|| format!("https://github.com/{owner}/{repo}"))
}

/// Delete the local `branch` of the repo at `repo_root`, only when
/// branch_states says it is merged. Its commits may be gone from every
/// branch after a squash merge, which is why this checks first instead of
/// leaving it to the caller. Fails while a worktree has it checked out.
#[tauri::command]
pub async fn delete_merged_branch(repo_root: String, branch: String) -> Result<(), String> {
    crate::blocking(move || {
        let merged = branch_states_sync(&repo_root, vec![branch.clone()])
            .states
            .get(&branch)
            .is_some_and(|s| s.merged);
        if !merged {
            return Err(format!("{branch} is not merged."));
        }
        // -D, since a squashed or rebased branch is not merged as git counts.
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(["branch", "-D", &branch])
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    })
    .await
}

/// The commit `name` points at.
fn rev(cwd: &str, name: &str) -> Option<String> {
    git(cwd, &["rev-parse", "--verify", "--quiet", &format!("{name}^{{commit}}")])
}

fn cached_state(cwd: &str, target: &str, branch: &str, tip: &str) -> Option<BranchState> {
    // Keyed by the two commits, so a repeat check is free until one moves.
    // The branch is in the key for its reflog. ponytail: never pruned; a few
    // dozen bytes per entry.
    type Key = (String, String, String);
    static CACHE: Mutex<Option<HashMap<Key, BranchState>>> = Mutex::new(None);
    let key = (target.to_string(), branch.to_string(), tip.to_string());
    if let Some(s) = CACHE.lock().unwrap().get_or_insert_with(HashMap::new).get(&key) {
        return Some(*s);
    }
    let s = branch_state(cwd, target, branch, tip)?;
    CACHE.lock().unwrap().get_or_insert_with(HashMap::new).insert(key, s);
    Some(s)
}

fn branch_state(cwd: &str, target: &str, branch: &str, tip: &str) -> Option<BranchState> {
    let counts = git(cwd, &["rev-list", "--left-right", "--count", &format!("{target}...{tip}")])?;
    let (behind, ahead) = counts.split_once('\t')?;
    let (behind, ahead): (u32, u32) = (behind.parse().ok()?, ahead.parse().ok()?);
    let merged = if ahead == 0 {
        // The tip is in the target. A branch that got commits moved after it
        // was made, and one merged with a merge commit joins the target's
        // history from the side. A branch never moved and on the target's
        // main line has no commits of its own.
        tip != target && (moved(cwd, branch) || !on_first_parent_line(cwd, target, tip))
    } else {
        rebased_in(cwd, target, tip) || squashed_in(cwd, target, tip)
    };
    Some(BranchState { merged, ahead, behind })
}

/// The branch's reflog has more than its creation: it got commits, or was
/// reset or pulled. A reflog that expired or is off says no.
fn moved(cwd: &str, branch: &str) -> bool {
    git(cwd, &["reflog", "show", "--format=%H", &format!("refs/heads/{branch}"), "--"])
        .is_some_and(|out| out.lines().count() > 1)
}

fn on_first_parent_line(cwd: &str, target: &str, tip: &str) -> bool {
    git(cwd, &["rev-list", "--first-parent", target, "--not", &format!("{tip}^@")])
        .is_some_and(|out| out.lines().any(|l| l == tip))
}

/// Every commit of the branch has an equal change in the target.
fn rebased_in(cwd: &str, target: &str, tip: &str) -> bool {
    git(cwd, &["cherry", target, tip])
        .is_some_and(|out| !out.is_empty() && out.lines().all(|l| l.starts_with('-')))
}

/// The branch's whole change is one commit of the target, as a squash merge
/// makes. Checked by building that one commit and asking git cherry about it.
fn squashed_in(cwd: &str, target: &str, tip: &str) -> bool {
    let Some(base) = git(cwd, &["merge-base", target, tip]) else {
        return false;
    };
    // No net change makes an empty commit, which git cherry matches to any
    // empty commit on the target.
    let tree = |rev: &str| git(cwd, &["rev-parse", &format!("{rev}^{{tree}}")]);
    if tree(tip) == tree(&base) {
        return false;
    }
    let out = Command::new("git")
        .arg("-C")
        .arg(cwd)
        .args(["commit-tree", &format!("{tip}^{{tree}}"), "-p", &base, "-m", "thel merge check"])
        .envs([
            ("GIT_AUTHOR_NAME", "thel"),
            ("GIT_AUTHOR_EMAIL", "thel@localhost"),
            ("GIT_COMMITTER_NAME", "thel"),
            ("GIT_COMMITTER_EMAIL", "thel@localhost"),
            // A fixed date makes the same check build the same object, so a
            // repeat after a restart adds nothing to the repo.
            ("GIT_AUTHOR_DATE", "@0 +0000"),
            ("GIT_COMMITTER_DATE", "@0 +0000"),
        ])
        .output();
    let Some(squash) = out.ok().filter(|o| o.status.success()) else {
        return false;
    };
    let squash = String::from_utf8_lossy(&squash.stdout).trim().to_string();
    git(cwd, &["cherry", target, &squash]).is_some_and(|out| out.starts_with('-'))
}

/// The base update_base settled on.
#[derive(Serialize, Debug, PartialEq)]
pub struct UpdatedBase {
    /// What to start the new branch from: `branch`, or the commit its remote
    /// copy is at when `branch` could not be brought up to it. A commit, not
    /// the remote ref, so the new branch doesn't track the remote branch.
    base: String,
    /// Why it isn't plain `branch` brought up to date, to tell the user.
    note: Option<String>,
}

// Long enough for a slow remote, short enough that creating a session
// offline doesn't seem stuck.
const FETCH_TIMEOUT: Duration = Duration::from_secs(20);

/// Fetch, then fast-forward the local `branch` to its remote copy, to start
/// a new worktree from it. A branch checked out in a worktree is merged
/// there, only when that worktree has no changes. Never fails: when the
/// fetch or the update can't happen, the note says what was used instead.
#[tauri::command]
pub async fn update_base(repo_root: String, branch: String) -> UpdatedBase {
    crate::blocking(move || update_base_sync(&repo_root, &branch, FETCH_TIMEOUT)).await
}

fn update_base_sync(repo: &str, branch: &str, timeout: Duration) -> UpdatedBase {
    let keep = |note: Option<String>| UpdatedBase { base: branch.to_string(), note };
    let Some(local) = rev(repo, &format!("refs/heads/{branch}")) else {
        return keep(None);
    };
    if let Err(e) = fetch(repo, Some(timeout)) {
        let last = e.lines().last().unwrap_or("").to_string();
        return keep(Some(format!("Could not fetch ({last}). Started from {branch} as it was.")));
    }
    let upstream = git(repo, &["rev-parse", "--symbolic-full-name", &format!("{branch}@{{upstream}}")])
        .filter(|r| r.starts_with("refs/remotes/"))
        .or_else(|| {
            let r = format!("refs/remotes/origin/{branch}");
            rev(repo, &r).map(|_| r)
        });
    let Some(upstream_ref) = upstream else {
        return keep(None);
    };
    let upstream = upstream_ref.trim_start_matches("refs/remotes/");
    let Some(up) = rev(repo, &upstream_ref) else {
        return keep(None);
    };
    let is_ancestor = |a: &str, b: &str| git(repo, &["merge-base", "--is-ancestor", a, b]).is_some();
    if local == up || is_ancestor(&up, &local) {
        return keep(None);
    }
    if !is_ancestor(&local, &up) {
        return keep(Some(format!("{branch} and {upstream} have diverged. Started from {branch}.")));
    }
    let remote = |why: String| UpdatedBase { base: up.clone(), note: Some(format!("{why} Started from {upstream}.")) };
    let Some(wt) = checked_out_at(repo, branch) else {
        // A fetch from the repo itself refuses to move a branch that a
        // worktree is rebasing or bisecting, which update-ref would not.
        let refspec = format!("{upstream_ref}:refs/heads/{branch}");
        return match git(repo, &["fetch", "--quiet", ".", &refspec]) {
            Some(_) => keep(None),
            None => remote(format!("Could not update {branch}.")),
        };
    };
    if git(&wt, &["status", "--porcelain", "--untracked-files=no"]).is_none_or(|s| !s.is_empty()) {
        return remote(format!("{branch} has uncommitted changes in {wt}."));
    }
    // A hook can fail after the merge has moved the branch, so the branch
    // itself says whether it worked.
    let _ = git(&wt, &["merge", "--ff-only", "--quiet", &up]);
    if rev(repo, &format!("refs/heads/{branch}")).as_deref() == Some(up.as_str()) {
        keep(None)
    } else {
        remote(format!("Could not update {branch} in {wt}."))
    }
}

/// The worktree that has `branch` checked out.
fn checked_out_at(repo: &str, branch: &str) -> Option<String> {
    let out = git(repo, &["worktree", "list", "--porcelain"])?;
    let want = format!("branch refs/heads/{branch}");
    out.split("\n\n").find_map(|block| {
        let path = block.lines().find_map(|l| l.strip_prefix("worktree "))?;
        block.lines().any(|l| l == want).then(|| path.to_string())
    })
}

/// Create a worktree at `path` on a new `branch` started from `base`, or with
/// no `base`, on the existing `branch`. A branch that only a remote has gets a
/// local branch that tracks it (git's own guess, which needs exactly one remote
/// to have it). Returns the worktree path on success.
#[tauri::command]
pub async fn create_worktree(
    repo_root: String,
    path: String,
    branch: String,
    base: Option<String>,
) -> Result<String, String> {
    crate::blocking(move || {
        let mut cmd = Command::new("git");
        cmd.arg("-C").arg(&repo_root).args(["worktree", "add"]);
        // `--` so a path, branch or base beginning with `-` can't be read as
        // an option.
        match &base {
            Some(base) => cmd.args(["-b", &branch, "--", &path, base]),
            None => cmd.args(["--", &path, &branch]),
        };
        let out = cmd
            .output()
            .map_err(|e| e.to_string())?;
        // `git worktree add` runs the new worktree's post-checkout hook, which exits
        // non-zero when the repo is configured for Git LFS but git-lfs isn't on PATH,
        // even though the worktree was created and checked out fine. Accept a worktree
        // that actually got created (its `.git` link exists) regardless of the hook's
        // exit code; a genuine failure (e.g. a duplicate branch) leaves nothing behind.
        if out.status.success() || std::path::Path::new(&path).join(".git").exists() {
            return Ok(path);
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    })
    .await
}

/// Create the folder at `path` with any missing parents, then `git init` it
/// when `init` is set. `path` must be absolute. A failed init leaves the
/// folder in place.
#[tauri::command]
pub async fn create_folder(path: String, init: bool) -> Result<(), String> {
    crate::blocking(move || {
        if !std::path::Path::new(&path).is_absolute() {
            return Err(format!("Not an absolute path: {path}"));
        }
        std::fs::create_dir_all(&path).map_err(|e| e.to_string())?;
        if !init {
            return Ok(());
        }
        let out = Command::new("git")
            .arg("-C")
            .arg(&path)
            .arg("init")
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    })
    .await
}

/// Remove the worktree at `path`. `force` deletes it even with uncommitted or
/// untracked changes (git refuses otherwise); the caller warns the user first.
#[tauri::command]
pub async fn remove_worktree(repo_root: String, path: String, force: bool) -> Result<(), String> {
    crate::blocking(move || {
        let mut args = vec!["worktree", "remove"];
        if force {
            args.push("--force");
        }
        // `--` so a path beginning with `-` can't be read as an option.
        args.push("--");
        args.push(path.as_str());
        let out = Command::new("git")
            .arg("-C")
            .arg(&repo_root)
            .args(&args)
            .output()
            .map_err(|e| e.to_string())?;
        if out.status.success() {
            return Ok(());
        }
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicU32, Ordering};
    use tauri::async_runtime::block_on;

    /// Every command here waits on a git process. A plain sync command runs
    /// on the main thread and freezes the window until git exits.
    #[test]
    fn no_command_runs_on_the_main_thread() {
        let src = include_str!("git.rs");
        let lines: Vec<&str> = src.lines().collect();
        for (i, l) in lines.iter().enumerate() {
            if l.trim() == "#[tauri::command]" {
                assert!(
                    lines[i + 1].contains("async fn"),
                    "sync command at git.rs:{}",
                    i + 2
                );
            }
        }
    }

    fn git_available() -> bool {
        Command::new("git").arg("--version").output().is_ok()
    }

    fn run(dir: &Path, args: &[&str]) {
        let ok = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "git {args:?} failed");
    }

    // A fresh repo with one commit on `main`. Unique per call so tests can run
    // in parallel without clobbering each other.
    fn setup_repo() -> PathBuf {
        static COUNTER: AtomicU32 = AtomicU32::new(0);
        let n = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("thel_git_{}_{n}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        run(&dir, &["init", "-b", "main"]);
        run(&dir, &["config", "user.email", "t@example.com"]);
        run(&dir, &["config", "user.name", "Test"]);
        std::fs::write(dir.join("a.txt"), "hi").unwrap();
        run(&dir, &["add", "."]);
        run(&dir, &["commit", "-m", "init"]);
        dir
    }

    #[test]
    fn reads_branch_and_dirty_from_porcelain_v2() {
        let clean = "# branch.oid abc\n# branch.head main\n# branch.upstream origin/main";
        assert_eq!(branch_and_dirty(clean), ("main".into(), false));
        let untracked = "# branch.oid (initial)\n# branch.head new\n? notes.txt";
        assert_eq!(branch_and_dirty(untracked), ("new".into(), true));
        let detached = "# branch.oid abc\n# branch.head (detached)\n1 .M N... 100644 100644 100644 a b f.rs";
        assert_eq!(branch_and_dirty(detached), ("HEAD".into(), true));
    }

    #[test]
    fn git_info_reports_branch_and_dirty() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let s = dir.to_string_lossy().to_string();
        let info = block_on(git_info(s.clone())).expect("inside a repo");
        assert_eq!(info.branch, "main");
        assert!(!info.dirty);

        std::fs::write(dir.join("a.txt"), "changed").unwrap();
        assert!(block_on(git_info(s)).unwrap().dirty);

        // A non-repo path returns None.
        assert!(block_on(git_info(std::env::temp_dir().to_string_lossy().to_string())).is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn list_worktrees_includes_added_worktree() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let wt = dir.with_extension("wt");
        let _ = std::fs::remove_dir_all(&wt);
        run(&dir, &["worktree", "add", "-b", "feature", wt.to_str().unwrap()]);

        let list = block_on(list_worktrees(dir.to_string_lossy().to_string()));
        assert_eq!(list.len(), 2);
        assert!(list[0].is_main);
        assert_eq!(list[0].branch.as_deref(), Some("main"));

        let feat = list
            .iter()
            .find(|w| w.branch.as_deref() == Some("feature"))
            .expect("feature worktree");
        assert!(!feat.is_main && !feat.detached);

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn branches_lists_and_detects_default() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        run(&dir, &["branch", "dev"]);
        let b = block_on(branches(dir.to_string_lossy().to_string()));
        assert!(b.branches.contains(&"main".to_string()));
        assert!(b.branches.contains(&"dev".to_string()));
        // No origin remote, so it falls back to the conventional "main".
        assert_eq!(b.default_branch.as_deref(), Some("main"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn fetch_remote_adds_new_branches_without_deleting_any() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        let clone = upstream.with_extension("clone");
        let _ = std::fs::remove_dir_all(&clone);
        let ok = Command::new("git")
            .args(["clone", upstream.to_str().unwrap(), clone.to_str().unwrap()])
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "clone failed");
        let c = clone.to_string_lossy().to_string();

        let before = block_on(branches(c.clone()));
        assert!(before.has_remote);
        assert!(before.remotes.iter().any(|r| r == "origin/main"));
        // refs/remotes/origin/HEAD shortens to a bare "origin"; it is a symref,
        // not a branch, so it must not be offered as a base.
        assert!(!before.remotes.iter().any(|r| r == "origin"));
        assert!(!before.remotes.iter().any(|r| r == "origin/pushed"));

        // A branch that appeared upstream after the clone shows up once fetched.
        run(&upstream, &["branch", "pushed"]);
        block_on(fetch_remote(c.clone())).unwrap();
        let after = block_on(branches(c.clone()));
        assert!(after.remotes.iter().any(|r| r == "origin/pushed"));
        // Fetching adds no local branch; the base is a remote-tracking ref.
        assert!(!after.branches.iter().any(|b| b == "pushed"));

        // Fetching only ever adds. A branch deleted upstream keeps its
        // remote-tracking ref here: pruning it is the user's call to make, not
        // a side effect of asking what new branches exist.
        run(&upstream, &["branch", "-D", "pushed"]);
        block_on(fetch_remote(c.clone())).unwrap();
        assert!(block_on(branches(c)).remotes.iter().any(|r| r == "origin/pushed"));

        // A repo with no remote reports nothing to fetch from.
        assert!(!block_on(branches(upstream.to_string_lossy().to_string())).has_remote);

        let _ = std::fs::remove_dir_all(&upstream);
        let _ = std::fs::remove_dir_all(&clone);
    }

    #[test]
    fn github_repo_reads_each_url_form() {
        for url in [
            "https://github.com/o/r.git",
            "https://github.com/o/r",
            "git@github.com:o/r.git",
            "ssh://git@github.com/o/r.git",
        ] {
            assert_eq!(github_repo(url).as_deref(), Some("https://github.com/o/r"), "{url}");
        }
        for url in ["https://gitlab.com/o/r.git", "git@github.com:o", "https://github.com/o/r/x", "/srv/r.git"] {
            assert_eq!(github_repo(url), None, "{url}");
        }
    }

    #[test]
    fn fetch_pull_returns_the_pull_request_head() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        run(&upstream, &["update-ref", "refs/pull/7/head", "HEAD"]);
        let head = git(upstream.to_str().unwrap(), &["rev-parse", "HEAD"]).unwrap();
        let clone = upstream.with_extension("prclone");
        let _ = std::fs::remove_dir_all(&clone);
        let ok = Command::new("git")
            .args(["clone", upstream.to_str().unwrap(), clone.to_str().unwrap()])
            .output()
            .unwrap()
            .status
            .success();
        assert!(ok, "clone failed");
        let c = clone.to_string_lossy().to_string();

        // By remote name and by URL.
        assert_eq!(
            block_on(fetch_pull(c.clone(), "origin".into(), 7)).unwrap(),
            head
        );
        let url = upstream.to_string_lossy().to_string();
        assert_eq!(block_on(fetch_pull(c.clone(), url, 7)).unwrap(), head);
        // No branch appears for it.
        assert_eq!(
            block_on(branches(c.clone())).branches,
            vec!["main".to_string()]
        );
        assert!(git(&c, &["for-each-ref", "refs/thel"]).is_none_or(|r| r.is_empty()), "thel's ref is gone");
        // A pull request that doesn't exist reports git's error.
        assert!(block_on(fetch_pull(c, "origin".into(), 8)).is_err());

        let _ = std::fs::remove_dir_all(&upstream);
        let _ = std::fs::remove_dir_all(&clone);
    }

    #[test]
    fn create_worktree_succeeds_then_rejects_duplicate_branch() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let root = dir.to_string_lossy().to_string();
        let wt = dir.with_extension("cw");
        let _ = std::fs::remove_dir_all(&wt);
        let path = wt.to_string_lossy().to_string();

        let ok = block_on(create_worktree(
            root.clone(),
            path.clone(),
            "feat".into(),
            Some("main".into()),
        ));
        assert_eq!(ok.unwrap(), path);

        // Reusing the branch name must fail (and report git's error).
        let wt2 = dir.with_extension("cw2");
        let err = block_on(create_worktree(
            root,
            wt2.to_string_lossy().to_string(),
            "feat".into(),
            Some("main".into()),
        ));
        assert!(err.is_err());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn create_worktree_checks_out_an_existing_branch() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        run(&dir, &["branch", "existing"]);
        let wt = dir.with_extension("ex");
        let _ = std::fs::remove_dir_all(&wt);
        let path = wt.to_string_lossy().to_string();

        let ok = block_on(create_worktree(
            dir.to_string_lossy().to_string(),
            path.clone(),
            "existing".into(),
            None,
        ));
        assert_eq!(ok.unwrap(), path);
        assert_eq!(
            git(&path, &["rev-parse", "--abbrev-ref", "HEAD"]).as_deref(),
            Some("existing")
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn worktree_info_distinguishes_main_and_linked() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let root = dir.to_string_lossy().to_string();
        let wt = dir.with_extension("wi");
        let _ = std::fs::remove_dir_all(&wt);
        run(&dir, &["worktree", "add", "-b", "wifeat", wt.to_str().unwrap()]);

        // From the main checkout: not linked.
        let main = block_on(worktree_info(root.clone())).expect("in a repo");
        assert!(!main.is_linked);
        assert_eq!(main.path, main.main);

        // From the linked worktree: linked, and `main` points back to the repo.
        let linked = block_on(worktree_info(wt.to_string_lossy().to_string())).unwrap();
        assert!(linked.is_linked);
        // worktree_info canonicalizes; canonicalize the expected path too so this
        // holds where the temp dir sits behind a symlink (macOS /var ->
        // /private/var), not just on Linux.
        let wt_canon = std::fs::canonicalize(&wt).unwrap().to_string_lossy().to_string();
        assert_eq!(linked.path, wt_canon);
        assert_eq!(linked.main, main.path);
        let info = block_on(git_info(wt.to_string_lossy().to_string())).unwrap();
        assert_eq!(info.main, main.path);

        // A non-repo path yields nothing.
        let outside = std::env::temp_dir().to_string_lossy().to_string();
        assert!(block_on(worktree_info(outside)).is_none());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn remove_worktree_clean_ok_dirty_needs_force() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let root = dir.to_string_lossy().to_string();

        // Clean worktree removes without force.
        let wt = dir.with_extension("rm1");
        let _ = std::fs::remove_dir_all(&wt);
        let p = wt.to_string_lossy().to_string();
        block_on(create_worktree(root.clone(), p.clone(), "f1".into(), Some("main".into()))).unwrap();
        assert!(block_on(remove_worktree(root.clone(), p.clone(), false)).is_ok());
        assert!(!wt.exists());

        // Untracked files block removal unless forced.
        let wt2 = dir.with_extension("rm2");
        let _ = std::fs::remove_dir_all(&wt2);
        let p2 = wt2.to_string_lossy().to_string();
        block_on(create_worktree(root.clone(), p2.clone(), "f2".into(), Some("main".into()))).unwrap();
        std::fs::write(wt2.join("untracked.txt"), "x").unwrap();
        assert!(block_on(remove_worktree(root.clone(), p2.clone(), false)).is_err());
        assert!(block_on(remove_worktree(root, p2, true)).is_ok());
        assert!(!wt2.exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    // A failing post-checkout hook (e.g. Git LFS configured but git-lfs missing)
    // makes `git worktree add` exit non-zero, but the worktree is still created.
    #[test]
    fn create_worktree_survives_a_failing_post_checkout_hook() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let hook = dir.join(".git/hooks/post-checkout");
        std::fs::write(&hook, "#!/bin/sh\necho 'git-lfs missing' >&2\nexit 1\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&hook, std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }

        let wt = dir.with_extension("hookwt");
        let _ = std::fs::remove_dir_all(&wt);
        let path = wt.to_string_lossy().to_string();
        let res = block_on(create_worktree(
            dir.to_string_lossy().to_string(),
            path.clone(),
            "hooked".into(),
            Some("main".into()),
        ));
        assert_eq!(res.unwrap(), path);
        assert!(Path::new(&path).join(".git").exists());

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn create_folder_makes_parents_and_inits_on_request() {
        if !git_available() {
            return;
        }
        let root = std::env::temp_dir().join(format!("thel_mkdir_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let plain = root.join("a/b");
        let repo = root.join("repo");

        block_on(create_folder(plain.to_string_lossy().to_string(), false)).unwrap();
        assert!(plain.is_dir());
        assert!(!plain.join(".git").exists());

        block_on(create_folder(repo.to_string_lossy().to_string(), true)).unwrap();
        assert!(repo.join(".git").is_dir());

        assert_eq!(
            block_on(create_folder("rel/dir".into(), false)),
            Err("Not an absolute path: rel/dir".into())
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    fn commit(dir: &Path, file: &str, text: &str) {
        std::fs::write(dir.join(file), text).unwrap();
        run(dir, &["add", "."]);
        run(dir, &["commit", "-qm", file]);
    }

    fn clone_of(upstream: &Path) -> PathBuf {
        let clone = upstream.with_extension("clone");
        let _ = std::fs::remove_dir_all(&clone);
        run(upstream, &["clone", "-q", upstream.to_str().unwrap(), clone.to_str().unwrap()]);
        run(&clone, &["config", "user.email", "t@example.com"]);
        run(&clone, &["config", "user.name", "Test"]);
        clone
    }

    fn states(dir: &Path, names: &[&str]) -> BranchStates {
        let names = names.iter().map(|s| s.to_string()).collect();
        block_on(branch_states(dir.to_string_lossy().to_string(), names))
    }

    #[test]
    fn branch_states_find_merge_squash_and_rebase() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let d = dir.as_path();
        for b in ["merged", "squashed", "rebased", "open", "fresh"] {
            run(d, &["branch", b]);
        }
        run(d, &["checkout", "-q", "merged"]);
        commit(d, "m.txt", "m");
        run(d, &["checkout", "-q", "squashed"]);
        commit(d, "s1.txt", "1");
        commit(d, "s2.txt", "2");
        run(d, &["checkout", "-q", "rebased"]);
        commit(d, "r.txt", "r");
        run(d, &["checkout", "-q", "open"]);
        commit(d, "o.txt", "o");
        run(d, &["checkout", "-q", "main"]);
        commit(d, "main.txt", "main moves on");
        run(d, &["merge", "-q", "--no-ff", "--no-edit", "merged"]);
        run(d, &["merge", "-q", "--squash", "squashed"]);
        run(d, &["commit", "-qm", "squash"]);
        run(d, &["cherry-pick", "rebased"]);

        // Fast-forwarded: made, given a commit, then main moved up to it.
        run(d, &["branch", "ffwd"]);
        run(d, &["checkout", "-q", "ffwd"]);
        commit(d, "ff.txt", "ff");
        run(d, &["checkout", "-q", "main"]);
        run(d, &["merge", "-q", "--ff-only", "ffwd"]);
        commit(d, "after.txt", "main moves on again");

        let got = states(d, &["main", "merged", "squashed", "rebased", "ffwd", "open", "fresh", "gone"]);
        assert_eq!(got.target.as_deref(), Some("main"));
        let merged = |b: &str| got.states[b].merged;
        assert!(merged("merged") && merged("squashed") && merged("rebased") && merged("ffwd"));
        assert!(!merged("open") && !merged("fresh"));
        assert_eq!((got.states["open"].ahead, got.states["fresh"].ahead), (1, 0));
        assert!(got.states["fresh"].behind > 0);
        assert!(!got.states.contains_key("main") && !got.states.contains_key("gone"));
        // The squash check's commit is the same object each time.
        let count = || git(&d.to_string_lossy(), &["count-objects"]).unwrap();
        let before = count();
        std::thread::sleep(std::time::Duration::from_millis(1100));
        let tip = rev(&d.to_string_lossy(), "squashed").unwrap();
        assert!(squashed_in(&d.to_string_lossy(), "main", &tip));
        assert_eq!(count(), before);
        // A second look comes from the cache and agrees.
        assert!(states(d, &["squashed"]).states["squashed"].merged);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn a_branch_that_undid_its_work_is_not_squash_merged() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let d = dir.as_path();
        run(d, &["checkout", "-q", "-b", "undone"]);
        commit(d, "w.txt", "w");
        run(d, &["rm", "-q", "w.txt"]);
        run(d, &["commit", "-qm", "undo"]);
        run(d, &["checkout", "-q", "main"]);
        run(d, &["commit", "-q", "--allow-empty", "-m", "ci"]);
        let tip = rev(&d.to_string_lossy(), "undone").unwrap();
        assert!(!squashed_in(&d.to_string_lossy(), "main", &tip));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn only_a_merged_branch_is_deleted() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let d = dir.to_string_lossy().to_string();
        for b in ["squashed", "open"] {
            run(&dir, &["branch", b]);
            run(&dir, &["checkout", "-q", b]);
            commit(&dir, &format!("{b}.txt"), b);
        }
        run(&dir, &["checkout", "-q", "main"]);
        run(&dir, &["merge", "-q", "--squash", "squashed"]);
        run(&dir, &["commit", "-qm", "squash"]);
        let del = |b: &str| block_on(delete_merged_branch(d.clone(), b.into()));
        assert!(del("open").unwrap_err().contains("not merged"));
        assert!(del("main").is_err());
        del("squashed").unwrap();
        assert!(rev(&d, "refs/heads/squashed").is_none());
        assert!(rev(&d, "refs/heads/open").is_some());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn branch_states_compare_with_the_remote_default_branch() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        let clone = clone_of(&upstream);
        run(&clone, &["checkout", "-qb", "feature"]);
        commit(&clone, "f.txt", "f");
        run(&clone, &["push", "-q", "origin", "feature"]);
        run(&upstream, &["merge", "-q", "--no-ff", "--no-edit", "feature"]);
        run(&clone, &["fetch", "-q"]);
        // Local main is behind; the merge is only in origin/main.
        let got = states(&clone, &["feature"]);
        assert_eq!(got.target.as_deref(), Some("origin/main"));
        assert!(got.states["feature"].merged);

        // Merged into local main, not pushed yet.
        run(&clone, &["checkout", "-qb", "local", "origin/main"]);
        commit(&clone, "l.txt", "l");
        run(&clone, &["checkout", "-q", "main"]);
        run(&clone, &["merge", "-q", "--ff-only", "origin/main"]);
        run(&clone, &["merge", "-q", "--no-ff", "--no-edit", "local"]);
        let got = states(&clone, &["local"]);
        assert!(got.states["local"].merged);
        assert_eq!(got.states["local"].ahead, 1);
        let _ = std::fs::remove_dir_all(&upstream);
        let _ = std::fs::remove_dir_all(&clone);
    }

    fn update(dir: &Path, branch: &str) -> UpdatedBase {
        update_base_sync(&dir.to_string_lossy(), branch, Duration::from_secs(20))
    }

    fn head(dir: &Path, r: &str) -> String {
        rev(&dir.to_string_lossy(), r).unwrap()
    }

    #[test]
    fn update_base_fast_forwards_a_clean_or_unchecked_out_branch() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        let clone = clone_of(&upstream);
        commit(&upstream, "new.txt", "new");
        let new = head(&upstream, "main");

        // Checked out and clean: merged in that worktree, files included.
        assert_eq!(update(&clone, "main"), UpdatedBase { base: "main".into(), note: None });
        assert_eq!(head(&clone, "main"), new);
        assert!(clone.join("new.txt").exists());

        // Not checked out: the ref moves.
        run(&clone, &["checkout", "-qb", "side"]);
        commit(&upstream, "newer.txt", "newer");
        assert_eq!(update(&clone, "main"), UpdatedBase { base: "main".into(), note: None });
        assert_eq!(head(&clone, "main"), head(&upstream, "main"));

        // Up to date, and a branch with no remote copy: kept as is.
        assert_eq!(update(&clone, "main").note, None);
        assert_eq!(update(&clone, "side"), UpdatedBase { base: "side".into(), note: None });
        let _ = std::fs::remove_dir_all(&upstream);
        let _ = std::fs::remove_dir_all(&clone);
    }

    #[test]
    fn update_base_leaves_a_dirty_or_diverged_branch_alone() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        let clone = clone_of(&upstream);
        let old = head(&clone, "main");
        commit(&upstream, "new.txt", "new");
        let new = head(&upstream, "main");

        std::fs::write(clone.join("a.txt"), "edited").unwrap();
        let got = update(&clone, "main");
        assert_eq!(got.base, new);
        assert!(got.note.unwrap().contains("uncommitted changes"));
        assert_eq!(head(&clone, "main"), old);
        run(&clone, &["checkout", "-q", "--", "a.txt"]);

        commit(&clone, "local.txt", "local");
        let got = update(&clone, "main");
        assert_eq!(got.base, "main");
        assert!(got.note.unwrap().contains("diverged"));

        // A remote that can't be reached: the branch as it was, and why.
        std::fs::remove_dir_all(&upstream).unwrap();
        let got = update(&clone, "main");
        assert_eq!(got.base, "main");
        assert!(got.note.unwrap().starts_with("Could not fetch"));
        let _ = std::fs::remove_dir_all(&clone);
    }

    #[test]
    fn update_base_leaves_a_branch_being_bisected_alone() {
        if !git_available() {
            return;
        }
        let upstream = setup_repo();
        commit(&upstream, "b.txt", "b");
        commit(&upstream, "c.txt", "c");
        let clone = clone_of(&upstream);
        let old = head(&clone, "main");
        commit(&upstream, "new.txt", "new");
        run(&clone, &["checkout", "-q", "--detach"]);
        let wt = clone.with_extension("bisect");
        let _ = std::fs::remove_dir_all(&wt);
        run(&clone, &["worktree", "add", "-q", wt.to_str().unwrap(), "main"]);
        // Bisecting leaves the worktree detached, with main still its branch.
        run(&wt, &["bisect", "start", "main", "main~2"]);
        let got = update(&clone, "main");
        assert_ne!(got.base, "main");
        assert_eq!(head(&clone, "main"), old);
        let _ = std::fs::remove_dir_all(&upstream);
        let _ = std::fs::remove_dir_all(&clone);
        let _ = std::fs::remove_dir_all(&wt);
    }

    #[test]
    fn a_fetch_past_its_timeout_fails() {
        if !git_available() {
            return;
        }
        let dir = setup_repo();
        let d = dir.to_string_lossy().to_string();
        // A remote whose transport never answers.
        run(&dir, &["remote", "add", "origin", "ext::sleep 30"]);
        run(&dir, &["config", "protocol.ext.allow", "always"]);
        let start = Instant::now();
        let err = fetch(&d, Some(Duration::from_millis(300))).unwrap_err();
        assert!(err.contains("took over"), "{err}");
        assert!(start.elapsed() < Duration::from_secs(5));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
