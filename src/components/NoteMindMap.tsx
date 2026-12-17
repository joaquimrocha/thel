import type { OutlineNode } from "@/lib/markdown";

// One column per tree level, as wide as its widest box plus GAP for the
// lines, and one row per leaf.
const GAP = 48;
const ROW = 30;
const PAD = 12;
// Labels past this length are cut, with the full text in a tooltip, so a box
// (about CHAR_PX per character at text-xs, measured in the panel's font) still
// leaves room in its column for the line to the next level.
const MAX_CHARS = 20;
const CHAR_PX = 6.5;
const BOX_H = 22;

interface Placed {
  node: OutlineNode;
  x: number;
  y: number;
  parent?: Placed;
}

const cut = (s: string) =>
  s.length > MAX_CHARS ? `${s.slice(0, MAX_CHARS - 1)}…` : s;
const boxWidth = (n: OutlineNode) => Math.max(cut(n.label).length, 1) * CHAR_PX + 16;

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
 * title heading starts from that heading, not from `root` above it. */
export function NoteMindMap({ root }: { root: OutlineNode }) {
  const only = root.children.length === 1 ? root.children[0] : undefined;
  const nodes = place(only && only.children.length > 0 ? only : root);
  const width = Math.max(...nodes.map((n) => n.x + boxWidth(n.node))) + PAD;
  const height = Math.max(...nodes.map((n) => n.y)) + ROW / 2 + PAD;
  return (
    <svg
      role="img"
      aria-label="Mind map of the notes"
      width={width}
      height={height}
      className="text-xs"
    >
      {nodes.map((n, i) => {
        if (!n.parent) return null;
        const from = n.parent.x + boxWidth(n.parent.node);
        const mid = (from + n.x) / 2;
        return (
          <path
            key={`e${i}`}
            d={`M${from},${n.parent.y} C${mid},${n.parent.y} ${mid},${n.y} ${n.x},${n.y}`}
            fill="none"
            className="stroke-border"
            strokeWidth={1.5}
          />
        );
      })}
      {nodes.map((n, i) => (
        <g key={`n${i}`}>
          <title>{n.node.label}</title>
          <rect
            x={n.x}
            y={n.y - BOX_H / 2}
            width={boxWidth(n.node)}
            height={BOX_H}
            rx={6}
            className={
              n.parent
                ? "fill-muted stroke-border"
                : "fill-violet-500/20 stroke-violet-400"
            }
          />
          <text
            x={n.x + 8}
            y={n.y}
            dominantBaseline="central"
            className={
              n.parent ? "fill-foreground" : "fill-violet-700 font-semibold dark:fill-violet-300"
            }
          >
            {cut(n.node.label)}
          </text>
        </g>
      ))}
    </svg>
  );
}
