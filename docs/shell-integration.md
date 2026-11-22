# Shell integration

Some terminal features need the shell to mark where each prompt starts,
where a command's output starts, and how the command ended. Shells do this
with OSC 133 escape sequences. thel uses the marks for:

- jumping between prompts
- the green or red exit status mark on each prompt
- the command line pinned above scrolled-up output
- copying the last command's output

Without the marks these features do nothing. thel does not set them up for
you.

## fish

fish 4 sends the marks on its own. Nothing to do.

## bash

Needs bash 4.4 or later. macOS ships bash 3.2, so install a newer one (for
example with Homebrew) to use this.

Add this at the end of `~/.bashrc`, after anything else that sets
`PROMPT_COMMAND` or `PS0`:

```bash
if [[ -n $THEL ]]; then
  __thel_prompt() {
    local code=$?
    [[ -n $__thel_ran ]] && printf '\e]133;D;%s\a' "$code"
    __thel_ran=
    printf '\e]133;A\a'
  }
  PROMPT_COMMAND="__thel_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"
  # Expands to nothing; only sets __thel_ran so the next prompt reports
  # the exit status. An empty line runs nothing and reports none.
  PS0+='${__thel_ran:0:$((__thel_ran=1, 0))}\e]133;C\a'
fi
```

## zsh

Add this to `~/.zshrc`:

```zsh
if [[ -n $THEL ]]; then
  __thel_precmd() {
    local code=$?
    (( ${+__thel_ran} )) && printf '\e]133;D;%s\a' $code
    unset __thel_ran
    printf '\e]133;A\a'
  }
  __thel_preexec() {
    __thel_ran=1
    printf '\e]133;C\a'
  }
  precmd_functions=(__thel_precmd $precmd_functions)
  preexec_functions+=(__thel_preexec)
fi
```

## How it works

thel sets `THEL=1` in every terminal, so the snippets do nothing in other
terminals. Each prompt sends three marks:

| Mark | Sent | thel uses it for |
|---|---|---|
| `133;A` | before the prompt is drawn | the prompt's line |
| `133;C` | when a command starts | the start of its output |
| `133;D;<code>` | before the next prompt | the exit status of that command |

A prompt framework that already sends these marks, or shell integration
from another terminal, works too. Use only one of them.
