import { describe, it, expect } from "vitest";
import { buildLayout, layoutOfSession, layoutSummary, parseLayouts } from "./sessionLayouts";
import type { Session, Terminal } from "@/store/sessions";

const term = (title: string): Terminal => ({
  id: crypto.randomUUID(),
  title: "renamed by the user",
  defaultTitle: title,
  command: "sh",
  args: [],
});

const session: Session = {
  id: "s",
  name: "api",
  groups: [
    { id: "left", terminals: [term("Claude")] },
    { id: "top", terminals: [term("Terminal"), term("Dev server")] },
    { id: "bottom", terminals: [] },
  ],
  layout: {
    t: "split",
    dir: "row",
    sizes: [2, 1],
    children: [
      { t: "leaf", group: "left" },
      {
        t: "split",
        dir: "col",
        children: [
          { t: "leaf", group: "top" },
          { t: "leaf", group: "bottom" },
        ],
      },
    ],
  },
  activeGroupId: "top",
};

describe("session layouts", () => {
  it("records launchers by name and panes by index", () => {
    const l = layoutOfSession(session, "agent");
    expect(l.name).toBe("agent");
    expect(l.panes).toEqual([["Claude"], ["Terminal", "Dev server"], []]);
    expect(l.layout).toEqual({
      t: "split",
      dir: "row",
      sizes: [2, 1],
      children: [
        { t: "leaf", group: "0" },
        {
          t: "split",
          dir: "col",
          children: [
            { t: "leaf", group: "1" },
            { t: "leaf", group: "2" },
          ],
        },
      ],
    });
    expect(layoutSummary(l)).toBe("3 panes, 3 terminals");
  });

  it("builds the same arrangement with new panes and terminals", async () => {
    const l = layoutOfSession(session, "agent");
    const built = await buildLayout(l, async (name) => (name === "Dev server" ? null : term(name)));
    expect(built.groups.map((g) => g.terminals.map((t) => t.defaultTitle))).toEqual([
      ["Claude"],
      ["Terminal"],
      [],
    ]);
    const ids = built.groups.map((g) => g.id);
    expect(new Set([...ids, "left", "top", "bottom"]).size).toBe(6);
    expect(built.activeGroupId).toBe(ids[0]);
    expect(built.groups[0].activeTerminalId).toBe(built.groups[0].terminals[0].id);
    expect(built.layout).toMatchObject({
      t: "split",
      sizes: [2, 1],
      children: [{ group: ids[0] }, { children: [{ group: ids[1] }, { group: ids[2] }] }],
    });
  });

  it("survives a round trip through storage", () => {
    const l = layoutOfSession(session, "agent");
    expect(parseLayouts(JSON.stringify([l]))).toEqual([l]);
  });

  it("drops stored layouts that would open a broken session", () => {
    const l = layoutOfSession(session, "agent");
    const bad = [
      { ...l, layout: { t: "leaf", group: "0" } },
      { ...l, panes: [["a"]] },
      { ...l, layout: { t: "split", dir: "x", children: [] } },
      { ...l, panes: [[1]] },
      { id: "x" },
      null,
    ];
    expect(parseLayouts(JSON.stringify(bad))).toEqual([]);
    expect(parseLayouts("nope")).toEqual([]);
    expect(parseLayouts(null)).toEqual([]);
  });
});
