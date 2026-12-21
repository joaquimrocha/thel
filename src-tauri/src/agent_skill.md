---
name: thel
description: Drive the thel terminal app from inside one of its terminals (THEL=1 is set). Use to open sessions or terminals beside yourself (a dev server, a test watcher, a second agent), type into them, read their screens, wait for them to finish, keep notes on a session, or notify the user.
---

# thel

You run in a terminal of thel, a terminal app for long-running sessions and
coding agents. A session is a sidebar entry with a folder and one or more
terminals. `$THEL_TERMINAL_ID` is the id of the terminal you run in. Run
thel's CLI as `__THEL__`.

## Sessions and terminals

```sh
__THEL__ session new [-n NAME] [-c DIR] [-- CMD [ARG...]]      # prints the terminal id
__THEL__ session terminal [-t SESSION] [-c DIR] [-- CMD [ARG...]]
__THEL__ session list
__THEL__ session send-keys -t TERMINAL [-l] KEY...
__THEL__ session read -t TERMINAL [-n LINES]
__THEL__ session wait -t TERMINAL [--idle SECS] [--timeout SECS]
__THEL__ session close -t TERMINAL
__THEL__ session close-session [-t SESSION]
__THEL__ session note [-t SESSION] [-w | -a [TEXT...]]
```

- `new` opens a session; `terminal` opens a terminal in one (default: yours).
  Both start CMD, or a shell, and print the new terminal's id. They open in
  the background, so the user's view does not change.
- `send-keys` types text and key names: `Enter`, `Tab`, `Escape`, `BSpace`,
  `Space`, `Up`, `Down`, `Left`, `Right`, `Home`, `End`, `C-<letter>`,
  `M-<char>`. End a command with `Enter`.
- `read` prints the screen, or its last LINES lines.
- `wait` returns once the terminal printed nothing for `--idle` seconds
  (default 5) and prints `idle`, or prints `exited CODE` when it ended. Quiet
  is not done: a program that stops to ask a question looks the same, so
  `read` the screen after.
- `note` prints the session's notes; `-a TEXT` adds lines, `-w` replaces
  them with stdin. The user sees notes in the session's notes panel.
- Every command takes `--json`, before any KEY, TEXT or CMD: `new` and
  `terminal` print `{"terminal": ID}`, `read` `{"text": ...}`, `wait`
  `{"state": "idle"}` or `{"state": "exited", "code": N}`, `note`
  `{"note": ...}`, and the rest `{}`. `list` prints
  `[{"id", "name", "terminals": [{"id", "state", "title", "busy"}]}]`. `busy`
  is true while a shell runs a command, also one that waits for input. It is
  always false in a terminal started as `new -- claude`; use `wait` there.
  From a sandbox, `title` is null for terminals but your own; `list -a` asks
  the user to show them all. Errors stay plain text on stderr, with a nonzero
  exit code.
- `close` and `close-session` always wait for the user's yes in the window.

Example: ask a second agent for a review.

```sh
id=$(__THEL__ session new -n reviewer -- claude)
__THEL__ session send-keys -t "$id" "review the diff on this branch" Enter
__THEL__ session wait -t "$id" --idle 15
__THEL__ session read -t "$id" -n 80
```

## Notifications

`__THEL__ notify [MESSAGE]` posts a notification for your terminal, also when
the window is in the background. Use it when a long task ends.

## When a command fails

- "thel session is off": the user must turn on **Let programs in terminals use
  `thel session`** in Settings > Sessions. Tell them; don't retry.
- A request that waits: from a sandboxed process, thel asks the user to allow
  it in the window. Say so and wait; don't retry in a loop. A denied request
  fails at once for a while after.
- Run `__THEL__ session --help` for the full reference.
