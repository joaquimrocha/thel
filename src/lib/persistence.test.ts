import { test, expect } from "vitest";
import { toPersistedTerminal } from "./persistence";
import type { Terminal } from "@/store/sessions";

test("toPersistedTerminal keeps structural fields, drops runtime state", () => {
  const t: Terminal = {
    id: "1",
    title: "vim",
    defaultTitle: "shell",
    renamed: true,
    command: "vim",
    args: ["a.txt"],
    cwd: "/tmp",
    zoom: 2,
    // Runtime-only fields that must not be persisted:
    procTitle: "editing a.txt",
    exited: true,
    exitCode: 0,
    attention: true,
    busy: true,
  };
  // toEqual on the exact object also asserts no extra keys leaked through.
  expect(toPersistedTerminal(t)).toEqual({
    id: "1",
    title: "vim",
    defaultTitle: "shell",
    renamed: true,
    command: "vim",
    args: ["a.txt"],
    cwd: "/tmp",
    zoom: 2,
  });
});

test("a command run once is saved as a plain shell", () => {
  const live: Terminal = { id: "2", title: "Set up mac", command: "/bin/zsh", args: ["-l", "-c", "setup; exec /bin/zsh"], runOnce: true };
  expect(toPersistedTerminal(live).args).toEqual([]);
  expect(toPersistedTerminal({ ...live, runOnce: undefined }).args).toEqual(live.args);
});
