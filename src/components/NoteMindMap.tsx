import type { OutlineNode } from "@/lib/markdown";
import { cn } from "@/lib/utils";
import { Inline, type NoteParts } from "./Markdown";

// One column per tree level, as wide as its widest box plus GAP for the
// lines, and one row per leaf.
const GAP = 48;
const ROW = 30;
const PAD = 12;
// Labels past this length are cut, with the full text in a tooltip. A box is
// about CHAR_PX per character at text-xs, measured in the panel's font.
const MAX_CHARS = 20;
// Longer with links in it, since a link that is cut off can't be clicked.
const MAX_LINK_CHARS = 40;
const CHAR_PX = 6.5;
// The padding a tag is drawn with.
const TAG_PX = 8;
const BOX_H = 22;

interface Placed {
  node: OutlineNode;
  x: number;
  y: number;
  parent?: Placed;
}

const cut = (s: string) =>
  s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS - 1)}…` : s;
const boxWidth = ({ label, spans }: OutlineNode) =>
  spans
    ? Math.min(label.length, MAX_LINK_CHARS) * CHAR_PX +
      spans.filter((s) => s.t === "tag").length * TAG_PX +
      16
    : Math.max(cut(label).length, 1) * CHAR_PX + 16;

// Leaves take the next free row; a parent sits halfway between its first and
// last child, the usual tidy-tree layout for a left-to-right mind map.
function place(root: OutlineNode): Placed[] {
  const widest: number[] = [];
  const measure = (node: OutlineNode, depth: number) => {
    widest[depth] = Math.max(widest[depth] ?? 0, boxWidth(node));
    for (const c of node.children) measure(c, depth + 1);
  };
  measure(root, 0);
  const colX = [PAD];
  for (const w of widest) colX.push(colX[colX.length - 1] + w + GAP);

  const out: Placed[] = [];
  let row = 0;
  const walk = (node: OutlineNode, depth: number, parent?: Placed): Placed => {
    const p: Placed = { node, x: colX[depth], y: 0, parent };
    out.push(p);
    if (node.children.length === 0) {
      p.y = PAD + row++ * ROW + ROW / 2;
    } else {
      const kids = node.children.map((c) => walk(c, depth + 1, p));
      p.y = (kids[0].y + kids[kids.length - 1].y) / 2;
    }
    return p;
  };
  walk(root, 0);
  return out;
}

/** A note's outline drawn as a left-to-right mind map. A note under one
 * title heading starts from that heading, not from `root` above it. Links
 * and tags in a label work as in the rendered note, drawn by `parts`. */
export function NoteMindMap({ root, parts }: { root: OutlineNode; parts: NoteParts }) {
  const only = root.children.length === 1 ? root.children[0] : undefined;
  const nodes = place(only && only.children.length > 0 ? only : root);
  const width = Math.max(...nodes.map((n) => n.x + boxWidth(n.node))) + PAD;
  const height = Math.max(...nodes.map((n) => n.y)) + ROW / 2 + PAD;
  return (
    <div
      role="group"
      aria-label="Mind map of the notes"
      style={{ width, height }}
      className="relative text-xs"
    >
      <svg aria-hidden width={width} height={height} className="absolute inset-0">
        {nodes.map((n, i) => {
          if (!n.parent) return null;
          const from = n.parent.x + boxWidth(n.parent.node);
          const mid = (from + n.x) / 2;
          return (
            <path
              key={i}
              d={`M${from},${n.parent.y} C${mid},${n.parent.y} ${mid},${n.y} ${n.x},${n.y}`}
              fill="none"
              className="stroke-border"
              strokeWidth={1.5}
            />
          );
        })}
      </svg>
      {nodes.map((n, i) => (
        <div
          key={i}
          data-map-node
          title={n.node.label}
          // The width is an estimate, so wide letters may take some of the gap.
          style={{
            left: n.x,
            top: n.y - BOX_H / 2,
            minWidth: boxWidth(n.node),
            maxWidth: boxWidth(n.node) + GAP / 2,
            height: BOX_H,
          }}
          className={cn(
            "absolute w-max truncate rounded-md border px-[7px] leading-5",
            n.parent
              ? "border-border bg-muted"
              : "border-violet-400 bg-violet-500/20 font-semibold text-violet-700 dark:text-violet-300",
          )}
        >
          {n.node.spans ? <Inline spans={n.node.spans} notes={parts} /> : cut(n.node.label)}
        </div>
      ))}
    </div>
  );
}
