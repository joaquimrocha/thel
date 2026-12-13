# Notifications

thel raises a notification when a terminal you aren't looking at wants your
attention: it shows an attention dot on the session/tab, adds an entry to the
in-app notifications panel, and (when the window is unfocused) posts a desktop
notification. Which triggers are enabled is controlled in **Settings →
Notifications**.

## `thel notify`

The most reliable way to get notified is to have the program tell thel
explicitly. Run `thel notify` from inside a thel terminal:

```sh
thel notify "build finished"
```

It raises a notification for the terminal it runs in. Attribution is automatic:
thel is already reading that terminal's output, so it knows which one the
message came from. No id or configuration is needed.

Typical uses:

```sh
# Notify when a long build or test run completes.
make && thel notify "build ok" || thel notify "build failed"

# At the end of a script.
./deploy.sh; thel notify "deploy done"
```

With no message it uses a default:

```sh
thel notify
```

### How it works

`thel notify` writes a terminal escape sequence (OSC 9) to its controlling
terminal, which thel turns into a notification. Because of that:

- **It needs a controlling terminal.** It works from interactive shells,
  Makefiles, and `&&`/`;` chains. It does **not** work from a process detached
  from the terminal, such as an agent's completion hook that runs without a TTY.
  For those, have the tool emit the escape itself (see below).
- **A thel window must be attached.** If thel is fully closed, the notification
  has nowhere to go.
- **A focused terminal isn't interrupted.** If you're already looking at the
  terminal (its tab is visible and the window is focused), no notification is
  raised, by design.

The message is stripped of control characters, so it can't inject further
escape sequences into the terminal.

## Escape sequences and the bell

`thel notify` is a convenience wrapper; thel also reacts to notification signals
emitted directly by programs, so anything already using these works too:

- **Terminal bell** (`\a`, `BEL`). A program ringing the bell raises a
  notification once the terminal falls quiet (resident agents ring it
  mid-action, so thel waits for silence).
- **OSC 9** — `ESC ] 9 ; <message> BEL` (what iTerm2 and Claude Code's iTerm2
  channel emit). Carries a message.
- **OSC 777** — `ESC ] 777 ; notify ; <title> ; <body> BEL` (rxvt-style).
- **OSC 99** — `ESC ] 99 ; <metadata> ; <body> BEL` (kitty-style, body only).

`ESC ] 9 ; 4 ; ...` is not a message: it is ConEmu's progress report, which thel
draws as a bar on the tab instead (see below).

Any program that emits one of these gets picked up automatically. For example, a
tool that can run a shell command on completion can do:

```sh
printf '\033]9;task done\007'
```

## Environment

Inside a thel terminal, these are set:

- `THEL=1` — present so scripts can detect they're running in thel.
- `THEL_TERMINAL_ID` — the terminal's id.

## Detecting when an agent is done

Some agents (e.g. Claude Code in a plain terminal) don't emit any signal on
turn completion. As a best-effort fallback, thel watches the terminal's on-screen
activity: while an agent works it animates (a spinner, an elapsed timer), and
when its turn ends the screen goes still. thel notifies on that transition. It is
heuristic and can be turned off under **Settings → Notifications → "An agent
finishes and waits for input"** if it fires at the wrong time. The reliable
alternative is to have the agent run `thel notify` (or emit an OSC 9) when it
finishes.

## Output triggers

**Settings → Notifications → Output triggers** takes a list of regular
expressions (JavaScript syntax), each with an optional name. When a terminal
you are not watching prints a line that matches one, thel notifies with the
name and the line:

| Pattern | Catches |
|---|---|
| `error\|FAILED\|panicked` | a failing build or test run |
| `\(y/n\)\|\[Y/n\]` | a program asking a yes or no question |
| `Listening on` | a dev server that is up |

A line is matched without its colors. An unfinished last line is matched too,
so a prompt waiting for an answer counts. A trigger that fired stays quiet in
that terminal for 5 seconds, so a program repainting the same line notifies
once. Old output replayed when a terminal reattaches does not fire, and a
muted terminal never does.

## Run a command on each notification

**Settings → Notifications → Notification command** runs a shell
command for every notification thel raises, so you can forward it to your
phone or anywhere else. With [ntfy](https://ntfy.sh):

```sh
curl -s -H "Title: $THEL_TITLE" -d "$THEL_BODY" https://ntfy.sh/<long-random-topic>
```

thel runs it with `/bin/sh -c`, with the notification in these variables:

| Variable | Holds |
|---|---|
| `THEL_TITLE` | session › terminal |
| `THEL_BODY` | what happened, or the program's own message |
| `THEL_KIND` | `bell`, `idle` (command finished), `waiting` (agent waiting) or `message` |
| `THEL_SESSION`, `THEL_TERMINAL` | the session and terminal ids |
| `THEL_COUNT` | how many notifications this run stands for |
| `THEL_MACHINE` | the SSH host of a [remote session](remote-machines.md); empty for this computer |
| `THEL_URL` | the terminal on thel's [browser page](phone.md), while browser access is on and the session is on this computer; unset otherwise |

With browser access on, a tap on the push can open the terminal on your
phone:

```sh
curl -s --max-time 30 -H "Title: $THEL_TITLE" ${THEL_URL:+-H "Click: $THEL_URL"} \
  -d "$THEL_BODY" https://ntfy.sh/<long-random-topic>
```

When it runs:

- **When I'm away** (default): while no thel window is focused, or after a
  number of minutes (default 5) with no key, click or scroll in any of them.
- **Always**: for every notification.

A terminal on screen in a focused window does not notify, since you can see
it. The command also skips a terminal open on thel's
[browser page](phone.md) on any device, since you see it there. The page
lets go of a terminal while it is hidden, such as when the phone locks. With a command set, it starts notifying once you count as away, so an
agent that finishes while you are gone reaches you even if thel stayed in
front. Such a terminal then also gets its attention dot and panel entry, so
you can see on your return what happened.

Notifications that come close together run the command once, with the latest
one and `THEL_COUNT` set, and the command runs at most once every 10 seconds.
**Test** runs it once with sample values and shows its exit status and the
start of its stderr. Real runs discard their output and log a failure to
thel's stderr. A run still going after 60 seconds is killed, along with
anything it started, so give `curl` a `--max-time` below that. On
macOS, an app opened from the Finder gets a short `PATH`, so give programs
outside `/usr/bin` by full path.

Things to know:

- The values come from whatever runs in the terminal. Any text printed there
  can carry a notification escape or set the title, including a file you `cat`
  or a repo's `git log`. thel passes them only as variables (never into the
  command line), removes control characters and cuts each at 1 KiB, so they
  are data, never code. Quote them anyway (`"$THEL_BODY"`), as anything else
  would split or glob them.
- They can hold agent output, paths and repo names, and the service you send
  them to sees them. ntfy has no end-to-end encryption, and a topic on the
  public ntfy.sh server is readable by anyone who knows its name. Pick a long
  random topic, self-host, or send only `$THEL_KIND`. `$THEL_URL` holds this
  machine's Tailscale name.
- It needs a thel window open and the computer awake. The window is what
  detects notifications, so with every window closed nothing runs, not even
  for `thel notify`.

## Muting a terminal

A terminal that keeps crying wolf (a slow compile, a chatty log) can be muted
from its tab's right-click menu, the way you mute a browser tab. A muted
terminal raises nothing at all: no attention dot, no panel entry, no desktop
notification. Its tab shows a crossed-out bell; click it to unmute. The setting
is per terminal and survives a restart.

## Progress reports

Programs that know how far along they are (flatpak, systemd, and anything else
speaking ConEmu's convention) can say so with `ESC ] 9 ; 4 ; <state> ; <value>
BEL`, the same sequence Windows Terminal and Ptyxis show. thel draws it as a
bar along the bottom of the terminal's tab, so a background job's progress is
visible without switching to it.

- `state` 0 clears the bar, 1 sets it to `value` percent, 2 (error) and 4
  (paused) also carry a percentage, and 3 is an indeterminate bar.

```sh
printf '\033]9;4;1;40\007'   # 40%
printf '\033]9;4;0\007'      # done
```
