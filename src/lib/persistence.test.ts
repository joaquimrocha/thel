import { test, expect } from "vitest";
import { restoreTerminal, toPersistedTerminal } from "./persistence";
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

test("one-shot thel-key-setup tabs are downgraded to plain shells on persist and restore", () => {
  const setupArgs = ["-l", "-c", "'sh' '-c' 'printf ...' 'thel-key-setup' 'restrict ...' 'mac' ''; exec '/bin/zsh'"];
  const live: Terminal = {
    id: "2",
    title: "Set up mac",
    defaultTitle: "Set up mac",
    command: "/bin/zsh",
    args: setupArgs,
    cwd: "/home/me",
  };
  expect(toPersistedTerminal(live).args).toEqual([]);
  // Legacy layouts saved by older builds also drop the setup script on restore.
  expect(
    restoreTerminal({
      id: "2",
      title: "Set up mac",
      command: "/bin/zsh",
      args: setupArgs,
      cwd: "/home/me",
    }).args,
  ).toEqual([]);
  // Unrelated commands that merely mention "thel-key-setup" are kept intact.
  const unrelatedArgs = ["-l", "-c", "vim thel-key-setup.md; exec '/bin/zsh'"];
  expect(toPersistedTerminal({ ...live, args: unrelatedArgs }).args).toEqual(unrelatedArgs);
  expect(restoreTerminal({ id: "3", title: "vim", command: "/bin/zsh", args: unrelatedArgs }).args).toEqual(
    unrelatedArgs,
  );
  // Hand-written or older layout entries that omit `args` still restore cleanly.
  expect(restoreTerminal({ id: "4", title: "shell", command: "/bin/zsh" }).args).toBeUndefined();
});
