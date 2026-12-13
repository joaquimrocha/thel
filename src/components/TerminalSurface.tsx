import { memo, useRef, useState, useEffect, useLayoutEffect } from "react";
import { Loader2, TerminalSquare } from "lucide-react";
import { cn } from "@/lib/utils";
import { setSplitDragging } from "@/lib/splitDrag";
import {
  useSessions,
  dividerShare,
  growPane,
  terminalEnv,
  type Session,
  type PaneGroup,
  type Terminal,
  findTerminal,
  spawnArgs,
} from "@/store/sessions";
import { shortcutLabel } from "@/store/keybindings";
import { createSession, closeSession, liveTerminals } from "@/lib/pty";
import { launchersLoaded, useLaunchers } from "@/store/launchers";
import { clearActivity, noteBurst } from "@/lib/activity";
import { createTerminalActivity, AGENT_QUIET_MS } from "@/lib/termActivity";
import { notify } from "@/store/notifications";
import {
  hasVisibleOutput,
  oscNotifications,
  oscProgress,
  terminalTitleFromOutput,
} from "@/lib/ansi";
import { createClipboardSink } from "@/lib/clipboard";
import { createTriggerScanner } from "@/lib/triggers";
import { ViewPane } from "./ViewPane";
import { TerminalPane } from "./TerminalPane";
import { Button } from "@/components/ui/button";
import { machineLost, retryMachine, useMachineLinks } from "@/store/machineLinks";
import { usePrefs } from "@/store/prefs";
import { terminalScheme } from "@/lib/theme";
import { TerminalTabs } from "./TerminalTabs";
import {
  FULL_RECT,
  layoutDividers,
  layoutRects,
  type Divider,
  type Rect,
} from "@/lib/paneGeometry";

// Height (px) of a pane's tab strip; panes are positioned this far below their
// group's rect top. Must match the strip's fixed height in TerminalTabs (h-10).
const STRIP_H = 40;

// Whether a pane draws this terminal; the rest get a background listener.
// Only the active session draws, and a maximized one only its active pane.
function paneShows(session: Session, group: PaneGroup, t: Terminal): boolean {
  return (
    t.id === group.activeTerminalId &&
    (!session.maximized || group.id === session.activeGroupId)
  );
}

// A drag handle on one split boundary. Dragging moves only the two panes on
// either side; double-click makes the split even again.
function SplitHandle({ sessionId, d }: { sessionId: string; d: Divider }) {
  const resizeSplit = useSessions((s) => s.resizeSplit);
  const row = d.dir === "row";
  // The drag in progress. A handle that unmounts mid-drag, as when a pane
  // closes under it, never sees the pointer go up, so it ends the drag here.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    setSplitDragging(true);
    const layer = handle.parentElement!.getBoundingClientRect();
    // The split's own box in px, from its percentage rect.
    const start = row
      ? layer.left + (layer.width * d.rect.left) / 100
      : layer.top + (layer.height * d.rect.top) / 100;
    const length = row
      ? (layer.width * d.rect.width) / 100
      : (layer.height * d.rect.height) / 100;
    const before = d.shares.slice(0, d.index).reduce((a, b) => a + b, 0);
    const pair = d.shares[d.index] + d.shares[d.index + 1];
    const move = (ev: PointerEvent) => {
      const pos = ((row ? ev.clientX : ev.clientY) - start) / length;
      const first = dividerShare(pair, pos - before);
      const sizes = [...d.shares];
      sizes[d.index] = first;
      sizes[d.index + 1] = pair - first;
      resizeSplit(sessionId, d.path, sizes);
    };
    const up = () => {
      endDrag.current = null;
      setSplitDragging(false);
      handle.removeEventListener("pointermove", move);
      handle.removeEventListener("pointerup", up);
      handle.removeEventListener("pointercancel", up);
      handle.removeEventListener("lostpointercapture", up);
    };
    endDrag.current = up;
    handle.addEventListener("pointermove", move);
    handle.addEventListener("pointerup", up);
    handle.addEventListener("pointercancel", up);
    handle.addEventListener("lostpointercapture", up);
  };
  const pos = row
    ? d.rect.left + d.rect.width * d.at
    : d.rect.top + d.rect.height * d.at;
  return (
    <div
      role="separator"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-label="Resize panes"
      data-split-handle
      onPointerDown={onPointerDown}
      onDoubleClick={() => resizeSplit(sessionId, d.path, undefined)}
      className={cn(
        "absolute z-20 transition-colors hover:bg-primary/40",
        row ? "w-2 -translate-x-1/2 cursor-col-resize" : "h-2 -translate-y-1/2 cursor-row-resize",
      )}
      style={
        row
          ? { left: `${pos}%`, top: `${d.rect.top}%`, height: `${d.rect.height}%` }
          : { top: `${pos}%`, left: `${d.rect.left}%`, width: `${d.rect.width}%` }
      }
    />
  );
}

// Plays a FLIP transform from `from` (viewport px) to the element's current
// box. A transform leaves the layout alone, so the terminal fits its new size
// once instead of resizing the PTY on every frame.
function animateFrom(el: Element | null, from: Rect) {
  if (!el) return;
  const to = el.getBoundingClientRect();
  if (!to.width || !to.height) return;
  const sx = from.width / to.width;
  const sy = from.height / to.height;
  const dx = from.left - to.left;
  const dy = from.top - to.top;
  el.animate(
    [
      {
        transform: `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`,
        transformOrigin: "0 0",
        zIndex: 20,
      },
      { transform: "none", transformOrigin: "0 0", zIndex: 20 },
    ],
    { duration: 180, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  );
}

// Animates the active pane between its split box and the full area when the
// session is maximized or restored.
function useMaximizeAnimation(session: Session | undefined) {
  const prev = useRef<{ id?: string; maximized?: boolean }>({});
  useLayoutEffect(() => {
    const p = prev.current;
    prev.current = { id: session?.id, maximized: session?.maximized };
    if (!session || p.id !== session.id || !!p.maximized === !!session.maximized) return;
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const layer = document.querySelector(`[data-session-layer="${CSS.escape(session.id)}"]`);
    const group = session.groups.find((g) => g.id === session.activeGroupId);
    if (!layer || !group) return;
    const area = layer.getBoundingClientRect();
    const r = session.maximized
      ? layoutRects(session.layout)[group.id]
      : FULL_RECT;
    if (!r) return;
    const box: Rect = {
      left: area.left + (r.left / 100) * area.width,
      top: area.top + (r.top / 100) * area.height,
      width: (r.width / 100) * area.width,
      height: (r.height / 100) * area.height,
    };
    animateFrom(layer.querySelector(`[data-pane-group="${CSS.escape(group.id)}"]`), box);
    if (group.activeTerminalId)
      animateFrom(
        layer.querySelector(`[data-terminal-pane="${CSS.escape(group.activeTerminalId)}"]`),
        { ...box, top: box.top + STRIP_H, height: box.height - STRIP_H },
      );
  }, [session]);
}

export function TerminalArea() {
  // Only the active session: a change in another one renders nothing here.
  const active = useSessions((s) => s.sessions.find((x) => x.id === s.activeSessionId));
  const activeSessionId = active?.id;
  const hydrated = useSessions((s) => s.hydrated);
  const hasActive = active !== undefined;
  const anySession = useSessions((s) => s.sessions.length > 0);
  const schemeBg = terminalScheme(usePrefs((s) => s.terminalScheme)).background;
  const dimInactive = usePrefs((s) => s.dimInactivePanes);
  const growActive = usePrefs((s) => s.growActivePane);
  const linkEpoch = useMachineLinks((s) => s.epoch);
  const linkDown = useMachineLinks((s) => s.down);
  const setActiveGroup = useSessions((s) => s.setActiveGroup);
  useMaximizeAnimation(active);
  // Append-only order of mounted pane ids, so a tab reorder or cross-pane move
  // (which only changes a pane's position, not the set) never reshuffles the DOM
  // nodes and detaches an xterm canvas.
  const paneOrder = useRef<string[]>([]);

  // Terminals are detached cheaply and reattached by id, so only the visible
  // session is mounted: reopening a large layout, or hammering New Terminal,
  // never creates a hidden xterm/WebGL instance for every tab. `warm` holds the
  // background listeners back until just after first paint, so startup isn't
  // blocked by wiring up every unmounted tab.
  const [warm, setWarm] = useState(false);
  useEffect(() => {
    const onWarm = () => setWarm(true);
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (w.requestIdleCallback) {
      const id = w.requestIdleCallback(onWarm);
      return () => w.cancelIdleCallback?.(id);
    }
    const t = setTimeout(onWarm, 50);
    return () => clearTimeout(t);
  }, []);

  // Restored terminals the daemon no longer runs, as after a reboot, stay
  // dormant until shown, so a large restore starts only what is on screen.
  // Asked once, before any background listener attaches and starts one.
  const [restoreChecked, setRestoreChecked] = useState(false);
  useEffect(() => {
    if (!warm || !hydrated || restoreChecked) return;
    const { sessions, activeSessionId } = useSessions.getState();
    const hidden = sessions.flatMap((session) =>
      session.groups.flatMap((g) =>
        g.terminals
          .filter((t) => !t.view && !t.exited && !(session.id === activeSessionId && paneShows(session, g, t))),
      ),
    );
    void Promise.all([liveTerminals(hidden.map((t) => t.id)), launchersLoaded])
      .then(([live]) => {
        const alive = new Set(live);
        const eager = new Set(
          useLaunchers.getState().launchers.filter((l) => l.startOnRestore).map((l) => l.id),
        );
        useSessions
          .getState()
          .markDormant(
            hidden
              .filter((t) => !alive.has(t.id) && !(t.launcher && eager.has(t.launcher)))
              .map((t) => t.id),
          );
      })
      .catch(() => {})
      .finally(() => setRestoreChecked(true));
  }, [warm, hydrated, restoreChecked]);

  const rendered = active ? [active] : [];

  // Refresh the append-only pane order: keep still-mounted ids in place, append
  // newly-mounted ones. Panes render in this order regardless of tab/group order,
  // so moving a pane between groups doesn't remount or reshuffle it.
  const mountedIds = rendered.flatMap((s) =>
    s.groups.flatMap((g) => g.terminals.filter((t) => paneShows(s, g, t)).map((t) => t.id)),
  );
  paneOrder.current = [
    ...paneOrder.current.filter((id) => mountedIds.includes(id)),
    ...mountedIds.filter((id) => !paneOrder.current.includes(id)),
  ];

  return (
    <div className="relative h-full w-full" style={{ background: schemeBg }}>
      {/* Only the active session is mounted; switching away detaches its panes
          and switching back reattaches them by id, screen included. Panes render
          in one flat list per layer, positioned by the layout's computed rects,
          so splitting or moving a tab between panes repositions an existing pane
          rather than remounting it. */}
      {rendered.map((session) => {
        const rects = session.maximized
          ? { [session.activeGroupId]: FULL_RECT }
          : layoutRects(
              growActive ? growPane(session.layout, session.activeGroupId) : session.layout,
            );
        const sessionActive = session.id === activeSessionId;
        // The session's mounted panes with their group's rect + view state, in
        // the stable render order.
        const panes = session.groups.flatMap((group) => {
          const r = rects[group.id];
          if (!r) return [];
          const groupActive = sessionActive && group.id === session.activeGroupId;
          return group.terminals
            .filter((t) => paneShows(session, group, t))
            .map((terminal) => ({
              terminal,
              group,
              rect: r,
              visible: sessionActive && terminal.id === group.activeTerminalId,
              focused: groupActive && terminal.id === group.activeTerminalId,
            }));
        });
        const ordered = paneOrder.current.flatMap((id) => {
          const p = panes.find((x) => x.terminal.id === id);
          return p ? [p] : [];
        });
        return (
          <div
            key={session.id}
            data-session-layer={session.id}
            className="absolute inset-0"
            style={{ visibility: sessionActive ? "visible" : "hidden" }}
          >
            {session.groups.map((group) => {
              const r = rects[group.id];
              if (!r) return null;
              return (
                <GroupChrome
                  key={group.id}
                  session={session}
                  group={group}
                  rect={r}
                  sessionActive={sessionActive}
                  groupActive={sessionActive && group.id === session.activeGroupId}
                />
              );
            })}
            {sessionActive &&
              !session.maximized &&
              // A drag would store the grown sizes as the pane's own.
              !growActive &&
              layoutDividers(session.layout).map((d) => (
                <SplitHandle
                  key={`${d.path.join(".")}:${d.index}`}
                  sessionId={session.id}
                  d={d}
                />
              ))}
            {ordered.map(({ terminal, group, rect: r, visible, focused }) => {
              const dimmed = dimInactive && visible && !focused && !session.maximized;
              const machine = session.machine;
              return (
                <div
                  // A machine coming back remounts its panes, which reattach
                  // with a fresh screen.
                  key={machine ? `${terminal.id}:${linkEpoch[machine] ?? 0}` : terminal.id}
                  data-terminal-pane={terminal.id}
                  data-dimmed={dimmed || undefined}
                  // Clicking a pane focuses its group (the chrome underneath can't
                  // receive the click since the pane overlays it).
                  onMouseDown={() => {
                    if (sessionActive && group.id !== session.activeGroupId)
                      setActiveGroup(session.id, group.id);
                  }}
                  // Fades toward the scheme background drawn underneath.
                  className={cn("absolute p-2 transition-opacity", dimmed && "opacity-70")}
                  style={{
                    left: `${r.left}%`,
                    top: `calc(${r.top}% + ${STRIP_H}px)`,
                    width: `${r.width}%`,
                    height: `calc(${r.height}% - ${STRIP_H}px)`,
                  }}
                >
                  {terminal.view ? (
                    <ViewPane session={session} id={terminal.id} view={terminal.view} focused={focused} />
                  ) : (
                    <TerminalPane terminal={terminal} visible={visible} focused={focused} />
                  )}
                  {machine && machine in linkDown && visible && !terminal.view && (
                    <MachineDown machine={machine} error={linkDown[machine]} />
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
      {restoreChecked && <DaemonBackgroundListeners />}

      {!hydrated ? (
        <LoadingPulse />
      ) : (
        !hasActive &&
        (anySession ? (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground">
            <TerminalSquare className="size-10 opacity-40" />
            <p className="text-center text-sm">Every session is inactive. Pick one in the sidebar to start it.</p>
          </div>
        ) : (
          <EmptyState hasSession={false} />
        ))
      )}
    </div>
  );
}

type ListenedTerminal = Pick<Terminal, "id" | "command" | "args" | "cwd"> & { machine?: string };

/** Over a pane whose machine can't be reached: the last screen stays under
 * it, dimmed, while the window retries. */
function MachineDown({ machine, error }: { machine: string; error: string }) {
  return (
    <div
      data-testid="machine-down"
      className="absolute inset-2 z-10 flex flex-col items-center justify-center gap-2 bg-background/70 p-4 text-center"
    >
      <p className="flex items-center gap-2 text-sm">
        <Loader2 className="size-4 animate-spin" /> Reconnecting to {machine}…
      </p>
      {error && <p className="max-w-md whitespace-pre-wrap text-xs text-muted-foreground">{error}</p>}
      <Button variant="outline" size="sm" onClick={() => void retryMachine(machine)}>
        Retry now
      </Button>
    </div>
  );
}

/** The terminals no pane shows, with only the fields a listener reads. The
 * array and each entry keep their identity while those fields stay the same,
 * so a title or busy change renders no listener. */
function useBackgroundTerminals(): ListenedTerminal[] {
  const prev = useRef<ListenedTerminal[]>([]);
  return useSessions((s) => {
    const old = new Map(prev.current.map((t) => [t.id, t]));
    const next: ListenedTerminal[] = [];
    for (const session of s.sessions) {
      const sessionActive = session.id === s.activeSessionId;
      for (const group of session.groups) {
        for (const t of group.terminals) {
          if (t.view || t.dormant || (sessionActive && paneShows(session, group, t))) continue;
          const o = old.get(t.id);
          next.push(
            o && o.command === t.command && o.args === t.args && o.cwd === t.cwd && o.machine === session.machine
              ? o
              : { id: t.id, command: t.command, args: t.args, cwd: t.cwd, machine: session.machine },
          );
        }
      }
    }
    const p = prev.current;
    if (p.length === next.length && p.every((t, i) => t === next[i])) return p;
    prev.current = next;
    return next;
  });
}

function DaemonBackgroundListeners() {
  const terminals = useBackgroundTerminals();
  const epoch = useMachineLinks((s) => s.epoch);
  return (
    <>
      {terminals.map((terminal) => (
        <DaemonTerminalListener
          key={terminal.machine ? `${terminal.id}:${epoch[terminal.machine] ?? 0}` : terminal.id}
          terminal={terminal}
        />
      ))}
    </>
  );
}

// Memoized: a change to the set of listened terminals renders only the new ones.
const DaemonTerminalListener = memo(function DaemonTerminalListener({
  terminal,
}: {
  terminal: ListenedTerminal;
}) {
  const setBusy = useSessions((s) => s.setBusy);
  const setProcTitle = useSessions((s) => s.setProcTitle);
  const setProgress = useSessions((s) => s.setProgress);
  const setPorts = useSessions((s) => s.setPorts);
  const setIdle = useSessions((s) => s.setIdle);
  const closeTerminal = useSessions((s) => s.closeTerminal);

  useEffect(() => {
    let closed = false;
    const agentTimer = { current: undefined as number | undefined };
    const agentArmed = { current: false };

    // The shared notification core (replay gate, bell debounce, idle alert,
    // busy→working edge). A background listener is never watched, so watched()
    // is () => false. The waiting-for-input heuristic below stays the listener's
    // own: it has no screen buffer, so it works off output bursts.
    const activity = createTerminalActivity({
      id: terminal.id,
      watched: () => false,
      noReplay: true,
      onNotify: (kind, text) => notify(terminal.id, kind, text),
      onWorking: (working) => setBusy(terminal.id, working),
    });

    // Best-effort waiting detection for background tabs (no screen buffer to
    // inspect, unlike a mounted pane): fires once a work burst falls quiet
    // while still busy.
    const armAgentTimer = () => {
      window.clearTimeout(agentTimer.current);
      agentTimer.current = window.setTimeout(() => {
        if (closed || !activity.isBusy() || activity.isBellPending()) return;
        agentArmed.current = false;
        notify(terminal.id, "waiting");
      }, AGENT_QUIET_MS);
    };

    const clipboard = createClipboardSink();
    const scanTriggers = createTriggerScanner(() => usePrefs.getState().outputTriggers);
    createSession(
      {
        id: terminal.id,
        command: terminal.command,
        args: spawnArgs(findTerminal(terminal.id) ?? terminal),
        cwd: terminal.cwd,
        env: terminalEnv(terminal.id),
        cols: 80,
        rows: 24,
        // The listener only needs the title out of the past output, not the
        // scrollback, which can be thousands of lines.
        replay: "title",
      },
      (msg) => {
        if (closed) return;
        if (msg.kind === "data") {
          const title = terminalTitleFromOutput(msg.data);
          if (title !== undefined) setProcTitle(terminal.id, title);
          const visible = hasVisibleOutput(msg.data);
          activity.absorbOutputBeforeWrite(visible);
          // OSC notification requests carry their own message and fire at once;
          // the bell check uses the stripped rest so an OSC terminator byte
          // doesn't also ring. Both are gated by the replay state internally.
          const osc = oscNotifications(msg.data);
          for (const text of osc.texts) activity.noteMessage(text);
          const progress = oscProgress(msg.data);
          if (progress !== undefined)
            setProgress(terminal.id, progress ?? undefined);
          if (osc.rest.includes("\x07")) activity.noteBell();
          activity.noteOutput(visible);
          // A program can copy from a tab you aren't looking at, same as it
          // can from the one you are.
          clipboard(msg.data);
          if (visible && activity.isReplaySettled())
            for (const text of scanTriggers(msg.data)) activity.noteMessage(text);
          // Waiting-for-input fallback: a sustained work burst arms it, then
          // AGENT_QUIET_MS of silence while still busy fires it once. No screen
          // buffer here, so it works off output bursts rather than screen text.
          if (visible && activity.isReplaySettled()) {
            if (noteBurst(terminal.id)) agentArmed.current = true;
            if (agentArmed.current) armAgentTimer();
          }
        } else if (msg.kind === "busy") {
          activity.noteBusy(msg.busy);
          // The command that owned the progress bar is over; see TerminalPane.
          if (!msg.busy) setProgress(terminal.id, undefined);
        } else if (msg.kind === "notify") {
          // `thel notify` via the daemon: a background tab is never watched, so
          // deliver it straight through (skips the replay gate -- it's live).
          notify(terminal.id, "message", msg.message);
        } else if (msg.kind === "ports") {
          setPorts(terminal.id, msg.ports);
        } else if (msg.kind === "idle") {
          setIdle(terminal.id, msg.idle);
        } else if (msg.kind === "agentsession") {
          useSessions.getState().reportAgentSession(terminal.id, msg.agent, msg.session, msg.source);
        } else if (msg.kind === "lost") {
          // A broken link goes quiet like an agent waiting for input.
          closed = true;
          window.clearTimeout(agentTimer.current);
          activity.dispose();
          if (terminal.machine) machineLost(terminal.machine);
        } else {
          closeTerminal(terminal.id);
        }
      },
    ).catch((e) => {
      if (terminal.machine) machineLost(terminal.machine, String(e));
      else console.error("background terminal attach failed", e);
    });

    return () => {
      closed = true;
      window.clearTimeout(agentTimer.current);
      activity.dispose();
      clearActivity(terminal.id);
      closeSession(terminal.id).catch(() => {});
    };
  }, [
    closeTerminal,
    setBusy,
    setIdle,
    setPorts,
    setProcTitle,
    setProgress,
    terminal.args,
    terminal.command,
    terminal.cwd,
    terminal.id,
  ]);

  return null;
});

// The per-group chrome: the tab strip plus the empty/start-card placeholder. The
// actual terminal panes are rendered flat by TerminalArea and overlay this
// group's pane area, so they survive being moved between groups. A fixed-height
// strip (h-10 = STRIP_H) is what lets the flat panes align below it.
const GroupChrome = memo(function GroupChrome({
  session,
  group,
  rect,
  sessionActive,
  groupActive,
}: {
  session: Session;
  group: PaneGroup;
  rect: Rect;
  sessionActive: boolean;
  groupActive: boolean;
}) {
  const setActiveGroup = useSessions((s) => s.setActiveGroup);
  const empty = group.terminals.length === 0;

  return (
    <div
      // Focus this pane when the strip/placeholder is clicked (the pane overlay
      // handles clicks on the terminal itself).
      data-pane-group={group.id}
      onMouseDown={() => {
        if (sessionActive && !groupActive) setActiveGroup(session.id, group.id);
      }}
      className={cn(
        "absolute flex flex-col border-border",
        // Internal dividers only (panes not flush against the surface edge).
        rect.left > 0 && "border-l",
        rect.top > 0 && "border-t",
      )}
      style={{
        left: `${rect.left}%`,
        top: `${rect.top}%`,
        width: `${rect.width}%`,
        height: `${rect.height}%`,
      }}
    >
      <TerminalTabs sessionId={session.id} group={group} groupActive={groupActive} />
      <div className="relative min-h-0 flex-1">{empty && <EmptyState hasSession />}</div>
    </div>
  );
});

// Shown while the saved layout is still loading: a spinner and label.
function LoadingPulse() {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 text-muted-foreground">
      <Loader2 className="size-6 animate-spin text-muted-foreground/80" />
      <span className="text-xs font-medium text-muted-foreground/70">
        Loading layout...
      </span>
    </div>
  );
}

function EmptyState({ hasSession }: { hasSession: boolean }) {
  // Point at the action that actually applies: a new terminal when a session
  // exists, a new session otherwise (the palette's session commands are useless
  // with no session).
  const keys = shortcutLabel(hasSession ? "new-terminal" : "new-session");
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 text-muted-foreground">
      <TerminalSquare className="size-10 opacity-40" />
      <div className="text-center text-sm">
        <p>{hasSession ? "No terminals in this pane." : "No sessions open."}</p>
        {keys && (
          <p className="opacity-70">
            Press{" "}
            <kbd className="rounded border border-border bg-muted px-1.5 py-0.5 text-xs">
              {keys}
            </kbd>{" "}
            to {hasSession ? "open a terminal" : "start a session"}.
          </p>
        )}
      </div>
    </div>
  );
}
