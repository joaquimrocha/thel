import { useEffect, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import { MobileTerminal } from "./MobileTerminal";
import { ClosedProfile, ProfilePicker } from "./MobileApp";
import { InstallHint } from "./Install";
import { startTerminal, useProfileChoice, useShowInactive, type usePageSessions } from "./api";
import {
  isActive,
  profileItems,
  searchSessions,
  sessionTabs,
  shares,
  type LayoutNode,
  type PageGroup,
  type PageProfile,
  type PageSession,
} from "./sessions";

function selectedId(): string | null {
  const m = location.hash.match(/^#\/s\/(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** A desktop browser's page: the profile's sessions in a sidebar, grouped by
 * repo as in thel's window, and the picked one with its tabs and splits.
 * Tabs picked here stay in the page; the window keeps its own. */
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

  const sessions = current?.sessions ?? [];
  const shown = query.trim() ? searchSessions(sessions, query, showInactive) : sessions.filter((s) => showInactive || isActive(s));
  const session = sessions.find((s) => s.id === selected) ?? shown[0] ?? null;
  const fold = (key: string) => setFolded((f) => (f.includes(key) ? f.filter((k) => k !== key) : [...f, key]));
  const hidden = sessions.filter((s) => !isActive(s)).length;

  return (
    <div className="flex h-dvh bg-background text-foreground">
      <aside className="flex w-64 shrink-0 flex-col border-r border-border">
        <div className="space-y-2 border-b border-border p-3">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold">thel</h1>
            <button
              role="switch"
              aria-checked={showInactive}
              onClick={() => setShowInactive(!showInactive)}
              className={`rounded-full border border-border px-3 py-1 text-xs ${showInactive ? "bg-primary text-primary-foreground" : ""}`}
            >
              Show inactive
            </button>
          </div>
          <InstallHint wide />
          <div className="flex">
            <ProfilePicker profiles={profiles ?? []} current={current} onPick={pick} />
          </div>
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter by session or tab"
            aria-label="Filter by session or tab"
            className="w-full rounded border border-border bg-muted px-2 py-1 text-sm outline-none focus:border-primary"
          />
        </div>
        {error && <p className="p-3 text-sm text-destructive">{error}</p>}
        <nav className="min-h-0 flex-1 overflow-y-auto py-1" aria-label="Sessions">
          {current && !current.open ? null : shown.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              {query.trim() ? "Nothing matches." : showInactive ? "No sessions." : "No session has a running terminal."}
            </p>
          ) : query.trim() ? (
            shown.map((s) => <SessionLink key={s.id} session={s} current={session} />)
          ) : (
            profileItems(shown, true).map((item) =>
              item.t === "session" ? (
                <SessionLink key={item.session.id} session={item.session} current={session} />
              ) : (
                <div key={`g:${item.key}`}>
                  <button
                    onClick={() => fold(item.key)}
                    aria-expanded={!folded.includes(item.key)}
                    className="flex w-full items-center gap-1 px-2 pb-0.5 pt-2 text-left text-xs font-medium uppercase tracking-wide text-muted-foreground hover:text-foreground"
                  >
                    {folded.includes(item.key) ? <ChevronRight className="h-3 w-3" /> : <ChevronDown className="h-3 w-3" />}
                    <span className="truncate">{item.name}</span>
                  </button>
                  {!folded.includes(item.key) &&
                    item.sessions.map((s) => <SessionLink key={s.id} session={s} current={session} indent />)}
                </div>
              ),
            )
          )}
          {!showInactive && !query.trim() && hidden > 0 && current?.open && (
            <p className="px-3 py-2 text-xs text-muted-foreground">
              {hidden === 1 ? "1 inactive session" : `${hidden} inactive sessions`} under Show inactive.
            </p>
          )}
        </nav>
      </aside>
      <main className="min-w-0 flex-1">
        {current && !current.open ? (
          <ClosedProfile profile={current} onList={setProfiles} />
        ) : session ? (
          <SessionView key={session.id} session={session} onList={setProfiles} />
        ) : (
          <p className="p-6 text-sm text-muted-foreground">Pick a session.</p>
        )}
      </main>
    </div>
  );
}

function SessionLink({ session, current, indent = false }: { session: PageSession; current: PageSession | null; indent?: boolean }) {
  const tabs = sessionTabs(session);
  const running = tabs.filter((t) => t.running).length;
  return (
    <a
      href={`#/s/${encodeURIComponent(session.id)}`}
      aria-current={current?.id === session.id ? "page" : undefined}
      className={`flex items-center gap-2 py-1.5 pr-3 text-sm hover:bg-muted aria-[current=page]:bg-muted ${indent ? "pl-6" : "pl-3"}`}
    >
      <span
        className={`h-2 w-2 shrink-0 rounded-full ${tabs.some((t) => t.busy) ? "bg-amber-400" : running ? "bg-muted-foreground/60" : "border border-muted-foreground/60"}`}
      />
      <span className={`min-w-0 flex-1 truncate ${running ? "" : "text-muted-foreground"}`}>{session.name}</span>
      <span className="text-xs text-muted-foreground">{running}</span>
    </a>
  );
}

function SessionView({ session, onList }: { session: PageSession; onList: (l: PageProfile[]) => void }) {
  return (
    <div className="h-full w-full">
      <Node node={session.layout} groups={session.groups} onList={onList} />
    </div>
  );
}

function Node({ node, groups, onList }: { node: LayoutNode; groups: PageGroup[]; onList: (l: PageProfile[]) => void }) {
  if (node.t === "leaf") {
    const group = groups.find((g) => g.id === node.group);
    return group ? <Pane group={group} onList={onList} /> : null;
  }
  const parts = shares(node);
  return (
    <div className={`flex h-full w-full ${node.dir === "row" ? "flex-row divide-x" : "flex-col divide-y"} divide-border`}>
      {node.children.map((child, i) => (
        <div key={i} className="min-h-0 min-w-0" style={{ flex: `${parts[i]} 1 0` }}>
          <Node node={child} groups={groups} onList={onList} />
        </div>
      ))}
    </div>
  );
}

function Pane({ group, onList }: { group: PageGroup; onList: (l: PageProfile[]) => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const active = group.tabs.find((t) => t.id === picked)?.id ?? group.active ?? group.tabs[0]?.id ?? null;
  const tab = group.tabs.find((t) => t.id === active);

  const start = async (id: string) => {
    setStarting(true);
    setStartError(null);
    try {
      await startTerminal(id, onList);
    } catch (e) {
      setStartError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
    }
  };

  return (
    <div className="flex h-full w-full flex-col">
      <div role="tablist" className="flex shrink-0 overflow-x-auto border-b border-border text-xs">
        {group.tabs.map((t) => (
          <button
            key={t.id}
            role="tab"
            aria-selected={t.id === active}
            onClick={() => setPicked(t.id)}
            className={`max-w-48 shrink-0 truncate border-r border-border px-3 py-1.5 ${t.id === active ? "bg-muted text-foreground" : "text-muted-foreground hover:text-foreground"}`}
          >
            {t.name || "Terminal"}
            {!t.running && <span className="ml-1 opacity-60">({t.ended ? "ended" : "not started"})</span>}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1">
        {tab?.running ? (
          <MobileTerminal key={tab.id} id={tab.id} pane onBack={() => {}} />
        ) : tab?.ended ? (
          <p className="p-4 text-sm text-muted-foreground">Its program ended.</p>
        ) : tab ? (
          <div className="space-y-2 p-4 text-sm">
            <p className="text-muted-foreground">This terminal has not started.</p>
            <button disabled={starting} onClick={() => void start(tab.id)} className="rounded border border-border px-3 py-1">
              {starting ? "Starting…" : "Start"}
            </button>
            {startError && <p className="text-destructive">{startError}</p>}
          </div>
        ) : null}
      </div>
    </div>
  );
}
