import { describe, it, expect } from "vitest";
import { promptTarget } from "./promptNav";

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
