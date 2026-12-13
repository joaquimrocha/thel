import { useEffect, useRef, useState, type ElementType } from "react";
import { ArrowRight, ChevronRight, Network, Square } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { ActionTooltip } from "./ActionTooltip";
import { useUI } from "@/store/ui";
import { showUsage } from "@/lib/views";
import { OpenAsTab } from "./OpenAsTab";
import {
  useSessions,
  sessionTerminals,
  terminalDisplayTitle,
  type Terminal,
} from "@/store/sessions";
import { currentProfileId, useProfiles } from "@/store/profiles";
import { isInactive } from "@/lib/sessionGroups";
import { savedTerminals, type SavedTerminal } from "@/lib/persistence";
import { activateNotification } from "@/store/notifications";
import {
  stopPortProcess,
  openUrl,
  sessionUsage,
  type ListenPort,
  type TerminalUsage,
} from "@/lib/pty";

const POLL_MS = 1000;
// Another profile's terminals change only when its window saves its layout.
const OTHERS_MS = 5000;

/** Percent of one core burned between two samples. 100% means a full core, so a
 * multi-threaded program can legitimately read above it. */
function cpuPercent(prev: number, next: number, elapsedMs: number): number {
  if (elapsedMs <= 0) return 0;
  return Math.max(0, ((next - prev) / (elapsedMs / 1000)) * 100);
}

function formatBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  if (n >= 1024 ** 2) return `${Math.round(n / 1024 ** 2)} MB`;
  return `${Math.round(n / 1024)} KB`;
}

/** One listener: its address, which opens it in a browser, the process holding
 * it, and actions to stop the process or show its terminal. */
function PortRow({
  p,
  terminal,
  onBrowse,
  onStop,
  onShow,
  machine,
}: {
  p: ListenPort;
  terminal: string;
  // The machine the port is on, when not this one: no link to open it here.
  machine?: string;
  onBrowse: (p: ListenPort) => void;
  onStop: (p: ListenPort) => void;
  onShow: () => void;
}) {
  return (
    <div data-testid="listen-port" className="flex items-center gap-2 py-1 text-sm">
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 items-baseline gap-1.5">
          {machine ? (
            <span className="shrink-0 font-mono text-xs tabular-nums text-foreground">
              {machine}:{p.port}
            </span>
          ) : (
            <button
              onClick={() => onBrowse(p)}
              title={`Open http://localhost:${p.port}`}
              className="shrink-0 font-mono text-xs tabular-nums text-foreground underline-offset-2 hover:underline"
            >
              localhost:{p.port}
            </button>
          )}
          <span className="truncate text-xs text-muted-foreground">{terminal}</span>
        </div>
        <div
          className="truncate text-xs text-muted-foreground"
          title={`${p.name}, pid ${p.pid}`}
        >
          {p.name} <span className="tabular-nums opacity-70">pid {p.pid}</span>
        </div>
      </div>
      <ActionTooltip label="Stop process">
        <button
          aria-label={`Stop ${p.name} (pid ${p.pid})`}
          onClick={() => onStop(p)}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-destructive focus:outline-none focus:ring-1 focus:ring-ring"
        >
          <Square className="size-3 fill-current" />
        </button>
      </ActionTooltip>
      <ActionTooltip label="Show terminal">
        <button
          aria-label={`Show the terminal running port ${p.port}`}
          onClick={onShow}
          className="flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
        >
          <ArrowRight className="size-4" />
        </button>
      </ActionTooltip>
    </div>
  );
}

// A live measurement per terminal id. cpu is null until a second sample gives
// something to compare against.
type Live = Record<string, { cpu: number | null; rss: number; ports: ListenPort[] }>;

type SortKey = "order" | "cpu" | "rss";

// One line of the panel: a session, a terminal or another profile. `ids` are
// the terminals its numbers add up, which is what the daemon keys usage by.
interface Row {
  id: string;
  title: string;
  ids: string[];
  ports: number;
}

function measure(ids: string[], live: Live) {
  const running = ids.map((id) => live[id]).filter(Boolean);
  const timed = running.filter((u) => u.cpu !== null);
  return {
    cpu: timed.length ? timed.reduce((a, u) => a + (u.cpu ?? 0), 0) : null,
    rss: running.reduce((a, u) => a + u.rss, 0),
  };
}

const cpuText = (cpu: number | null) => (cpu === null ? "--" : `${cpu.toFixed(0)}%`);
const rssText = (rss: number) => (rss ? formatBytes(rss) : "--");

function SortHeader({
  label,
  by,
  sort,
  setSort,
  className,
}: {
  label: string;
  by: SortKey;
  sort: SortKey;
  setSort: (k: SortKey) => void;
  className: string;
}) {
  const on = sort === by;
  return (
    <span className={className} aria-sort={on && by !== "order" ? "descending" : "none"}>
      <button
        onClick={() => setSort(on ? "order" : by)}
        title={by === "order" ? "Sort as in the sidebar" : `Sort by ${label.toLowerCase()}, highest first`}
        className={`rounded hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring ${on ? "text-foreground" : ""}`}
      >
        {label}
        {on && by !== "order" ? " ↓" : ""}
      </button>
    </span>
  );
}

function PortCount({ n }: { n: number }) {
  if (!n) return null;
  return (
    <span
      className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground"
      title={`${n} listening port${n > 1 ? "s" : ""}`}
    >
      <Network className="size-3" />
      {n}
    </span>
  );
}

const iconButton =
  "flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-secondary hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring";

/**
 * The resource usage panel. It reports every session of this profile, with
 * totals for the other profiles, or one session's terminals. Both levels list
 * the listening ports of what they report.
 */
export function UsageDialog() {
  const view = useUI((s) => s.usage);
  const openUsage = useUI((s) => s.openUsage);
  const close = useUI((s) => s.closeUsage);
  const sessionId = view?.sessionId ?? null;

  // A session's panel sits beside that session in the sidebar, so navigating
  // to a different one leaves it stale: close it. Keyed on the *change*, so
  // opening it for a session that isn't the active one still works, and
  // "Show" activates this same session.
  useEffect(() => {
    if (!sessionId) return;
    return useSessions.subscribe((s, prevState) => {
      if (s.activeSessionId !== prevState.activeSessionId && s.activeSessionId !== sessionId) {
        close();
      }
    });
  }, [sessionId, close]);

  return (
    <Dialog open={!!view} modal={false} onOpenChange={(o) => !o && close()}>
      {/* Non-modal and overlay-free so "Show" can reveal a terminal with the
          panel still up, and clicking into that terminal doesn't dismiss it. */}
      <DialogPanel
        widthKey="thel.usagePanelWidth"
        onInteractOutside={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        {view && (
          <>
            <OpenAsTab
              onClick={() => {
                close();
                showUsage(sessionId, "tab");
              }}
            />
            <UsageBody sessionId={sessionId} onLevel={openUsage} Title={DialogTitle} Description={DialogDescription} />
          </>
        )}
      </DialogPanel>
    </Dialog>
  );
}

/** Usage of one session's terminals, or of every session when `sessionId` is
 * null, for the panel and for a tab. Moving between levels goes to
 * `onLevel`. `Title` and `Description` render the header's two lines. */
export function UsageBody({
  sessionId,
  onLevel,
  Title,
  Description,
}: {
  sessionId: string | null;
  onLevel: (sessionId: string | null) => void;
  Title: ElementType;
  Description: ElementType;
}) {
  const sessions = useSessions((s) => s.sessions);
  const activeId = useSessions((s) => s.activeSessionId);
  // An inactive session runs nothing, so it would only add empty rows.
  const listed = sessions.filter((s) => !isInactive(s, activeId));
  const profiles = useProfiles((s) => s.profiles);
  const session = sessionId ? sessions.find((x) => x.id === sessionId) : undefined;
  const profileId = currentProfileId();
  const profileName = profiles.find((p) => p.id === profileId)?.name;
  const others = profiles.filter((p) => p.id !== profileId);
  const othersKey = others.map((p) => p.id).join(",");
  const [sort, setSort] = useState<SortKey>("order");

  // Other profiles' terminals, from their saved layouts: their windows may be
  // closed while their terminals keep running in the daemon.
  const [otherTerms, setOtherTerms] = useState<Record<string, SavedTerminal[]>>({});
  useEffect(() => {
    if (sessionId !== null || !othersKey) return;
    let alive = true;
    const read = async () => {
      const ids = othersKey.split(",");
      const found = await Promise.all(ids.map((id) => savedTerminals(id)));
      if (alive) setOtherTerms(Object.fromEntries(ids.map((id, i) => [id, found[i]])));
    };
    void read();
    const h = window.setInterval(() => void read(), OTHERS_MS);
    return () => {
      alive = false;
      window.clearInterval(h);
    };
  }, [sessionId, othersKey]);

  const ownIds = listed.flatMap((s) => sessionTerminals(s).map((t) => t.id));
  const otherIds = (profileId: string) => (otherTerms[profileId] ?? []).map((t) => t.id);
  const sampled =
    sessionId === null ? [...ownIds, ...others.flatMap((p) => otherIds(p.id))] : ownIds;
  // Restart the poll when the set of terminals changes, not on every render.
  const key = [...new Set(sampled)].join(",");

  const [live, setLive] = useState<Live>({});
  // The previous sample, to turn cumulative CPU seconds into a rate. Kept
  // across levels, so moving between them doesn't blank the rates.
  const prev = useRef<{ at: number; cpu: Record<string, number> } | null>(null);

  useEffect(() => {
    if (!key) return;
    let alive = true;
    let timer: number | undefined;
    const ids = key.split(",");
    // Each poll waits for the last: a slow machine's answers would otherwise
    // pile up and come back out of order.
    const tick = async () => {
      const now = Date.now();
      // Tolerates both a rejection and a null result, so a backend that can't
      // answer leaves the rows blank instead of throwing mid-render.
      const sample: Record<string, TerminalUsage> =
        (await sessionUsage(ids).catch(() => null)) ?? {};
      if (!alive) return;
      const last = prev.current;
      setLive(
        Object.fromEntries(
          Object.entries(sample).map(([id, u]) => {
            const before = last?.cpu[id];
            const cpu = before === undefined ? null : cpuPercent(before, u.cpuSeconds, now - last!.at);
            return [id, { cpu, rss: u.rssBytes, ports: u.ports ?? [] }];
          }),
        ),
      );
      prev.current = {
        at: now,
        cpu: Object.fromEntries(Object.entries(sample).map(([id, u]) => [id, u.cpuSeconds])),
      };
      timer = window.setTimeout(() => void tick(), POLL_MS);
    };
    void tick();
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [key]);

  // A closed session leaves nothing to report: go up to all of them.
  const gone = !!sessionId && !session;
  useEffect(() => {
    if (gone) onLevel(null);
  }, [gone, onLevel]);

  const portCount = (ts: Terminal[]) => ts.reduce((a, t) => a + (t.ports?.length ?? 0), 0);
  const rows: Row[] = session
    ? sessionTerminals(session).map((t) => ({
        id: t.id,
        title: terminalDisplayTitle(t),
        ids: [t.id],
        ports: t.ports?.length ?? 0,
      }))
    : gone
      ? []
      : listed.map((s) => ({
          id: s.id,
          title: s.name,
          ids: sessionTerminals(s).map((t) => t.id),
          ports: portCount(sessionTerminals(s)),
        }));
  const measured = rows.map((r) => ({ ...r, ...measure(r.ids, live) }));
  const shown =
    sort === "order" ? measured : [...measured].sort((a, b) => (b[sort] ?? -1) - (a[sort] ?? -1));
  const total = measure(
    rows.flatMap((r) => r.ids),
    live,
  );

  const reported = session ? [session] : gone ? [] : listed;
  const listeners = reported.flatMap((s) =>
    sessionTerminals(s).flatMap((t) =>
      (t.ports ?? []).map((p) => ({
        s,
        t,
        p,
        where: session ? terminalDisplayTitle(t) : `${s.name} › ${terminalDisplayTitle(t)}`,
      })),
    ),
  );
  const otherRows = sessionId
    ? []
    : others.map((p) => ({ id: p.id, title: p.name, ...measure(otherIds(p.id), live) }));
  // This window gets its own terminals' ports as events; the other profiles'
  // come with their usage, since no window may be showing them.
  const otherListeners = sessionId
    ? []
    : others.flatMap((prof) =>
        (otherTerms[prof.id] ?? []).flatMap((t) =>
          (live[t.id]?.ports ?? []).map((p) => ({
            prof,
            t,
            p,
            where: `${prof.name} › ${t.session} › ${t.title}`,
          })),
        ),
      );

  const browse = (p: ListenPort) =>
    void openUrl(`http://localhost:${p.port}`).catch((e) =>
      toast.error(`Could not open port ${p.port}: ${e}`),
    );

  const stop = (terminalId: string, p: ListenPort) =>
    void stopPortProcess(terminalId, p.pid).then(
      () => toast(`Asked ${p.name} (pid ${p.pid}) to stop`),
      (e) => toast.error(`Could not stop ${p.name} (pid ${p.pid}): ${e}`),
    );

  const allName = profileName ? `All sessions in ${profileName}` : "All sessions";

  return (
    <>
      <div className="border-b border-border px-4 py-3 pr-16">
        <Title className="flex min-w-0 items-center gap-1">
          {sessionId ? (
            <>
              <button
                onClick={() => onLevel(null)}
                className="max-w-[50%] shrink-0 truncate rounded text-muted-foreground hover:text-foreground focus:outline-none focus:ring-1 focus:ring-ring"
              >
                All sessions
              </button>
              <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
              <span className="truncate">{session?.name ?? "Resource usage"}</span>
            </>
          ) : (
            <span className="truncate">{allName}</span>
          )}
        </Title>
        <Description>
          {sessionId
            ? "CPU, memory and listening ports of each terminal, including everything it started."
            : "CPU, memory and listening ports of every session, including everything its terminals started."}
        </Description>
      </div>

      {/* The column header and total sit outside the scroll area so they stay
          put; all three share px-4, which also keeps the numbers clear of the
          overlay scrollbar. */}
      <div className="flex items-center gap-2 px-4 pb-1 pt-2 text-xs font-medium text-muted-foreground">
        <SortHeader
          label={sessionId ? "Terminal" : "Session"}
          by="order"
          sort={sort}
          setSort={setSort}
          className="flex-1"
        />
        <SortHeader label="CPU" by="cpu" sort={sort} setSort={setSort} className="w-12 text-right" />
        <SortHeader label="Memory" by="rss" sort={sort} setSort={setSort} className="w-16 text-right" />
        <span className="w-7" />
      </div>

      <div className="flex-1 overflow-y-auto px-4">
        {shown.length === 0 ? (
          <p className="py-3 text-sm text-muted-foreground">
            {sessionId ? "This session has no terminals." : "This profile has no sessions."}
          </p>
        ) : (
          shown.map((r) => {
            const cells = (
              <>
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate" title={r.title}>
                    {r.title}
                  </span>
                  <PortCount n={r.ports} />
                </span>
                <span className="w-12 text-right tabular-nums">{cpuText(r.cpu)}</span>
                <span className="w-16 text-right tabular-nums text-muted-foreground">
                  {rssText(r.rss)}
                </span>
              </>
            );
            return sessionId ? (
              <div key={r.id} data-testid="usage-row" className="flex items-center gap-2 py-1 text-sm">
                {cells}
                <ActionTooltip label="Show terminal">
                  <button
                    aria-label={`Show ${r.title}`}
                    onClick={() => activateNotification(sessionId, r.id)}
                    className={iconButton}
                  >
                    <ArrowRight className="size-4" />
                  </button>
                </ActionTooltip>
              </div>
            ) : (
              <button
                key={r.id}
                data-testid="usage-row"
                onClick={() => onLevel(r.id)}
                className="flex w-full items-center gap-2 rounded-md py-1 text-left text-sm hover:bg-secondary focus:outline-none focus:ring-1 focus:ring-ring"
              >
                {cells}
                <span className="flex w-7 justify-center text-muted-foreground">
                  <ChevronRight className="size-4" />
                </span>
              </button>
            );
          })
        )}
        {listeners.length + otherListeners.length > 0 && (
          <section aria-label="Listening ports" className="mt-3 border-t border-border pt-2">
            <h3 className="pb-1 text-xs font-medium text-muted-foreground">Listening ports</h3>
            {listeners.map(({ s, t, p, where }) => (
              <PortRow
                key={`${t.id}:${p.port}:${p.pid}`}
                p={p}
                terminal={where}
                onBrowse={browse}
                onStop={(p) => stop(t.id, p)}
                onShow={() => activateNotification(s.id, t.id)}
                machine={s.machine}
              />
            ))}
            {otherListeners.map(({ prof, t, p, where }) => (
              <PortRow
                key={`${t.id}:${p.port}:${p.pid}`}
                p={p}
                terminal={where}
                onBrowse={browse}
                onStop={(p) => stop(t.id, p)}
                onShow={() => void useProfiles.getState().switchProfile(prof.id)}
              />
            ))}
          </section>
        )}
        {otherRows.length > 0 && (
          <section aria-label="Other profiles" className="mt-3 border-t border-border pt-2 pb-2">
            <h3 className="pb-1 text-xs font-medium text-muted-foreground">
              Other profiles, open or not
            </h3>
            {otherRows.map((r) => (
              <div key={r.id} data-testid="profile-usage-row" className="flex items-center gap-2 py-1 text-sm">
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="truncate" title={r.title}>
                    {r.title}
                  </span>
                  <PortCount n={otherListeners.filter((l) => l.prof.id === r.id).length} />
                </span>
                <span className="w-12 text-right tabular-nums">{cpuText(r.cpu)}</span>
                <span className="w-16 text-right tabular-nums text-muted-foreground">
                  {rssText(r.rss)}
                </span>
                <ActionTooltip label="Open profile">
                  <button
                    aria-label={`Open ${r.title}`}
                    onClick={() => void useProfiles.getState().switchProfile(r.id)}
                    className={iconButton}
                  >
                    <ArrowRight className="size-4" />
                  </button>
                </ActionTooltip>
              </div>
            ))}
          </section>
        )}
      </div>

      {rows.length > 1 && (
        <div className="flex items-center gap-2 border-t border-border px-4 py-2 text-sm font-medium">
          <span className="flex-1">Total</span>
          <span className="w-12 text-right tabular-nums">{cpuText(total.cpu)}</span>
          <span className="w-16 text-right tabular-nums">{rssText(total.rss)}</span>
          <span className="w-7" />
        </div>
      )}
    </>
  );
}
