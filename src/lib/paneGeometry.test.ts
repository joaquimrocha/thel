import { describe, expect, it } from "vitest";
import type { LayoutNode } from "@/store/sessions";
import { nudgeDivider, paneOnSide } from "./paneGeometry";

const leaf = (group: string): LayoutNode => ({ t: "leaf", group });
// a | b over c
const layout: LayoutNode = {
  t: "split",
  dir: "row",
  children: [leaf("a"), { t: "split", dir: "col", children: [leaf("b"), leaf("c")] }],
};

describe("paneOnSide", () => {
  it.each([
    ["a", "right", "b"],
    ["c", "left", "a"],
    ["b", "down", "c"],
    ["c", "up", "b"],
    ["a", "left", null],
    ["b", "up", null],
    ["b", "right", null],
  ] as const)("%s %s is %s", (from, side, to) => {
    expect(paneOnSide(layout, from, side)).toBe(to);
  });

  it("picks the neighbour whose middle is closest", () => {
    const l: LayoutNode = {
      t: "split",
      dir: "row",
      children: [
        { t: "split", dir: "col", children: [leaf("a"), leaf("b")], sizes: [3, 1] },
        leaf("c"),
      ],
    };
    // c's middle is at 50%, inside a (0..75%).
    expect(paneOnSide(l, "c", "left")).toBe("a");
  });
});

describe("nudgeDivider", () => {
  const near = (got: number[] | undefined, want: number[]) =>
    got!.forEach((x, i) => expect(x).toBeCloseTo(want[i]));

  it("moves the divider on the pane's own edge", () => {
    const r = nudgeDivider(layout, "a", "right", 0.05);
    expect(r?.path).toEqual([]);
    near(r?.sizes, [0.55, 0.45]);
    near(nudgeDivider(layout, "b", "down", 0.05)?.sizes, [0.55, 0.45]);
    expect(nudgeDivider(layout, "b", "down", 0.05)?.path).toEqual([1]);
  });

  it("moves the other edge when the pane has none on that side", () => {
    near(nudgeDivider(layout, "c", "right", 0.05)?.sizes, [0.55, 0.45]);
    near(nudgeDivider(layout, "a", "left", 0.05)?.sizes, [0.45, 0.55]);
  });

  it("returns null when no split runs that way", () => {
    expect(nudgeDivider(layout, "a", "up", 0.05)).toBeNull();
  });

  it("keeps each side at the minimum share", () => {
    const l: LayoutNode = { t: "split", dir: "row", children: [leaf("a"), leaf("b")], sizes: [9, 1] };
    near(nudgeDivider(l, "a", "right", 0.05)?.sizes, [0.9, 0.1]);
  });
});
