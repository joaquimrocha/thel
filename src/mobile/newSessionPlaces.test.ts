import { describe, expect, it } from "vitest";
import { LOOSE, newSessionPlaces, type PageSession } from "./sessions";

const s = (id: string, group?: string): PageSession => ({
  id,
  name: id,
  dot: "running",
  branch: null,
  dirty: false,
  merged: false,
  group: group ? { key: `/src/${group}`, name: group } : null,
  layout: { t: "leaf", group: "g" },
  groups: [],
});

describe("newSessionPlaces", () => {
  it("lists each repo once, then each session in no repo, and not the loose tabs", () => {
    const places = newSessionPlaces([s("a", "thel"), s("notes"), s("b", "thel"), s("c", "web"), s(LOOSE)]);
    expect(places).toEqual([
      { key: "/src/thel", name: "thel", anchor: "a", repo: true },
      { key: "/src/web", name: "web", anchor: "c", repo: true },
      { key: "s:notes", name: "notes", anchor: "notes", repo: false },
    ]);
  });
});
