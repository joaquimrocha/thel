import { afterEach, describe, expect, it, vi } from "vitest";
import { loadCommands } from "./Commands";

const stored = (v: string | null) => vi.stubGlobal("localStorage", { getItem: () => v });

describe("loadCommands", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps the saved non-empty strings, in order", () => {
    stored(JSON.stringify(["ls -la", "", 3, "git status", "  "]));
    expect(loadCommands()).toEqual(["ls -la", "git status"]);
  });

  it("is empty for nothing saved, junk, or no storage", () => {
    stored(null);
    expect(loadCommands()).toEqual([]);
    stored("{not json");
    expect(loadCommands()).toEqual([]);
    stored(JSON.stringify({ a: 1 }));
    expect(loadCommands()).toEqual([]);
    vi.stubGlobal("localStorage", undefined);
    expect(loadCommands()).toEqual([]);
  });
});
