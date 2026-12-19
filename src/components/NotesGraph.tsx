import { useEffect, useMemo } from "react";
import { cn } from "@/lib/utils";
import { noteLinks } from "@/lib/markdown";
import { useSessions } from "@/store/sessions";
import { useNotes, reposOf, profileNoteId, type NoteScope } from "@/store/notes";
import { useProfiles } from "@/store/profiles";
import { useUI } from "@/store/ui";

const DOT = 7;
// Room past the ring for a label: half its width beside a node, a line of
// text above or below one.
const LABEL_X = 70;
const LABEL_Y = 34;
const MAX_CHARS = 18;

/** A note a link can point at, as the graph and backlinks show it. */
export interface NoteNode {
  /** The note's id: a session id, or a repo or profile note id. */
  id: string;
  /** What a link names it by: the session name, repo:<name> or
   * profile:<name>. */
  name: string;
  label: string;
  kind: NoteScope;
  open: () => void;
}

/** Every note of this window: the sessions', their repos' and the
 * profile's. */
export function useNoteNodes(): NoteNode[] {
  const sessions = useSessions((s) => s.sessions);
  const openSessionNotes = useUI((s) => s.openSessionNotes);
  const activeSessionId = useSessions((s) => s.activeSessionId);
  const profile = useProfiles((s) => s.profiles.find((p) => p.id === s.currentId));
  const currentId = useProfiles((s) => s.currentId);

  return useMemo<NoteNode[]>(() => {
    // The notes panel belongs to a session, so a profile note opens
    // through the active one.
    const via = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
    const name = profile?.name ?? "Default";
    return [
      ...sessions.map((s) => ({
        id: s.id,
        name: s.name,
        label: s.name,
        kind: "session" as const,
        open: () => openSessionNotes(s.id),
      })),
      ...reposOf(sessions).map((r) => ({
        id: r.noteId,
        name: `repo:${r.name}`,
        label: `${r.name} repo`,
        kind: "repo" as const,
        open: () => openSessionNotes(r.via.id, "repo"),
      })),
      ...(via
        ? [
            {
              id: profileNoteId(currentId),
              name: `profile:${name}`,
              label: `${name} profile`,
              kind: "profile" as const,
              open: () => openSessionNotes(via.id, "profile"),
            },
          ]
        : []),
    ];
  }, [sessions, activeSessionId, profile?.name, currentId, openSessionNotes]);
}

/** useNoteNodes, loaded and with the links between them. */
export function useNoteGraph() {
  const nodes = useNoteNodes();
  const notes = useNotes((s) => s.notes);

  // Sidebar rows load their sessions' notes, but a folded group has no rows,
  // and nothing else loads repo notes.
  useEffect(() => {
    for (const n of nodes) void useNotes.getState().loadNote(n.id);
  }, [nodes]);

  const links = useMemo(() => noteLinks(nodes, notes), [nodes, notes]);
  return { nodes, links };
}

/**
 * Obsidian's graph view for this window: the open note and every session,
 * repo or profile note a note links to or from, with an arrow per link. A click opens
 * that note.
 */
export function NotesGraph({ noteId }: { noteId: string }) {
  const { nodes, links } = useNoteGraph();
  const shown = nodes.filter(
    (n) => n.id === noteId || links.some((l) => l.from === n.id || l.to === n.id),
  );

  // ponytail: nodes on a circle, in sidebar order. Edges cross freely once
  // there are many; a force layout is the upgrade if graphs grow that big.
  // The ring grows with the node count and the graph is drawn at that size,
  // not stretched to the pane.
  const r = shown.length > 1 ? Math.min(170, Math.max(70, shown.length * 18)) : 0;
  const width = 2 * (r + LABEL_X);
  const height = 2 * (r + LABEL_Y);
  const at = new Map(
    shown.map((s, i) => {
      const a = (2 * Math.PI * i) / shown.length - Math.PI / 2;
      // Labels go on the outer side, away from the edges that arrive from
      // the middle.
      const up = shown.length > 1 && Math.sin(a) < -0.01;
      return [
        s.id,
        { x: width / 2 + r * Math.cos(a), y: height / 2 + r * Math.sin(a), up },
      ];
    }),
  );

  return (
    <div className="space-y-2">
      {links.length === 0 && (
        <p className="text-muted-foreground">
          No links yet. Write [[name]] in a note to link to another session, or
          [[repo:name]] or [[profile:name]] to link to a repo's or this
          window's profile's note.
        </p>
      )}
      <svg
        role="img"
        aria-label="Graph of linked notes"
        viewBox={`0 0 ${width} ${height}`}
        width={width}
        height={height}
        className="mx-auto block h-auto max-w-full text-xs"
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
        {shown.map((n) => {
          const p = at.get(n.id)!;
          const current = n.id === noteId;
          const name =
            n.label.length > MAX_CHARS
              ? `${n.label.slice(0, MAX_CHARS - 1)}…`
              : n.label;
          const look = cn(
            current ? "fill-violet-400 stroke-violet-300" : "fill-muted stroke-border",
          );
          return (
            <g
              key={n.id}
              role="button"
              tabIndex={0}
              aria-label={n.label}
              onClick={n.open}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  n.open();
                }
              }}
              className="cursor-pointer outline-none [&:focus-visible>circle]:stroke-ring"
            >
              <title>{n.label}</title>
              {/* A click target bigger than the dot, reaching its label. */}
              <circle cx={p.x} cy={p.y} r={20} fill="transparent" />
              {/* Profiles are diamonds, repos squares, sessions dots. */}
              {n.kind === "profile" ? (
                <rect
                  x={p.x - DOT}
                  y={p.y - DOT}
                  width={DOT * 2}
                  height={DOT * 2}
                  rx={2}
                  strokeWidth={2}
                  transform={`rotate(45 ${p.x} ${p.y})`}
                  className={look}
                />
              ) : n.kind === "repo" ? (
                <rect
                  x={p.x - DOT}
                  y={p.y - DOT}
                  width={DOT * 2}
                  height={DOT * 2}
                  rx={2}
                  strokeWidth={2}
                  className={look}
                />
              ) : (
                <circle cx={p.x} cy={p.y} r={DOT} strokeWidth={2} className={look} />
              )}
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
