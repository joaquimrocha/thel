import { useEffect, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight } from "lucide-react";
import { Logo } from "@/components/Logo";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { MobileTerminal } from "./MobileTerminal";
import {
  openProfile,
  secret,
  setSecret,
  startTerminal,
  usePageSessions,
  useProfileChoice,
  useShowInactive,
} from "./api";
import { DesktopApp } from "./Desktop";
import { InstallHint } from "./Install";
import {
  isActive,
  profileItems,
  searchSessions,
  sessionTabs,
  type PageProfile,
  type PageSession,
  type PageTab,
} from "./sessions";

/** Where the phone page is: `#/t/<terminal>`, `#/s/<session>`, `#/g/<group>`,
 * or the profile's top level. */
type Route = { t: "terminal" | "session" | "group"; id: string } | { t: "top" };

function route(): Route {
  const m = location.hash.match(/^#\/([tsg])\/(.+)$/);
  if (!m) return { t: "top" };
  const t = ({ t: "terminal", s: "session", g: "group" } as const)[m[1] as "t" | "s" | "g"];
  return { t, id: decodeURIComponent(m[2]) };
}

const go = (prefix: string, id: string) => (location.hash = `#/${prefix}/${encodeURIComponent(id)}`);

// A wide screen with a mouse gets the layout of thel's window. A phone in
// landscape is wide too, but keeps the key row it needs.
const WIDE = "(min-width: 768px) and (pointer: fine)";

function useWide(): boolean {
  const [wide, setWide] = useState(() => matchMedia(WIDE).matches);
  useEffect(() => {
    const m = matchMedia(WIDE);
    const on = () => setWide(m.matches);
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/** The page: asks for the secret on thel's own computer, then shows the
 * sessions as thel's window lays them out on a wide screen, or step by step
 * on a phone: profile, repo group, session, terminal. */
export function MobileApp() {
  const [where, setWhere] = useState(route);
  const wide = useWide();
  const page = usePageSessions();
  useEffect(() => {
    const onHash = () => setWhere(route());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (page.needSecret) return <SecretForm onDone={page.retry} />;
  if (wide) return <DesktopApp page={page} />;
  if (where.t === "terminal") return <MobileTerminal id={where.id} onBack={() => history.back()} />;
  return <PhoneList page={page} where={where} />;
}

function SecretForm({ onDone }: { onDone: () => void }) {
  const [value, setValue] = useState("");
  const wrong = secret() !== null;
  return (
    <form
      className="mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-3 bg-background p-6 text-sm text-foreground"
      onSubmit={(e) => {
        e.preventDefault();
        setSecret(value.trim());
        onDone();
      }}
    >
      <h1 className="text-lg font-semibold">thel</h1>
      <p className="text-muted-foreground">
        This page runs on thel's own computer, where any program could open it. Enter the secret from
        thel's Settings, Remote tab.
      </p>
      {wrong && <p className="text-destructive">That secret is not the current one. thel makes a new one each time it starts.</p>}
      <input
        autoFocus
        type="password"
        aria-label="Secret"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="rounded border border-border bg-muted px-3 py-2 font-mono outline-none focus:border-primary"
      />
      <button type="submit" className="rounded bg-primary px-3 py-2 text-primary-foreground">
        Open
      </button>
    </form>
  );
}

/** The page's title: thel's mark in the profile's color, and the profile's
 * name when there are several to pick from. Picking opens a dialog on a
 * phone and a menu on a wide screen. */
export function ProfilePicker({
  profiles,
  current,
  onPick,
  wide = false,
}: {
  profiles: PageProfile[];
  current: PageProfile | null;
  onPick: (id: string) => void;
  wide?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const title = (
    <>
      <ProfileMark profile={current} />
      <span className="min-w-0 truncate">{profiles.length < 2 ? "thel" : (current?.name ?? "Pick a profile")}</span>
    </>
  );
  const heading = wide ? "text-sm font-semibold" : "text-lg font-semibold";
  if (profiles.length < 2) return <h1 className={`flex min-w-0 flex-1 items-center gap-2 ${heading}`}>{title}</h1>;
  const trigger = (
    <button
      aria-label="Profile"
      className={`-ml-1 flex min-w-0 items-center gap-2 rounded px-1 py-0.5 hover:bg-secondary active:bg-muted ${heading}`}
    >
      {title}
      <ChevronDown className="size-4 shrink-0 text-muted-foreground" />
    </button>
  );
  const row = (p: PageProfile) => (
    <>
      <Check className={p.id === current?.id ? "size-3.5 shrink-0" : "size-3.5 shrink-0 opacity-0"} />
      <ProfileMark profile={p} />
      <span className="min-w-0 flex-1 truncate">{p.name}</span>
      {!p.open && <span className="text-xs text-muted-foreground">closed</span>}
    </>
  );
  if (wide) {
    return (
      <div className="flex min-w-0 flex-1">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-56">
            {profiles.map((p) => (
              <DropdownMenuItem key={p.id} onSelect={() => onPick(p.id)} className="justify-start gap-2">
                {row(p)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }
  return (
    <div className="flex min-w-0 flex-1">
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogTrigger asChild>{trigger}</DialogTrigger>
        <DialogContent className="max-w-sm gap-3 rounded-lg">
          <DialogTitle>Profile</DialogTitle>
          <div className="-mx-2 flex flex-col">
            {profiles.map((p) => (
              <button
                key={p.id}
                aria-current={p.id === current?.id}
                className="flex items-center gap-3 rounded px-2 py-3 text-left text-base active:bg-muted"
                onClick={() => {
                  onPick(p.id);
                  setOpen(false);
                }}
              >
                {row(p)}
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** thel's mark in the profile's color, as thel's window shows it. */
function ProfileMark({ profile }: { profile: PageProfile | null }) {
  return (
    <Logo
      className="size-4 shrink-0 text-zinc-300"
      style={profile?.color ? { color: profile.color } : undefined}
    />
  );
}

/** Shown for a profile whose window is closed: thel knows its sessions only
 * once the window shows them. */
export function ClosedProfile({ profile, onList }: { profile: PageProfile; onList: (l: PageProfile[]) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2 p-4 text-sm">
      <p className="text-muted-foreground">The {profile.name} profile's window is closed.</p>
      <button
        disabled={busy}
        className="rounded border border-border px-3 py-1"
        onClick={() => {
          setBusy(true);
          setError(null);
          openProfile(profile.id, onList)
            .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))
            .finally(() => setBusy(false));
        }}
      >
        {busy ? "Opening…" : "Open it in thel"}
      </button>
      {error && <p className="text-destructive">{error}</p>}
    </div>
  );
}

function PhoneList({ page, where }: { page: ReturnType<typeof usePageSessions>; where: Route }) {
  const { profiles, setProfiles, error } = page;
  const [current, pick] = useProfileChoice(profiles);
  const [showInactive, setShowInactive] = useShowInactive();
  const [query, setQuery] = useState("");
  const sessions = current?.sessions ?? [];
  const group = where.t === "group" ? sessions.filter((s) => s.group?.key === where.id) : [];
  const session = where.t === "session" ? sessions.find((s) => s.id === where.id) : undefined;
  const title = session?.name ?? group[0]?.group?.name ?? "";

  return (
    <div className="min-h-dvh bg-background pb-[env(safe-area-inset-bottom)] text-foreground">
      <header className="sticky top-0 z-10 space-y-2 border-b border-border bg-background px-4 pb-3 pt-[max(0.75rem,env(safe-area-inset-top))]">
        <div className="flex items-center gap-2">
          {where.t !== "top" && (
            <button aria-label="Back" className="-ml-2 rounded p-2 active:bg-muted" onClick={() => history.back()}>
              <ArrowLeft className="h-5 w-5" />
            </button>
          )}
          {where.t === "top" ? (
            <ProfilePicker profiles={profiles ?? []} current={current} onPick={pick} />
          ) : (
            <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">{title}</h1>
          )}
          {where.t !== "session" && (
            <button
              role="switch"
              aria-checked={showInactive}
              onClick={() => setShowInactive(!showInactive)}
              className={`shrink-0 rounded-full border border-border px-3 py-1 text-xs ${showInactive ? "bg-primary text-primary-foreground" : ""}`}
            >
              Show inactive
            </button>
          )}
        </div>
        {where.t === "top" && (
          <>
            <InstallHint />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter by session or tab"
              aria-label="Filter by session or tab"
              className="w-full rounded border border-border bg-muted px-3 py-2 text-sm outline-none focus:border-primary"
            />
          </>
        )}
      </header>
      {error && <p className="px-4 py-3 text-sm text-destructive">{error}</p>}
      {current && !current.open ? (
        <ClosedProfile profile={current} onList={setProfiles} />
      ) : where.t === "session" ? (
        session ? (
          <SessionTabs session={session} onList={setProfiles} />
        ) : (
          <p className="px-4 py-3 text-sm text-muted-foreground">This session is gone.</p>
        )
      ) : where.t === "group" ? (
        <SessionRows sessions={group.filter((s) => showInactive || isActive(s))} />
      ) : query.trim() ? (
        <SessionRows sessions={searchSessions(sessions, query, showInactive)} empty="Nothing matches." />
      ) : (
        profiles && <TopLevel sessions={sessions} showInactive={showInactive} />
      )}
    </div>
  );
}

function TopLevel({ sessions, showInactive }: { sessions: PageSession[]; showInactive: boolean }) {
  const items = profileItems(sessions, showInactive);
  const hidden = sessions.filter((s) => !isActive(s)).length;
  return (
    <>
      {items.length === 0 && (
        <p className="px-4 py-3 text-sm text-muted-foreground">
          {showInactive ? "No sessions." : "No session has a running terminal."}
        </p>
      )}
      <ul className="divide-y divide-border border-b border-border">
        {items.map((item) =>
          item.t === "group" ? (
            <li key={`g:${item.key}`}>
              <button onClick={() => go("g", item.key)} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted">
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{item.name}</span>
                  <span className="block text-xs text-muted-foreground">
                    {item.sessions.length === 1 ? "1 session" : `${item.sessions.length} sessions`}
                  </span>
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
              </button>
            </li>
          ) : (
            <li key={item.session.id}>
              <SessionRow session={item.session} />
            </li>
          ),
        )}
      </ul>
      {!showInactive && hidden > 0 && (
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {hidden === 1 ? "1 inactive session" : `${hidden} inactive sessions`} under Show inactive.
        </p>
      )}
    </>
  );
}

function SessionRows({ sessions, empty = "No sessions here." }: { sessions: PageSession[]; empty?: string }) {
  if (sessions.length === 0) return <p className="px-4 py-3 text-sm text-muted-foreground">{empty}</p>;
  return (
    <ul className="divide-y divide-border border-b border-border">
      {sessions.map((s) => (
        <li key={s.id}>
          <SessionRow session={s} />
        </li>
      ))}
    </ul>
  );
}

function SessionRow({ session }: { session: PageSession }) {
  const tabs = sessionTabs(session);
  const running = tabs.filter((t) => t.running).length;
  const busy = tabs.some((t) => t.busy);
  return (
    <button onClick={() => go("s", session.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted">
      <Dot running={running > 0} busy={busy} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{session.name}</span>
        <span className="block text-xs text-muted-foreground">
          {running === 0 ? "Inactive" : `${running} of ${tabs.length} running`}
        </span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

function Dot({ running, busy }: { running: boolean; busy: boolean }) {
  return (
    <span
      aria-label={busy ? "busy" : running ? "running" : "inactive"}
      className={`h-2 w-2 shrink-0 rounded-full ${busy ? "bg-amber-400" : running ? "bg-muted-foreground/60" : "border border-muted-foreground/60"}`}
    />
  );
}

/** A session's tabs, pane by pane when it is split. */
function SessionTabs({ session, onList }: { session: PageSession; onList: (l: PageProfile[]) => void }) {
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const start = async (id: string) => {
    setStarting(id);
    setError(null);
    try {
      await startTerminal(id, onList);
      go("t", id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(null);
    }
  };
  const split = session.groups.length > 1;
  return (
    <>
      {error && <p className="px-4 py-3 text-sm text-destructive">{error}</p>}
      {session.groups.map((g, i) => (
        <section key={g.id} className={split ? "mt-4" : ""}>
          {split && (
            <h2 className="px-4 pb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">Pane {i + 1}</h2>
          )}
          <ul className="divide-y divide-border border-y border-border">
            {g.tabs.map((t) => (
              <li key={t.id}>
                <TabRow tab={t} starting={starting === t.id} disabled={starting !== null} onStart={() => void start(t.id)} />
              </li>
            ))}
          </ul>
        </section>
      ))}
    </>
  );
}

function TabRow({ tab, starting, disabled, onStart }: { tab: PageTab; starting: boolean; disabled: boolean; onStart: () => void }) {
  const label = (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm">{tab.name || "Terminal"}</span>
      <span className="block truncate font-mono text-xs text-muted-foreground">{tab.id.slice(0, 8)}</span>
    </span>
  );
  if (tab.running)
    return (
      <a href={`#/t/${encodeURIComponent(tab.id)}`} className="flex items-center gap-3 px-4 py-3 active:bg-muted">
        <Dot running busy={tab.busy} />
        {label}
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
      </a>
    );
  if (tab.ended)
    return (
      <div className="flex items-center gap-3 px-4 py-3 text-muted-foreground">
        <Dot running={false} busy={false} />
        {label}
        <span className="shrink-0 text-xs">Ended</span>
      </div>
    );
  return (
    <button disabled={disabled} onClick={onStart} className="flex w-full items-center gap-3 px-4 py-3 text-left text-muted-foreground active:bg-muted">
      <Dot running={false} busy={false} />
      {label}
      <span className="shrink-0 text-xs">{starting ? "Starting…" : "Start"}</span>
    </button>
  );
}
