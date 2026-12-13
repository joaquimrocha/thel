import { describe, it, expect } from "vitest";
import {
  createTriggerScanner,
  parseTriggers,
  triggerRegExp,
  TRIGGER_COOLDOWN_MS,
  type OutputTrigger,
} from "./triggers";

const fail: OutputTrigger = { id: "f", name: "Build", pattern: "error|FAILED", ignoreCase: true };
const ask: OutputTrigger = { id: "a", name: "", pattern: "\\(y/n\\)" };

function scanner(list: OutputTrigger[]) {
  let t = 0;
  const scan = createTriggerScanner(
    () => list,
    () => t,
  );
  return { scan, wait: (ms: number) => (t += ms) };
}

describe("output triggers", () => {
  it("reports a matching line, named after the trigger", () => {
    const { scan } = scanner([fail]);
    expect(scan("compiling\r\n  Error: no such file\r\ndone\r\n")).toEqual([
      "Build: Error: no such file",
    ]);
  });

  it("ignores colors and other escape sequences", () => {
    const { scan } = scanner([fail]);
    expect(scan("\x1b[31mFAI\x1b[1mLED\x1b[0m tests\r\n")).toEqual(["Build: FAILED tests"]);
  });

  it("matches a line that arrives in pieces", () => {
    const { scan } = scanner([fail]);
    expect(scan("test result: FAI")).toEqual([]);
    expect(scan("LED\r\n")).toEqual(["Build: test result: FAILED"]);
  });

  it("matches a prompt with no line break, once", () => {
    const { scan, wait } = scanner([ask]);
    expect(scan("Overwrite? (y/n) ")).toEqual(["\\(y/n\\): Overwrite? (y/n)"]);
    wait(TRIGGER_COOLDOWN_MS + 1);
    expect(scan("y\r\n")).toEqual([]);
    expect(scan("Again? (y/n) ")).toEqual(["\\(y/n\\): Again? (y/n)"]);
  });

  it("stays quiet during the cooldown, then fires again", () => {
    const { scan, wait } = scanner([fail]);
    expect(scan("error 1\r\n")).toHaveLength(1);
    expect(scan("error 2\r\n")).toEqual([]);
    wait(TRIGGER_COOLDOWN_MS + 1);
    expect(scan("error 3\r\n")).toEqual(["Build: error 3"]);
  });

  it("respects case unless told to ignore it", () => {
    const { scan } = scanner([{ ...fail, ignoreCase: false }]);
    expect(scan("Error\r\n")).toEqual([]);
    expect(scan("error\r\n")).toHaveLength(1);
  });

  it("skips an empty or invalid pattern", () => {
    expect(triggerRegExp({ id: "x", name: "", pattern: "" })).toBeNull();
    expect(triggerRegExp({ id: "x", name: "", pattern: "(" })).toBeNull();
    const { scan } = scanner([{ id: "x", name: "", pattern: "(" }]);
    expect(scan("(\r\n")).toEqual([]);
  });

  it("reads stored triggers and drops malformed ones", () => {
    expect(parseTriggers(null)).toEqual([]);
    expect(parseTriggers("{")).toEqual([]);
    expect(parseTriggers('[{"id":"1","pattern":"a"},{"id":2},null,"x"]')).toEqual([
      { id: "1", name: "", pattern: "a", ignoreCase: false },
    ]);
  });
});
