<img src="src-tauri/icons/128x128@2x.png" alt="thel" width="96" />

# thel

The terminal app built for AI coding agents and other long-running sessions. thel
keeps each session alive in the background and can anchor it to its own git
worktree, so you can run a fleet of them at once and tell at a glance which one
needs you.

> **Beta.** thel runs on Linux and macOS. Windows is still a goal, but the
> session daemon that owns every terminal has no port for it yet, so terminals
> don't open there.

## Install

Homebrew on macOS and Linux:

```sh
brew install --cask joaquimrocha/tap/thel
```

On macOS the app is unsigned, so it needs one `xattr` command after installing.
See [docs/install.md](docs/install.md) for that step and for direct downloads.

## Screenshots

|  |  |
| :--: | :--: |
| <img src="docs/screenshots/split-panes.png" alt="Split panes with a coding agent and a shell" width="100%"><br>**Split panes:** a coding agent beside a shell | <img src="docs/screenshots/command-palette.png" alt="Command palette" width="100%"><br>**Command palette:** jump to any session or launcher |
| <img src="docs/screenshots/new-session-worktree.png" alt="New session on a git worktree" width="100%"><br>**Git worktrees:** anchor a session to a new worktree | <img src="docs/screenshots/launchers.png" alt="Launcher editor" width="100%"><br>**Launchers:** saved commands with session variables |
| <img src="docs/screenshots/profiles.png" alt="Profiles settings" width="100%"><br>**Profiles:** separate windows, each with its own accent | <img src="docs/screenshots/notifications.png" alt="Notifications panel" width="100%"><br>**Notifications:** activity in terminals you weren't watching |
| <img src="docs/screenshots/grouped-sessions.png" alt="Sessions grouped by repo" width="100%"><br>**Grouped by repo:** each project's worktrees under one heading | |

## Features

- **Persistent sessions.** A built-in background daemon owns the PTYs and an
  authoritative terminal emulator per tab, so your terminals survive closing or
  restarting the app and reattach with their screen restored. Turn background
  sessions off and a window's terminals stop with it instead.
- **Worktree-aware sessions.** Anchor a session to a folder or git worktree, or
  create a new worktree right from the New Session dialog. It brings the base
  branch up to date from the remote first, fast-forwarding it where it is
  checked out when that checkout has no changes.
  Give it a GitHub pull request's number or URL and the session opens on
  that PR's code.
- **Worktree cleanup.** Worktrees… in a session's menu lists the repo's
  linked worktrees and says which have a session, which have uncommitted
  changes and which are unused, and whether each branch is merged into the
  default branch (merge, squash or rebase) or how far ahead and behind it is.
  The sidebar marks a session whose branch is merged. One button removes
  every unused worktree, another the merged ones with their branches,
  after asking. A worktree with changes asks first. Other removals keep
  the branch.
- **Worktree setup command.** Give a repo a setup command under Options in
  New Session, like `pnpm install && cp $THEL_REPO_DIR/.env .`, and every
  new worktree of that repo runs it in a Setup tab beside its first
  terminal. `$THEL_REPO_DIR` is the repo's main checkout. The tab notifies
  when the command is done.
- **A port per session.** Every session gets a block of 10 TCP ports no
  other session of the window has, and its terminals see the first one as
  `$THEL_PORT` (3100, 3110, and so on). Start dev servers with it, or write
  it to `.env` in the setup command, and two worktrees stop fighting over
  port 3000. The session's menu copies it.
- **Splits and tabs.** Divide a session into split panes, each with its own tab
  strip of terminals. Drag tabs to reorder them or move them between panes, and
  drag the line between panes to resize them, or even them all out with a
  shortcut. Arrow-key shortcuts move to the pane on that side or push its
  divider. Panes without focus are dimmed (a setting turns it off), and an
  opt-in setting grows the pane with focus to most of the room, so you can
  keep many agents in view and read the one you are in. Maximize a
  pane to see it alone, flip a split between side by side and stacked, swap a
  pane with the next one, or close every other terminal in a pane, or those to
  its right, from a tab's menu. A shortcut reopens the last terminal you closed,
  in the folder it had got to. A new terminal opens wherever the one you were
  last in had got to; a setting pins them to the session's own folder instead.
- **Saved layouts.** Save a session's panes, splits and the launcher of each
  terminal from its sidebar menu, then pick that layout in New Session to
  open another session the same way: an agent beside a dev server and a
  shell, on a new worktree, in one step. New Session starts with the
  layout the last session used, or with the one starred in Settings >
  Sessions, so new sessions can open with another launcher than the one
  `+` uses. Layouts are deleted there too.
- **Status board.** Ctrl+Shift+A (⌘⇧A) shows every session of the window
  in three columns: needs you, working and idle. A card that needs you says
  which terminal asked, what it said and how long ago, and cards show the
  branch and any queued input. Pick a card with the mouse or the arrow keys
  to go to that terminal.
- **Status and notifications.** A live "working" dot while a command runs, and
  auto-detected attention: a finished command (with how long it ran), a bell, a
  coding agent that's done and waiting, or an exit. Raises an in-app dot plus an
  OS banner when the window is unfocused; tune which events notify in settings,
  or mute a noisy terminal from its tab. Opt-in settings flash the terminal on
  a bell and move a session that notifies to the top of the list. Programs
  reporting OSC progress get a bar on their tab.
- **Queued input.** Line up input for a terminal from its tab menu or with
  Ctrl+Alt+Enter (⌘⌥Enter): each line is typed in, with Enter, the next
  time the terminal prints nothing for 3 seconds. One line per quiet spell, so
  a coding agent gets its next task when it finishes the current one. Typing
  in the terminal yourself holds the queue back the same way. A turn the
  queue answers raises no "waiting" alert. The tab shows how many lines are
  waiting. A queue can be held until a time of day, so `continue` goes to an
  agent once its usage limit has reset.
- **First input.** New Session takes a first input, like the task for a
  coding agent. It is queued for the session's first terminal and typed in
  once the program there has started and gone quiet, so a new worktree and
  its agent's task are one step.
- **Output triggers.** Give thel regular expressions in Settings >
  Notifications, like `error|FAILED` or `\(y/n\)`, and a terminal you are
  not watching notifies when it prints a matching line, with that line as
  the message. A prompt that waits without a line break matches too.
- **Resource usage.** One panel shows the CPU, memory and listening ports of
  every active session in the profile, counting everything their terminals
  started.
  Sort by CPU or memory, open a session to see its terminals, and open or
  stop a port's process. The other profiles are in it too, with their totals
  and ports, since their terminals keep running with their window closed.
- **Find in output.** Search a terminal's scrollback forwards and backwards
  without leaving the keyboard, matching case or a regular expression if you
  like. Every match is highlighted and the bar counts them. The bar belongs to
  its tab and is still there, query included, when you come back to it.
- **Type into all panes.** A shortcut sends what you type to every pane of the
  session, with a label on each pane while it is on. Pastes stay in the focused
  pane, and background tabs get nothing.
- **Jump between prompts.** Scroll to the previous or next shell prompt with
  a shortcut, when your shell marks its prompts with OSC 133 (fish does on its
  own; see [docs/shell-integration.md](docs/shell-integration.md) for bash and
  zsh). Other shortcuts jump to the top or bottom of the scrollback.
- **Exit status marks.** When the shell reports how each command ended
  (OSC 133;D), its prompt line gets a green or red mark, and so does its
  spot on the scrollbar, so a failed command is easy to find.
- **Sticky command line.** Scrolled up into a command's output, the pane
  shows that command's prompt line at the top. Click it to scroll to it.
- **Bookmarks.** Bookmark a line from the right-click menu, or the cursor's
  line with a shortcut. It gets a tint and a mark on the scrollbar, and the
  prompt shortcuts stop at it.
- **Keyboard-friendly.** Every major action is reachable from the keyboard,
  through a fuzzy command palette with quick filters or direct shortcuts, and the
  keymap is fully rebindable and persisted. The palette also runs actions and
  finds terminals by their tab name (Ctrl+Alt+F, ⌘⌥F on macOS). A shortcut
  jumps back to the session you were in before, and Ctrl+Alt+1–9 (⌘⌥1–9) to
  a session by its place in the list.
- **Open paths from output.** Ctrl+click (⌘-click on macOS) a path a program
  printed, like `src/app.ts:12`, to open it in the editor command you set in
  Settings, at that line. Without one it opens in the default app. Or press
  Ctrl+Shift+H (⌘⇧H) to label every link and path on screen, and type a label
  to open it, or Shift and the label to copy it.
- **Copy mode.** Select and copy scrollback without touching the mouse: vi-style
  motions (`hjkl`, `w`/`b`, `0`/`$`, `g`/`G`), Space to start the selection, `y`
  to copy. Entered from a find match, it starts with that match selected.
  The find shortcut works inside it too: find the text you see, press Esc,
  and you are back in copy mode on that match, with a selection you had
  started grown to it.
- **Copy all output.** Copy a terminal's whole scrollback from the right-click
  menu or a shortcut, with wrapped lines joined back together. Another item
  copies only the last command's output, when the shell marks its prompts with
  OSC 133.
- **Copy on select.** An opt-in setting copies text as soon as you select it
  with the mouse.
- **Send to another pane.** Right-click a selection to paste it into another
  pane of the session, such as an error into a coding agent. It is pasted, not
  run, and that pane takes focus.
- **Safe paste.** Pasting text with line breaks asks first when the program
  could run it line by line. Programs using bracketed paste are not affected.
  Turn it off in Settings.
- **Session menu.** Duplicate a session into a new one in the same folder, copy
  its path, open its folder in the file manager, or move it to another profile.
  A terminal's tab menu copies or opens the folder that terminal is in now.
- **Colors, font and cursor.** Pick a color scheme (Adwaita or Solarized, light
  or dark, Gruvbox, Nord, Dracula or Tokyo Night), the terminal font family and
  line spacing, a block, bar or underline cursor, blinking or not, and how
  many lines of scrollback to keep. Text colors too close to their
  background are lifted, unless you turn that off. On macOS, Option can
  send Meta for shell and editor keys.
- **Session icons.** Assign custom icons to your sessions to quickly identify
  them at a glance in the sidebar.
- **Repo grouping.** Optionally group the sidebar by git repo: every worktree of
  a repo sits under a header named after its folder, which folds away. Groups
  and sessions outside any repo are peers, so both can be dragged anywhere in
  the list. The move shortcut reorders a grouped session within its group, and
  an ungrouped one anywhere. Toggle it from the sidebar menu at the foot of the
  panel.
- **Inactive sessions.** A session that runs nothing, such as one not shown
  since a reboot, folds into an **Inactive** row at the end of its repo
  group, and into the **Inactive** section at the end of the sidebar, under
  its group's name. Both are shut by default, and so is each group in the
  section; the section's menu expands or collapses them all. A group with
  no active session shows only in that section. **Make inactive** in a session's menu
  ends its programs (asking first while a command runs) and keeps its tabs;
  **Make all inactive** in a repo group's menu does it for the whole group.
  Showing it again starts them, and agents resume their conversations.
- **Session notes.** A markdown scratchpad docked beside each session, with
  tickable checklists. Notes live with the session and go when it does.
  `thel session note` reads and edits them from a terminal.
- **Launchers.** Save the commands you start often (e.g. an AI agent) and pick a
  default. Launchers support session variables (like `__SESSION_DIR__`) and can
  run with or without a login shell.
- **Profiles.** Independent profiles, each in its own window with its own layout
  and accent color.
- **Close all windows.** Ctrl+click (⌘-click) the title bar's Close button,
  or press Ctrl+Shift+Q (⌘⌥Q), to close every profile window at once. One
  answer keeps all their sessions running in the background or stops them,
  and a checkbox per window leaves some open.

## Notifications

thel notices when a terminal wants your attention and tells you: a command
finishing, a bell, a coding agent going quiet while it waits for input, or a
process exiting. Each shows an in-app dot, plus an OS banner that jumps you to
the terminal when the window is unfocused. Pick which events notify in Settings.

Programs can also notify explicitly with `thel notify [message]`:

```sh
make && thel notify "build finished"
```

It's delivered over the session daemon (falling back to a terminal escape), so
it works from shells, Makefiles, `&&` chains, and hooks that run without a
controlling terminal. Point a coding agent's completion hook at it, e.g. Claude
Code in `settings.json`:

```json
{
  "hooks": {
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "thel notify 'Claude is done'" }
        ]
      }
    ]
  }
}
```

Now every finished task pings you in Claude's tab, even in the background. thel
also picks up bells and OSC 9 / 777 / 99 notification escapes from any program.

To get them on your phone, set a command to run on each notification in
Settings > Notifications, such as a `curl` to [ntfy](https://ntfy.sh).

See [docs/notifications.md](docs/notifications.md) for the full details.

## Agent plugins

thel keeps a plugin for Claude Code, Copilot CLI and Antigravity (`agy`) in
its data folder (`$XDG_DATA_HOME/thel`, `~/.local/share/thel`, or on macOS
`~/Library/Application Support/thel`) and rewrites them each time it starts.
Each does two things:

- **Resumes conversations after a restart.** A reboot or a stopped daemon
  ends the programs in your terminals. The plugin's hooks tell thel which
  conversation each launcher's terminal shows, following `/clear`, `/new`
  and `/resume`. When the terminal starts again it resumes that
  conversation in its shell with the same agent, or runs its launcher's
  resume command with `__AGENT_SESSION_ID__` in it. Quitting Claude or
  Copilot yourself forgets the conversation. An agent run from inside
  another one, such as `claude -p`, is ignored.
- **Teaches the agent thel's CLI**, with a `thel` skill: opening sessions
  and terminals, typing into and reading them, waiting on them, session
  notes and `thel notify`.

| Agent | How it loads the plugin |
|---|---|
| Claude Code | `--plugin-dir`, for that run only |
| Copilot CLI | `--plugin-dir`, for that run only |
| Antigravity | Settings > Sessions > Add thel's plugin to Antigravity links it into `~/.gemini/config/plugins/thel`. agy has no per-run flag. |

thel's terminals put `claude` and `copilot` shims first on `PATH` that add
the flag, so a `claude` you type gets the plugin. A shell startup file that
puts its own folders before them, such as `~/.local/bin`, runs the real
agent without it. For a launcher, name the plugin folder yourself:

```sh
claude --plugin-dir __THEL_CLAUDE_PLUGIN__
copilot --plugin-dir __THEL_COPILOT_PLUGIN__
```

agy has no event for quitting, so a restart resumes its last conversation
even after you quit it, until another agent's conversation replaces it.

## Driving thel from a terminal

A program in a thel terminal, such as a coding agent, can open sessions and
terminals, list them, type into them, read them, wait on them, close them and
edit their notes with `thel session`. That is enough for one agent to drive
another, whichever agents they are:

```sh
id=$(thel session new -n reviewer -- codex)
thel session send-keys -t "$id" "review the diff on this branch" Enter
thel session wait -t "$id" --idle 10
thel session read -t "$id" -n 80
```

It is off until you turn it on in Settings > Sessions, and works only from
inside a thel terminal. On Linux, a sandboxed program's requests wait for you
to allow them in the thel window. On macOS thel is not a sandbox: any program
in a thel terminal can use it. See [docs/session-cli.md](docs/session-cli.md).

### From another terminal or a phone

`thel attach` shows a running thel terminal in the terminal you run it in,
such as an SSH session from your phone, and types into it. The terminal stays
in thel's window too. See [docs/attach.md](docs/attach.md).

**Settings > Remote** serves a page that shows thel's sessions, with their
tabs and splits, in a web browser: on your phone or other devices over
Tailscale, and on this computer, each linked once. See
[docs/phone.md](docs/phone.md). In development, run `pnpm build` once so
`dist/mobile.html` exists, since `tauri dev` serves the page from `dist/`.

## Prerequisites

- Node 18+ and pnpm
- Rust (stable)
- Platform webview/build libraries for Tauri 2. See the
  [Tauri prerequisites guide](https://v2.tauri.app/start/prerequisites/) for
  your OS.

## Develop

```sh
pnpm install
pnpm tauri dev      # launches the desktop app with HMR
```

The frontend has an end-to-end test suite that runs against a mocked Tauri
layer (no backend needed):

```sh
pnpm test           # Playwright e2e
pnpm test:rust      # Rust unit/integration tests
pnpm typecheck
```

## Build

```sh
pnpm tauri build    # produces a platform bundle
```

## Architecture

A single binary runs in two modes. The default invocation boots the Tauri GUI;
re-invoked with a hidden `__daemon` argument it runs the session daemon and
never touches the webview. The daemon owns the PTYs (via `portable-pty`) and a
`vt100` emulator per tab, so a restarted GUI reattaches to still-running shells
by id. Every terminal goes through it, so there is one path to test and one
place where a terminal's life is decided. The app keeps owning sessions,
profiles, and layout, and persists them itself; the daemon is a lean "tab
server".

```
src/                React app (Vite)
  components/        terminal surface, tabs, sidebar, dialogs, command palette
  lib/               Tauri IPC wrappers, git, persistence, activity, shortcuts
  store/             zustand state: sessions, profiles, launchers, prefs, ui
src-tauri/src/
  daemon.rs          the session daemon (PTYs + VTE + reattach over a socket)
  pty.rs             forwards the terminal commands to the daemon
  git.rs             worktree/branch commands
  lib.rs             Tauri command surface + plugin wiring
scripts/             icon generator
tests/               Playwright e2e over a mocked Tauri layer
```


## License

Copyright 2026 Joaquim Rocha. Licensed under the Apache License, Version 2.0;
see [LICENSE](./LICENSE).
