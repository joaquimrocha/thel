import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Plus,
  Activity,
  Bell,
  GitBranch,
  GitMerge,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  Zap,
  ChevronDown,
  ChevronRight,
  FileText,
  MoreVertical,
  Network,
  Server,
  ShieldOff,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { useSessions, revertBrokenIcon, sessionTerminals, type Session } from "@/store/sessions";
import { useMachineLinks } from "@/store/machineLinks";
import { useNotes } from "@/store/notes";
import { usePrefs } from "@/store/prefs";
import { useNotifications } from "@/store/notifications";
import { useUI, SIDEBAR_MIN, SIDEBAR_MAX } from "@/store/ui";
import {
  closeSessionConfirmed,
  makeSessionsInactive,
  closeSessionsConfirmed,
  copyFolderPath,
  copySessionPort,
  moveSessionsToProfileToasted,
  openFolder,
  toggleProfileUsage,
} from "@/lib/actions";
import { useProfiles, type Profile } from "@/store/profiles";
import { abbreviatePath } from "@/lib/paths";
import { createSessionInDir } from "@/lib/launch";
import { openUrl } from "@/lib/pty";
import { shortcutLabel, useKeybindings } from "@/store/keybindings";
import {
  dropAnchor,
  setClonedDragImage,
  flipCapture,
  flipReorder,
  flipState,
} from "@/lib/dragReorder";
import {
  sidebarItems,
  itemSessions,
  itemEdgeId,
  sessionsInDisplayOrder,
  sessionNameInGroup,
  isInactive,
  inactiveItems,
  LOOSE_INACTIVE,
  sectionGroupKey,
  type RepoGroup,
  type SidebarItem,
} from "@/lib/sessionGroups";
import { StatusDot, sessionDotState } from "./StatusDot";
import { showTrust, trustEnd } from "@/lib/sessionBridge";
import { ActionTooltip } from "./ActionTooltip";
import { ProfileMenu } from "./Titlebar";
import { DevicesButton } from "./RemoteDevices";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
} from "@/components/ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuShortcut,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubTrigger,
  ContextMenuSubContent,
} from "@/components/ui/context-menu";

// A session row and a group header each open one menu two ways, right-click
// and the 3-dot button, so their items are written once against either kit.
const CONTEXT_KIT = {
  Item: ContextMenuItem,
  Separator: ContextMenuSeparator,
  Sub: ContextMenuSub,
  SubTrigger: ContextMenuSubTrigger,
  SubContent: ContextMenuSubContent,
};
const DROPDOWN_KIT = {
  Item: DropdownMenuItem,
  Separator: DropdownMenuSeparator,
  Sub: DropdownMenuSub,
  SubTrigger: DropdownMenuSubTrigger,
  SubContent: DropdownMenuSubContent,
};
type MenuKit = typeof CONTEXT_KIT | typeof DROPDOWN_KIT;

function MoveToProfileSub({
  kit,
  onMove,
}: {
  kit: MenuKit;
  onMove: (profile: Profile) => void;
}) {
  const profiles = useProfiles((s) => s.profiles);
  const currentId = useProfiles((s) => s.currentId);
  const others = profiles.filter((p) => p.id !== currentId);
  if (others.length === 0) return null;
  const { Item, Sub, SubTrigger, SubContent } = kit;
  return (
    <Sub>
      <SubTrigger>Move to profile</SubTrigger>
      <SubContent>
        {others.map((p) => (
          <Item key={p.id} className="justify-start" onSelect={() => onMove(p)}>
            {p.color && (
              <span className="size-2 rounded-full" style={{ backgroundColor: p.color }} />
            )}
            {p.name}
          </Item>
        ))}
      </SubContent>
    </Sub>
  );
}

// Rail chunks: a group is one run of icons, and so is each stretch of loose
// sessions between groups, so the separators line up with the list's own.
function chunkItems(items: SidebarItem[]): Session[][] {
  const chunks: Session[][] = [];
  let looseRun: Session[] | null = null;
  for (const it of items) {
    if (it.t === "group") {
      looseRun = null;
      chunks.push(it.group.sessions);
      continue;
    }
    if (!looseRun) {
      looseRun = [];
      chunks.push(looseRun);
    }
    looseRun.push(it.session);
  }
  return chunks;
}

// Long enough to follow a row that jumps far, as one raised to the top.
const STATUS_MOVE_MS = 300;

const listensOnPorts = (session: Session) =>
  session.groups.some((g) => g.terminals.some((t) => t.ports?.length));

// Whether the sidebar draws two versions of a session the same. It shows a
// session's own fields and a summary of its terminals, never a terminal's title
// or progress, which an agent's spinner changes several times a second.
function sameRow(a: Session, b: Session): boolean {
  if (a === b) return true;
  const ra = a as unknown as Record<string, unknown>;
  const rb = b as unknown as Record<string, unknown>;
  for (const k of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
    if (k !== "groups" && ra[k] !== rb[k]) return false;
  }
  return (
    sessionDotState(a) === sessionDotState(b) &&
    listensOnPorts(a) === listensOnPorts(b) &&
    isInactive(a, null) === isInactive(b, null)
  );
}

/** The sessions, kept at their previous identity while every change is one
 * the sidebar does not draw, so such a change does not re-render it. The
 * returned sessions may hold stale terminal fields: read live state from the
 * store, not from them. */
function useSidebarSessions(): Session[] {
  const prev = useRef<Session[] | null>(null);
  return useSessions((s) => {
    const p = prev.current;
    const next = s.sessions;
    if (p && p.length === next.length && p.every((x, i) => sameRow(x, next[i])))
      return p;
    prev.current = next;
    return next;
  });
}

export function SessionSidebar() {
  const sessions = useSidebarSessions();
  const activeSessionId = useSessions((s) => s.activeSessionId);
  const setActiveSession = useSessions((s) => s.setActiveSession);
  const openNewSession = useUI((s) => s.openNewSession);
  const openPalette = useUI((s) => s.setPaletteOpen);
  const openNotifications = useUI((s) => s.openNotifications);
  const unread = useNotifications((s) => s.items.filter((i) => !i.read).length);
  // The custom title bar carries the app menu; the sidebar takes it over when
  // the OS draws the window instead.
  const customTitlebar = usePrefs((s) => s.customTitlebar);
  const appMenuOpen = useUI((s) => s.profileMenuOpen);
  const focusTerminal = useUI((s) => s.focusTerminal);
  const width = useUI((s) => s.sidebarWidth);
  const collapsed = useUI((s) => s.sidebarCollapsed);
  const toggleSidebar = useUI((s) => s.toggleSidebar);
  const setSidebarWidth = useUI((s) => s.setSidebarWidth);
  const grouping = usePrefs((s) => s.groupSessionsByRepo);
  const collapsedRepos = useUI((s) => s.collapsedRepos);
  const toggleRepoCollapsed = useUI((s) => s.toggleRepoCollapsed);
  const expandRepo = useUI((s) => s.expandRepo);
  const items = grouping ? sidebarItems(sessions) : null;
  // Rows in display order, which the keyboard cursor walks; a folded group's
  // sessions are off screen and skipped (unless that would hide everything).
  const openInactive = useUI((s) => s.openInactive);
  const toggleInactive = useUI((s) => s.toggleInactive);
  const setInactiveOpen = useUI((s) => s.setInactiveOpen);
  const idle = (s: Session) => isInactive(s, activeSessionId);
  const visible: Session[] = sessionsInDisplayOrder(sessions, grouping, collapsedRepos, {
    activeId: activeSessionId,
    open: openInactive,
  });
  // Inactive sessions fold into a row at the end of their group, and into
  // the Inactive section at the end, under their group's name. A group with
  // no active session shows only there.
  const idleItems = inactiveItems(
    items ?? sessions.map((session): SidebarItem => ({ t: "session", session })),
    idle,
  );
  const shownItems = items?.filter((it) => itemSessions(it).some((s) => !idle(s))) ?? null;
  // The icon rail shows every session that runs something, folded groups
  // included, but in grouped display order so it matches the expanded list.
  // One chunk per group, and one per run of loose sessions between groups; a
  // thin line separates them.
  const railChunks: Session[][] = (items ? chunkItems(items) : [sessions])
    .map((c) => c.filter((s) => !idle(s)))
    .filter((c) => c.length > 0);
  // Switching to a session inside a folded group (palette, or cycling when
  // every group is folded) unfolds it, so the row you are now in is on
  // screen.
  useEffect(() => {
    if (!grouping) return;
    const s = useSessions.getState().sessions.find((x) => x.id === activeSessionId);
    const key = s?.repoMain ?? s?.repoRoot;
    if (key) expandRepo(key);
  }, [activeSessionId, grouping, expandRepo]);
  useEffect(() => {
    if (!collapsed || !activeSessionId) return;
    railRef.current
      ?.querySelector(`[data-rail-id="${CSS.escape(activeSessionId)}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [collapsed, activeSessionId]);
  const [hovered, setHovered] = useState(false);
  const [suppressOverlay, setSuppressOverlay] = useState(false);
  // Closing the collapsed fly-out lags the mouse leaving by a moment, so a
  // brief slip off the panel (or re-entering it) doesn't snap it shut.
  const hideTimer = useRef<number | null>(null);
  const cancelHide = () => {
    if (hideTimer.current !== null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };
  useEffect(() => cancelHide, []);
  // A row's context menu portals its content and puts pointer-events:none on
  // the body, which fires a spurious mouseleave on the rail that would hide
  // the fly-out (and the menu anchored in it). Hold it open while a menu is
  // up; on close, hide unless the pointer is back over the rail.
  const rowMenuOpen = useRef(false);
  const railRef = useRef<HTMLDivElement>(null);
  const onRowMenuOpenChange = (open: boolean) => {
    rowMenuOpen.current = open;
    if (open) {
      cancelHide();
      return;
    }
    cancelHide();
    hideTimer.current = window.setTimeout(() => {
      // Checked inside the timeout: by then Radix has restored the body's
      // pointer events, so :hover is reliable again.
      if (!railRef.current?.matches(":hover")) setHovered(false);
    }, 200);
  };
  // Keyboard navigation cursor while the list is focused.
  const [navFocused, setNavFocused] = useState(false);
  const [highlight, setHighlight] = useState(0);

  // Drag-to-reorder, mirroring the terminal tab strip: the dragged row is
  // hidden (opacity-0) so its slot reads as the empty landing space, the list
  // reorders live as the pointer crosses a neighbour's middle, and a FLIP pass
  // slides the rows that move. A group header drags its whole group the same
  // way, so `drag` holds the block of sessions in flight rather than one id.
  const reorderSessionBlock = useSessions((s) => s.reorderSessionBlock);
  const drag = useRef<{ ids: string[]; key: string; group: boolean } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  // A drag suppresses mouse events, so :hover sticks on the row the pointer
  // ended over, leaving its action buttons visible. Disarm on any drag and
  // re-arm on the next real pointer move.
  const [hoverArmed, setHoverArmed] = useState(true);
  const listRef = useRef<HTMLDivElement>(null);
  const flip = useRef(flipState());

  // After every render, not only a reorder: a session that changes status
  // moves between its group, an Inactive row and the top without the order
  // changing. A move of the sidebar's own slides as fast as a drag needs.
  useLayoutEffect(() => {
    const list = listRef.current;
    if (list) flipReorder(list, "data-flip-id", "y", flip.current, drag.current ? 150 : STATUS_MOVE_MS);
  });

  useEffect(() => {
    const clear = () => {
      drag.current = null;
      setDragging(null);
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

  const startDrag = (
    e: React.DragEvent,
    key: string,
    ids: string[],
    group: boolean,
  ) => {
    drag.current = { ids, key, group };
    setClonedDragImage(e, (clone) => {
      clone.removeAttribute("data-row-id");
      clone.removeAttribute("data-flip-id");
      // Drop the keyboard-nav highlight ring so the dragged copy doesn't carry
      // a stray white border.
      clone.classList.remove("ring-1", "ring-ring");
    });
    setDragging(key);
    e.dataTransfer.setData("text/plain", key);
    e.dataTransfer.effectAllowed = "move";
  };

  // Land the block in flight beside `anchorId`, which is a session id: the
  // store moves the whole block there in one go.
  const dropBeside = (spot: { anchorId: string; after: boolean } | null) => {
    const d = drag.current;
    if (!d || !spot || d.ids.includes(spot.anchorId)) return;
    const list = listRef.current;
    if (list) flipCapture(list, "data-flip-id", "y", flip.current);
    reorderSessionBlock(d.ids, spot.anchorId, spot.after);
  };

  const pastMidpoint = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY >= rect.top + rect.height / 2;
  };

  // A row only reorders within its own group. Dragging it out would be futile
  // anyway: a session belongs to its repo's group wherever it lands, so it
  // would snap straight back and look like the list jumped for nothing. To
  // move a group, drag its header. A group header or a loose session bubbles
  // to the item handler.
  const onRowDragOver = (e: React.DragEvent, session: Session) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const d = drag.current;
    if (!d) return;
    if (!items) {
      // Ungrouped: every row is its own unit, in the flat order.
      e.stopPropagation();
      dropBeside(
        dropAnchor(
          sessions,
          sessions.findIndex((s) => s.id === d.ids[0]),
          sessions.indexOf(session),
          pastMidpoint(e),
          (s) => s.id,
        ),
      );
      return;
    }
    if (d.group) return;
    const owner = items.find((it) =>
      itemSessions(it).some((s) => s.id === session.id),
    );
    if (!owner || owner.t !== "group") return;
    const covered = owner.group.sessions;
    const from = covered.findIndex((s) => s.id === d.ids[0]);
    if (from === -1) return;
    e.stopPropagation();
    dropBeside(
      dropAnchor(covered, from, covered.indexOf(session), pastMidpoint(e), (s) => s.id),
    );
  };

  // The top level: groups and loose sessions move as whole units.
  // `e.currentTarget` is the item's own box, so the midpoint that decides which
  // side to land on is the whole group's, not whichever row happens to be under
  // the pointer. Using a row's midpoint made a hair's movement over a group's
  // first row fling the dragged item clear of the entire group.
  const onItemDragOver = (e: React.DragEvent, item: SidebarItem) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const d = drag.current;
    if (!d || !items) return;
    const from = items.findIndex((it) =>
      itemSessions(it).some((s) => d.ids.includes(s.id)),
    );
    if (from === -1) return;
    // A grouped session stays in its group. Landing it beside another item
    // would put its repo's group wherever it went: a group is drawn where its
    // first session is, so dragging that row out drags the group with it.
    if (!d.group && items[from].t === "group") return;
    dropBeside(
      dropAnchor(items, from, items.indexOf(item), pastMidpoint(e), itemEdgeId),
    );
  };

  const handleToggle = () => {
    setHovered(false);
    if (!collapsed) {
      setSuppressOverlay(true);
      window.setTimeout(() => setSuppressOverlay(false), 400);
    }
    toggleSidebar();
  };

  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    const onMove = (ev: MouseEvent) =>
      setSidebarWidth(startW + ev.clientX - startX);
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      document.body.style.userSelect = "";
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    document.body.style.userSelect = "none";
  };

  const onListKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (visible.length === 0) return;
    const max = visible.length - 1;
    const cur = Math.min(highlight, max);
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      setHighlight(Math.min(max, cur + 1));
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      setHighlight(Math.max(0, cur - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      setActiveSession(visible[cur].id);
      e.currentTarget.blur();
      focusTerminal();
    } else if (e.key === "x" || e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      void closeSessionConfirmed(visible[cur].id);
      setHighlight(Math.max(0, Math.min(cur, max - 1)));
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.currentTarget.blur();
      focusTerminal();
    }
  };

  // Drag indices are positions in the flat session order, whichever way the
  // list is drawn; the keyboard highlight follows the drawn order.
  const renderRow = (session: Session, groupName?: string, copy = false) => (
    <SessionRow
      key={session.id}
      session={session}
      copy={copy}
      displayName={
        groupName ? sessionNameInGroup(session.name, groupName) : session.name
      }
      active={session.id === activeSessionId}
      highlighted={
        navFocused &&
        visible.indexOf(session) === Math.min(highlight, visible.length - 1)
      }
      dragging={dragging === session.id}
      hoverArmed={hoverArmed}
      onSelect={() => setActiveSession(session.id)}
      onClose={() => closeSessionConfirmed(session.id)}
      onDragStart={(e) => startDrag(e, session.id, [session.id], false)}
      onDragOver={(e) => onRowDragOver(e, session)}
      onMenuOpenChange={onRowMenuOpenChange}
    />
  );

  const notificationsButton = (
    <ActionTooltip label="Notifications" shortcutId="notifications">
      <Button
        variant="ghost"
        size="icon"
        className="relative"
        onClick={openNotifications}
        aria-label="Notifications"
      >
        <Bell className="size-4" />
        {unread > 0 && (
          <span className="absolute right-0.5 top-0.5 flex min-w-3.5 items-center justify-center rounded-full bg-blue-500 px-1 text-[10px] font-medium leading-none text-white">
            {unread > 9 ? "9+" : unread}
          </span>
        )}
      </Button>
    </ActionTooltip>
  );

  // Global actions that live at the bottom of the sidebar.
  const globalActions = (
    <>
      <ActionTooltip label="Command palette" shortcutId="palette">
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          onClick={() => openPalette(true)}
          aria-label="Command palette"
        >
          <Zap className="size-4" />
        </Button>
      </ActionTooltip>
      <ActionTooltip label="Resource usage of all sessions" shortcutId="profile-usage">
        <Button
          variant="ghost"
          size="icon"
          className="size-7"
          onClick={toggleProfileUsage}
          aria-label="Resource usage of all sessions"
        >
          <Activity className="size-4" />
        </Button>
      </ActionTooltip>
    </>
  );

  const body = (
    <>
      <div className="flex items-center justify-between px-2 py-1">
        {notificationsButton}
        {/* With the OS drawing the window there is no title bar to hold the app
            menu, so it sits here instead of a decorative logo. */}
        {!customTitlebar && <ProfileMenu withName={false} />}
        {!customTitlebar && <DevicesButton />}
        <ActionTooltip label="New session" shortcutId="new-session">
          <Button
            variant="ghost"
            size="icon"
            onClick={() => openNewSession()}
            aria-label="New session"
          >
            <Plus className="size-4" />
          </Button>
        </ActionTooltip>
      </div>

      <div
        data-session-list
        ref={listRef}
        tabIndex={0}
        onKeyDown={onListKeyDown}
        onFocus={() => {
          setNavFocused(true);
          const i = visible.findIndex((s) => s.id === activeSessionId);
          setHighlight(i >= 0 ? i : 0);
        }}
        onBlur={() => setNavFocused(false)}
        // Allow dropping in the gaps/padding between rows, not just on a row.
        onDragOver={(e) => e.preventDefault()}
        // `relative` makes this the rows' offset parent, which is what the FLIP
        // pass measures against (the tab strip does the same).
        className="thin-scrollbar relative flex-1 space-y-0.5 overflow-y-auto px-2 pb-2 pt-1 outline-none"
      >
        {sessions.length === 0 && (
          <p className="px-2 py-3 text-xs text-muted-foreground">
            No sessions yet.
          </p>
        )}
        {shownItems ? (
          shownItems.map((it, i, items) =>
            it.t === "group" ? (
              <RepoGroupRows
                key={it.group.key}
                group={it.group}
                folded={collapsedRepos.includes(it.group.key)}
                onToggle={() => toggleRepoCollapsed(it.group.key)}
                idle={idle}
                inactiveOpen={openInactive.includes(it.group.key)}
                onToggleInactive={() => toggleInactive(it.group.key)}
                renderRow={renderRow}
                hoverArmed={hoverArmed}
                onItemDragOver={(e) => onItemDragOver(e, it)}
                dragging={dragging === it.group.key}                onHeaderDragStart={(e) =>
                  startDrag(
                    e,
                    it.group.key,
                    it.group.sessions.map((s) => s.id),
                    true,
                  )
                }
              />
            ) : (
              <Fragment key={it.session.id}>
                {/* A loose session sits at the same level as the groups, so it
                    reads as a peer of them rather than part of a neighbour. */}
                {i > 0 && items[i - 1].t === "group" && (
                  <div role="separator" className="!my-1.5 border-t border-border" />
                )}
                {/* A loose session is its own item, so it takes the
                    item-level drop handler directly. */}
                <div onDragOver={(e) => onItemDragOver(e, it)}>
                  {renderRow(it.session)}
                </div>
                {items[i + 1]?.t === "group" && (
                  <div role="separator" className="!my-1.5 border-t border-border" />
                )}
              </Fragment>
            ),
          )
        ) : (
          sessions.filter((s) => !idle(s)).map((s) => renderRow(s))
        )}
        <InactiveRows
          items={idleItems}
          open={openInactive.includes(LOOSE_INACTIVE)}
          onToggle={() => toggleInactive(LOOSE_INACTIVE)}
          groupOpen={(key) => openInactive.includes(sectionGroupKey(key))}
          onToggleGroup={(key) => toggleInactive(sectionGroupKey(key))}
          onSetAllGroups={(open) => {
            const keys = idleItems.flatMap((it) => (it.t === "group" ? [sectionGroupKey(it.group.key)] : []));
            setInactiveOpen(open ? [LOOSE_INACTIVE, ...keys] : keys, open);
          }}
          flipKey={LOOSE_INACTIVE}
          renderRow={renderRow}
          copy={(key) =>
            openInactive.includes(key) &&
            !collapsedRepos.includes(key) &&
            !!shownItems?.some((it) => it.t === "group" && it.group.key === key)
          }
        />
      </div>

      <div className="flex items-center justify-between border-t border-border px-2 py-1.5">
        <SidebarMenu
          collapsed={collapsed}
          onToggleCollapsed={handleToggle}
          shortcutTarget={!collapsed}
        />
        <div className="flex items-center gap-0.5">{globalActions}</div>
      </div>
    </>
  );

  if (!collapsed) {
    return (
      <aside
        style={{ width }}
        className="relative flex shrink-0 flex-col border-r border-border bg-background"
      >
        {body}
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize sidebar"
          aria-valuenow={width}
          aria-valuemin={SIDEBAR_MIN}
          aria-valuemax={SIDEBAR_MAX}
          tabIndex={0}
          onMouseDown={startResize}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
              e.preventDefault();
              setSidebarWidth(width + (e.key === "ArrowRight" ? 16 : -16));
            }
          }}
          // Outside the sidebar, over the terminal's padding, so it stays clear
          // of the session list's scrollbar.
          className="absolute -right-2 top-0 z-10 h-full w-2 cursor-col-resize outline-none hover:bg-border focus-visible:bg-ring"
        />
      </aside>
    );
  }

  return (
    <div
      ref={railRef}
      className="relative flex w-12 shrink-0 flex-col items-center border-r border-border bg-background"
      // Don't fly the sidebar open mid-drag (e.g. selecting terminal text that
      // crosses onto the rail); only on a plain hover with no button held.
      onMouseEnter={(e) => {
        if (e.buttons === 0) {
          cancelHide();
          setHovered(true);
        }
      }}
      onMouseLeave={(e) => {
        // The window-resize grips sit a few px inside the bottom/left edges,
        // above the rail. Moving onto one isn't really leaving the sidebar, so
        // don't let approaching the edge snap the fly-out shut.
        if ((e.relatedTarget as Element | null)?.closest?.("[data-window-resize]"))
          return;
        if (rowMenuOpen.current) return;
        // The app menu is wider than the sidebar, so reaching for an item takes
        // the pointer off the rail; hiding there would close the menu with it.
        if (appMenuOpen) return;
        setSuppressOverlay(false);
        cancelHide();
        hideTimer.current = window.setTimeout(() => setHovered(false), 200);
      }}
    >
      <div className="flex h-10 w-full shrink-0 items-center justify-center">
        {notificationsButton}
      </div>
      <div
        data-session-rail
        className="thin-scrollbar flex flex-1 flex-col items-center gap-1.5 overflow-y-auto py-1"
      >
        {railChunks.map((chunk, i) => (
          <Fragment key={chunk[0].id}>
            {i > 0 && (
              <div
                role="separator"
                className="h-px w-6 shrink-0 bg-muted-foreground/40"
              />
            )}
            {chunk.map((s) => (
              <ActionTooltip key={s.id} label={s.name}>
                <button
                  data-rail-id={s.id}
                  onClick={() => setActiveSession(s.id)}
                  aria-label={s.name}
                  className={cn(
                    "flex size-7 items-center justify-center rounded-md",
                    s.id === activeSessionId
                      ? "bg-secondary"
                      : "hover:bg-secondary/50",
                  )}
                >
                  <StatusDot
                    state={sessionDotState(s)}
                    icon={s.icon}
                    onIconError={() => revertBrokenIcon(s.id, s.icon)}
                    className="size-2"
                  />
                </button>
              </ActionTooltip>
            ))}
          </Fragment>
        ))}
      </div>
      <div className="flex justify-center border-t border-border py-1.5">
        <SidebarMenu collapsed onToggleCollapsed={handleToggle} shortcutTarget />
      </div>

      {hovered && !suppressOverlay && (
        <div
          style={{ width }}
          className="absolute left-0 top-0 z-30 flex h-full flex-col border-r border-border bg-background shadow-xl duration-150 animate-in fade-in-0 slide-in-from-left-2"
        >
          {body}
        </div>
      )}
    </div>
  );
}

/**
 * The sidebar's own menu, anchored at the foot of the panel: it collapses or
 * expands the sidebar and carries the settings that shape the session list.
 * Hovering opens it, so the options are one gesture away, and clicking still
 * works for keyboard and touch.
 *
 * `shortcutTarget` marks the instance the shortcut drives. A collapsed sidebar
 * renders one menu on the rail and another in the hover fly-out, and only the
 * rail's is always on screen, so it takes the shortcut.
 */
function SidebarMenu({
  collapsed,
  onToggleCollapsed,
  shortcutTarget,
}: {
  collapsed: boolean;
  onToggleCollapsed: () => void;
  shortcutTarget: boolean;
}) {
  const grouping = usePrefs((s) => s.groupSessionsByRepo);
  const setGrouping = usePrefs((s) => s.setGroupSessionsByRepo);
  // Re-render on a rebind so the shortcuts shown here stay current.
  useKeybindings((s) => s.overrides);
  // The shortcut toggles the store's flag, so the instance it drives reads its
  // open state from there; the other keeps its own, purely for hover.
  const storeOpen = useUI((s) => s.sidebarMenuOpen);
  const setStoreOpen = useUI((s) => s.setSidebarMenuOpen);
  const [localOpen, setLocalOpen] = useState(false);
  const open = shortcutTarget ? storeOpen : localOpen;
  const setOpen = shortcutTarget ? setStoreOpen : setLocalOpen;
  // A hover-opened menu must not steal focus from the terminal, on open or on
  // close; one opened by the shortcut has to take it, or there is no way to
  // walk it, and hands it back to the button when it closes.
  const byPointer = useRef(false);
  // Closing lags the pointer leaving by a moment so the gap between the button
  // and the menu doesn't snap it shut on the way in.
  const closeTimer = useRef<number | null>(null);
  const cancelClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  };
  useEffect(() => cancelClose, []);
  const scheduleClose = () => {
    cancelClose();
    closeTimer.current = window.setTimeout(() => setOpen(false), 200);
  };

  // Leave the shared flag down when this instance goes away (collapsing the
  // sidebar swaps which one is on screen), so the next one doesn't come up open.
  useEffect(() => {
    if (!shortcutTarget) return;
    return () => setStoreOpen(false);
  }, [shortcutTarget, setStoreOpen]);

  const keys = shortcutLabel("toggle-sidebar");
  return (
    <div
      onMouseEnter={() => {
        cancelClose();
        byPointer.current = true;
        setOpen(true);
      }}
      onMouseLeave={scheduleClose}
    >
      {/* Not modal: a hover-opened menu must not lock pointer events on the
          rest of the window while the pointer is merely passing by. */}
      <DropdownMenu open={open} onOpenChange={setOpen} modal={false}>
        <ActionTooltip label="Sidebar menu" shortcutId="sidebar-menu">
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="size-7"
              onPointerDown={() => (byPointer.current = true)}
              aria-label="Sidebar menu"
            >
              <PanelLeft className="size-4" />
            </Button>
          </DropdownMenuTrigger>
        </ActionTooltip>
        <DropdownMenuContent
          side="top"
          align="start"
          className="w-56"
          onMouseEnter={cancelClose}
          onMouseLeave={scheduleClose}
          onOpenAutoFocus={(e) => {
            if (byPointer.current) e.preventDefault();
          }}
          onCloseAutoFocus={(e) => {
            if (byPointer.current) e.preventDefault();
            byPointer.current = false;
          }}
        >
          <DropdownMenuCheckboxItem
            checked={grouping}
            onCheckedChange={setGrouping}
            // Keep the menu up: toggling a setting is not done with it.
            onSelect={(e) => e.preventDefault()}
          >
            <Switch checked={grouping} tabIndex={-1} aria-hidden className="pointer-events-none" />
            Group sessions by repo
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem className="justify-start" onSelect={onToggleCollapsed}>
            {collapsed ? (
              <PanelLeftOpen className="size-4 shrink-0" />
            ) : (
              <PanelLeftClose className="size-4 shrink-0" />
            )}
            <span>{collapsed ? "Expand sidebar" : "Collapse sidebar"}</span>
            {keys && (
              <kbd className="ml-auto rounded border border-border bg-muted px-1 font-mono text-[10px] text-muted-foreground">
                {keys}
              </kbd>
            )}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function RepoGroupRows({
  group,
  folded,
  onToggle,
  renderRow,
  hoverArmed,
  dragging,
  onHeaderDragStart,
  onItemDragOver,
  idle,
  inactiveOpen,
  onToggleInactive,
}: {
  group: RepoGroup;
  folded: boolean;
  onToggle: () => void;
  idle: (s: Session) => boolean;
  inactiveOpen: boolean;
  onToggleInactive: () => void;
  renderRow: (session: Session, groupName?: string) => React.ReactNode;
  hoverArmed: boolean;
  dragging: boolean;
  onHeaderDragStart: (e: React.DragEvent) => void;
  onItemDragOver: (e: React.DragEvent) => void;
}) {
  const openNewSession = useUI((s) => s.openNewSession);
  const [menuOpen, setMenuOpen] = useState(false);
  const ids = group.sessions.map((s) => s.id);
  const n = ids.length;
  const running = group.sessions.some((s) => sessionTerminals(s).some((t) => !t.exited && !t.dormant));
  // An item that opens a dialog keeps the menu's focus restore off it, as
  // the session row's menu does.
  const opened = useRef(false);
  const onCloseAutoFocus = (e: Event) => {
    if (opened.current) e.preventDefault();
    opened.current = false;
  };
  const groupMenu = (kit: MenuKit) => (
    <>
      <kit.Item
        onSelect={() => {
          opened.current = true;
          setTimeout(() => openNewSession(group.key), 0);
        }}
      >
        New session here
      </kit.Item>
      <MoveToProfileSub
        kit={kit}
        onMove={(p) =>
          moveSessionsToProfileToasted(
            ids,
            `${group.name} (${n} session${n === 1 ? "" : "s"})`,
            p,
          )
        }
      />
      {running && (
        <kit.Item
          onSelect={() => {
            opened.current = true;
            setTimeout(() => void makeSessionsInactive(ids, group.name), 0);
          }}
        >
          Make all inactive
        </kit.Item>
      )}
      <kit.Separator />
      <kit.Item
        className="focus:bg-destructive focus:text-destructive-foreground"
        onSelect={() => {
          opened.current = true;
          setTimeout(() => void closeSessionsConfirmed(ids, group.name), 0);
        }}
      >
        Close all sessions
      </kit.Item>
    </>
  );
  const Chevron = folded ? ChevronRight : ChevronDown;
  // A folded group still has to show that something inside wants you.
  const attention =
    folded && group.sessions.some((s) => sessionDotState(s) === "attention");
  return (
    // The drop handler sits on the whole group, so the pointer is measured
    // against the group's full height. A row inside takes the event first and
    // stops it only when it is reordering within this group.
    <div
      data-repo-group={group.key}
      onDragOver={onItemDragOver}
      className={cn("group/repo space-y-0.5", dragging && "opacity-0")}
    >
      <ContextMenu onOpenChange={setMenuOpen}>
        <ContextMenuTrigger asChild>
      <div
        data-flip-id={`g:${group.key}`}
        draggable
        onDragStart={onHeaderDragStart}
        className={cn(
          "flex items-center gap-1 rounded-md px-1 py-1",
          // Only while the pointer is really hovering: a drag freezes :hover on
          // whatever it passes over, lighting up rows it is merely crossing.
          hoverArmed && "hover:bg-secondary/50",
        )}
      >
        <button
          onClick={onToggle}
          aria-expanded={!folded}
          aria-label={`${group.name} repo`}
          className="flex min-w-0 flex-1 items-center gap-1 text-xs font-medium text-muted-foreground"
        >
          <Chevron className="size-3.5 shrink-0" />
          <span className="truncate">{group.name}</span>
          {attention && (
            <span className="size-1.5 shrink-0 rounded-full bg-blue-500" />
          )}
        </button>
        <ActionTooltip label="New session here">
          <button
            onClick={(e) => {
              e.stopPropagation();
              openNewSession(group.key);
            }}
            className={cn(
              "shrink-0 rounded opacity-0 focus-visible:opacity-100 hover:bg-background/60",
              hoverArmed && "group-hover/repo:opacity-100",
            )}
            aria-label={`New session in ${group.name}`}
          >
            <Plus className="size-3.5" />
          </button>
        </ActionTooltip>
        <DropdownMenu onOpenChange={setMenuOpen}>
          <ActionTooltip label="Group options">
            <DropdownMenuTrigger asChild>
              <button
                onClick={(e) => e.stopPropagation()}
                className={cn(
                  "flex shrink-0 items-center justify-center rounded hover:bg-background/60 focus-visible:opacity-100",
                  menuOpen ? "bg-background/60 opacity-100" : "opacity-0",
                  hoverArmed && "group-hover/repo:opacity-100",
                )}
                aria-label={`${group.name} options`}
              >
                <MoreVertical className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
          </ActionTooltip>
          <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>
            {groupMenu(DROPDOWN_KIT)}
          </DropdownMenuContent>
        </DropdownMenu>
        {/* The count stands in for the chevron's collapsed state: once you can
            see the sessions, counting them is pointless. */}
        {folded && (
          <span className="pl-1 text-xs tabular-nums text-muted-foreground/70">
            {group.sessions.length}
          </span>
        )}
      </div>
        </ContextMenuTrigger>
        <ContextMenuContent onCloseAutoFocus={onCloseAutoFocus}>
          {groupMenu(CONTEXT_KIT)}
        </ContextMenuContent>
      </ContextMenu>
      {!folded && (
        <div className="space-y-0.5 pl-2">
          {group.sessions.filter((s) => !idle(s)).map((s) => renderRow(s, group.name))}
          <InactiveRows
            items={group.sessions.filter(idle).map((session): SidebarItem => ({ t: "session", session }))}
            open={inactiveOpen}
            onToggle={onToggleInactive}
            renderRow={renderRow}
            groupName={group.name}
            flipKey={group.key}
          />
        </div>
      )}
    </div>
  );
}

/** A folded row of sessions that run nothing (isInactive), with their count,
 * that opens to list them, a group's under its own fold. Nothing when there
 * are none. `groupName` is the group the row sits in, if any. `copy` says
 * whether a group's sessions show open in its own row too, which keeps
 * their row id. `groupOpen` and `onToggleGroup` fold the groups inside, and
 * `onSetAllGroups` opens or shuts them all from a menu. `flipKey` tells this
 * row from the others in slides. */
function InactiveRows({
  items,
  open,
  onToggle,
  renderRow,
  groupName,
  copy,
  groupOpen,
  onToggleGroup,
  onSetAllGroups,
  flipKey,
}: {
  items: SidebarItem[];
  open: boolean;
  onToggle: () => void;
  renderRow: (session: Session, groupName?: string, copy?: boolean) => React.ReactNode;
  groupName?: string;
  copy?: (groupKey: string) => boolean;
  groupOpen?: (groupKey: string) => boolean;
  onToggleGroup?: (groupKey: string) => void;
  onSetAllGroups?: (open: boolean) => void;
  flipKey: string;
}) {
  const count = items.reduce((n, it) => n + itemSessions(it).length, 0);
  if (count === 0) return null;
  const Chevron = open ? ChevronDown : ChevronRight;
  const hasGroups = items.some((it) => it.t === "group");
  return (
    <div data-inactive-rows className="space-y-0.5">
      <div
        data-flip-id={`i:${flipKey}`}
        className="group/inactive flex items-center gap-1 rounded-md px-1 py-1 hover:bg-secondary/50"
      >
        <button
          onClick={onToggle}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-1 text-xs text-muted-foreground/70"
        >
          <Chevron className="size-3.5 shrink-0" />
          <span>Inactive</span>
          <span className="tabular-nums">{count}</span>
        </button>
        {onSetAllGroups && hasGroups && (
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                aria-label="Inactive options"
                className="flex shrink-0 items-center justify-center rounded opacity-0 hover:bg-background/60 focus-visible:opacity-100 group-hover/inactive:opacity-100 data-[state=open]:opacity-100"
              >
                <MoreVertical className="size-3.5" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => onSetAllGroups(true)}>Expand all</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => onSetAllGroups(false)}>Collapse all</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>
      {open && (
        <div className="space-y-0.5 pl-2">
          {items.map((it) => {
            if (it.t === "session") return renderRow(it.session, groupName);
            const shown = groupOpen?.(it.group.key) ?? true;
            const GroupChevron = shown ? ChevronDown : ChevronRight;
            return (
              <div key={it.group.key} data-inactive-group={it.group.key} className="space-y-0.5">
                <button
                  data-flip-id={`l:${it.group.key}`}
                  onClick={() => onToggleGroup?.(it.group.key)}
                  aria-expanded={shown}
                  className="flex w-full items-center gap-1 rounded-md px-1 py-1 text-xs text-muted-foreground/70 hover:bg-secondary/50"
                >
                  <GroupChevron className="size-3.5 shrink-0" />
                  <span className="truncate">{it.group.name}</span>
                  {!shown && <span className="tabular-nums">{it.group.sessions.length}</span>}
                </button>
                {shown && (
                  <div className="space-y-0.5 pl-2">
                    {it.group.sessions.map((s) => renderRow(s, it.group.name, copy?.(it.group.key)))}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** An icon on a session row that marks some state of the session and opens
 * the panel about it. */
function IndicatorButton({
  label,
  shortcutId,
  onOpen,
  children,
}: {
  label: string;
  shortcutId?: string;
  onOpen: () => void;
  children: React.ReactNode;
}) {
  return (
    <ActionTooltip label={label} shortcutId={shortcutId}>
      <button
        onClick={(e) => {
          e.stopPropagation();
          onOpen();
        }}
        className="flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background/60 hover:text-foreground"
        aria-label={label}
      >
        {children}
      </button>
    </ActionTooltip>
  );
}

function SessionRow({
  session,
  displayName,
  active,
  highlighted,
  dragging,
  hoverArmed,
  onSelect,
  onClose,
  onDragStart,
  onDragOver,
  onMenuOpenChange,
  copy,
}: {
  session: Session;
  displayName: string;
  active: boolean;
  highlighted: boolean;
  dragging: boolean;
  hoverArmed: boolean;
  onSelect: () => void;
  onClose: () => void;
  onDragStart: (e: React.DragEvent) => void;
  onDragOver: (e: React.DragEvent) => void;
  onMenuOpenChange: (open: boolean) => void;
  /** A second row for the session, which the drag animation leaves out. */
  copy?: boolean;
}) {
  const openSessionSettings = useUI((s) => s.openSessionSettings);
  const openUsage = useUI((s) => s.openUsage);
  const openSessionNotes = useUI((s) => s.openSessionNotes);
  const unreachable = useMachineLinks((s) => !!session.machine && session.machine in s.down);
  const noteText = useNotes((s) => s.notes[session.id]);
  const loadNote = useNotes((s) => s.loadNote);

  useEffect(() => {
    void loadNote(session.id);
  }, [session.id, loadNote]);

  // On mount too, so a row that appears because its group just unfolded
  // still comes into view.
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (active) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const hasNote = !!noteText?.trim();
  const listening = listensOnPorts(session);
  const trustedUntil = useUI((s) => s.trustedSessions[session.id]);
  // Right-click and the 3-dot button open different Radix menus over the same
  // items; the button stays lit while either is up.
  const [menuOpen, setMenuOpen] = useState(false);
  const onOpenChange = (open: boolean) => {
    setMenuOpen(open);
    onMenuOpenChange(open);
  };
  const panels = [
    {
      label: "Notes",
      shortcut: "session-notes",
      run: () => {
        onSelect();
        openSessionNotes(session.id);
      },
    },
    {
      label: "Resource usage",
      shortcut: "session-usage",
      // The panel is docked beside the session it reports and closes when
      // you navigate away, so bring that session up rather than describing
      // one that isn't on screen. It also takes no focus of its own.
      leavesFocus: true,
      run: () => {
        onSelect();
        openUsage(session.id);
      },
    },
  ];
  const folder = session.cwd
    ? [
        {
          label: "Copy path",
          run: () => copyFolderPath(session.cwd!),
        },
        ...(session.machine
          ? []
          : [
              {
                label: "Open folder",
                leavesFocus: true,
                run: () => openFolder(session.cwd!),
              },
            ]),
      ]
    : [];
  const github = session.githubUrl;
  if (github) folder.push({ label: "Open on GitHub", leavesFocus: true, run: () => openUrl(github) });
  const port = session.port;
  if (port) folder.push({ label: `Copy port ${port}`, run: () => copySessionPort(port) });
  const repo = session.repoMain;
  const duplicate = session.cwd
    ? [
        {
          label: "Duplicate",
          run: () =>
            void createSessionInDir({
              cwd: session.cwd!,
              repoRoot: session.repoRoot,
              machine: session.machine,
            }),
        },
      ]
    : [];
  const settings = [
    ...(repo
      ? [{ label: "Worktrees…", run: () => useUI.getState().setWorktreesFor(repo) }]
      : []),
    { label: "Save layout…", run: () => useUI.getState().setSaveLayoutFor(session.id) },
    { label: "Settings", shortcut: "session-settings", run: () => openSessionSettings(session.id) },
  ];
  const close = [
    ...(sessionTerminals(session).some((t) => !t.exited && !t.dormant)
      ? [{ label: "Make inactive", run: () => void makeSessionsInactive([session.id], session.name) }]
      : []),
    { label: "Close", shortcut: "close-session", run: onClose, destructive: true },
  ];
  type MenuEntry = {
    label: string;
    shortcut?: string;
    run: () => unknown;
    leavesFocus?: boolean;
    destructive?: boolean;
  };
  // Most items open something that takes focus itself; defer past the menu's
  // own close so its exit animation doesn't race the dialog's pointer-events
  // lock.
  const selected = useRef(false);
  const renderItems = (Item: MenuKit["Item"], list: MenuEntry[]) =>
    list.map((it) => (
      <Item
        key={it.label}
        className={cn(it.destructive && "focus:bg-destructive focus:text-destructive-foreground")}
        onSelect={() => {
          selected.current = !it.leavesFocus;
          setTimeout(it.run, 0);
        }}
      >
        {it.label}
        {it.shortcut && <ContextMenuShortcut>{shortcutLabel(it.shortcut)}</ContextMenuShortcut>}
      </Item>
    ));
  const menuItems = (kit: MenuKit) => (
    <>
      {renderItems(kit.Item, panels)}
      {folder.length > 0 && <kit.Separator />}
      {renderItems(kit.Item, folder)}
      <kit.Separator />
      {renderItems(kit.Item, duplicate)}
      <MoveToProfileSub
        kit={kit}
        onMove={(p) => moveSessionsToProfileToasted([session.id], session.name, p)}
      />
      {renderItems(kit.Item, settings)}
      <kit.Separator />
      {renderItems(kit.Item, close)}
    </>
  );

  // After an item that opened a focus-taking surface, the menu's focus restore
  // lands a few hundred ms later and would pull focus back out of it. A plain
  // dismissal (Escape, click-away) or a panel that leaves focus alone hands it
  // back to the trigger.
  const onCloseAutoFocus = (e: Event) => {
    if (selected.current) e.preventDefault();
    selected.current = false;
  };

  return (
    <ContextMenu onOpenChange={onOpenChange}>
      <ContextMenuTrigger asChild>
    <div
      ref={rowRef}
      data-row-id={copy ? undefined : session.id}
      data-flip-id={copy ? `c:${session.id}` : session.id}
      onClick={onSelect}
      onDoubleClick={() => openSessionSettings(session.id)}
      draggable
      onDragStart={onDragStart}
      onDragOver={onDragOver}
      onDrop={(e) => e.preventDefault()}
      className={cn(
        "group flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm",
        active
          ? "bg-secondary text-secondary-foreground"
          : cn(
              "text-muted-foreground",
              // Only while the pointer is really hovering: a drag freezes
              // :hover on whatever it passes over, lighting up rows it is
              // merely crossing on the way somewhere else.
              hoverArmed && "hover:bg-secondary/50",
            ),
        highlighted && "ring-1 ring-ring",
        unreachable && "opacity-60",
        dragging && "opacity-0",
      )}
    >
      {/* Fixed slot so a row's text starts at the same x whether it shows the
          small dot or a larger icon. */}
      <span
        data-status-slot
        className="flex size-4 shrink-0 items-center justify-center"
      >
        <StatusDot
          state={sessionDotState(session)}
          icon={session.icon}
          onIconError={() => revertBrokenIcon(session.id, session.icon)}
        />
      </span>
      <div className="min-w-0 flex-1">
        {/* Indicators share the name's line so the branch line below keeps the
            row's full width. */}
        <div className="flex items-center gap-1">
          <span
            className="min-w-0 flex-1 truncate"
            title={session.machine ? `${session.machine}:${session.cwd || "~"}` : abbreviatePath(session.cwd)}
          >
            {displayName}
          </span>
          <div className="-my-0.5 flex shrink-0 items-center gap-0.5">
            {trustedUntil && (
              <IndicatorButton
                label={`Programs here act without asking until ${trustEnd(trustedUntil)}`}
                onOpen={() => showTrust(session.id)}
              >
                <ShieldOff className="size-3.5 text-amber-500" data-testid="trust-indicator" />
              </IndicatorButton>
            )}
            {listening && (
              <IndicatorButton
                label="Listening ports"
                shortcutId="session-usage"
                onOpen={() => {
                  onSelect();
                  openUsage(session.id);
                }}
              >
                <Network className="size-3.5" data-testid="ports-indicator" />
              </IndicatorButton>
            )}
            {hasNote && (
              <IndicatorButton
                label="Session notes"
                shortcutId="session-notes"
                onOpen={() => {
                  onSelect();
                  openSessionNotes(session.id);
                }}
              >
                <FileText className="size-3.5" data-testid="notes-indicator" />
              </IndicatorButton>
            )}
            <DropdownMenu onOpenChange={onOpenChange}>
              <ActionTooltip label="Session options">
                <DropdownMenuTrigger asChild>
                  <button
                    onClick={(e) => e.stopPropagation()}
                    className={cn(
                      "flex size-5 items-center justify-center rounded text-muted-foreground hover:bg-background/60 hover:text-foreground focus-visible:opacity-100",
                      menuOpen ? "bg-background/60 text-foreground" : "opacity-0",
                      hoverArmed && "group-hover:opacity-100",
                    )}
                    aria-label="Session options"
                  >
                    <MoreVertical className="size-3.5" />
                  </button>
                </DropdownMenuTrigger>
              </ActionTooltip>
              <DropdownMenuContent align="end" onCloseAutoFocus={onCloseAutoFocus}>
                {menuItems(DROPDOWN_KIT)}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
        {session.branch && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground/80">
            {session.merged ? (
              <span title="Merged into the default branch" className="flex shrink-0 items-center">
                <GitMerge data-branch-icon aria-label="Merged" className="size-3 text-purple-500" />
              </span>
            ) : (
              <GitBranch data-branch-icon className="size-3 shrink-0" />
            )}
            {/* The name above already says the branch when they match (a
                worktree named after its own branch), so only the icon
                needs to show; naming it again would be noise. */}
            {session.branch !== displayName && (
              <span data-branch-name className="truncate">
                {session.branch}
              </span>
            )}
            {session.dirty && <span className="text-amber-500">✱</span>}
          </span>
        )}
        {session.machine && (
          <span data-machine className="flex items-center gap-1 text-xs text-muted-foreground/80">
            <Server className="size-3 shrink-0" />
            <span className="truncate">
              {session.machine}
              {unreachable && " · reconnecting…"}
            </span>
          </span>
        )}
      </div>
    </div>
      </ContextMenuTrigger>
      <ContextMenuContent onCloseAutoFocus={onCloseAutoFocus}>
        {menuItems(CONTEXT_KIT)}
      </ContextMenuContent>
    </ContextMenu>
  );
}
