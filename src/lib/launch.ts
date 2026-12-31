import { defaultShell, homeDir, programExists, spawnDetached, terminalCwd } from "./pty";
import { toast } from "sonner";
import { branchStates, githubUrl, gitInfo } from "./git";
import { abbreviatePath } from "./paths";
import { isWindows } from "./platform";
import {
  useSessions,
  type Session,
  type Terminal,
  type SplitDir,
} from "@/store/sessions";
import { usePrefs } from "@/store/prefs";
import { useUI } from "@/store/ui";
import {
  type Launcher,
  getDefaultLauncher,
  useLaunchers,
  SHELL_LAUNCHER,
} from "@/store/launchers";
import { buildLayout, type SessionLayout } from "@/lib/sessionLayouts";

/** A path's last part. `\` separates parts on Windows only: elsewhere a
 * folder name can hold it. */
export function basename(p: string): string {
  const parts = p.split(isWindows ? /[/\\]/ : /\//).filter(Boolean);
  return parts[parts.length - 1] ?? p;
}

// Default label for a session anchored to a directory. $HOME shows as "~"
// rather than the home folder's basename. The same rule as name_for_dir in
// session.rs, which names a session `thel session new` opens.
export function sessionNameForDir(cwd: string): string {
  return abbreviatePath(cwd.replace(/\/+$/, "")) === "~" ? "~" : basename(cwd);
}

// The session values a launcher command can reference.
interface SessionCtx {
  id: string;
  name: string;
  cwd?: string;
  // Where this particular terminal opens, when that isn't the session's own
  // directory (it follows the terminal you were last in). Kept apart from cwd
  // so __SESSION_DIR__ keeps meaning the session, whatever a shell wandered to.
  startIn?: string;
  // The SSH target of the machine the session runs on; absent for this one.
  machine?: string;
}

// A remote terminal's program. The local $SHELL may not exist on the other
// machine, so sh there starts the user's own shell, which sshd put in $SHELL.
const REMOTE_SHELL = "/bin/sh";
const THEIR_SHELL = '"${SHELL:-/bin/sh}"';

// Replace __SESSION_DIR__ / __SESSION_ID__ / __SESSION_NAME__ with the
// session's values. Delimited so ordinary command text (e.g. a variable
// named SESSION_DIRECTORY) can't be shadowed, and space-free so the argv
// splitter needs no special casing. Unknown __...__ names are left as-is so
// a typo stays visible instead of silently disappearing. The replacement
// callback keeps values containing `$` away from replace()'s
// special-pattern handling. `escape` shell-quotes each value on the shell
// path so a directory/session name can't inject shell syntax.
function substituteVars(
  text: string,
  ctx: SessionCtx,
  escape: (v: string) => string = (v) => v,
): string {
  const vars: Record<string, string> = {
    SESSION_DIR: ctx.cwd ?? "",
    SESSION_ID: ctx.id,
    SESSION_NAME: ctx.name,
  };
  return text.replace(
    /__(SESSION_DIR|SESSION_ID|SESSION_NAME)__/g,
    (_m, key: string) => escape(vars[key]),
  );
}

// Single-quote a value for a POSIX shell so its contents can't be reparsed as
// shell syntax. Ends the quote, emits an escaped ', reopens: 'a'\''b' == a'b.
function shQuote(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

// Split a command line into argv for direct (no-shell) execution. Honors
// single/double quotes; no backslash escapes or other shell syntax (a
// launcher that needs those should run in a shell).
export function splitArgs(line: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let inToken = false;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
    } else if (ch === " " || ch === "\t") {
      if (inToken) {
        args.push(cur);
        cur = "";
        inToken = false;
      }
    } else {
      cur += ch;
      inToken = true;
    }
  }
  if (inToken) args.push(cur);
  return args;
}

// Build a terminal for a launcher, opening in `startIn` if the caller picked
// one and the session's own directory otherwise. A launcher
// with no command is a plain interactive shell. A shell launcher runs the
// command line via a login shell so the user's PATH/profile is available
// (thel may be launched from a GUI, not a terminal); a no-shell launcher is
// exec'd directly, with placeholders substituted per token so a directory
// with spaces stays a single argument.
async function makeTerminal(
  launcher: Launcher,
  session: SessionCtx,
): Promise<Terminal> {
  const remote = !!session.machine;
  const shell = remote ? REMOTE_SHELL : await defaultShell();
  const commandLine = launcher.command.trim();
  const cwd = session.startIn || session.cwd || undefined;
  // With no folder, a remote terminal starts in the home folder rather than
  // wherever the daemon there was started.
  const home = remote && !cwd ? "cd; " : "";
  let args: string[] = remote ? ["-c", `${home}exec ${THEIR_SHELL} -l`] : [];
  // A shell launcher with a command runs it, then stays in an interactive shell
  // so the tab lives on -- the session stays alive, so anything the command
  // launched (a GUI app, a background server) keeps running, and its output
  // stays visible. No command means a plain interactive shell. A no-shell
  // launcher isn't a terminal at all (see launchDetached) and never gets here.
  const shellArgs = (cmd: string) =>
    remote
      ? [
          "-c",
          `${home}exec ${THEIR_SHELL} -l -c "$0"`,
          `${substituteVars(cmd, session, shQuote)}; exec ${THEIR_SHELL}`,
        ]
      : ["-l", "-c", `${substituteVars(cmd, session, shQuote)}; exec '${shell}'`];
  if (commandLine) args = shellArgs(commandLine);
  return {
    id: crypto.randomUUID(),
    title: launcher.name,
    defaultTitle: launcher.name,
    command: shell,
    args,
    cwd,
    runOnce: launcher.id === RUN_ONCE || undefined,
    // Snapshot the default zoom at creation; later changes to the default only
    // affect new terminals, not this one.
    zoom: usePrefs.getState().terminalZoom,
  };
}

// A no-shell launcher is an app launcher, not a terminal: run it detached (its
// own session) so no tab close or shell exit can take it down, and don't open a
// terminal for it. Shell mode (makeTerminal) is the only path that gets a tab.
/** A launcher that starts a program outside thel instead of a terminal. */
export const isAppLauncher = (l: Launcher) => !!l.command.trim() && l.shell === false;

async function launchDetached(launcher: Launcher, session: SessionCtx) {
  const argv = splitArgs(launcher.command.trim()).map((t) =>
    substituteVars(t, session),
  );
  if (argv.length === 0) return;
  if (session.machine) {
    throw new Error(
      `It starts a program on this computer, so it can't run in a session on ${session.machine}. Turn on "Run in a login shell" to run it there in a terminal.`,
    );
  }
  if (!(await programExists(argv[0]).catch(() => true))) {
    throw new Error(
      `"${argv[0]}" was not found (or is not executable). Use the full path, or enable "Run in a login shell".`,
    );
  }
  await spawnDetached(argv[0], argv.slice(1), session.cwd);
  toast(`Launched ${launcher.name}`);
}

function showLaunchError(launcher: Launcher, e: unknown) {
  useUI.getState().requestConfirm({
    title: `Couldn't start “${launcher.name}”`,
    description: e instanceof Error ? e.message : String(e),
    okOnly: true,
    onConfirm: () => {},
  });
}

/** Refresh a session's git branch/dirty state and repo from its cwd. */
export async function refreshSessionGit(sessionId: string) {
  const store = useSessions.getState();
  const session = store.sessions.find((s) => s.id === sessionId);
  if (!session?.cwd || session.machine) return;
  const info = await gitInfo(session.cwd).catch(() => null);
  store.setSessionGit(sessionId, info?.branch, info?.dirty ?? false, info?.main);
}

/** Mark the sessions whose branch is merged into their repo's default
 * branch, and find their repo's GitHub page. A few git calls per repo,
 * cheap to repeat: each branch is checked again only once it or the default
 * branch moves. */
export async function refreshMerged() {
  const byRepo = new Map<string, Session[]>();
  const merged: Record<string, boolean> = {};
  const github: Record<string, string> = {};
  for (const s of useSessions.getState().sessions) {
    merged[s.id] = false;
    if (!s.repoMain) continue;
    byRepo.set(s.repoMain, [...(byRepo.get(s.repoMain) ?? []), s]);
  }
  await Promise.all(
    [...byRepo].map(async ([repo, list]) => {
      const names = [...new Set(list.flatMap((s) => s.branch ?? []))];
      const [r, url] = await Promise.all([
        branchStates(repo, names).catch(() => null),
        githubUrl(repo).catch(() => null),
      ]);
      for (const s of list) {
        merged[s.id] = !!s.branch && !!r?.states?.[s.branch]?.merged;
        if (url) github[s.id] = url;
      }
    }),
  );
  useSessions.getState().setSessionsMerged(merged);
  useSessions.getState().setSessionsGithub(github);
}

/** Create a session anchored to a directory, with a first terminal. */
export async function createSessionInDir(opts: {
  cwd: string;
  repoRoot?: string;
  // The SSH target of the machine to run it on; absent for this computer.
  machine?: string;
  name?: string;
  launcher?: Launcher;
  // Open the session with this saved layout's panes and launchers.
  layout?: SessionLayout;
  // Run this command line in a Setup tab, for a worktree just created from
  // the main checkout `repo`.
  setup?: { command: string; repo: string };
}) {
  const session = await (opts.layout
    ? createSessionWithLayout({ ...opts, layout: opts.layout })
    : createSessionWithLauncher(opts));
  if (session && opts.setup?.command.trim()) await addSetupTerminal(session, opts.setup);
  return session;
}

// The setup command gets a tab of its own, behind the session's first
// terminal: its output stays readable, and the tab notifies when it is done.
async function addSetupTerminal(session: Session, setup: { command: string; repo: string }) {
  const store = useSessions.getState();
  const live = store.sessions.find((s) => s.id === session.id);
  const pane = live?.groups.find((g) => g.id === live.activeGroupId);
  const launcher: Launcher = {
    id: "setup",
    name: "Setup",
    // Exported, so the shell left open after the command has it too.
    command: `export THEL_REPO_DIR=${shQuote(setup.repo)}; ${setup.command}`,
  };
  try {
    const term = await makeTerminal(launcher, {
      id: session.id,
      name: session.name,
      cwd: session.cwd,
      machine: session.machine,
    });
    store.addTerminal(session.id, term, pane?.id);
    if (pane?.activeTerminalId) store.setActiveTerminal(session.id, pane.activeTerminalId);
  } catch (e) {
    showLaunchError(launcher, e);
  }
}

async function createSessionWithLauncher(opts: {
  cwd: string;
  repoRoot?: string;
  machine?: string;
  name?: string;
  launcher?: Launcher;
}) {
  const store = useSessions.getState();
  const launcher = opts.launcher ?? getDefaultLauncher();
  // A no-shell launcher just launches an app in the chosen dir -- no session,
  // no tab.
  if (isAppLauncher(launcher)) {
    try {
      await launchDetached(launcher, {
        id: "",
        name: opts.name ?? sessionNameForDir(opts.cwd),
        cwd: opts.cwd,
        machine: opts.machine,
      });
    } catch (e) {
      showLaunchError(launcher, e);
    }
    return null;
  }
  // The session must exist first (its id/name feed the placeholders), so a
  // failed launcher rolls it back rather than leaving an empty session.
  const session = store.addSession({
    name: opts.name ?? sessionNameForDir(opts.cwd),
    cwd: opts.cwd,
    repoRoot: opts.repoRoot,
    machine: opts.machine,
  });
  let term: Terminal;
  try {
    term = await makeTerminal(launcher, {
      id: session.id,
      name: session.name,
      cwd: opts.cwd,
      machine: opts.machine,
    });
  } catch (e) {
    useSessions.getState().removeSession(session.id);
    showLaunchError(launcher, e);
    return null;
  }
  store.addTerminal(session.id, term);
  void refreshSessionGit(session.id);
  return session;
}

// A launcher that is gone since the layout was saved becomes a plain shell,
// and one that no longer opens a terminal is left out.
async function createSessionWithLayout(opts: {
  cwd: string;
  repoRoot?: string;
  machine?: string;
  name?: string;
  layout: SessionLayout;
}) {
  const store = useSessions.getState();
  const session = store.addSession({
    name: opts.name ?? sessionNameForDir(opts.cwd),
    cwd: opts.cwd,
    repoRoot: opts.repoRoot,
    machine: opts.machine,
  });
  const ctx = { id: session.id, name: session.name, cwd: opts.cwd, machine: opts.machine };
  const { launchers } = useLaunchers.getState();
  try {
    const panes = await buildLayout(opts.layout, async (name) => {
      const launcher = launchers.find((l) => l.name === name) ?? SHELL_LAUNCHER;
      return isAppLauncher(launcher) ? null : makeTerminal(launcher, ctx);
    });
    store.setSessionPanes(session.id, panes);
  } catch (e) {
    useSessions.getState().removeSession(session.id);
    useUI.getState().requestConfirm({
      title: `Couldn't open the layout “${opts.layout.name}”`,
      description: e instanceof Error ? e.message : String(e),
      okOnly: true,
      onConfirm: () => {},
    });
    return null;
  }
  void refreshSessionGit(session.id);
  return session;
}

/**
 * Where a new terminal in this session should start: where the terminal you
 * were last in has got to, falling back to the session's own directory when
 * nothing can be read (a terminal whose process is gone, or a platform that
 * won't say). The preference pins every new terminal to the session instead.
 */
async function newTerminalCwd(session: Session): Promise<string | undefined> {
  if (usePrefs.getState().newTerminalInSessionDir) return session.cwd;
  const group = session.groups.find((g) => g.id === session.activeGroupId);
  const active = group?.terminals.find((t) => t.id === group.activeTerminalId);
  if (!active || active.exited || active.view) return session.cwd;
  const cwd = await terminalCwd(active.id).catch(() => null);
  return cwd || session.cwd;
}

/** Add a terminal to a session, the active one by default, following the
 * terminal you were last in. Targets the given split group, or the session's
 * active one when omitted. A session given by id is not switched to. */
export async function addTerminal(launcher?: Launcher, groupId?: string, sessionId?: string) {
  const store = useSessions.getState();
  const session = store.sessions.find((s) => s.id === (sessionId ?? store.activeSessionId));
  if (!session) return; // no active session; the UI opens the dialog instead
  const l = launcher ?? getDefaultLauncher();
  const ctx = {
    id: session.id,
    name: session.name,
    cwd: session.cwd,
    machine: session.machine,
    startIn: await newTerminalCwd(session),
  };
  try {
    if (isAppLauncher(l)) {
      await launchDetached(l, ctx);
      return;
    }
    store.addTerminal(session.id, await makeTerminal(l, ctx), groupId, sessionId !== undefined);
  } catch (e) {
    showLaunchError(l, e);
  }
}

const RUN_ONCE = "run-locally";

/** Runs the program `argv` in a new tab named `name`, in a session on this
 * computer: the active one, else another, else a new one in the home folder.
 * The tab is shown, with a shell left in it once the program ends. */
export async function runLocally(name: string, argv: string[]) {
  const launcher: Launcher = { id: RUN_ONCE, name, command: argv.map(shQuote).join(" ") };
  const store = useSessions.getState();
  const active = store.sessions.find((s) => s.id === store.activeSessionId);
  const local = active && !active.machine ? active : store.sessions.find((s) => !s.machine);
  if (!local) {
    await createSessionInDir({ cwd: (await homeDir()) ?? "/", launcher });
    return;
  }
  await addTerminal(launcher, undefined, local.id);
  useSessions.getState().setActiveSession(local.id);
}

/** Split a pane into a new terminal pane in the given direction ("row" = right,
 * "col" = down). Targets the given pane, or the active one when omitted, in a
 * session, the active one by default. A session given by id is not switched
 * to. */
export async function splitPane(
  groupId?: string,
  dir: SplitDir = "row",
  launcher?: Launcher,
  sessionId?: string,
) {
  const store = useSessions.getState();
  const session = store.sessions.find((s) => s.id === (sessionId ?? store.activeSessionId));
  if (!session) return;
  const l = launcher ?? getDefaultLauncher();
  const ctx = {
    id: session.id,
    name: session.name,
    cwd: session.cwd,
    machine: session.machine,
    startIn: await newTerminalCwd(session),
  };
  try {
    if (isAppLauncher(l)) {
      await launchDetached(l, ctx);
      return;
    }
    store.splitGroup(session.id, await makeTerminal(l, ctx), dir, groupId, sessionId !== undefined);
  } catch (e) {
    showLaunchError(l, e);
  }
}
