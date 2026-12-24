import { describe, expect, it } from "vitest";
import { arrow, bufferText, ctrlSequence, homeEnd, reconnectBudget, textEdit, withCtrl } from "./keys";

describe("withCtrl", () => {
  it("maps letters and the @[\\]^_ range to control codes", () => {
    expect(withCtrl("c")).toBe("\x03");
    expect(withCtrl("C")).toBe("\x03");
    expect(withCtrl("[")).toBe("\x1b");
    expect(withCtrl("@")).toBe("\x00");
    expect(withCtrl(" ")).toBe("\x00");
    expect(withCtrl("?")).toBe("\x7f");
  });

  it("leaves other keys and multi-byte input alone", () => {
    expect(withCtrl("1")).toBe("1");
    expect(withCtrl("ab")).toBe("ab");
    expect(withCtrl("\x1b[A")).toBe("\x1b[A");
  });
});

describe("arrow", () => {
  it("follows the program's cursor key mode", () => {
    expect(arrow("up", false)).toBe("\x1b[A");
    expect(arrow("left", true)).toBe("\x1bOD");
  });
});

describe("reconnectBudget", () => {
  it("allows three reconnects a minute", () => {
    const allow = reconnectBudget();
    expect([allow(0), allow(1), allow(2), allow(3)]).toEqual([true, true, true, false]);
    expect(allow(60_001)).toBe(true);
  });
});

describe("bufferText", () => {
  it("joins wrapped lines and drops trailing blank ones", () => {
    const rows: [string, boolean][] = [["$ echo https://exa", false], ["mple.com/x", true], ["", false], ["done", false], ["", false]];
    const buf = { length: rows.length, getLine: (y: number) => ({ isWrapped: rows[y][1], translateToString: () => rows[y][0] }) };
    expect(bufferText(buf)).toBe("$ echo https://example.com/x\n\ndone");
  });
});

describe("homeEnd", () => {
  it("follows the cursor key mode", () => {
    expect(homeEnd("home", false)).toBe("\x1b[H");
    expect(homeEnd("end", true)).toBe("\x1bOF");
  });
});

describe("ctrlSequence", () => {
  it("adds the Ctrl modifier to cursor and page keys only", () => {
    expect(ctrlSequence("\x1b[D")).toBe("\x1b[1;5D");
    expect(ctrlSequence("\x1bOC")).toBe("\x1b[1;5C");
    expect(ctrlSequence("\x1b[H")).toBe("\x1b[1;5H");
    expect(ctrlSequence("\x1b[5~")).toBe("\x1b[5;5~");
    expect(ctrlSequence("\r")).toBe("\r");
    expect(ctrlSequence("\x1b")).toBe("\x1b");
  });
});

describe("textEdit", () => {
  it("sends only what changed, deleting what a suggestion replaced", () => {
    expect(textEdit("", "echo")).toBe("echo");
    expect(textEdit("echo ", "echo helo")).toBe("helo");
    expect(textEdit("echo helo", "echo hello ")).toBe("\x7flo ");
    expect(textEdit("echo agan wrld", "echo again wrld")).toBe("\x7f".repeat(6) + "in wrld");
    expect(textEdit("abc", "abc")).toBe("");
    expect(textEdit("a😀b", "a😀")).toBe("\x7f");
  });
});
