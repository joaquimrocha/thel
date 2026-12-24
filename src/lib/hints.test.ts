import { describe, expect, it } from "vitest";
import { findHints, hintLabels } from "./hints";

describe("hintLabels", () => {
  it("uses single letters while they last, then pairs", () => {
    expect(hintLabels(3)).toEqual(["a", "s", "d"]);
    const many = hintLabels(30);
    expect(many).toHaveLength(30);
    expect(many.every((l) => l.length === 2)).toBe(true);
    expect(new Set(many).size).toBe(30);
  });
});

describe("findHints", () => {
  it("finds URLs and paths in reading order, without a URL's own path", () => {
    const hints = findHints(
      ["see https://example.com/a/b.ts, and src/app.ts:12", "nothing here", "/etc/hosts"].map(
        (t, row) => ({ row, parts: [t], cols: [0] }),
      ),
      3,
    );
    expect(hints.map((h) => [h.label, h.row, h.col, h.text])).toEqual([
      ["a", 0, 4, "https://example.com/a/b.ts"],
      ["s", 0, 36, "src/app.ts:12"],
      ["d", 2, 0, "/etc/hosts"],
    ]);
    expect(hints[0].target).toEqual({ url: "https://example.com/a/b.ts" });
    expect(hints[1].target).toMatchObject({ path: { path: "src/app.ts", line: 12 } });
  });

  it("finds a link across the rows it wraps over, on the row it starts", () => {
    const hints = findHints([{ row: 1, parts: ["go to https://exa", "mple.com/x now"], cols: [0, 0] }], 3);
    expect(hints.map((h) => [h.row, h.col, h.text])).toEqual([[1, 6, "https://example.com/x"]]);
  });

  it("labels a link from above the screen at the top, and skips one below it", () => {
    const hints = findHints(
      [
        { row: -1, parts: ["https://exa", "mple.com/up"], cols: [0, 0] },
        { row: 1, parts: ["see ", "https://example.com/down"], cols: [0, 0] },
      ],
      2,
    );
    expect(hints.map((h) => [h.row, h.col, h.text])).toEqual([[0, 0, "https://example.com/up"]]);
  });
});

describe("findHints with more matches than labels", () => {
  it("leaves out the matches it has no label for", () => {
    const row = Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts`).join(" ");
    const hints = findHints([{ row: 0, parts: [row], cols: [0] }], 1);
    expect(hints.length).toBe(hintLabels(1000).length);
    expect(hints.every((h) => typeof h.label === "string")).toBe(true);
  });
});
