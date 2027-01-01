import { useRef, useState, type ReactNode } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Bell,
  Check,
  Columns2,
  GitBranch,
  History,
  Keyboard,
  NotebookPen,
  Search,
  Users,
  type LucideIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Switch } from "@/components/ui/switch";
import { Logo } from "@/components/Logo";
import { useUI } from "@/store/ui";
import { useBuildFeatures } from "@/store/buildFeatures";
import { usePhoneStatus } from "@/lib/phone";
import { useRemoteAccess } from "@/components/PhoneSettings";
import { usePrefs } from "@/store/prefs";
import { shortcutLabel, useKeybindings } from "@/store/keybindings";
import { isMac, runsDaemon } from "@/lib/platform";
import { openUrl } from "@/lib/pty";
import { savedLayoutFound } from "@/lib/persistence";
import { cn } from "@/lib/utils";

const SEEN_KEY = "thel.initialScreenSeen";

/** Opens the initial screen on thel's first run: in the main window, when no
 * layout was ever saved. An install that has one was run before, so it is
 * marked as seen without showing it. */
export async function showInitialScreenOnFirstRun() {
  try {
    if (localStorage.getItem(SEEN_KEY) || getCurrentWindow().label !== "main") return;
    const firstRun = !(await savedLayoutFound());
    localStorage.setItem(SEEN_KEY, "1");
    if (firstRun) useUI.getState().setInitialScreenOpen(true);
  } catch {
    // No localStorage: showing it on every start would be worse than never.
  }
}

function Feature({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <Icon className="mt-0.5 size-5 shrink-0 text-primary" />
      <div className="space-y-0.5">
        <p className="text-sm font-medium">{title}</p>
        <p className="text-sm text-muted-foreground">{children}</p>
      </div>
    </div>
  );
}

function Keys({ id, label }: { id: string; label: string }) {
  const keys = shortcutLabel(id);
  if (!keys) return null;
  return (
    <div className="flex items-center justify-between gap-4 text-sm">
      <span>{label}</span>
      <kbd className="shrink-0 rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs">{keys}</kbd>
    </div>
  );
}

function AgentsPage() {
  const sessionCli = usePrefs((s) => s.sessionCli);
  const setSessionCli = usePrefs((s) => s.setSessionCli);
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        A program in a thel terminal, such as a coding agent, can open sessions
        and terminals, list them, type into them and edit their notes with{" "}
        <code className="rounded bg-muted px-1 font-mono">thel session</code>.
      </p>
      <pre className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs">
        thel session new -n tests -- npm test --watch
      </pre>
      <div className="space-y-1.5 rounded-md border border-border p-3">
        <label className="flex items-center gap-2 text-sm font-medium">
          <Switch checked={sessionCli} onCheckedChange={setSessionCli} />
          Let programs in terminals use{" "}
          <code className="rounded bg-muted px-1 font-mono">thel session</code>
        </label>
        <p className="pl-9 text-xs text-muted-foreground">
          Off by default. Programs then act with your user's authority. Closing
          a terminal or a session asks you first, unless you allowed that
          session for an hour.{" "}
          {isMac
            ? "On macOS thel can't tell a sandboxed program apart, so this covers sandboxed programs too."
            : "A sandboxed program asks you before each request."}{" "}
          You can change this later in Settings &gt; Sessions.
        </p>
      </div>
      <button
        className="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
        onClick={() => void openUrl("https://github.com/joaquimrocha/thel/blob/main/docs/session-cli.md")}
      >
        Learn more about thel session
      </button>
    </div>
  );
}

function Step({ done, title, children }: { done: boolean; title: string; children: ReactNode }) {
  return (
    <li className="flex gap-3" data-done={done || undefined}>
      <span
        className={cn(
          "mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border",
          done ? "border-emerald-500 bg-emerald-500 text-background" : "border-muted-foreground/40",
        )}
      >
        {done && <Check className="size-3.5" strokeWidth={3} />}
      </span>
      <div className="space-y-1">
        <p className={cn("text-sm font-medium", done && "text-muted-foreground")}>{title}</p>
        <div className="text-sm text-muted-foreground">{children}</div>
      </div>
    </li>
  );
}

function RemotePage({ close }: { close: () => void }) {
  const { on, starting, toggle } = useRemoteAccess();
  const status = usePhoneStatus((s) => s.status);
  const openSettings = useUI((s) => s.openSettings);
  const setLinkOpen = useUI((s) => s.setLinkOpen);
  const phones = status.devices.filter((d) => !d.here);
  const go = (then: () => void) => () => {
    close();
    then();
  };
  return (
    <div className="space-y-4">
      <div className="space-y-1">
        <label className="flex items-center gap-2 text-sm font-medium">
          <Switch checked={on} onCheckedChange={(v) => void toggle(v)} />
          Allow remote access to this thel
        </label>
        <p className="pl-9 text-xs text-muted-foreground">
          Off by default. Only devices you link can open your sessions.{" "}
          <button
            className="underline underline-offset-2 hover:text-foreground"
            onClick={() => void openUrl("https://github.com/joaquimrocha/thel/blob/main/docs/phone.md")}
          >
            Learn more
          </button>
        </p>
        {on && starting && <p className="pl-9 text-xs text-muted-foreground">Starting…</p>}
      </div>
      {on && !starting && (
        <ol className="space-y-3" aria-label="Remote access steps">
          <Step done={!!status.url} title="Tailscale on this computer and your phone">
            {status.url
              ? "Connected. Sign in to the same account on your phone."
              : "Install it on both, signed in to the same account. Once it is connected here, turn remote access off and on."}
          </Step>
          <Step done={!!status.https_until} title="Use HTTPS">
            <p>A phone needs it to install the page as an app and to get notifications.</p>
            {status.url && !status.https_until && (
              <Button variant="outline" size="sm" className="mt-1.5" onClick={go(() => openSettings("phone"))}>
                Use HTTPS…
              </Button>
            )}
          </Step>
          <Step done={phones.length > 0} title="Link your phone">
            <p>Scan the QR code, check that the match code is the same on both, and press Link.</p>
            {status.url && phones.length === 0 && (
              <Button variant="outline" size="sm" className="mt-1.5" onClick={go(() => setLinkOpen(true))}>
                Link a device
              </Button>
            )}
          </Step>
          <Step done={phones.some((d) => d.notifies)} title="Notifications on the phone">
            On an iPhone, add the page to the Home Screen first. Then press Turn on at the top of the page.
          </Step>
        </ol>
      )}
    </div>
  );
}

interface Page {
  title: string;
  description: string;
  body: (close: () => void) => ReactNode;
}

// Only in builds with browser access.
const REMOTE_PAGE: Page = {
  title: "Use thel from your phone",
  description: "Answer an agent or check a build from your phone, over your Tailscale network.",
  body: (close) => <RemotePage close={close} />,
};

// The daemon serves `thel session`, so the page shows only where it runs.
const AGENTS_PAGE: Page = {
  title: "Let agents drive thel",
  description: "Give programs in your terminals a way to manage sessions.",
  body: () => <AgentsPage />,
};

const PAGES: Page[] = [
  {
    title: "Welcome to thel",
    description: "Built for AI coding agents and other long-running sessions.",
    body: () => (
      <div className="space-y-4">
        <Logo className="mx-auto size-16 text-emerald-500" />
        <Feature icon={History} title="Sessions that keep running">
          Terminals live in a background daemon, so they survive closing or
          restarting the app and come back with their screen.
        </Feature>
        <Feature icon={GitBranch} title="Sessions for folders and worktrees">
          Anchor a session to a folder or a git worktree, or create a new
          worktree from the New Session dialog.
        </Feature>
        <Feature icon={Columns2} title="Splits and tabs">
          Split a session into panes, each with its own tabs. Drag tabs to
          reorder them or move them between panes.
        </Feature>
      </div>
    ),
  },
  {
    title: "Know what every terminal is doing",
    description: "thel watches the terminals you aren't looking at.",
    body: () => (
      <div className="space-y-4">
        <Feature icon={Bell} title="Status and notifications">
          A dot shows when a command runs. thel tells you when one finishes, a
          bell rings, or an agent waits for input. Settings &gt; Notifications
          can also move a session that notifies to the top of the sidebar.
        </Feature>
        <Feature icon={NotebookPen} title="Session notes">
          A markdown scratchpad beside each session, with checklists.
        </Feature>
        <Feature icon={Search} title="Find and copy mode">
          Search a terminal's scrollback, with case and regex matching and a
          match count, and select and copy it without the mouse.
        </Feature>
        <Feature icon={Users} title="Profiles">
          Separate windows, each with its own sessions and accent color.
        </Feature>
      </div>
    ),
  },
  {
    title: "Keyboard first",
    description: "Every major action has a shortcut.",
    body: () => (
      <div className="space-y-4">
        <div className="space-y-2 rounded-md border border-border p-3">
          <Keys id="palette" label="Command palette: run any action" />
          <Keys id="new-session" label="New session" />
          <Keys id="new-terminal" label="New terminal" />
          <Keys id="split-pane" label="Split pane" />
          <Keys id="terminal-find" label="Find in output" />
          <Keys id="terminal-hints" label="Open a link or path by its label" />
        </div>
        <Feature icon={Keyboard} title="Make them yours">
          Rebind any shortcut in Settings &gt; Keyboard.
        </Feature>
      </div>
    ),
  },
];

/** The initial screen: a short tour of thel, with the `thel session`
 * consent. Opens on the first run and from Settings > About. */
export function InitialScreen() {
  const open = useUI((s) => s.initialScreenOpen);
  const setOpen = useUI((s) => s.setInitialScreenOpen);
  // Re-render when bindings change so the shown shortcuts stay current.
  useKeybindings((s) => s.overrides);
  const browserAccess = useBuildFeatures((s) => s.browserAccess);
  const pages = [...PAGES, ...(browserAccess ? [REMOTE_PAGE] : []), ...(runsDaemon ? [AGENTS_PAGE] : [])];
  const [index, setIndex] = useState(0);
  const next = useRef<HTMLButtonElement>(null);
  const page = pages[Math.min(index, pages.length - 1)];
  const last = index >= pages.length - 1;
  const close = () => {
    setOpen(false);
    setIndex(0);
  };

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? setOpen(true) : close())}>
      <DialogContent
        className="max-w-lg"
        data-testid="initial-screen"
        // On the way forward, not on the first page dot.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          next.current?.focus();
        }}
      >
        <div className="space-y-1 pr-6">
          <DialogTitle className="text-lg font-semibold">{page.title}</DialogTitle>
          <DialogDescription>{page.description}</DialogDescription>
        </div>
        <div className="min-h-[19rem]">{page.body(close)}</div>
        <div className="flex items-center justify-between gap-2">
          <div className="flex gap-1.5">
            {pages.map((p, i) => (
              <button
                key={p.title}
                aria-label={`Go to page ${i + 1}: ${p.title}`}
                aria-current={i === index ? "step" : undefined}
                onClick={() => setIndex(i)}
                className={cn(
                  "size-2 rounded-full transition-colors",
                  i === index ? "bg-primary" : "bg-muted-foreground/30 hover:bg-muted-foreground/60",
                )}
              />
            ))}
          </div>
          <div className="flex gap-2">
            {index > 0 && (
              <Button variant="ghost" size="sm" onClick={() => setIndex(index - 1)}>
                Back
              </Button>
            )}
            <Button
              ref={next}
              size="sm"
              onClick={() => (last ? close() : setIndex(index + 1))}
            >
              {last ? "Get started" : "Next"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
