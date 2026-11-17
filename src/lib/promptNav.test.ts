import { describe, it, expect } from "vitest";
import { lastOutputRange, promptTarget } from "./promptNav";

describe("promptTarget", () => {
  const lines = [10, 50, 90];

  it("finds the nearest prompt above the viewport", () => {
    expect(promptTarget(lines, 60, -1)).toBe(50);
    expect(promptTarget(lines, 50, -1)).toBe(10);
  });

  it("finds the nearest prompt below the viewport top", () => {
    expect(promptTarget(lines, 60, 1)).toBe(90);
    expect(promptTarget(lines, 50, 1)).toBe(90);
  });

  it("stops at either end", () => {
    expect(promptTarget(lines, 10, -1)).toBeUndefined();
    expect(promptTarget(lines, 90, 1)).toBeUndefined();
    expect(promptTarget([], 5, -1)).toBeUndefined();
  });
});

describe("lastOutputRange", () => {
  it("spans from the last output mark to the prompt after it", () => {
    expect(lastOutputRange([0, 5, 12], [1, 6], 12)).toEqual({ start: 6, end: 12 });
  });

  it("reaches the cursor while the command still runs", () => {
    expect(lastOutputRange([0, 5], [1, 6], 20)).toEqual({ start: 6, end: 21 });
  });

  it("starts after the previous prompt's line without output marks", () => {
    expect(lastOutputRange([0, 5, 12], [], 12)).toEqual({ start: 6, end: 12 });
  });

  it("ignores an output mark from an older command", () => {
    expect(lastOutputRange([0, 5, 12], [1], 12)).toEqual({ start: 6, end: 12 });
  });

  it("finds nothing for a command with no output or a first prompt", () => {
    expect(lastOutputRange([0, 1], [], 1)).toBeUndefined();
    expect(lastOutputRange([3], [], 3)).toBeUndefined();
    expect(lastOutputRange([], [], 0)).toBeUndefined();
  });
});
