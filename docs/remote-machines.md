# Remote machines (design)

Status: steps 1 to 6 built (see Steps). Tried from Linux to a Mac over
Tailscale.

## Setting up a machine

thel reaches the other computer with your own `ssh`, so a machine is any
host `ssh` can log in to.

1. On the other computer, allow SSH logins. On a Mac: System Settings >
   General > Sharing > **Remote Login**.
2. Install thel there, with the same daemon version as this one (the same
   release always has it). It must be
   in `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` or
   `/Applications/thel.app/Contents/MacOS`, or on the PATH of a
   non-interactive SSH shell.
3. In **Settings > Machines**, add the host, the same name you give `ssh`.
   With Tailscale, **From tailnet** lists its Linux and Mac computers and
   puts the one you pick in the field. ssh logs in with your user name
   here, so put another in front (`user@host`) if it differs there.
4. Press **Test connection**. When it fails, a line under ssh's message
   says what to do next.

thel's logins can't ask anything: no password, passphrase, touch or "trust
this host?". **SSH setup**, in the machine's menu or beside the hint after
a failed test, sets how thel logs in:

- **Port**, when not the one in `~/.ssh/config` or 22.
- **Your SSH setup**: the key `ssh <host>` picks from `~/.ssh/config` and
  the agent. The default. Turning on **Use your SSH config's shared
  connection** makes thel pass `-o ControlMaster=no` and
  `-o PreferredAuthentications=none` instead of its own `ControlPath`, so
  `ssh` only reuses an already-open `ControlMaster` from `~/.ssh/config`
  (useful when fresh logins need a security key touch or prompt). Your
  host entry needs `ControlMaster`/`ControlPath` in `~/.ssh/config`, and
  you log in once with `ssh` first. While that connection is open, thel
  (and anything driving it) can open terminals there without another
  touch; when it closes, thel loses the machine until you log in again.
  thel never creates or closes your control socket (use `ssh -O exit
  <host>` if a network drop leaves it stuck).
- **A key of yours**: one ssh would not pick on its own, typed, browsed
  for, or picked from **Your keys**, the pairs in `~/.ssh`. thel passes it
  with `-i` and `IdentitiesOnly`. It needs no passphrase, or is in the
  agent. A security key needs a touch, so it can't work.
- **thel's own key**, with **Set up key**: for a key that works only with
  a prompt or a touch.
- **Environment**: extra variables for the terminals this computer opens
  on that machine, sent in thel's own message to the daemon there, not
  with SSH `SetEnv`. Values are taken as written: `$PATH` or `~` is not
  expanded. Terminals started there another way, by `thel` there, `thel
  attach` or the browser page, don't get them. `THEL` and `THEL_*` are
  reserved.

A port, key, or shared-connection change stops thel's own shared SSH
connection to the host from taking new logins; sessions already open keep
theirs. Changing only environment variables leaves the shared connection
alone and applies to new terminals. The settings (including environment
variable values, stored unencrypted) live in thel's config folder
(`machine-keys/<host>.json`).

Set up key makes a key for thel alone, with no passphrase, in thel's config folder
(`machine-keys/<host>`), and opens a terminal tab here that adds it to the
machine's `~/.ssh/authorized_keys`. In that tab ssh asks what it needs,
once. thel then uses this key for that host, and nothing else changes in
`~/.ssh`.

On the machine the key can only start `thel bridge`, with no forwarding
and no terminal of its own (`restrict,command=...`). Whoever can read the
key file can still open thel terminals there, which are full shells.
Removing the machine from Settings leaves the key; delete the file and
its line in `authorized_keys` to drop it.

To check a login by hand, as thel makes it:

```sh
ssh -o ControlPath=none -o BatchMode=yes -o RemoteCommand=none <host> true && echo ok
```

`ControlPath=none` makes it a fresh login, as thel makes by default;
without it, a connection you already have open can pass the check for you
(which is what **Use your SSH config's shared connection** relies on).
This does not work with a key from Set up key, which runs only the bridge.

## Goal

From the thel window on one computer (e.g. Linux), open and use sessions
that run on another computer (e.g. a Mac) next to the local ones: same
sidebar, tabs, busy state, notifications, ports and usage. Sessions on the
remote machine keep running when the window closes, the network drops, or
the laptop sleeps, as local sessions do today.

Non-goals for the first version:

- Remote git, worktrees, path completion and file drops (see the table
  below: hidden for remote sessions at first).
- Windows, which has no daemon.
- Anything that listens on a network port. SSH is the only way in.

## Prior art

Herdr, WezTerm and Zed all do the same thing: SSH is only the pipe and the
login, and the state lives in the tool's own server on the remote machine.

| | Herdr | WezTerm SSH domains | Zed remote |
|---|---|---|---|
| Remote side | herdr server owns the panes | `wezterm-mux-server` | headless Zed server |
| Pipe | OpenSSH, private control socket per attach, keepalives | SSH to the mux's Unix socket | `ssh` ControlMaster, proxy mode starts or reattaches the daemon |
| Install | uses a compatible binary on the remote PATH, else copies or downloads one, only after asking | by hand | downloads on the remote, or uploads over SSH |
| Versions | capabilities, not equal versions; never restarts the server on a version difference alone | must match | must match |
| Network drop | retry with backoff up to 2 min, last state stays visible but dimmed | reattach | reattach |

Herdr's "saved machines" mode is the closest to this design: machines in
the background send only agent states and notifications, not their screens.

Sources: <https://herdr.dev/docs/persistence-remote/>,
<https://herdr.dev/docs/connecting-machines/>,
<https://wezterm.org/multiplexing.html>,
<https://zed.dev/docs/remote-development>.

## Why it fits thel

The daemon ([daemon.md](daemon.md)) already owns everything that makes a
session persistent, and most of what the sidebar shows:

- opening, typing, resizing, detaching, killing and reattaching with replay;
- busy, idle, listening ports, CPU and memory usage, cwd, stopping a
  listener;
- `thel notify` forwarding, agent-session events, the session CLI and its
  approvals.

It runs on macOS. What is missing is a way to reach a daemon that is not on
this machine's Unix socket, and a GUI that can hold more than one daemon
connection.

## Design

### Transport: `thel bridge` over SSH

```
Linux GUI ──stdin/stdout── ssh mac thel bridge ──Unix socket── Mac daemon
```

- `thel bridge` is a new command of the same binary, listed in `--help` as
  meant for another thel over SSH, so a user can run it by hand when a
  connection fails. It starts the daemon if none runs, as the GUI does
  today, then opens a fresh connection to the socket and copies bytes
  between it and its stdin/stdout. It does not parse frames, so the
  handshake is the GUI's own.
- The GUI starts `ssh -T -o BatchMode=yes -o RemoteCommand=none
  -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -o Compression=yes
  -o ControlMaster=auto -o ControlPath=<private dir>/%C
  -o ControlPersist=60 <host> thel bridge` (or `-o ControlMaster=no
  -o PreferredAuthentications=none` in place of the private `Control*`
  options when **Use your SSH config's shared connection** is enabled).
  The host is anything
  `~/.ssh/config` knows. Auth, keys, jump hosts and known_hosts stay with
  OpenSSH. `BatchMode` means a key that needs a passphrase must be in the
  agent; the error says so.
- The frame protocol stays as it is. A frame stream over a pipe is the same
  as over the socket.
- No agent forwarding, no port forwarding. Nothing is copied to the
  remote, except the public half of thel's own key when the user asks
  for it (Set up key).
- `thel` must be on the remote PATH for a non-interactive SSH shell, which
  may lack the user's usual PATH, so the remote command also looks in
  `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin` and
  `/Applications/thel.app/Contents/MacOS`.
- The Homebrew cask does not install on macOS yet ("Coming soon"), so a
  Mac needs thel built from source until a macOS release exists.
- The hello must be answered within 20 s, which covers the SSH connect
  and starting the remote daemon. A thel too old to know `thel bridge`
  starts its window instead and never answers; the error says so, or shows
  what ssh printed.
- `thel bridge` prints why it is stuck when either side stays quiet for
  8 s: nothing came in over SSH (a shell startup file read the input), or
  the daemon there did not answer. A daemon that takes the bridge's
  connection but does not answer its probe in 5 s makes the bridge exit
  with that message; a second daemon could not take the socket anyway.

### Install and versions

- thel never installs, updates or restarts the remote daemon on its own.
  A missing `thel` shows "Install thel on <host>".
  Copying the local binary across does not work between Linux and macOS.
- The handshake sends the daemon version in `Hello` and the daemon rejects a
  different one. Locally that triggers a handoff or the restart prompt (see
  [daemon.md](daemon.md#updates)).
  Remotely it must not: restarting the remote daemon kills its sessions,
  and the two machines upgrade at different times. First version: on a
  mismatch the machine shows "thel on <host> is version X, this window
  needs Y" and stays disconnected.
- Later, if mismatches turn out common: add a capability list to `Hello`
  and keep old frames working, as Herdr does. Not needed to start.

### GUI: one client per machine

- `DaemonClient` is a single global today (`client_cell()` in
  `daemon.rs`). It becomes a map from machine id to client. The local
  daemon is machine `local` and keeps its current code path.
- Each remote client owns its `ssh` child process, a writer, and a
  `client_read_loop` thread on the child's stdout. The read loop is
  unchanged.
- Every Tauri command that talks to the daemon (`create_session`,
  `write_session`, `resize_session`, `close_session`, `session_usage`,
  `stop_port_process`, `terminal_cwd`, `answer_session`, ...) gets a
  machine argument. Terminal ids are random, so they stay unique without
  a host prefix, but routing goes by machine.
- `SESSION_REPLAY` (the commands replayed on reconnect) becomes per
  machine.

### Data model and UI

- `Session` gets `machine?: string`, the SSH target, absent for local. A
  session lives on one machine; all its terminals run there. Saved with
  the layout as today, so removing a machine from Settings leaves its
  sessions working.
- Machines are a list of SSH targets, shared by every profile, as
  sessions move between profiles. The target is the name: a
  `~/.ssh/config` host is already short. No passwords, ever. A key
  either comes from the user's SSH setup, is a key file picked in SSH
  setup, or is thel's own, made by Set up key, which the machine limits
  to the bridge.
- New session dialog: a machine picker next to the folder field. The
  folder is a full remote path typed as text, or empty for the remote
  home. No completion, browsing or git there.
- Sidebar: a remote session shows the machine under its name. Remote
  sessions get no repo from git, so they never join a local repo group.
- Settings > Machines: add (also from the tailnet's computers), test
  connection, set up a key, remove.
- A remote terminal runs `/bin/sh -c 'exec "$SHELL" -l'` there, since
  this computer's shell path may not exist on the other one.

### Connection loss

- When the bridge dies, or stays silent for 10 s, each terminal routed
  through it gets a `lost` message and the machine's client is dropped.
  A failed open does the same. The machine's sessions stay in the
  sidebar, dimmed, and their panes show "Reconnecting to <host>..." over
  the last screen.
- Retry with backoff: 1 s, doubling, up to 2 min. Coming back online or
  to the window retries at once, and so does "Retry now". Once back, the
  machine's panes and listeners remount and reattach, which replays
  their screens, so nothing new is needed on the daemon.
- For 2 s after a failed connect, other opens to that machine fail at
  once with the same error, so a restore's opens don't each wait out
  their own `ssh`.
- A tab closed while its machine is down is killed on the next connect.
  The window keeps retrying for that even once no session uses the
  machine. The queue is in memory, so quitting thel before then forgets
  those kills.
- On reconnect, terminals the machine no longer runs (it rebooted) wait
  until shown, as after a reboot here.
- A lost link stops the waiting-for-input guess for its terminals, which
  would otherwise read the silence as an agent waiting.
- The bridge stays up while any session of that machine is in the
  window, shown or not, since background sessions still need busy and
  notification events. Unlike Herdr, it does not close when idle.

### Traffic for sessions you are not looking at

Tabs not on screen open with `replay: "title"` and keep getting busy,
idle, ports and notify events. The title mode only skips the scrollback
on attach: the daemon sends every output chunk to every subscriber, so a
background tab streams all its output.

The window needs that output. Its background listener reads the title,
OSC notifications and progress, the bell and OSC 52 clipboard writes
from it, and guesses "waiting" from its bursts.

So the bridge's ssh compresses instead (`Compression=yes`), and every
feature keeps working for background remote tabs. If that is still too
much over a phone hotspot, a "state only" open mode would need the
daemon to report the title, OSC notifications, progress, bell and
clipboard itself, and would drop the waiting guess for those tabs.

### What runs where

| Feature | Today | Remote session, first version |
|---|---|---|
| Terminal I/O, replay, resize | daemon | works |
| Busy, idle, agent state, `thel notify` | daemon | works; notifications show on the local desktop |
| Ports, CPU and memory, stop listener | daemon | works |
| Session CLI (`thel session ...`) and approvals | daemon, approval in the window | works; the approval dialog names the machine |
| cwd | daemon | works |
| Notes | GUI (`read_note`, `write_note`), daemon watch | stay local; notes are about the session, not the files |
| Git branch, merged mark, branch states | GUI (`git::*`) | hidden |
| Worktrees, create folder | GUI (`git::*`) | hidden |
| Folder picker, path completion | GUI (`complete_dir`, `dir_exists`) | typed path, checked on open |
| Drop files into a terminal, paste copied files | GUI paths | disabled (a drop says why); later, copy to a remote temp file as Herdr does |
| Open `localhost:PORT`, `file://` links | GUI (`open_url`) | refused with a message; the panel shows `host:PORT` with no link; later, an `ssh -L` forward on demand |
| Path links in output, Open folder | GUI (editor, file manager) | no path links, no Open folder |
| Launchers | GUI starts them in the local daemon | run on the session's machine; the cwd is a remote path |
| Resource panel | daemon usage | remote sessions under the machine's name |
| Phone and browser pages | GUI web server | shown; terminals attach over SSH, no image upload or new session beside them |

Later versions can move git and path completion behind new daemon
commands, so they work the same for every machine.

### Security

- Nothing new listens anywhere. The remote daemon keeps its 0700 runtime
  dir, 0600 socket and peer uid check; the bridge connects as the SSH
  user, who is the daemon's owner.
- Whoever can SSH into the Mac as that user can already run commands
  there, so the bridge grants nothing new.
- The local GUI trusts output and events from the remote daemon as much
  as from the local one.
- No agent forwarding by default. Users who want git over SSH on the
  remote set it in `~/.ssh/config` themselves.

## Steps

1. `thel bridge`, plus a test that runs the GUI side against
   `sh -c 'thel bridge'` with its own runtime dir (no real SSH needed).
2. Per-machine clients in `daemon.rs` and the machine argument on the
   Tauri commands. No UI yet; existing tests must pass unchanged.
3. `Session.machine`, persistence, Settings > Machines, the picker in the
   new session dialog, sidebar label and grouping. Playwright tests on
   the mock backend with a fake second machine.
4. Disconnect, dim, backoff, reconnect. A test that kills the bridge.
5. Hide the GUI-local features for remote sessions (the table above).
6. Measure background traffic; add the state-only open mode if needed.

Gaps left by step 5, to close in later steps:

- `thel session`, its approvals and session notes stay with this
  machine's daemon. A remote client sends no session replay and drops
  those events. `thel notify` in a remote terminal does reach the window,
  as an event of that terminal.
- Agent plugin placeholders are not filled in for remote terminals: the
  plugin files are on this machine.
- Each remote query (busy, usage, cwd, stop a listener) runs its own
  `ssh ... thel bridge` over the shared SSH connection, and only while the
  machine is connected.
- Kills queued for a machine that is down are lost if thel quits before
  it is back.
- On restore, every remote terminal counts as running, so its background
  listener connects at once. A machine that is down leaves those terminals
  without events until step 4 retries.
- If the remote daemon restarted, every remote terminal starts its
  launcher again at restore, where local ones stay dormant until shown.
- `thel session` does not list remote sessions.
- A drop is noticed after 10 s without word from the machine. The window
  asks it something every 5 s, so a live link is never that quiet. Input
  typed in those 10 s may be lost: nothing tells whether it arrived, and
  sending it again could run a command twice.
- App launchers (no login shell) refuse to run in a remote session.

## Decisions

- Launchers follow the session: they run on the machine of the session
  they start in, and their folder is a path on that machine.
- Versions: same daemon version, as locally. No capability list until
  mismatches turn out common.
- The Mac's own thel window and another machine's window may show the
  same Mac sessions at once. The daemon already supports several clients
  per tab (size and query-reply rules in [daemon.md](daemon.md)). Step 1
  adds a test for two clients on one tab through the bridge.
