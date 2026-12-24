import { useEffect, useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, GitBranch, GitMerge, MoreHorizontal, MoreVertical, NotebookPen, Plus, Server } from "lucide-react";
import { NotesScreen } from "./Notes";
import { ago } from "@/lib/ago";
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
  initialLinkCode,
  deviceKey,
  act,
  uploadImage,
  linkDevice,
  makePasskey,
  NeedCredential,
  passkeysWork,
  askUnlock,
  Expired,
  unlock,
  type UnlockAsk,
  newTab,
  openProfile,
  startTerminal,
  takeLinkCode,
  usePageSessions,
  useProfileChoice,
  useShowInactive,
} from "./api";
import { DesktopApp } from "./Desktop";
import { AlertBanner, useTabAlert } from "./Alerts";
import { Dot } from "./Dot";
import { InstallHint } from "./Install";
import { NotifyHint } from "./Notifications";
import { NewSessionSheet } from "./NewSession";
import {
  decoded,
  groupDot,
  isActive,
  LOOSE,
  needsYou,
  profileItems,
  searchSessions,
  sessionTabs,
  type PageGroup,
  type PageProfile,
  type PageSession,
  type PageTab,
} from "./sessions";

/** Where the phone page is: `#/t/<terminal>`, `#/s/<session>`, `#/g/<group>`,
 * `#/n/<session>` for its notes, or the profile's top level. */
type Route = { t: "terminal" | "session" | "group" | "notes"; id: string } | { t: "top" };

function route(): Route {
  const m = location.hash.match(/^#\/([tsgn])\/(.+)$/);
  if (!m) return { t: "top" };
  const t = ({ t: "terminal", s: "session", g: "group", n: "notes" } as const)[m[1] as "t" | "s" | "g" | "n"];
  const id = decoded(m[2]);
  return id === null ? { t: "top" } : { t, id };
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

/** Keeps Ctrl+W, Delete word in a shell, from closing the page while `on`.
 * A terminal takes the key itself; elsewhere on the page this stops it in an
 * installed app's window. A browser tab keeps Ctrl+W for itself, so there
 * the browser asks before it leaves the page. */
function useStayOpen(on: boolean) {
  useEffect(() => {
    if (!on) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "w") e.preventDefault();
    };
    const onLeave = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("keydown", onKey);
    window.addEventListener("beforeunload", onLeave);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("beforeunload", onLeave);
    };
  }, [on]);
}

/** The page: links this browser first, then shows the sessions as thel's window lays them out on
 * a wide screen, or step by step on a phone: profile, repo group, session,
 * terminal. */
export function MobileApp() {
  const [where, setWhere] = useState(route);
  const [linking, setLinking] = useState(initialLinkCode);
  const wide = useWide();
  const page = usePageSessions();
  const [, pickProfile] = useProfileChoice(page.profiles);
  const [alert, dismissAlert] = useTabAlert(wide ? null : page.profiles, where.t === "terminal" ? where.id : null);
  useStayOpen(!linking && !page.need);
  useEffect(() => {
    const onHash = () => {
      const code = takeLinkCode();
      if (code) setLinking(code);
      setWhere(route());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  if (linking)
    return (
      <LinkScreen
        code={linking.code}
        passkeyOnly={linking.passkey}
        here={linking.here}
        onDone={() => {
          setLinking(null);
          page.retry();
        }}
      />
    );
  if (page.need === "here") return <OpenFromThel />;
  if (page.need === "link") return <NotLinked onCode={(code) => setLinking({ code, passkey: false, here: false })} />;
  if (page.need === "passkey") return <UnlockScreen onDone={page.retry} />;
  if (wide) return <DesktopApp page={page} />;
  if (where.t === "notes") {
    const session = page.profiles?.flatMap((p) => p.sessions).find((s) => s.id === where.id);
    return (
      <div className="flex h-dvh flex-col bg-background pt-[env(safe-area-inset-top)] text-foreground">
        <header className="flex items-center gap-2 border-b border-border px-2 py-1">
          <button aria-label="Back" className="rounded p-2 active:bg-muted" onClick={() => history.back()}>
            <ArrowLeft className="h-5 w-5" />
          </button>
          <span className="min-w-0 truncate text-sm">
            Notes
            <span className="text-muted-foreground"> · {session?.name ?? "Session"}</span>
          </span>
        </header>
        <NotesScreen session={where.id} />
      </div>
    );
  }
  if (where.t === "terminal") {
    const profile = page.profiles?.find((p) => p.sessions.some((s) => sessionTabs(s).some((t) => t.id === where.id)));
    const profileMenu = (
      <ProfilePicker
        compact
        profiles={page.profiles ?? []}
        current={profile ?? null}
        onPick={(id) => pickAndList(pickProfile, id)}
      />
    );
    const session = profile?.sessions.find((s) => sessionTabs(s).some((t) => t.id === where.id));
    const tab = session && sessionTabs(session).find((t) => t.id === where.id);
    return (
      <MobileTerminal
        key={where.id}
        id={where.id}
        name={tab?.name}
        session={session?.name}
        tabs={session ? sessionTabs(session).filter((t) => t.running) : []}
        launchers={profile?.launchers}
        // The image is saved on thel's computer, which another machine's terminal can't read.
        onUpload={session && session.id !== LOOSE && !session.machine ? (image) => uploadImage(session.id, where.id, image) : undefined}
        banner={<AlertBanner alert={alert} onDismiss={dismissAlert} />}
        profileMenu={profileMenu}
        onBack={() => history.back()}
      />
    );
  }
  return (
    <>
      <PhoneList page={page} where={where} />
      <AlertBanner
        alert={alert}
        onDismiss={dismissAlert}
        className="fixed inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))]"
      />
    </>
  );
}

const SCREEN = "mx-auto flex min-h-dvh max-w-sm flex-col justify-center gap-3 bg-background p-6 text-sm text-foreground";

/** Links this device with the code from thel's QR, or a browser on thel's
 * computer with none (""): shows the match code to check in thel's window,
 * and waits for the user to confirm there. On HTTPS, a device may link
 * with a passkey instead of a lasting key. */
function LinkScreen({
  code,
  passkeyOnly = false,
  here = false,
  onDone,
}: {
  code: string;
  passkeyOnly?: boolean;
  /** A browser on thel's computer, which links with no passkey. */
  here?: boolean;
  onDone: () => void;
}) {
  // null while it checks whether this device can make a passkey.
  const [mode, setMode] = useState<"choose" | "key" | "passkey" | null>(here ? "key" : null);
  const [canPasskey, setCanPasskey] = useState(false);
  const [match, setMatch] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState<(() => void) | null>(null);
  const fail = (e: unknown) => setError(e instanceof Error ? e.message : String(e));
  useEffect(() => {
    if (mode === null)
      void passkeysWork().then((ok) => {
        setCanPasskey(ok);
        if (ok || !passkeyOnly) setMode(ok ? "choose" : "key");
        else
          setError(
            "thel asks this device for a passkey, which this browser can't make. In thel, turn off Require a passkey and use the new code.",
          );
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once
  }, []);
  useEffect(() => {
    if (mode !== "key") return;
    let live = true;
    const l = linkDevice(code, false, here);
    l.asked.then((a) => live && setMatch(a.code), (e: unknown) => live && fail(e));
    l.done.then(() => live && onDone(), (e: unknown) => live && fail(e));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one attempt per code
  }, [code, mode]);
  const withPasskey = () => {
    setMode("passkey");
    const l = linkDevice(code, true);
    const make = (a: Awaited<typeof l.asked>) => {
      setError(null);
      setRetry(null);
      makePasskey(a).then(
        () => setMatch(a.code),
        (e: unknown) => {
          fail(e);
          // Safari wants a tap right before it makes a passkey.
          if (e instanceof DOMException && e.name === "NotAllowedError") setRetry(() => () => make(a));
        },
      );
    };
    l.asked.then(make, fail);
    l.done.then(onDone, fail);
  };
  return (
    <div className={SCREEN}>
      <h1 className="text-lg font-semibold">Link {here ? "this browser" : "this device"} to thel</h1>
      {error ? (
        <>
          <p className="text-destructive">{error}</p>
          {retry && (
            <button className="rounded bg-primary px-3 py-2 text-primary-foreground" onClick={retry}>
              Make the passkey
            </button>
          )}
          {canPasskey && mode === "key" && (
            <button
              className="rounded bg-primary px-3 py-2 text-primary-foreground"
              onClick={() => {
                setError(null);
                withPasskey();
              }}
            >
              Link with a passkey
            </button>
          )}
          {here && <p>To try again, open it from thel once more.</p>}
        </>
      ) : match ? (
        <>
          <p>In thel, open Settings, Remote tab. Check that it shows this code, then press Link there.</p>
          <p className="font-mono text-3xl tracking-widest" aria-label="Match code">
            {match.slice(0, 3)} {match.slice(3)}
          </p>
        </>
      ) : mode === "choose" ? (
        <>
          <p>
            With a passkey, this device's screen lock (face, fingerprint or PIN) opens thel each time you
            open it, and a copy of the browser's data can't.
          </p>
          <button className="rounded bg-primary px-3 py-2 text-primary-foreground" onClick={withPasskey}>
            Link with a passkey
          </button>
          {!passkeyOnly && (
            <button className="rounded border border-border px-3 py-2" onClick={() => setMode("key")}>
              Link without
            </button>
          )}
        </>
      ) : (
        <p className="text-muted-foreground">{mode === "passkey" ? "Making the passkey…" : "Asking thel…"}</p>
      )}
    </div>
  );
}

/** A device linked with a passkey, with no session key in this tab: its
 * passkey opens thel. Browsers ask for a tap before they use one, so the
 * challenge comes first. */
function UnlockScreen({ onDone }: { onDone: () => void }) {
  const [asked, setAsked] = useState<UnlockAsk | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const fail = (e: unknown) => {
    if (e instanceof NeedCredential) return onDone();
    setError(e instanceof Error ? e.message : String(e));
    setBusy(false);
  };
  useEffect(() => {
    let live = true;
    setAsked(null);
    askUnlock().then((a) => live && setAsked(a), (e: unknown) => live && fail(e));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one challenge per attempt
  }, [attempt]);
  const go = () => {
    if (!asked) return;
    setBusy(true);
    setError(null);
    unlock(asked).then(onDone, (e: unknown) => {
      // Each challenge works once: a new one for the next tap.
      setAttempt((n) => n + 1);
      if (!(e instanceof Expired)) fail(e);
      else setBusy(false);
    });
  };
  return (
    <div className={SCREEN}>
      <h1 className="text-lg font-semibold">thel</h1>
      <p>This device opens thel with its passkey.</p>
      <button className="rounded bg-primary px-3 py-2 text-primary-foreground" disabled={busy || !asked} onClick={go}>
        Unlock
      </button>
      {error && <p className="text-destructive">{error}</p>}
      <p className="text-xs text-muted-foreground">
        Lost the passkey? Remove this device in thel's Settings, Remote tab, and link it again.
      </p>
    </div>
  );
}

/** Another device that thel doesn't know, or no longer does. Without a
 * camera, or in an installed app the camera's link doesn't open, the code
 * can be typed. */
/** A browser on thel's computer that has no key: thel must open it, with
 * a code, as any program here can reach the page. */
function OpenFromThel() {
  const had = deviceKey() !== null;
  return (
    <div className={SCREEN}>
      <h1 className="text-lg font-semibold">thel</h1>
      {had && <p className="text-destructive">thel no longer knows this browser. It was removed in thel's Settings.</p>}
      <p>
        To use thel in this browser, open it from thel: Settings, Remote tab, Open in this computer's
        browser.
      </p>
    </div>
  );
}

function NotLinked({ onCode }: { onCode: (code: string) => void }) {
  const had = deviceKey() !== null;
  const [value, setValue] = useState("");
  return (
    <form
      className={SCREEN}
      onSubmit={(e) => {
        e.preventDefault();
        const code = value.replace(/\D/g, "");
        if (code) onCode(code);
      }}
    >
      <h1 className="text-lg font-semibold">thel</h1>
      {had && <p className="text-destructive">thel no longer knows this device. It was removed in thel's Settings.</p>}
      <p>
        To use thel from this device, link it: in thel, open Settings, Remote tab, press Link a device,
        and scan the QR code with this device's camera, or type its code here.
      </p>
      <input
        inputMode="numeric"
        autoComplete="one-time-code"
        aria-label="Link code"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="rounded border border-border bg-muted px-3 py-2 font-mono outline-none focus:border-primary"
      />
      <button type="submit" className="rounded bg-primary px-3 py-2 text-primary-foreground">
        Link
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
  compact = false,
}: {
  profiles: PageProfile[];
  current: PageProfile | null;
  onPick: (id: string) => void;
  wide?: boolean;
  /** Just the profile's mark, for a screen below the list. Nothing with one
   * profile. */
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const title = (
    <>
      <ProfileMark profile={current} />
      <span className="min-w-0 truncate">{profiles.length < 2 ? "thel" : (current?.name ?? "Pick a profile")}</span>
    </>
  );
  const heading = wide ? "text-sm font-semibold" : "text-lg font-semibold";
  if (profiles.length < 2)
    return compact ? null : <h1 className={`flex min-w-0 flex-1 items-center gap-2 ${heading}`}>{title}</h1>;
  const trigger = compact ? (
    <button aria-label={`Profile: ${current?.name ?? "none"}`} className="shrink-0 rounded p-2 active:bg-muted">
      <ProfileMark profile={current} />
    </button>
  ) : (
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
    <div className={compact ? "flex shrink-0" : "flex min-w-0 flex-1"}>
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
  const [creating, setCreating] = useState(false);
  const [menu, setMenu] = useState(false);
  const place = where.t === "group" ? where.id : session ? (session.group?.key ?? `s:${session.id}`) : undefined;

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
            <>
              <ProfilePicker compact profiles={profiles ?? []} current={current} onPick={(id) => pickAndList(pick, id)} />
              <h1 className="min-w-0 flex-1 truncate text-lg font-semibold">{title}</h1>
            </>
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
          {current?.open &&
            (session ? (
              <button aria-label="Session menu" className="-mr-2 shrink-0 rounded p-2 active:bg-muted" onClick={() => setMenu(true)}>
                <MoreVertical className="h-5 w-5" />
              </button>
            ) : (
              <button aria-label="New session" className="-mr-2 shrink-0 rounded p-2 active:bg-muted" onClick={() => setCreating(true)}>
                <Plus className="h-5 w-5" />
              </button>
            ))}
        </div>
        {where.t === "top" && (
          <>
            <InstallHint />
            <NotifyHint />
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
          <SessionTabs session={session} profile={current} onList={setProfiles} />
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
      <Dialog open={menu && !!session} onOpenChange={setMenu}>
        <DialogContent className="max-w-sm gap-3 rounded-lg">
          <DialogTitle className="truncate">{session?.name}</DialogTitle>
          <div className="-mx-2 flex flex-col">
            {[
              { label: "New session", icon: Plus, run: () => setCreating(true) },
              ...(session && session.id !== LOOSE ? [{ label: "Notes", icon: NotebookPen, run: () => go("n", session.id) }] : []),
            ].map(({ label, icon: Icon, run }) => (
              <button
                key={label}
                className="flex items-center gap-4 rounded px-3 py-4 text-left text-lg active:bg-muted"
                onClick={() => {
                  setMenu(false);
                  run();
                }}
              >
                <Icon className="h-6 w-6 shrink-0" />
                {label}
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
      <NewSessionSheet
        open={creating}
        onOpenChange={setCreating}
        profile={current}
        place={place}
        onList={setProfiles}
        onStarted={(tab) => go("t", tab)}
      />
    </div>
  );
}

/** Picks profile `id` with `pick`, and shows its list: the group or session
 * on screen belongs to the profile left. */
function pickAndList(pick: (id: string) => void, id: string) {
  pick(id);
  location.hash = "#/";
}

function TopLevel({ sessions, showInactive }: { sessions: PageSession[]; showInactive: boolean }) {
  const items = profileItems(sessions, showInactive);
  const hidden = sessions.filter((s) => !isActive(s)).length;
  const asking = needsYou(sessions);
  return (
    <>
      {asking.length > 0 && (
        <section aria-label="Needs you" className="mb-3">
          <h2 className="px-4 pb-1 pt-3 text-xs font-medium uppercase tracking-wide text-muted-foreground">Needs you</h2>
          <ul className="divide-y divide-border border-y border-border">
            {asking.map(({ session, tab }) => (
              <li key={tab.id}>
                <button onClick={() => go("t", tab.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted">
                  <Dot large state="attention" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm">
                      {session.name}
                      <span className="text-muted-foreground"> · {tab.name || "Terminal"}</span>
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {tab.asks ? `${tab.asks.text}, ${ago(tab.asks.at)}` : "Needs attention"}
                    </span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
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
                <Dot large state={groupDot(item.sessions)} />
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

/** The machine a session runs on, as thel's sidebar shows it. */
export function MachineLabel({ machine }: { machine: string }) {
  return (
    <span data-machine className="flex min-w-0 items-center gap-1">
      <Server className="size-3 shrink-0" />
      <span className="truncate">{machine}</span>
    </span>
  );
}

function SessionRow({ session }: { session: PageSession }) {
  const tabs = sessionTabs(session);
  const running = tabs.filter((t) => t.running).length;
  return (
    <button onClick={() => go("s", session.id)} className="flex w-full items-center gap-3 px-4 py-3 text-left active:bg-muted">
      <Dot large state={running > 0 ? session.dot : "dormant"} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm">{session.name}</span>
        <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          {session.machine && <MachineLabel machine={session.machine} />}
          {session.branch && (
            <>
              <GitBranch className="size-3 shrink-0" />
              {session.branch !== session.name && <span className="truncate">{session.branch}</span>}
              {session.dirty && (
                <span role="img" className="text-amber-500" aria-label="uncommitted changes">
                  ✱
                </span>
              )}
              {session.merged && (
                <GitMerge role="img" aria-label="merged" className="size-3 shrink-0 text-purple-500" />
              )}
              <span aria-hidden>·</span>
            </>
          )}
          <span className="shrink-0">{running === 0 ? "Inactive" : `${running} of ${tabs.length} running`}</span>
        </span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
    </button>
  );
}

/** A session's tabs, pane by pane when it is split, each pane with a New
 * tab row that runs one of the window's launchers. */
function SessionTabs({
  session,
  profile,
  onList,
}: {
  session: PageSession;
  profile: PageProfile | null;
  onList: (l: PageProfile[]) => void;
}) {
  const [starting, setStarting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState<PageGroup | null>(null);
  const [editing, setEditing] = useState<PageTab | null>(null);
  const run = async (key: string, job: () => Promise<string>) => {
    setStarting(key);
    setError(null);
    try {
      go("t", await job());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(null);
    }
  };
  const start = (id: string) => run(id, () => startTerminal(id, onList).then(() => id));
  const add = (g: PageGroup, launcher?: string) => {
    setPicking(null);
    void run(`new:${g.id}`, () => newTab(session.id, g.id, launcher, g.tabs.map((t) => t.id), onList));
  };
  const launchers = [...(profile?.launchers ?? [])].sort(
    (a, b) => Number(b.id === profile?.defaultLauncher) - Number(a.id === profile?.defaultLauncher),
  );
  const canAdd = session.id !== LOOSE;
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
                <TabRow
                  tab={t}
                  starting={starting === t.id}
                  disabled={starting !== null}
                  onStart={() => void start(t.id)}
                  onMore={canAdd ? () => setEditing(t) : undefined}
                />
              </li>
            ))}
            {canAdd && (
              <li>
                <button
                  disabled={starting !== null}
                  onClick={() => (launchers.length > 0 ? setPicking(g) : add(g))}
                  className="flex w-full items-center gap-3 px-4 py-3 text-left text-sm text-muted-foreground active:bg-muted"
                >
                  <Plus className="h-4 w-4 shrink-0" />
                  <span className="flex-1">{starting === `new:${g.id}` ? "Starting…" : "New tab"}</span>
                </button>
              </li>
            )}
          </ul>
        </section>
      ))}
      <TabOptions
        tab={editing}
        onClose={() => setEditing(null)}
        onAction={(a) => {
          setEditing(null);
          setError(null);
          act({ ...a, session: session.id }, onList).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
        }}
      />
      <Dialog open={picking !== null} onOpenChange={(o) => !o && setPicking(null)}>
        <DialogContent className="max-w-sm gap-3 rounded-lg">
          <DialogTitle>New tab</DialogTitle>
          <div className="-mx-2 flex flex-col">
            {!profile?.defaultLauncher && (
              <button
                className="flex items-center gap-3 rounded px-2 py-3 text-left text-base active:bg-muted"
                onClick={() => picking && add(picking)}
              >
                <span className="min-w-0 flex-1 truncate">Terminal</span>
                <span className="text-xs text-muted-foreground">default</span>
              </button>
            )}
            {launchers.map((l) => (
              <button
                key={l.id}
                className="flex items-center gap-3 rounded px-2 py-3 text-left text-base active:bg-muted"
                onClick={() => picking && add(picking, l.id)}
              >
                <span className="min-w-0 flex-1 truncate">{l.name}</span>
                {l.id === profile?.defaultLauncher && <span className="text-xs text-muted-foreground">default</span>}
              </button>
            ))}
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}

type TabAction = { action: "rename-tab"; terminal: string; name: string } | { action: "close-tab"; terminal: string };

/** Rename or close a tab. Closing one that runs a command asks first. */
function TabOptions({ tab, onClose, onAction }: { tab: PageTab | null; onClose: () => void; onAction: (a: TabAction) => void }) {
  return (
    <Dialog open={tab !== null} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-sm gap-3 rounded-lg">
        <DialogTitle>{tab?.name || "Terminal"}</DialogTitle>
        {tab && <RenameTab key={tab.id} tab={tab} onRename={(name) => onAction({ action: "rename-tab", terminal: tab.id, name })} />}
        <button
          className="rounded border border-destructive px-3 py-2 text-sm text-destructive active:bg-muted"
          onClick={() => {
            if (!tab) return;
            if (tab.busy && !confirm(`Close “${tab.name || "Terminal"}”? A command is still running. Closing it ends the process.`)) return;
            onAction({ action: "close-tab", terminal: tab.id });
          }}
        >
          Close tab
        </button>
      </DialogContent>
    </Dialog>
  );
}

function RenameTab({ tab, onRename }: { tab: PageTab; onRename: (name: string) => void }) {
  const [name, setName] = useState(tab.name);
  const next = name.trim();
  return (
    <form
      className="flex gap-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (next && next !== tab.name) onRename(next);
      }}
    >
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        aria-label="Tab name"
        className="min-w-0 flex-1 rounded border border-border bg-muted px-2 py-1.5 text-sm outline-none focus:border-primary"
      />
      <button type="submit" disabled={!next || next === tab.name} className="rounded border border-border px-3 text-sm disabled:opacity-50">
        Rename
      </button>
    </form>
  );
}

function TabRow({
  tab,
  starting,
  disabled,
  onStart,
  onMore,
}: {
  tab: PageTab;
  starting: boolean;
  disabled: boolean;
  onStart: () => void;
  onMore?: () => void;
}) {
  const more = onMore && (
    <button aria-label={`Options for ${tab.name || "Terminal"}`} className="shrink-0 px-3 py-3 text-muted-foreground active:bg-muted" onClick={onMore}>
      <MoreHorizontal className="size-4" />
    </button>
  );
  return (
    <div className="flex items-center">
      <div className="min-w-0 flex-1">
        <TabMain tab={tab} starting={starting} disabled={disabled} onStart={onStart} />
      </div>
      {more}
    </div>
  );
}

function TabMain({ tab, starting, disabled, onStart }: { tab: PageTab; starting: boolean; disabled: boolean; onStart: () => void }) {
  const label = (
    <span className="min-w-0 flex-1">
      <span className="block truncate text-sm">{tab.name || "Terminal"}</span>
      <span className="block truncate font-mono text-xs text-muted-foreground">{tab.id.slice(0, 8)}</span>
    </span>
  );
  if (tab.running)
    return (
      <a href={`#/t/${encodeURIComponent(tab.id)}`} className="flex items-center gap-3 px-4 py-3 active:bg-muted">
        <Dot large state={tab.dot} />
        {label}
        <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
      </a>
    );
  if (tab.ended)
    return (
      <div className="flex items-center gap-3 px-4 py-3 text-muted-foreground">
        <Dot large state="exited" />
        {label}
        <span className="shrink-0 text-xs">Ended</span>
      </div>
    );
  return (
    <button disabled={disabled} onClick={onStart} className="flex w-full items-center gap-3 px-4 py-3 text-left text-muted-foreground active:bg-muted">
      <Dot large state="dormant" />
      {label}
      <span className="shrink-0 text-xs">{starting ? "Starting…" : "Start"}</span>
    </button>
  );
}
