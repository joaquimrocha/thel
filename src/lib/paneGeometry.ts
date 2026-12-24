import { dividerShare, splitShares, type LayoutNode } from "@/store/sessions";

/** A pane's box, in percent of the terminal area. */
export interface Rect {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The boundary between children `index` and `index + 1` of the split at
 * `path` (child indices from the root).
 */
export interface Divider {
  path: number[];
  index: number;
  dir: "row" | "col";
  /** The whole split's rect, which a drag measures against. */
  rect: Rect;
  shares: number[];
  /** Where along the split the boundary is, as a fraction. */
  at: number;
}

/** A direction on screen, for moving focus or a divider. */
export type Side = "left" | "right" | "up" | "down";


/** The whole terminal area. */
export const FULL_RECT: Rect = { left: 0, top: 0, width: 100, height: 100 };

// Cached per layout, so a re-render that kept the layout gets the same objects.
const rectsCache = new WeakMap<LayoutNode, Record<string, Rect>>();
const dividersCache = new WeakMap<LayoutNode, Divider[]>();

/** Each pane group's rect, keyed by group id. */
export function layoutRects(layout: LayoutNode): Record<string, Rect> {
  let rects = rectsCache.get(layout);
  if (!rects) {
    rects = {};
    computeRects(layout, FULL_RECT, rects);
    rectsCache.set(layout, rects);
  }
  return rects;
}

/** Every split boundary in the layout. */
export function layoutDividers(layout: LayoutNode): Divider[] {
  let d = dividersCache.get(layout);
  if (!d) {
    d = [];
    computeRects(layout, FULL_RECT, {}, d);
    dividersCache.set(layout, d);
  }
  return d;
}

// Walk the split tree, assigning each pane a percentage rectangle. Splits divide
// their rect among children by their shares, along their direction.
function computeRects(
  node: LayoutNode,
  rect: Rect,
  out: Record<string, Rect>,
  dividers?: Divider[],
  path: number[] = [],
) {
  if (node.t === "leaf") {
    out[node.group] = rect;
    return;
  }
  const shares = splitShares(node);
  let at = 0;
  node.children.forEach((child, i) => {
    const childRect: Rect =
      node.dir === "row"
        ? {
            left: rect.left + rect.width * at,
            top: rect.top,
            width: rect.width * shares[i],
            height: rect.height,
          }
        : {
            left: rect.left,
            top: rect.top + rect.height * at,
            width: rect.width,
            height: rect.height * shares[i],
          };
    at += shares[i];
    if (dividers && i < shares.length - 1)
      dividers.push({ path, index: i, dir: node.dir, rect, shares, at });
    computeRects(child, childRect, out, dividers, [...path, i]);
  });
}

// Rect edges are sums of floats, so neighbours can be off by a hair.
const EPS = 1e-6;

/**
 * The group next to `groupId` on `side`: of the panes that touch it on that
 * side and overlap it across, the one whose middle is closest. Null at the edge.
 */
export function paneOnSide(layout: LayoutNode, groupId: string, side: Side): string | null {
  const rects = layoutRects(layout);
  const cur = rects[groupId];
  if (!cur) return null;
  const across = side === "left" || side === "right";
  const lo = (r: Rect) => (across ? r.top : r.left);
  const len = (r: Rect) => (across ? r.height : r.width);
  const mid = (r: Rect) => lo(r) + len(r) / 2;
  const touches = (r: Rect) => {
    switch (side) {
      case "left":
        return Math.abs(r.left + r.width - cur.left) < EPS;
      case "right":
        return Math.abs(cur.left + cur.width - r.left) < EPS;
      case "up":
        return Math.abs(r.top + r.height - cur.top) < EPS;
      case "down":
        return Math.abs(cur.top + cur.height - r.top) < EPS;
    }
  };
  let best: string | null = null;
  let bestDist = Infinity;
  for (const [id, r] of Object.entries(rects)) {
    if (id === groupId || !touches(r)) continue;
    const overlap = Math.min(lo(r) + len(r), lo(cur) + len(cur)) - Math.max(lo(r), lo(cur));
    if (overlap <= EPS) continue;
    const dist = Math.abs(mid(r) - mid(cur));
    if (dist < bestDist) [best, bestDist] = [id, dist];
  }
  return best;
}

/**
 * Move the divider on the active pane's `side` edge by `step` (a share of
 * its split) toward `side`. A pane with no divider on that edge moves the one
 * on its other edge, so the key still pushes a boundary that way. Returns the
 * split's path and new sizes, or null when no split runs that way.
 */
export function nudgeDivider(
  layout: LayoutNode,
  groupId: string,
  side: Side,
  step: number,
): { path: number[]; sizes: number[] } | null {
  const dir = side === "left" || side === "right" ? "row" : "col";
  const leaf = pathTo(layout, groupId);
  if (!leaf) return null;
  // The innermost split of that direction around the pane.
  let split: Extract<LayoutNode, { t: "split" }> | undefined;
  let depth = 0;
  let node = layout;
  for (const [k, i] of leaf.entries()) {
    if (node.t !== "split") break;
    if (node.dir === dir) [split, depth] = [node, k];
    node = node.children[i];
  }
  if (!split) return null;
  const path = leaf.slice(0, depth);
  const index = leaf[depth];
  const shares = splitShares(split);
  const forward = side === "right" || side === "down";
  const edgeOnSide = forward ? index : index - 1;
  const d = edgeOnSide >= 0 && edgeOnSide < shares.length - 1 ? edgeOnSide : forward ? index - 1 : index;
  const pair = shares[d] + shares[d + 1];
  const first = dividerShare(pair, shares[d] + (forward ? step : -step));
  const sizes = [...shares];
  sizes[d] = first;
  sizes[d + 1] = pair - first;
  return { path, sizes };
}

function pathTo(node: LayoutNode, groupId: string): number[] | null {
  if (node.t === "leaf") return node.group === groupId ? [] : null;
  for (const [i, child] of node.children.entries()) {
    const p = pathTo(child, groupId);
    if (p) return [i, ...p];
  }
  return null;
}
