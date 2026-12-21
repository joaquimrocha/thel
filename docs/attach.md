# `thel attach`

`thel attach` shows one of thel's running terminals in the terminal you run it
in, and types what you type into it. Run it over SSH from a phone to answer
an agent that waits for you, or from another terminal on the same machine.
The terminal keeps running in thel's window while you are attached, and
after you leave.

```
thel attach [TERMINAL]
thel attach --list [--json]
```

`--list` prints the running terminals, numbered, with their session name
(once a thel window has shown them), the title the program set, and the
terminal's id:

```
  1  api  claude  4f9c2a1e-7b3d-4c55-9a0e-2d6f1b8c3e17
  2  api  zsh  8d03be55-c1a2-4f6b-8e9d-0a7c5b2e4f91  (busy)
  3  web  npm run dev  c71e90aa-2431-4b8e-a6d5-9f0c3e7b1a28
```

With `--json` it prints `[{"id", "session", "title", "busy"}]` for scripts.
`session` is null for a terminal no window has shown yet.

TERMINAL picks one: a number from that list, an id or the start of one, or a
session name when that session has one terminal. With only one terminal
running, leave it out.

**Ctrl+]** detaches, also when it comes inside a paste. So does closing the
SSH connection. `thel attach` refuses the terminal you run it in.

## From a phone

With Tailscale, [browser access](phone.md) shows thel's terminals in the
phone's browser, with no SSH server. This section is the SSH way.

thel runs nothing on the network for this. You SSH into the machine that runs
thel and run `thel attach` there, so SSH does the authentication.

1. Turn on an SSH server on that machine (on macOS, **System Settings >
   General > Sharing > Remote Login**; on Linux, `sshd`). This opens a new way
   into your machine: allow keys only, and keep it off the open internet.
2. Make the machine reachable from the phone. [Tailscale](https://tailscale.com)
   is the simple way: the machine gets an address only your devices can reach,
   and [Tailscale SSH](https://tailscale.com/kb/1193/tailscale-ssh) can replace
   step 1.
3. Install an SSH app on the phone (Blink, Termius and others), connect, and
   run `thel attach`.

The machine must be awake. A sleeping laptop answers nothing.

`thel attach` finds thel through its socket in `$XDG_RUNTIME_DIR` (on Linux,
`/run/user/<uid>`, which an SSH login gets too), or in the temp folder where
that is unset. On macOS, if `thel attach` says no daemon is running while
thel is open, compare `echo $TMPDIR` in a thel terminal with the SSH shell,
and set it to match. This macOS case has not been tested.

## Size

A program has one terminal size, so the terminal takes the size of the
client you used last, as tmux's `window-size latest` does: attaching or
typing in `thel attach` gives it the attached terminal's size, and typing in
thel's window gives it the window's. A window showing a smaller size has
empty space to the right and below. When you detach, the terminal gets the
window's size back, and the program redraws.

## Terminal queries

Programs ask the terminal questions, such as where the cursor is or which
features it has, and every attached terminal answers. A program that gets
two answers reads the second as typed keys. So per terminal, thel passes on
the answers of the client that answered last, and lets another client answer
only after that one has been silent for 2 seconds. When thel's window doesn't
show the terminal, it has nothing that answers, and your phone's answers go
through. One key looks like an answer: Ctrl+F3 in some terminals. It is
dropped while another client has the say.

## What does not work from the phone

- **Questions thel asks in its window.** A sandboxed program's request to use
  `thel session`, and a request to close a terminal or a session, wait for
  your answer in a thel window and are refused after two minutes.
- **Starting a terminal.** `thel attach` only attaches to terminals that are
  running. From inside one, `thel session` can start more, if you turned it
  on.
- **Sandboxed programs** can neither list nor attach.

## Security

`thel attach` is a client of thel's session daemon like thel's own window,
and the daemon lets in only your user. Anything that runs as your user can
already do what `thel attach` does, so it adds no new access. The new
exposure is the SSH server, if you turn one on for it.
