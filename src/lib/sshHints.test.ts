import { describe, expect, it } from "vitest";
import { sshHint } from "./sshHints";

describe("sshHint", () => {
  it.each([
    ['sign_and_send_pubkey: signing failed for ED25519-SK "me" from agent: agent refused operation\nme@mac: Permission denied (publickey).', /touch/],
    ["me@mac: Permission denied (publickey,password,keyboard-interactive).", /did not accept/],
    ["Host key verification failed.", /does not know this computer/],
    ["@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@\nHost key verification failed.", /changed/],
    ["ssh: Could not resolve hostname mac: Name or service not known", /host name/],
    ["ssh: connect to host mac port 22: Connection refused", /another port/],
    ["thel bridge: nothing came in over SSH in 8 s. A shell startup file here may read the input", /bashrc/],
    ["thel bridge: the thel daemon did not answer in 8 s", /stuck/],
    ["thel bridge: the thel daemon did not answer in 5 s", /stuck/],
    ["ssh: connect to host mac port 22: Operation timed out", /awake/],
    ["zsh:1: command not found: thel", /not installed/],
    ["thel there is version 0.8.0 and speaks protocol 3, this window speaks 4", null],
    ["sh: thel: not found", /not installed/],
    ["bash: line 1: thel: command not found", /not installed/],
  ])("%s", (error, hint) => {
    const got = sshHint(error);
    if (hint === null) expect(got).toBeNull();
    else expect(got).toMatch(hint);
  });
});
