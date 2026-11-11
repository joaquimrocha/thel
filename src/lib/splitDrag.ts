// Whether a split divider is being dragged. Terminals skip their fit while it
// is, so a full-screen program redraws once at the end instead of every frame.
let dragging = false;
const ends = new Set<() => void>();

/** True while the user drags a split divider. */
export const splitDragging = () => dragging;

/** Starts or ends a divider drag; ending it calls every onSplitDragEnd. */
export function setSplitDragging(on: boolean) {
  dragging = on;
  if (!on) ends.forEach((f) => f());
}

/** Calls `f` when a divider drag ends. Returns the unsubscribe. */
export function onSplitDragEnd(f: () => void): () => void {
  ends.add(f);
  return () => ends.delete(f);
}
