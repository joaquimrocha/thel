import { describe, expect, it } from "vitest";
import { tabAlerts } from "./Alerts";
import type { DotState, PageProfile } from "./sessions";

const listing = (busy: boolean, dot: DotState, running = true): PageProfile[] => [
  {
    id: "p",
    name: "P",
    color: null,
    open: true,
    look: null,
    launchers: [],
    defaultLauncher: null,
    sessions: [
      {
        id: "s",
        name: "api",
        dot,
        branch: null,
        dirty: false,
        merged: false,
        group: null,
        layout: { t: "leaf", group: "g" },
        groups: [{ id: "g", active: "t", tabs: [{ id: "t", name: "tests", busy, running, ended: false, dot }] }],
      },
    ],
  },
];

describe("tabAlerts", () => {
  it("says nothing about the first listing", () => {
    expect(tabAlerts(null, listing(false, "attention")).alerts).toEqual([]);
  });

  it("tells when a busy tab finishes, and when one starts asking for attention", () => {
    const first = tabAlerts(null, listing(true, "busy")).seen;
    expect(tabAlerts(first, listing(false, "running")).alerts).toEqual([{ id: "t", text: "tests · api finished" }]);
    expect(tabAlerts(first, listing(false, "attention")).alerts).toEqual([{ id: "t", text: "tests · api needs attention" }]);
  });

  it("stays quiet while nothing changes, or when the program ended", () => {
    const busy = tabAlerts(null, listing(true, "busy")).seen;
    expect(tabAlerts(busy, listing(true, "busy")).alerts).toEqual([]);
    expect(tabAlerts(busy, listing(false, "exited", false)).alerts).toEqual([]);
    // Muted in thel: busy, but its dot says running.
    const muted = tabAlerts(null, listing(true, "running")).seen;
    expect(tabAlerts(muted, listing(false, "running")).alerts).toEqual([]);
    const asking = tabAlerts(null, listing(false, "attention")).seen;
    expect(tabAlerts(asking, listing(false, "attention")).alerts).toEqual([]);
  });
});
