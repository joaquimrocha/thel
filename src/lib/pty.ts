import { invoke, Channel } from "@tauri-apps/api/core";

export type TermMsg =
  | { kind: "data"; data: string }
  | { kind: "busy"; busy: boolean }
  | { kind: "notify"; message: string }
  // The TCP listeners in the terminal's process tree, pushed when they change.
  | { kind: "ports"; ports: ListenPort[] }
  // The terminal has run nothing but its shell for a while, or stopped doing so.
  | { kind: "idle"; idle: boolean }
  // The Claude Code conversation in the terminal, from `thel hook claude`.
  | { kind: "agentsession"; agent: string; session: string; source: string }
  | { kind: "exit"; code: number | null };

export interface CreateOpts {
  id: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
  cols: number;
  rows: number;
  // What a reattach replays: the scrollback and screen (the default), or only
  // the title, for a listener that never draws the terminal.
  replay?: "screen" | "title";
  // Lines of scrollback this client keeps, so the daemon keeps as many for a
  // reattach. Left out by a client that draws nothing.
  scrollback?: number;
}

// The terminal commands run off the main thread, so two calls for one
// terminal can finish in either order. Input typed before the daemon knows the
// terminal would be lost, and a detach racing a remount's reattach would cut
// its output. Each terminal's calls therefore run one after another.
const queues = new Map<string, Promise<unknown>>();

/** Runs `call` once every earlier call queued for terminal `id` settled. */
function inOrder<T>(id: string, call: () => Promise<T>): Promise<T> {
  const run = (queues.get(id) ?? Promise.resolve()).then(call);
  const tail = run.catch(() => {});
  queues.set(id, tail);
  void tail.then(() => {
    if (queues.get(id) === tail) queues.delete(id);
  });
  return run;
}

/** Spawn a PTY-backed session. `onMsg` receives streamed output and the exit. */
export function createSession(opts: CreateOpts, onMsg: (m: TermMsg) => void) {
  const onData = new Channel<TermMsg>();
  onData.onmessage = onMsg;
  return inOrder(opts.id, () => invoke<void>("create_session", { opts, onData }));
}

export const writeSession = (id: string, data: string) =>
  inOrder(id, () => invoke<void>("write_session", { id, data }));

export const resizeSession = (id: string, cols: number, rows: number) =>
  inOrder(id, () => invoke<void>("resize_session", { id, cols, rows }));

// Terminals this window handed to another window. Attachments are keyed by
// terminal id across all windows of the app, so a detach from this window's
// late unmount would cut off the new owner.
const handedOff = new Set<string>();

export const closeSession = (id: string) =>
  handedOff.has(id)
    ? Promise.resolve()
    : inOrder(id, () => invoke<void>("close_session", { id }));

/** Detach a terminal for good from this window, so another window can attach
 * it. Later closeSession calls for it from this window do nothing, until
 * reclaimTerminal. */
export function handOffTerminal(id: string): Promise<void> {
  const done = closeSession(id);
  handedOff.add(id);
  return done;
}

/** Undo handOffTerminal: the terminal came back to this window. */
export const reclaimTerminal = (id: string) => handedOff.delete(id);

export interface TerminalStatus {
  // A foreground command is running (vs an idle shell).
  busy: boolean;
  // The program exited. Exit is normally delivered on the channel; this is the
  // polled fallback.
  dead: boolean;
  code: number | null;
}

/** The ones among `ids` the daemon is running. The rest would start a new
 * process on attach. Empty when the daemon can't be reached. */
/** Whether Antigravity's plugins folder links to thel's agy plugin. */
export const agyPlugin = () => invoke<boolean>("agy_plugin");
/** Adds or removes that link. Rejects with a message when something thel
 * did not make is in the way. */
export const setAgyPlugin = (on: boolean) => invoke<void>("set_agy_plugin", { on });

export const liveTerminals = (ids: string[]) => invoke<string[]>("live_terminals", { ids });

export const terminalStatus = (id: string) =>
  invoke<TerminalStatus>("terminal_status", { id });

/** True if a foreground command is running in the terminal (vs an idle shell). */
export const terminalBusy = (id: string) =>
  terminalStatus(id).then((s) => s.busy);

export interface TerminalUsage {
  // Cumulative CPU seconds of the terminal's whole process tree, not a rate:
  // two samples make a percentage.
  cpuSeconds: number;
  rssBytes: number;
  // What the tree listens on. Absent from a daemon older than this field.
  ports?: ListenPort[];
}

/** A TCP port in the LISTEN state in a terminal's process tree, and the
 * process holding it. */
export interface ListenPort {
  port: number;
  pid: number;
  // Process name, e.g. "node".
  name: string;
}

/** Resource use per terminal, sampled on demand. Ids whose process is gone are
 * absent from the result. */
export const sessionUsage = (ids: string[]) =>
  invoke<Record<string, TerminalUsage>>("session_usage", { ids });

/** SIGTERM to `pid`, which must still listen on a port in `terminalId`'s tree;
 * rejects with a message otherwise. */
export const stopPortProcess = (terminalId: string, pid: number) =>
  invoke<void>("stop_port_process", { terminal: terminalId, pid });

/** Permanently destroy a terminal (kills its process; the user closed the tab). */
export const killTerminalWindow = (id: string) =>
  inOrder(id, () => invoke<void>("kill_terminal_window", { id }));

/** Launch a command detached in its own session, fire-and-forget -- for
 * no-shell "app" launchers, which aren't terminals and must outlive any tab. */
export const spawnDetached = (command: string, args: string[], cwd?: string) =>
  invoke<void>("spawn_detached", { command, args, cwd });

/** Probe the session daemon at startup: "ok" | "skew" (incompatible version
 * running) | "none". */
export const checkDaemon = () =>
  invoke<"ok" | "skew" | "none">("check_daemon");

/** Kill an incompatible daemon so the current build starts a fresh one. Ends the
 * sessions the old daemon was hosting. */
export const restartDaemon = () => invoke<void>("restart_daemon");

/** Open an http(s) URL in the system browser (webview window.open is a no-op). */
export const openUrl = (url: string) => invoke<void>("open_url", { url });

export const defaultShell = () => invoke<string>("default_shell");

export const homeDir = () => invoke<string | null>("home_dir");

/** True if the path exists and is a directory. */
/** Where a terminal's shell currently is; null when the OS won't say. */
export const terminalCwd = (id: string) =>
  invoke<string | null>("terminal_cwd", { id });

/** The folder terminal `id` is in now, or null when the daemon can't say
 * within `ms`, so a daemon that never answers can't hang the caller. */
export const terminalCwdWithin = (id: string, ms = 500) =>
  Promise.race([
    terminalCwd(id).catch(() => null),
    new Promise<null>((done) => setTimeout(() => done(null), ms)),
  ]);

export const dirExists = (path: string) =>
  invoke<boolean>("dir_exists", { path });

/** True if a program is spawnable (PATH lookup for bare names). */
export const programExists = (name: string) =>
  invoke<boolean>("program_exists", { name });

/** Subdirectory completions for a partial absolute path (shell Tab style). */
export const completeDir = (input: string) =>
  invoke<string[]>("complete_dir", { input });

export interface FontConfig {
  family: string;
  size_pt: number | null;
}

export const monospaceFont = () =>
  invoke<FontConfig | null>("monospace_font");
