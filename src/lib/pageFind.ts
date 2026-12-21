const BLOCK = "p, pre, li, th, td";

/** The places under `root` where its text matches `query`, in reading order.
 * Case is ignored, any run of white space matches a space, and a match can
 * run over inline markup but not from one block into the next. */
export function findRanges(root: Element, query: string): Range[] {
  const words = query.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const pattern = new RegExp(
    words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("\\s+"),
    "giu",
  );

  const nodes: { node: Text; start: number }[] = [];
  let text = "";
  let block: Element | null = null;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode as Text;
    const b = node.parentElement?.closest(BLOCK) ?? root;
    // NUL is not white space, so no query matches across it.
    if (nodes.length && b !== block) text += "\0";
    block = b;
    nodes.push({ node, start: text.length });
    text += node.data;
  }

  let at = 0;
  const seek = (offset: number) => {
    while (at + 1 < nodes.length && nodes[at + 1].start <= offset) at++;
    return nodes[at];
  };
  return [...text.matchAll(pattern)].map((m) => {
    const range = document.createRange();
    const from = seek(m.index);
    range.setStart(from.node, m.index - from.start);
    const last = m.index + m[0].length - 1;
    const to = seek(last);
    range.setEnd(to.node, last + 1 - to.start);
    return range;
  });
}

/** Paints `ranges` with the `::highlight(name)` style, without touching the
 * DOM React owns. Returns the undo. Views on screen together share a name. */
export function paintRanges(name: string, ranges: Range[]): () => void {
  // ponytail: WebKit before Safari 17.2 has no highlights; there find still
  // counts and scrolls. Draw boxes over the text if that is not enough.
  if (typeof Highlight === "undefined") return () => {};
  const highlight = CSS.highlights.get(name) ?? new Highlight();
  CSS.highlights.set(name, highlight);
  for (const r of ranges) highlight.add(r);
  return () => {
    for (const r of ranges) highlight.delete(r);
  };
}

/** Scrolls `view`, and a wide block inside it, until `range` shows. */
export function revealRange(view: Element, range: Range) {
  const wide = range.startContainer.parentElement?.closest(".overflow-x-auto");
  if (wide) {
    const r = range.getBoundingClientRect();
    const box = wide.getBoundingClientRect();
    if (r.left < box.left || r.right > box.right)
      wide.scrollLeft += r.left - box.left - box.width / 2;
  }
  const r = range.getBoundingClientRect();
  const box = view.getBoundingClientRect();
  // The find bar covers the view's top edge.
  if (r.top < box.top + 48 || r.bottom > box.bottom)
    view.scrollTop += r.top - box.top - box.height / 2;
}
