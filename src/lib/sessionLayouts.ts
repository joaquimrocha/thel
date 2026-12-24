// Saved session layouts: a session's panes and the launchers in them, kept
// by name so a new session can open with the same arrangement.

import type { LayoutNode, PaneGroup, Session, Terminal } from "@/store/sessions";

export interface SessionLayout {
  id: string;
  name: string;
  // The launcher name of each terminal, per pane, in tab order.
  panes: string[][];
  // The split tree. A leaf's `group` is the pane's index in `panes`.
  layout: LayoutNode;
}

function leafIndexes(node: LayoutNode): number[] {
  return node.t === "leaf" ? [Number(node.group)] : node.children.flatMap(leafIndexes);
}

function wellFormed(node: unknown): node is LayoutNode {
  const n = node as LayoutNode | null;
  if (!n || typeof n !== "object") return false;
  if (n.t === "leaf") return typeof n.group === "string";
  return (
    n.t === "split" &&
    (n.dir === "row" || n.dir === "col") &&
    Array.isArray(n.children) &&
    n.children.length > 0 &&
    n.children.every(wellFormed)
  );
}

/** The layouts stored as `json`. A malformed one is dropped: a tree that
 * names a pane twice, or one that is not there, would open a broken session. */
export function parseLayouts(json: string | null): SessionLayout[] {
  try {
    const v: unknown = JSON.parse(json ?? "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((l): l is SessionLayout => {
      if (!l || typeof l.id !== "string" || typeof l.name !== "string") return false;
      if (!Array.isArray(l.panes) || !wellFormed(l.layout)) return false;
      if (!l.panes.every((p: unknown) => Array.isArray(p) && p.every((n) => typeof n === "string")))
        return false;
      const used = leafIndexes(l.layout).sort((a, b) => a - b);
      return used.length === l.panes.length && used.every((x, i) => x === i);
    });
  } catch {
    return [];
  }
}

/** Session `s`'s panes, splits and launchers as a layout called `name`. */
export function layoutOfSession(s: Session, name: string): SessionLayout {
  const index = new Map(s.groups.map((g, i) => [g.id, String(i)]));
  const renumber = (node: LayoutNode): LayoutNode =>
    node.t === "leaf"
      ? { t: "leaf", group: index.get(node.group) ?? "0" }
      : { ...node, children: node.children.map(renumber) };
  return {
    id: crypto.randomUUID(),
    name,
    // A terminal's first title is its launcher's name.
    // View tabs are about this session or a file, so a template leaves them out.
    panes: s.groups.map((g) => g.terminals.filter((t) => !t.view).map((t) => t.defaultTitle ?? t.title)),
    layout: renumber(s.layout),
  };
}

/**
 * The panes and split tree of a new session opened with `layout`. `make`
 * starts the terminal for a launcher name, or returns null to leave it out.
 */
export async function buildLayout(
  layout: SessionLayout,
  make: (launcherName: string) => Promise<Terminal | null>,
): Promise<Pick<Session, "groups" | "layout" | "activeGroupId">> {
  const groups: PaneGroup[] = [];
  for (const names of layout.panes) {
    const terminals: Terminal[] = [];
    for (const name of names) {
      const t = await make(name);
      if (t) terminals.push(t);
    }
    groups.push({ id: crypto.randomUUID(), terminals, activeTerminalId: terminals[0]?.id });
  }
  const place = (node: LayoutNode): LayoutNode =>
    node.t === "leaf"
      ? { t: "leaf", group: groups[Number(node.group)].id }
      : { ...node, children: node.children.map(place) };
  const tree = place(layout.layout);
  const first = leafIndexes(layout.layout)[0];
  return { groups, layout: tree, activeGroupId: groups[first].id };
}

/** "3 panes, 4 terminals", for the list in Settings. */
export function layoutSummary(l: SessionLayout): string {
  const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  return `${count(l.panes.length, "pane")}, ${count(l.panes.flat().length, "terminal")}`;
}
