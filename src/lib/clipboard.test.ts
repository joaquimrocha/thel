import { describe, it, expect } from "vitest";
import type { IBufferLine } from "@xterm/xterm";
import { bufferText, paragraphs, pasteRunsLines, shellQuote } from "./clipboard";

describe("bufferText", () => {
  const buffer = (rows: [string, boolean][]) => ({
    length: rows.length,
    getLine: (i: number) => {
      const row = rows[i];
      if (!row) return undefined;
      const [text, isWrapped] = row;
      return {
        isWrapped,
        translateToString: (trim?: boolean) => (trim ? text.trimEnd() : text),
      } as IBufferLine;
    },
  });

  it("joins wrapped lines and keeps spaces at the wrap", () => {
    expect(bufferText(buffer([["one ", false], ["two  ", true], ["three", false]]))).toBe(
      "one two\nthree",
    );
  });

  it("drops trailing blank rows", () => {
    expect(bufferText(buffer([["one", false], ["", false], ["  ", false]]))).toBe("one");
  });
});

describe("pasteRunsLines", () => {
  it("flags any line break outside bracketed paste", () => {
    expect(pasteRunsLines("a\nb", false)).toBe(true);
    expect(pasteRunsLines("a\rb", false)).toBe(true);
    expect(pasteRunsLines("rm -rf build\n", false)).toBe(true);
  });

  it("passes a single line", () => {
    expect(pasteRunsLines("just one line", false)).toBe(false);
  });

  it("passes anything in bracketed paste mode", () => {
    expect(pasteRunsLines("a\nb", true)).toBe(false);
  });
});

describe("paragraphs", () => {
  it("joins indented continuation lines and keeps paragraph breaks", () => {
    expect(
      paragraphs("some text\n   some other line\n   last line.\n\n   another line."),
    ).toBe("some text some other line last line.\nanother line.");
  });

  it("collapses runs of blank lines into one break", () => {
    expect(paragraphs("a\nb\n\n \n\nc")).toBe("a b\nc");
  });

  it("drops leading and trailing blank lines", () => {
    expect(paragraphs("\n  hello\n  world\n\n")).toBe("hello world");
  });

  it("leaves a single line untouched", () => {
    expect(paragraphs("just one line")).toBe("just one line");
  });

  it("drops the quote bar at the start of each line, keeping one in the text", () => {
    expect(paragraphs("  ▎ quoted text\n  ▎ goes on\n  ▎\n  ▎ next ▎ one")).toBe("quoted text goes on\nnext ▎ one");
  });
});

describe("shellQuote", () => {
  it("leaves plain paths bare", () => {
    expect(shellQuote("/tmp/shot-42.png")).toBe("/tmp/shot-42.png");
  });

  it("quotes paths with spaces", () => {
    expect(shellQuote("/tmp/my shot.png")).toBe("'/tmp/my shot.png'");
  });

  it("escapes embedded single quotes", () => {
    expect(shellQuote("/tmp/it's.png")).toBe("'/tmp/it'\\''s.png'");
  });
});
