import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, GitBranch, Plus, SplitSquareHorizontal, SplitSquareVertical, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { MobileTerminal } from "./MobileTerminal";
import { ClosedProfile, ProfilePicker } from "./MobileApp";
import { InstallHint } from "./Install";
import { act, startTerminal, useProfileChoice, useShowInactive, type PageAction, type usePageSessions } from "./api";
import {
  isActive,
  LOOSE,
  profileItems,
  searchSessions,
  shares,
  type DotState,
  type LayoutNode,
  type Look,
  type PageGroup,
  type PageLauncher,
  type PageProfile,
  type PageSession,
  type PageTab,
} from "./sessions";

type OnList = (l: PageProfile[]) => void;

function selectedId(): string | null {
  const m = location.hash.match(/^#\/s\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** A desktop browser's page, drawn like thel's window: the profile's
 * sessions in a sidebar grouped by repo, and the picked one with its tabs and
 * splits. New tabs, splits, closing and renaming go to the window, which
 * makes them. Which session and tab the page shows stays in the page, so the
 * window keeps showing its own. */
export function DesktopApp({ page }: { page: ReturnType<typeof usePageSessions> }) {
  const { profiles, setProfiles, error } = page;
  const [current, pick] = useProfileChoice(profiles);
  const [showInactive, setShowInactive] = useShowInactive();
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<string[]>([]);
  const [selected, setSelected] = useState(selectedId);
  useEffect(() => {
    const onHash = () => setSelected(selectedId());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  const look = current?.look ?? null;
  const launchers = current?.launchers ?? [];
  useEffect(() => {
    if (look) document.documentElement.classList.toggle("dark", look.dark);
  }, [look?.dark]);

  const sessions = current?.sessions ?? [];
  const shown = query.trim() ? searchSessions(sessions, query, showInactive) : sessions.filter((s) => showInactive || isActive(s));
  const session = sessions.find((s) => s.id === selected) ?? shown[0] ?? null;
  const fold = (key: string) => setFolded((f) => (f.includes(key) ? f.filter((k) => k !== key) : [...f, key]));
  const hidden = sessions.filter((s) => !isActive(s)).length;
  const row = (s: PageSession) => <SessionRow key={s.id} session={s} current={session} onList={setProfiles} />;

  return (
    <div className="flex h-dvh bg-background text-foreground">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border bg-background">
        <div className="space-y-2 p-2">
          <div className="flex items-center justify-between gap-2 px-1">
            <ProfilePicker profiles={profiles ?? []} current={current} onPick={pick} wide />
            <button
              role="switch"
              aria-checked={showInactive}
              onClick={() => setShowInactive(!showInactive)}
              className={cn(
                "rounded-md px-2 py-0.5 text-xs",
                showInactive ? "bg-secondary text-secondary-foreground" : "text-muted-foreground hover:bg-secondary/50",
              )}
            >
              Show inactive
            </button>
          </div>
          <InstallHint wide />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by session or tab"
            aria-label="Filter by session or tab"
            className="w-full rounded-md border border-border bg-background px-2 py-1 text-sm outline-none focus:border-ring"
          />
        </div>
        {error && <p className="px-3 py-2 text-sm text-destructive">{error}</p>}
        <nav className="min-h-0 flex-1 space-y-0.5 overflow-y-auto px-2 pb-2" aria-label="Sessions">
          {current && !current.open ? null : shown.length === 0 ? (
            <p className="px-2 py-1.5 text-sm text-muted-foreground">
              {query.trim() ? "Nothing matches." : showInactive ? "No sessions." : "No session has a running terminal."}
            </p>
          ) : query.trim() ? (
            shown.map(row)
          ) : (
            profileItems(shown, true).map((item) =>
              item.t === "session" ? (
                row(item.session)
              ) : (
                <div key={`g:${item.key}`} className="space-y-0.5">
                  <div className="flex items-center gap-1 rounded-md px-1 py-1 hover:bg-secondary/50">
                    <button
                      onClick={() => fold(item.key)}
                      aria-expanded={!folded.includes(item.key)}
                      className="flex min-w-0 flex-1 items-center gap-1 text-xs font-medium text-muted-foreground"
                    >
                      {folded.includes(item.key) ? (
                        <ChevronRight className="size-3.5 shrink-0" />
                      ) : (
                        <ChevronDown className="size-3.5 shrink-0" />
                      )}
                      <span className="truncate">{item.name}</span>
                    </button>
                  </div>
                  {!folded.includes(item.key) && item.sessions.map(row)}
                </div>
              ),
            )
          )}
          {!showInactive && !query.trim() && hidden > 0 && current?.open && (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">
              {hidden === 1 ? "1 inactive session" : `${hidden} inactive sessions`} under Show inactive.
            </p>
          )}
        </nav>
      </aside>
      <main className="min-w-0 flex-1">
        {current && !current.open ? (
          <ClosedProfile profile={current} onList={setProfiles} />
        ) : session ? (
          <div className="h-full w-full">
            <Node key={session.id} node={session.layout} session={session} look={look} launchers={launchers} onList={setProfiles} />
          </div>
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Pick a session.</p>
        )}
      </main>
    </div>
  );
}

// The classes thel's StatusDot gives each state.
const DOT: Record<DotState, { label: string; dot: string; ping?: string }> = {
  none: { label: "No terminals", dot: "bg-transparent" },
  exited: { label: "Exited", dot: "border border-muted-foreground/60" },
  dormant: { label: "Not started", dot: "border border-muted-foreground/40" },
  running: { label: "Running", dot: "bg-emerald-500" },
  idle: { label: "Idle", dot: "bg-zinc-500" },
  busy: { label: "Working", dot: "bg-amber-600 dark:bg-amber-500", ping: "bg-amber-500 dark:bg-amber-400" },
  attention: { label: "Needs attention", dot: "bg-blue-500" },
};

function Dot({ state }: { state: DotState }) {
  const s = DOT[state] ?? DOT.running;
  return (
    <span role="img" aria-label={s.label} className="relative flex size-1.5 shrink-0">
      {s.ping && (
        <span
          className={cn(
            "absolute inline-flex h-full w-full animate-ping rounded-full opacity-75 [animation-iteration-count:3] motion-reduce:animate-none",
            s.ping,
          )}
        />
      )}
      <span className={cn("relative inline-flex size-1.5 rounded-full", s.dot)} />
    </span>
  );
}

/** A label that a double click turns into a text box; Enter or leaving it
 * commits, Escape cancels. */
function Editable({ value, label, onCommit, className }: { value: string; label: string; onCommit: (v: string) => void; className?: string }) {
  const [editing, setEditing] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (editing) input.current?.select();
  }, [editing]);
  if (!editing)
    return (
      <span className={className} onDoubleClick={() => setEditing(true)} title="Double-click to rename">
        {value}
      </span>
    );
  const done = (commit: boolean) => {
    const v = input.current?.value.trim() ?? "";
    setEditing(false);
    if (commit && v && v !== value) onCommit(v);
  };
  return (
    <input
      ref={input}
      autoFocus
      aria-label={label}
      defaultValue={value}
      onClick={(e) => e.stopPropagation()}
      onBlur={() => done(true)}
      onKeyDown={(e) => {
        if (e.key === "Enter") done(true);
        if (e.key === "Escape") done(false);
      }}
      className="min-w-0 flex-1 rounded border border-ring bg-background px-1 text-sm outline-none"
    />
  );
}

function SessionRow({ session, current, onList }: { session: PageSession; current: PageSession | null; onList: OnList }) {
  const active = current?.id === session.id;
  return (
    <a
      href={`#/s/${encodeURIComponent(session.id)}`}
      aria-current={active ? "page" : undefined}
      className={cn(
        "flex items-center gap-2 rounded-md px-2 py-1.5 text-sm",
        active ? "bg-secondary text-secondary-foreground" : "text-muted-foreground hover:bg-secondary/50",
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        <Dot state={session.dot} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="flex">
          <Editable
            value={session.name}
            label="Session name"
            className="min-w-0 flex-1 truncate"
            onCommit={(name) => void act({ action: "rename-session", session: session.id, name }, onList)}
          />
        </span>
        {session.branch && (
          <span className="flex items-center gap-1 text-xs text-muted-foreground/80">
            <GitBranch className="size-3 shrink-0" />
            {session.branch !== session.name && <span className="truncate">{session.branch}</span>}
            {session.dirty && <span className="text-amber-500">✱</span>}
          </span>
        )}
      </span>
    </a>
  );
}

type Tree = { session: PageSession; look: Look | null; launchers: PageLauncher[]; onList: OnList };

function Node({ node, session, look, launchers, onList }: Tree & { node: LayoutNode }) {
  if (node.t === "leaf") {
    const group = session.groups.find((g) => g.id === node.group);
    return group ? <Pane group={group} session={session} look={look} launchers={launchers} onList={onList} /> : null;
  }
  const parts = shares(node);
  return (
    <div className={cn("flex h-full w-full divide-border", node.dir === "row" ? "flex-row divide-x" : "flex-col divide-y")}>
      {node.children.map((child, i) => (
        <div key={i} className="min-h-0 min-w-0" style={{ flex: `${parts[i]} 1 0` }}>
          <Node node={child} session={session} look={look} launchers={launchers} onList={onList} />
        </div>
      ))}
    </div>
  );
}

function Pane({ group, session, look, launchers, onList }: Tree & { group: PageGroup }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const active = group.tabs.find((t) => t.id === picked)?.id ?? group.active ?? group.tabs[0]?.id ?? null;
  const tab = group.tabs.find((t) => t.id === active);
  // Terminals no window shows have no window to make changes.
  const live = session.id !== LOOSE;

  const run = async (f: () => Promise<void>) => {
    setFailure(null);
    try {
      await f();
    } catch (e) {
      setFailure(e instanceof Error ? e.message : String(e));
    }
  };
  const send = (a: PageAction) => void run(() => act(a, onList));
  const start = (id: string) => {
    setStarting(true);
    void run(() => startTerminal(id, onList)).finally(() => setStarting(false));
  };
  const close = (t: PageTab) => {
    if (t.busy && !confirm(`Close “${t.name || "Terminal"}”? A command is still running. Closing it ends the process.`)) return;
    send({ action: "close-tab", session: session.id, terminal: t.id });
  };

  return (
    <div className="flex h-full w-full flex-col">
      <div className="flex h-10 shrink-0 items-center border-b border-border bg-background">
        {live && (
          <div className="ml-2 flex shrink-0">
            <Button variant="ghost" size="icon" aria-label="New terminal in this pane" title="New terminal" onClick={() => send({ action: "new-tab", session: session.id, group: group.id })}>
              <Plus className="size-4" />
            </Button>
            {launchers.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="-ml-1 w-5" aria-label="New terminal with a launcher" title="New terminal with…">
                    <ChevronDown className="size-3" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start">
                  {launchers.map((l) => (
                    <DropdownMenuItem key={l.id} onSelect={() => send({ action: "new-tab", session: session.id, group: group.id, launcher: l.id })}>
                      {l.name}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            <Button variant="ghost" size="icon" aria-label="Split right" title="Split right" onClick={() => send({ action: "split", session: session.id, group: group.id, dir: "row" })}>
              <SplitSquareHorizontal className="size-4" />
            </Button>
            <Button variant="ghost" size="icon" aria-label="Split down" title="Split down" onClick={() => send({ action: "split", session: session.id, group: group.id, dir: "col" })}>
              <SplitSquareVertical className="size-4" />
            </Button>
          </div>
        )}
        <div role="tablist" className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-1 py-1">
          {group.tabs.map((t) => (
            <div
              key={t.id}
              role="tab"
              tabIndex={0}
              aria-selected={t.id === active}
              onClick={() => setPicked(t.id)}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                  e.preventDefault();
                  setPicked(t.id);
                }
              }}
              className={cn(
                "group relative flex h-8 max-w-52 shrink-0 cursor-pointer items-center gap-2 rounded-md px-3 text-sm",
                t.id === active ? "bg-secondary text-secondary-foreground" : "text-muted-foreground hover:bg-secondary/50",
              )}
            >
              <Dot state={t.dot} />
              <Editable
                value={t.name || "Terminal"}
                label="Tab name"
                className="truncate"
                onCommit={(name) => send({ action: "rename-tab", session: session.id, terminal: t.id, name })}
              />
              {live && (
                <button
                  onClick={(e) => {
                    e.stopPropagation();
                    close(t);
                  }}
                  className="ml-1 rounded opacity-0 hover:bg-background/60 focus-visible:opacity-100 group-hover:opacity-100"
                  aria-label="Close terminal"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          ))}
        </div>
      </div>
      {failure && <p className="px-3 py-1 text-xs text-destructive">{failure}</p>}
      <div className="min-h-0 flex-1">
        {tab?.running ? (
          <MobileTerminal key={tab.id} id={tab.id} pane look={look} onBack={() => {}} />
        ) : tab?.ended ? (
          <p className="p-4 text-sm text-muted-foreground">Its program ended.</p>
        ) : tab ? (
          <div className="space-y-2 p-4 text-sm">
            <p className="text-muted-foreground">This terminal has not started.</p>
            <Button variant="outline" size="sm" disabled={starting} onClick={() => start(tab.id)}>
              {starting ? "Starting…" : "Start"}
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
