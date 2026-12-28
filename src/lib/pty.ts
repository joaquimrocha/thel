import { invoke, Channel } from "@tauri-apps/api/core";

export type TermMsg =
  | { kind: "data"; data: string }
  | { kind: "busy"; busy: boolean }
  // `event` is "finished" or "asking" when an agent's hook sent it, else "".
  | { kind: "notify"; message: string; event?: string }
  // The TCP listeners in the terminal's process tree, pushed when they change.
  | { kind: "ports"; ports: ListenPort[] }
  // The terminal has run nothing but its shell for a while, or stopped doing so.
  | { kind: "idle"; idle: boolean }
  // Whether the terminal has this window's size, or another screen's, such
  // as the browser page's.
  | { kind: "fit"; fits: boolean }
  | { kind: "exit"; code: number | null }
  // The link to the terminal's machine broke; it may still run there.
  | { kind: "lost" };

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

let machineOf: (id: string) => string | undefined = () => undefined;

/** Tells this module which machine runs terminal `id`: the SSH target of its
 * session's machine, or undefined for this computer. Every call below sends
 * it, so a remote terminal's input and queries reach that machine's daemon. */
export function setMachineLookup(lookup: (id: string) => string | undefined) {
  machineOf = lookup;
}

/** `ids` split by the machine that runs them; undefined is this computer. */
function byMachine(ids: string[]): Map<string | undefined, string[]> {
  const out = new Map<string | undefined, string[]>([[undefined, []]]);
  for (const id of ids) {
    const m = machineOf(id);
    out.set(m, [...(out.get(m) ?? []), id]);
  }
  return out;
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
  const machine = machineOf(opts.id);
  return inOrder(opts.id, () =>
    invoke<void>("create_session", { opts: { ...opts, machine }, onData }),
  );
}

export function writeSession(id: string, data: string) {
  const machine = machineOf(id);
  return inOrder(id, () => invoke<void>("write_session", { id, data, machine }));
}

/** Gives terminal `id` this window's size again, as typing in it would. */
export function claimSize(id: string) {
  const machine = machineOf(id);
  return inOrder(id, () => invoke<void>("use_session_size", { id, machine }));
}

export function resizeSession(id: string, cols: number, rows: number) {
  const machine = machineOf(id);
  return inOrder(id, () => invoke<void>("resize_session", { id, cols, rows, machine }));
}

// Terminals this window handed to another window. Attachments are keyed by
// terminal id across all windows of the app, so a detach from this window's
// late unmount would cut off the new owner.
const handedOff = new Set<string>();

export function closeSession(id: string) {
  if (handedOff.has(id)) return Promise.resolve();
  const machine = machineOf(id);
  return inOrder(id, () => invoke<void>("close_session", { id, machine }));
}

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

/** Whether Antigravity's plugins folder links to thel's agy plugin. */
export const agyPlugin = () => invoke<boolean>("agy_plugin");
/** Adds or removes that link. Rejects with a message when something thel
 * did not make is in the way. */
export const setAgyPlugin = (on: boolean) => invoke<void>("set_agy_plugin", { on });

/** The ones among `ids` the daemon is running. The rest would start a new
 * process on attach. Every remote terminal counts as running: only an open
 * connects to a machine, and opening one that still runs there reattaches. */
export async function liveTerminals(ids: string[]): Promise<string[]> {
  const parts = byMachine(ids);
  const local = await invoke<string[]>("live_terminals", { ids: parts.get(undefined) });
  return [...local, ...[...parts].flatMap(([m, list]) => (m ? list : []))];
}

/** The ones among `ids` that `machine`'s daemon runs. Rejects unless this
 * window is connected to that machine. */
export const liveOn = (machine: string, ids: string[]) =>
  invoke<string[]>("live_terminals", { ids, machine });

export const terminalStatus = (id: string) =>
  invoke<TerminalStatus>("terminal_status", { id, machine: machineOf(id) });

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
export async function sessionUsage(ids: string[]): Promise<Record<string, TerminalUsage>> {
  const parts = await Promise.all(
    [...byMachine(ids)].map(([machine, list]) => {
      const ask = invoke<Record<string, TerminalUsage>>("session_usage", { ids: list, machine });
      return machine ? ask.catch(() => ({})) : ask;
    }),
  );
  return Object.assign({}, ...parts);
}

/** SIGTERM to `pid`, which must still listen on a port in `terminalId`'s tree;
 * rejects with a message otherwise. */
export const stopPortProcess = (terminalId: string, pid: number) =>
  invoke<void>("stop_port_process", { terminal: terminalId, pid, machine: machineOf(terminalId) });

/** Permanently destroy a terminal (kills its process; the user closed the tab). */
export function killTerminalWindow(id: string) {
  const machine = machineOf(id);
  return inOrder(id, () => invoke<void>("kill_terminal_window", { id, machine }));
}

/** Launch a command detached in its own session, fire-and-forget -- for
 * no-shell "app" launchers, which aren't terminals and must outlive any tab. */
export const spawnDetached = (command: string, args: string[], cwd?: string) =>
  invoke<void>("spawn_detached", { command, args, cwd });

/** Connects to the machine at SSH target `target` unless connected already.
 * Resolves to the thel version there; rejects with why it could not. */
export const connectMachine = (target: string) => invoke<string>("connect_machine", { target });

/** The thel version on machine `target` and on this computer, reached over
 * SSH through a shared connection if one is open. Rejects with what went
 * wrong. */
export const testMachine = (target: string) => invoke<{ there: string; here: string }>("test_machine", { target });

/** thel's own key for a machine, and the command that puts it there. */
export interface KeySetup {
  key: string;
  /** Program and arguments, to run in a terminal where ssh can ask the user. */
  command: string[];
}

/** Makes thel's own SSH key for `target`, unless it has one, and says how to
 * install it there. thel uses it for that machine from then on. */
export const machineKeySetup = (target: string) => invoke<KeySetup>("machine_key_setup", { target });

/** The key thel logs in to a machine with: what ssh picks from the user's
 * config and agent, thel's own key, or a key file. */
export type KeyChoice = { kind: "ssh" } | { kind: "own" } | { kind: "file"; path: string };

/** How thel logs in to a machine: the key, the port (null for ssh's), whether
 * to reuse `~/.ssh/config`'s ControlPath, extra environment variables for
 * terminals opened there, and whether thel's own key for it exists. */
export const machineSsh = (target: string) =>
  invoke<{
    key: KeyChoice;
    port: number | null;
    useSshControlPath: boolean;
    env: Record<string, string>;
    own: boolean;
  }>("machine_ssh", { target });

/** Makes thel log in to `target` this way from now on. Rejects when a key
 * file does not exist or an environment variable name is invalid. */
export const setMachineSsh = (
  target: string,
  settings: { key: KeyChoice; port: number | null; useSshControlPath: boolean; env: Record<string, string> },
) => invoke<void>("set_machine_ssh", { target, settings });

/** A key pair in the user's ~/.ssh. */
export interface SshKey {
  /** The private half. */
  path: string;
  /** Its type, as in the public half: ssh-ed25519, sk-ssh-ed25519@openssh.com… */
  kind: string;
  comment: string;
  /** A security key, which needs a touch on each login. */
  touch: boolean;
}

/** The key pairs in ~/.ssh. */
export const sshKeys = () => invoke<SshKey[]>("ssh_keys");

/** A computer on the tailnet that could run thel. */
export interface TailnetMachine {
  /** Its MagicDNS name, which ssh takes as a host. */
  host: string;
  name: string;
  os: string;
  online: boolean;
}

/** The tailnet's Linux and macOS computers but this one, online first.
 * Rejects when Tailscale is missing or not connected. */
export const tailnetMachines = () => invoke<TailnetMachine[]>("tailnet_machines");

/** What a window finds out about the session daemon when it starts. */
export interface DaemonHealth {
  /** "none": nothing runs yet. "confirm": it hands its terminals over to `exe`
   * once the user agrees. "skew": it can only be restarted. "newer": the same,
   * but updating this thel would keep the terminals. */
  state: "ok" | "none" | "confirm" | "skew" | "newer";
  exe: string | null;
  /** Why it did not hand over. */
  error: string | null;
  /** The daemon works with this build as it is. */
  usable: boolean;
  build: string;
}

/** Look at the session daemon at startup. An older one hands its terminals over
 * to this build where it can do so without asking. */
export const checkDaemon = () => invoke<DaemonHealth>("check_daemon");

/** Have the daemon hand its terminals over to `exe`, as checkDaemon named it. */
export const handOffDaemon = (exe: string) => invoke<void>("hand_off_daemon", { exe });

/** Kill an incompatible daemon so the current build starts a fresh one. Ends the
 * sessions the old daemon was hosting. */
export const restartDaemon = () => invoke<void>("restart_daemon");

/** Open an http(s) URL in the system browser (webview window.open is a no-op). */
export const openUrl = (url: string) => invoke<void>("open_url", { url });

export const defaultShell = () => invoke<string>("default_shell");

export const homeDir = () => invoke<string | null>("home_dir");

/** Where a terminal's shell currently is; null when the OS won't say. */
export const terminalCwd = (id: string) =>
  invoke<string | null>("terminal_cwd", { id, machine: machineOf(id) });

/** The folder terminal `id` is in now, or null when the daemon can't say
 * within `ms`, so a daemon that never answers can't hang the caller. */
export const terminalCwdWithin = (id: string, ms = 500) =>
  Promise.race([
    terminalCwd(id).catch(() => null),
    new Promise<null>((done) => setTimeout(() => done(null), ms)),
  ]);

/** True if the path exists and is a directory. */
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
