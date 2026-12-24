import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  X,
  Plus,
  SplitSquareHorizontal,
  SplitSquareVertical,
  Trash2,
  BellOff,
  Maximize2,
  Minimize2,
  FileText,
  Activity,
  Keyboard,
  BookOpen,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  useSessions,
  terminalDisplayTitle,
  terminalMachine,
  type PaneGroup,
  type TabView,
} from "@/store/sessions";
import { viewToPanel } from "@/lib/views";
import { addTerminal, splitPane } from "@/lib/launch";
import {
  reorderIndex,
  setClonedDragImage,
  flipCapture,
  flipReorder,
  flipState,
} from "@/lib/dragReorder";
import {
  closeTerminalConfirmed,
  closeAllTerminals,
  closeOtherTerminals,
  closeTerminalsToRight,
  copyTerminalFolder,
  openTerminalFolder,
  toggleMaximizePane,
  copyId,
} from "@/lib/actions";
import { useUI } from "@/store/ui";
import { shortcutLabel } from "@/store/keybindings";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuShortcut,
  ContextMenuSeparator,
} from "@/components/ui/context-menu";
import { EditableLabel } from "./EditableLabel";
import { StatusDot, terminalDotState } from "./StatusDot";
import { ActionTooltip } from "./ActionTooltip";

// What one side of the strip hides: whether any tab, and the most urgent
// state among the hidden tabs, with the tab nearest the edge in that state.
interface Edge {
  hidden: boolean;
  state?: EdgeState;
  target?: string;
}
// Running is left out: nearly every terminal is running, so an arrow tinted
// for it would say nothing.
type EdgeState = "attention" | "busy";
const EDGE_RANK: EdgeState[] = ["attention", "busy"];
const EDGE_TINT: Record<EdgeState, string> = {
  attention: "bg-blue-500/15 text-blue-500 hover:bg-blue-500/25 hover:text-blue-500",
  busy: "bg-amber-500/15 text-amber-600 hover:bg-amber-500/25 hover:text-amber-600 dark:text-amber-500 dark:hover:text-amber-500",
};
const EDGE_LABEL: Record<EdgeState, string> = {
  attention: "a tab that needs attention",
  busy: "a working tab",
};
const NO_EDGE: Edge = { hidden: false };
const sameEdge = (a: Edge, b: Edge) =>
  a.hidden === b.hidden && a.state === b.state && a.target === b.target;

// One split column's tab strip: its terminals plus the new-terminal and split
// controls that act on this column.
export function TerminalTabs({
  sessionId,
  group,
  groupActive,
}: {
  sessionId: string;
  group: PaneGroup;
  // This pane is the focused one (its active tab is the focused terminal).
  groupActive: boolean;
}) {
  const setActiveTerminal = useSessions((s) => s.setActiveTerminal);
  const renameTerminal = useSessions((s) => s.renameTerminal);
  const reorderTerminal = useSessions((s) => s.reorderTerminal);
  const moveTerminalToGroup = useSessions((s) => s.moveTerminalToGroup);
  const setMuted = useSessions((s) => s.setMuted);
  const maximized = useSessions(
    (s) => s.sessions.find((x) => x.id === sessionId)?.maximized ?? false,
  );
  const split = useSessions(
    (s) => (s.sessions.find((x) => x.id === sessionId)?.groups.length ?? 0) > 1,
  );

  // The tab currently being dragged (synchronous ref for the dragover handler,
  // state for dimming it).
  const draggingId = useRef<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  // Whether hover-revealed controls (the close button) may show. A drag
  // suppresses mouse events, so :hover sticks on whatever tab the pointer ended
  // over; disarm on any drag and re-arm on the next real pointer move, which
  // re-establishes the correct :hover.
  const [hoverArmed, setHoverArmed] = useState(true);
  const renameReq = useUI((s) => s.renameTerminalReq);
  // Set by the Rename item so the menu it belongs to leaves focus alone on the
  // way out. Only one menu is open at a time, so one ref covers every tab.
  const renaming = useRef(false);
  const stripRef = useRef<HTMLDivElement>(null);
  const flip = useRef(flipState());

  // Scroll the strip horizontally (only) just enough to fully show a tab. Uses
  // offset geometry rather than scrollIntoView, so it ignores the FLIP
  // transform that's mid-animation right after a reorder and never scrolls an
  // ancestor on the vertical axis. Relies on the strip being the offset parent
  // (it's `relative`).
  const revealTab = (id: string) => {
    const strip = stripRef.current;
    const el = strip?.querySelector<HTMLElement>(
      `[data-tab-id="${CSS.escape(id)}"]`,
    );
    if (!strip || !el) return;
    const left = el.offsetLeft;
    const right = left + el.offsetWidth;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth)
      strip.scrollLeft = right - strip.clientWidth;
  };

  // The tabs scrolled out of view on each side, so an edge arrow can show
  // them and take on the colour of the most urgent one's dot.
  const [edges, setEdges] = useState<{ left: Edge; right: Edge }>({
    left: NO_EDGE,
    right: NO_EDGE,
  });
  const measureEdges = () => {
    const strip = stripRef.current;
    if (!strip) return;
    const states = new Map(
      group.terminals.map((t) => [t.id, t.view ? undefined : terminalDotState(t)]),
    );
    const from = strip.scrollLeft;
    const to = from + strip.clientWidth;
    const left: Edge = { hidden: false };
    const right: Edge = { hidden: false };
    // Nearest the edge wins a tie: walking left to right, the left side keeps
    // overwriting and the right side keeps its first.
    const note = (edge: Edge, id: string, nearer: boolean) => {
      edge.hidden = true;
      const state = states.get(id);
      if (!EDGE_RANK.includes(state as EdgeState)) return;
      const rank = EDGE_RANK.indexOf(state as EdgeState);
      const held = edge.state ? EDGE_RANK.indexOf(edge.state) : EDGE_RANK.length;
      if (rank < held || (rank === held && nearer)) {
        edge.state = state as EdgeState;
        edge.target = id;
      }
    };
    for (const el of strip.querySelectorAll<HTMLElement>("[data-tab-id]")) {
      const id = el.dataset.tabId!;
      if (el.offsetLeft < from - 1) note(left, id, true);
      else if (el.offsetLeft + el.offsetWidth > to + 1) note(right, id, false);
    }
    setEdges((e) =>
      sameEdge(e.left, left) && sameEdge(e.right, right) ? e : { left, right },
    );
  };
  const measureRef = useRef(measureEdges);
  measureRef.current = measureEdges;
  const stateKey = group.terminals
    .map((t) => `${t.id}:${t.view ? "" : terminalDotState(t)}`)
    .join(",");
  useLayoutEffect(() => measureRef.current(), [stateKey]);

  // A vertical wheel scrolls the strip sideways, since its scrollbar is
  // hidden. Not passive, unlike React's onWheel: WebKitGTK scrolls on its own
  // thread for passive listeners, and that ignores a vertical wheel here.
  useEffect(() => {
    const strip = stripRef.current;
    if (!strip) return;
    const onWheel = (e: WheelEvent) => {
      if (strip.scrollWidth <= strip.clientWidth) return;
      const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (!d) return;
      e.preventDefault();
      const unit =
        e.deltaMode === WheelEvent.DOM_DELTA_LINE
          ? 16
          : e.deltaMode === WheelEvent.DOM_DELTA_PAGE
            ? strip.clientWidth
            : 1;
      strip.scrollLeft += d * unit;
    };
    const measure = () => measureRef.current();
    const resized = new ResizeObserver(measure);
    resized.observe(strip);
    strip.addEventListener("wheel", onWheel, { passive: false });
    strip.addEventListener("scroll", measure, { passive: true });
    return () => {
      resized.disconnect();
      strip.removeEventListener("wheel", onWheel);
      strip.removeEventListener("scroll", measure);
    };
  }, []);

  // An edge arrow goes to the hidden tab its colour is for, else a strip's
  // width further.
  const scrollSide = (side: -1 | 1) => {
    const strip = stripRef.current;
    if (!strip) return;
    const target = (side < 0 ? edges.left : edges.right).target;
    if (target) revealTab(target);
    else strip.scrollLeft += side * strip.clientWidth * 0.8;
  };
  const edgeButton = (side: -1 | 1) => {
    const edge = side < 0 ? edges.left : edges.right;
    // Both arrows stay while the strip overflows, the spent one disabled: an
    // arrow that vanished would slide a tab's close button under the pointer.
    if (!edges.left.hidden && !edges.right.hidden) return null;
    const Icon = side < 0 ? ChevronLeft : ChevronRight;
    const dir = side < 0 ? "left" : "right";
    const label = edge.state
      ? `Show ${EDGE_LABEL[edge.state]}, to the ${dir}`
      : `Scroll tabs ${dir}`;
    return (
      <ActionTooltip label={label}>
        <Button
          variant="ghost"
          size="icon"
          data-testid={`tabs-${dir}`}
          data-state={edge.state}
          aria-label={label}
          disabled={!edge.hidden}
          onClick={() => scrollSide(side)}
          className={cn("size-7 shrink-0", edge.state && EDGE_TINT[edge.state])}
        >
          <Icon className="size-4" />
        </Button>
      </ActionTooltip>
    );
  };

  // FLIP: whenever the tab order changes, slide each tab from its previous
  // position to the new one so a reorder (drag or shortcut) animates.
  const order = group.terminals.map((t) => t.id).join(",");
  useLayoutEffect(() => {
    const strip = stripRef.current;
    if (strip) flipReorder(strip, "data-tab-id", "x", flip.current);
  }, [order]);

  // Keep the active tab in view: newly created (appended off-screen), selected,
  // or shifted by a keyboard reorder (move-terminal-left/right), which changes
  // the order but not the active id or the count. Skip during a drag, where the
  // drop handlers reveal the dragged tab instead.
  useEffect(() => {
    if (draggingId.current) return;
    const active = group.activeTerminalId;
    if (active) requestAnimationFrame(() => revealTab(active));
  }, [group.activeTerminalId, group.terminals.length, order]);

  // Clear the dragged state when any drag ends (e.g. dropped outside).
  useEffect(() => {
    const clear = () => {
      const id = draggingId.current;
      draggingId.current = null;
      setDragging(null);
      // A within-pane reorder changes neither the active tab nor the count, so
      // the active-tab effect won't run; a tab dropped at an edge can stay
      // partially clipped. Scroll it fully into view now it's at its final spot.
      if (id) requestAnimationFrame(() => revealTab(id));
    };
    const disarm = () => setHoverArmed(false);
    const rearm = () => setHoverArmed(true);
    window.addEventListener("dragend", clear);
    window.addEventListener("dragstart", disarm);
    window.addEventListener("pointermove", rearm);
    return () => {
      window.removeEventListener("dragend", clear);
      window.removeEventListener("dragstart", disarm);
      window.removeEventListener("pointermove", rearm);
    };
  }, []);

  // If the dragged tab left this pane (moved to another), clear the state here
  // too: its source element unmounted, so its dragend never fired, which would
  // otherwise keep the tab hidden (opacity-0) when it returns to this pane.
  useEffect(() => {
    if (dragging && !group.terminals.some((t) => t.id === dragging)) {
      draggingId.current = null;
      setDragging(null);
    }
  }, [dragging, group.terminals]);

  // While dragging within this pane, reorder live once the pointer crosses a
  // neighbour's middle.
  const onTabDragOver = (e: React.DragEvent, overId: string, overIndex: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const id = draggingId.current;
    if (!id || id === overId) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const after = e.clientX >= rect.left + rect.width / 2;
    const from = group.terminals.findIndex((t) => t.id === id);
    const to = reorderIndex(from, overIndex, after);
    if (from !== -1 && to !== from) {
      const strip = stripRef.current;
      if (strip) flipCapture(strip, "data-tab-id", "x", flip.current);
      reorderTerminal(sessionId, group.id, id, to);
    }
  };

  // A drop on this pane's strip. Within the pane it's already been reordered
  // live; a terminal from another pane moves here at the pointer's position.
  const onStripDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const id = e.dataTransfer.getData("text/plain");
    if (!id || group.terminals.some((t) => t.id === id)) return;
    const els = [
      ...(stripRef.current?.querySelectorAll<HTMLElement>("[data-tab-id]") ?? []),
    ];
    let to = els.length;
    for (let k = 0; k < els.length; k++) {
      const r = els[k].getBoundingClientRect();
      if (e.clientX < r.left + r.width / 2) {
        to = k;
        break;
      }
    }
    moveTerminalToGroup(sessionId, id, group.id, to);
    // The moved tab becomes active here, so the active-tab effect reveals it.
  };

  return (
    <div className="flex h-10 shrink-0 items-center border-b border-border bg-background">
      {/* Pinned outside the scroller so it's always reachable. Just a +; on
          hover it reveals a menu with the + (new terminal) and split, stacked. */}
      <div className="group/add relative ml-2 shrink-0">
        <ActionTooltip label="New terminal" shortcutId="new-terminal">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => void addTerminal(undefined, group.id)}
            aria-label="New terminal in this pane"
          >
            <Plus className="size-4" />
          </Button>
        </ActionTooltip>
        {/* Overlays the anchor (top-0) so on hover the + stays in place and the
            split drops in below it, like the button expanded into a menu. */}
        <div className="absolute left-0 top-0 z-30 hidden flex-col overflow-hidden rounded-md bg-background shadow-md ring-1 ring-border group-hover/add:flex group-focus-within/add:flex">
          <ActionTooltip label="New terminal" shortcutId="new-terminal" side="right">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void addTerminal(undefined, group.id)}
              aria-label="New terminal in this pane"
            >
              <Plus className="size-4" />
            </Button>
          </ActionTooltip>
          <ActionTooltip label="Split right" shortcutId="split-pane" side="right">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void splitPane(group.id, "row")}
              aria-label="Split right"
            >
              <SplitSquareHorizontal className="size-4" />
            </Button>
          </ActionTooltip>
          <ActionTooltip label="Split down" shortcutId="split-pane-down" side="right">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => void splitPane(group.id, "col")}
              aria-label="Split down"
            >
              <SplitSquareVertical className="size-4" />
            </Button>
          </ActionTooltip>
          {(split || maximized) && (
            <ActionTooltip
              label={maximized ? "Restore pane" : "Maximize pane"}
              shortcutId="maximize-pane"
              side="right"
            >
              <Button
                variant="ghost"
                size="icon"
                onClick={() => toggleMaximizePane(group.id)}
                aria-label={maximized ? "Restore pane" : "Maximize pane"}
              >
                {maximized ? (
                  <Minimize2 className="size-4" />
                ) : (
                  <Maximize2 className="size-4" />
                )}
              </Button>
            </ActionTooltip>
          )}
          <div className="h-px bg-border" />
          <ActionTooltip label="Close all terminals" shortcutId="close-all-terminals" side="right">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => closeAllTerminals(group.id)}
              aria-label="Close all terminals"
              className="hover:text-destructive"
            >
              <Trash2 className="size-4" />
            </Button>
          </ActionTooltip>
        </div>
      </div>
      {maximized && (
        <ActionTooltip label="Restore pane" shortcutId="maximize-pane">
          <Button
            variant="ghost"
            size="icon"
            className="shrink-0"
            onClick={() => toggleMaximizePane()}
            aria-label="Restore pane"
          >
            <Minimize2 className="size-4" />
          </Button>
        </ActionTooltip>
      )}
      {edgeButton(-1)}
      <div
        ref={stripRef}
        onDragOver={(e) => e.preventDefault()}
        onDrop={onStripDrop}
        className="no-scrollbar relative flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1"
      >
        {group.terminals.map((t, i) => (
          <ContextMenu key={t.id}>
            <ContextMenuTrigger asChild>
          <div
            data-testid="terminal-tab"
            data-tab-id={t.id}
            draggable
            onDragStart={(e) => {
              draggingId.current = t.id;
              setClonedDragImage(e, (clone) => {
                clone.removeAttribute("data-testid");
                clone.removeAttribute("data-tab-id");
              });
              setDragging(t.id);
              e.dataTransfer.setData("text/plain", t.id);
              e.dataTransfer.effectAllowed = "move";
            }}
            onDragOver={(e) => onTabDragOver(e, t.id, i)}
            onClick={() => {
              setActiveTerminal(sessionId, t.id);
              // Clicking a tab leaves DOM focus off the xterm (or no transition
              // at all when it's already the active tab), so the focused effect
              // won't refocus on its own; nudge it via the focus nonce.
              useUI.getState().focusTerminal();
            }}
            className={cn(
              "group relative flex h-8 max-w-52 shrink-0 cursor-pointer items-center gap-2 rounded-md px-3 text-sm",
              t.id === group.activeTerminalId
                ? "bg-secondary text-secondary-foreground"
                : cn(
                    "text-muted-foreground",
                    // Only while the pointer is really hovering: a drag freezes
                    // :hover on the tabs it passes over, so they stay lit as
                    // the dragged tab crosses them.
                    hoverArmed && "hover:bg-secondary/50",
                  ),
              dragging === t.id && "opacity-0",
            )}
          >
            {/* What the running program reports via OSC 9;4 (flatpak, systemd). */}
            {t.progress !== undefined && (
              <div
                data-testid="tab-progress"
                data-progress={t.progress}
                className="absolute inset-x-1 bottom-0.5 h-0.5 overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={cn(
                    "h-full bg-primary",
                    // Finite for the same repaint cost as the status dot's ping.
                    t.progress === "indeterminate" &&
                      "animate-pulse [animation-iteration-count:3] motion-reduce:animate-none",
                  )}
                  style={{
                    width:
                      t.progress === "indeterminate" ? "100%" : `${t.progress}%`,
                  }}
                />
              </div>
            )}
            {t.view ? <ViewIcon view={t.view} /> : <StatusDot state={terminalDotState(t)} />}
            {t.view ? (
              // A view's name comes from what it shows, as a Markdown tab
              // follows the file it is on.
              <span className={cn("truncate", groupActive && t.id === group.activeTerminalId && "font-semibold")}>
                {t.title}
              </span>
            ) : (
              <EditableLabel
                value={terminalDisplayTitle(t)}
                onCommit={(v) => renameTerminal(t.id, v)}
                fallback={t.defaultTitle}
                editSignal={renameReq?.id === t.id ? renameReq.nonce : undefined}
                onEditEnd={() => useUI.getState().clearTerminalRename()}
                className={cn(
                  "truncate",
                  groupActive && t.id === group.activeTerminalId && "font-semibold",
                )}
              />
            )}
            {t.muted && (
              <ActionTooltip label="Unmute notifications">
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    setMuted(t.id, false);
                  }}
                  className="rounded hover:bg-background/60"
                  aria-label="Unmute notifications"
                >
                  <BellOff className="size-3.5" />
                </button>
              </ActionTooltip>
            )}
            <ActionTooltip label={t.view ? "Close tab" : "Close terminal"} shortcutId="close-terminal">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  void closeTerminalConfirmed(t.id);
                }}
                className={cn(
                  "ml-1 rounded opacity-0 focus-visible:opacity-100 hover:bg-background/60",
                  // Only reveal on hover when not dragging and not in the brief
                  // window after a drag before the pointer moves (stuck :hover).
                  hoverArmed && "group-hover:opacity-100",
                )}
                aria-label={t.view ? "Close tab" : "Close terminal"}
              >
                <X className="size-3.5" />
              </button>
            </ActionTooltip>
          </div>
            </ContextMenuTrigger>
            <ContextMenuContent
              onCloseAutoFocus={(e) => {
                // The menu hands focus back as it closes, which would land on
                // the tab and blur the rename input. Renaming focuses the field
                // itself, so keep the menu out of it; every other item still
                // gets the focus returned for keyboard use.
                if (renaming.current) {
                  renaming.current = false;
                  e.preventDefault();
                }
              }}
            >
              {t.view ? (
                <ContextMenuItem
                  // Deferred past the menu's close, which would take the focus
                  // back from the panel.
                  onSelect={() => setTimeout(() => viewToPanel(t.id, t.view!, sessionId), 0)}
                >
                  Open as panel
                </ContextMenuItem>
              ) : (
                <>
                  <ContextMenuItem
                    onSelect={() => {
                      renaming.current = true;
                      useUI.getState().requestTerminalRename(t.id);
                    }}
                  >
                    Rename
                    <ContextMenuShortcut>{shortcutLabel("rename-terminal")}</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuItem onSelect={() => setMuted(t.id, !t.muted)}>
                    {t.muted ? "Unmute notifications" : "Mute notifications"}
                    <ContextMenuShortcut>{shortcutLabel("mute-terminal")}</ContextMenuShortcut>
                  </ContextMenuItem>
                  <ContextMenuSeparator />
                  <ContextMenuItem onSelect={() => void copyTerminalFolder(t.id)}>
                    Copy folder path
                  </ContextMenuItem>
                  {!terminalMachine(t.id) && (
                    <ContextMenuItem onSelect={() => void openTerminalFolder(t.id)}>
                      Open folder
                    </ContextMenuItem>
                  )}
                  <ContextMenuItem onSelect={() => void copyId("terminal", t.id)}>
                    Copy terminal ID
                    <ContextMenuShortcut className="font-mono">{t.id.slice(0, 8)}</ContextMenuShortcut>
                  </ContextMenuItem>
                </>
              )}
              <ContextMenuSeparator />
              <ContextMenuItem
                // May open a confirm dialog; defer past the menu's close like
                // the session menu items.
                onSelect={() => setTimeout(() => void closeTerminalConfirmed(t.id), 0)}
              >
                Close
                <ContextMenuShortcut>{shortcutLabel("close-terminal")}</ContextMenuShortcut>
              </ContextMenuItem>
              {group.terminals.length > 1 && (
                <ContextMenuItem
                  onSelect={() => setTimeout(() => closeOtherTerminals(t.id), 0)}
                >
                  Close others
                </ContextMenuItem>
              )}
              {group.terminals[group.terminals.length - 1].id !== t.id && (
                <ContextMenuItem
                  onSelect={() => setTimeout(() => closeTerminalsToRight(t.id), 0)}
                >
                  Close to the right
                </ContextMenuItem>
              )}
            </ContextMenuContent>
          </ContextMenu>
        ))}
      </div>
      {edgeButton(1)}
    </div>
  );
}

const VIEW_ICONS = { notes: FileText, usage: Activity, shortcuts: Keyboard, markdown: BookOpen };

function ViewIcon({ view }: { view: TabView }) {
  const Icon = VIEW_ICONS[view.kind];
  return <Icon className="size-3.5 shrink-0" />;
}
