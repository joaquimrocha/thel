import { useMemo } from "react";
import { cn } from "@/lib/utils";
import { noteLinks } from "@/lib/markdown";
import { useSessions } from "@/store/sessions";
import { useNotes } from "@/store/notes";
import { useUI } from "@/store/ui";

const SIZE = 480;
const DOT = 7;
const MAX_CHARS = 18;

/**
 * Obsidian's graph view for this window: the open session and every session
 * a note links to or from, with an arrow per link. A click opens that
 * session's notes.
 */
export function NotesGraph({ sessionId }: { sessionId: string }) {
  const sessions = useSessions((s) => s.sessions);
  const notes = useNotes((s) => s.notes);
  const openSessionNotes = useUI((s) => s.openSessionNotes);

  const links = useMemo(() => noteLinks(sessions, notes), [sessions, notes]);
  const shown = sessions.filter(
    (s) =>
      s.id === sessionId || links.some((l) => l.from === s.id || l.to === s.id),
  );

  // ponytail: nodes on a circle, in sidebar order. Edges cross freely once
  // there are many; a force layout is the upgrade if graphs grow that big.
  const r = shown.length > 1 ? SIZE / 2 - 70 : 0;
  const at = new Map(
    shown.map((s, i) => {
      const a = (2 * Math.PI * i) / shown.length - Math.PI / 2;
      // Labels go on the outer side, away from the edges that arrive from
      // the middle.
      const up = shown.length > 1 && Math.sin(a) < -0.01;
      return [
        s.id,
        { x: SIZE / 2 + r * Math.cos(a), y: SIZE / 2 + r * Math.sin(a), up },
      ];
    }),
  );

  return (
    <div className="space-y-2">
      {links.length === 0 && (
        <p className="text-muted-foreground">
          No links yet. Write [[name]] in a note to link to another session.
        </p>
      )}
      <svg
        role="img"
        aria-label="Graph of linked notes"
        viewBox={`0 0 ${SIZE} ${SIZE}`}
        className="w-full text-xs"
      >
        <defs>
          <marker
            id="notes-graph-arrow"
            viewBox="0 0 10 10"
            refX={10}
            refY={5}
            markerWidth={6}
            markerHeight={6}
            orient="auto-start-reverse"
          >
            <path d="M0,0 L10,5 L0,10 z" className="fill-muted-foreground" />
          </marker>
        </defs>
        {links.map((l) => {
          const a = at.get(l.from);
          const b = at.get(l.to);
          if (!a || !b) return null;
          const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
          const ux = (b.x - a.x) / len;
          const uy = (b.y - a.y) / len;
          return (
            <line
              key={`${l.from}>${l.to}`}
              x1={a.x + ux * (DOT + 2)}
              y1={a.y + uy * (DOT + 2)}
              x2={b.x - ux * (DOT + 3)}
              y2={b.y - uy * (DOT + 3)}
              className="stroke-muted-foreground/60"
              strokeWidth={1.5}
              markerEnd="url(#notes-graph-arrow)"
            />
          );
        })}
        {shown.map((s) => {
          const p = at.get(s.id)!;
          const current = s.id === sessionId;
          const name =
            s.name.length > MAX_CHARS
              ? `${s.name.slice(0, MAX_CHARS - 1)}…`
              : s.name;
          return (
            <g
              key={s.id}
              role="button"
              tabIndex={0}
              aria-label={s.name}
              onClick={() => openSessionNotes(s.id)}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  openSessionNotes(s.id);
                }
              }}
              className="cursor-pointer outline-none [&:focus-visible>circle]:stroke-ring"
            >
              <title>{s.name}</title>
              {/* A click target bigger than the dot, reaching its label. */}
              <circle cx={p.x} cy={p.y} r={20} fill="transparent" />
              <circle
                cx={p.x}
                cy={p.y}
                r={DOT}
                strokeWidth={2}
                className={cn(
                  current
                    ? "fill-violet-400 stroke-violet-300"
                    : "fill-muted stroke-border",
                )}
              />
              <text
                x={p.x}
                y={p.up ? p.y - DOT - 8 : p.y + DOT + 14}
                textAnchor="middle"
                className={
                  current
                    ? "fill-foreground font-semibold"
                    : "fill-muted-foreground"
                }
              >
                {name}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
}
