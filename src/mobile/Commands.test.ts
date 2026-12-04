import { describe, expect, it } from "vitest";
import { launcherCommands } from "./Commands";

const l = (id: string, command: string) => ({ id, name: id, command });

describe("launcherCommands", () => {
  it("keeps launchers with a command that needs no session value", () => {
    const all = [l("shell", ""), l("blank", "  "), l("ls", "ls -la"), l("cd", "cd __SESSION_DIR__"), l("id", "echo __SESSION_ID__"), l("typo", "echo __SESSION_X__")];
    expect(launcherCommands(all).map((x) => x.id)).toEqual(["ls", "typo"]);
  });
});
