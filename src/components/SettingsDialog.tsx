import {
  Keyboard,
  Sun,
  Moon,
  TerminalSquare,
  Palette,
  Rocket,
  FolderCog,
  Users,
  Info,
  Bell,
  Globe,
  Server,
  Sparkles,
  Search,
  Check,
  ChevronDown,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
} from "@/components/ui/dropdown-menu";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { LayoutsSettings } from "./LayoutsSettings";
import { PhoneSettings } from "./PhoneSettings";
import { MachinesSettings } from "./MachinesSettings";
import { useUI } from "@/store/ui";
import { showShortcuts } from "@/lib/views";
import { useTheme } from "@/store/theme";
import { usePrefs, type SessionsOnClose } from "@/store/prefs";
import { useBuildFeatures } from "@/store/buildFeatures";
import {
  zoomedFontSize,
  SCROLLBACK_MAX,
  SCROLLBACK_MIN,
  clampScrollback,
  TERMINAL_SCHEMES,
  type TerminalSchemeId,
} from "@/lib/theme";
import { isMac, runsDaemon } from "@/lib/platform";
import { agyPlugin, openUrl, setAgyPlugin } from "@/lib/pty";
import { cn, inputClass } from "@/lib/utils";
import { Logo } from "@/components/Logo";
import { playChime } from "@/lib/chime";

// What a closing window does to the terminals it was showing. The hint below the
// choices describes the selected one.
const SESSIONS_ON_CLOSE: {
  value: SessionsOnClose;
  label: string;
  hint: string;
}[] = [
  {
    value: "keep",
    label: "Keep them running",
    hint: "Terminals carry on in the background and come back with their screen when you reopen thel.",
  },
  {
    value: "stop",
    label: "Stop them",
    hint: "Terminals end with the window that was showing them, along with whatever they were running.",
  },
  {
    value: "ask",
    label: "Ask each time",
    hint: "Closing a window with terminals still running asks what to do, and lets you change your mind.",
  },
];
import { ProfilesSettings } from "@/components/ProfilesSettings";

// The settings search text, lowercased; empty when not searching.
const Query = createContext("");

// Whether every word of the query appears in `text`.
const matches = (query: string, text: string) =>
  query.split(/\s+/).every((w) => text.toLowerCase().includes(w));

// One setting. Renders nothing while a search is on and `find` does not match.
function Setting({ find, children }: { find: string; children: ReactNode }) {
  const query = useContext(Query);
  if (query && !matches(query, find)) return null;
  return (
    <div data-setting className="space-y-1">
      {children}
    </div>
  );
}

const helpText = (help: ReactNode) => (typeof help === "string" ? help : "");

// A switch with its label, and help below the label.
function Toggle({
  label,
  find = "",
  help,
  checked,
  onChange,
}: {
  label: ReactNode;
  find?: string;
  help?: ReactNode;
  checked: boolean;
  onChange: (on: boolean) => void;
}) {
  const text = `${typeof label === "string" ? label : ""} ${helpText(help)} ${find}`;
  return (
    <Setting find={text}>
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={checked} onCheckedChange={onChange} />
        {label}
      </label>
      {help && <p className="pl-9 text-xs text-muted-foreground">{help}</p>}
    </Setting>
  );
}

function ChimeSetting() {
  const on = usePrefs((s) => s.notifyChime);
  const setOn = usePrefs((s) => s.setNotifyChime);
  const volume = usePrefs((s) => s.chimeVolume);
  const setVolume = usePrefs((s) => s.setChimeVolume);
  const finished = usePrefs((s) => s.chimeFinished);
  const setFinished = usePrefs((s) => s.setChimeFinished);
  const asking = usePrefs((s) => s.chimeAsking);
  const setAsking = usePrefs((s) => s.setChimeAsking);
  return (
    <Setting find="chime sound audio volume bell play">
      <label className="flex items-center gap-2 text-sm">
        <Switch checked={on} onCheckedChange={setOn} />
        Play a chime for each notification
      </label>
      {on && (
        <div className="flex items-center gap-2 pl-9 text-xs text-muted-foreground">
          Volume
          <input
            type="range"
            min={0}
            max={100}
            step={5}
            value={volume}
            aria-label="Chime volume"
            onChange={(e) => setVolume(Number(e.target.value))}
            onPointerUp={() => playChime("done", usePrefs.getState().chimeVolume)}
            onKeyUp={() => playChime("done", usePrefs.getState().chimeVolume)}
            className="w-40 accent-primary"
          />
          <span className="w-8 tabular-nums">{volume}%</span>
          <Button variant="outline" size="sm" onClick={() => playChime("done", volume, true)}>
            Play
          </Button>
        </div>
      )}
      {on && (
        <div className="space-y-2 pl-9">
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch checked={finished} onCheckedChange={setFinished} />
            When an agent finishes
          </label>
          <label className="flex items-center gap-2 text-xs text-muted-foreground">
            <Switch checked={asking} onCheckedChange={setAsking} />
            When an agent asks for permission or asks a question
          </label>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            Questions and terminal bells have a chime of their own
            <Button
              variant="outline"
              size="sm"
              aria-label="Play the chime for questions and bells"
              onClick={() => playChime("attention", volume, true)}
            >
              Play
            </Button>
          </div>
        </div>
      )}
    </Setting>
  );
}

// Opt-in, since it is the one plugin thel installs: agy has no flag to load
// one for a single run.
function AgyPluginToggle() {
  const [on, setOn] = useState<boolean | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    agyPlugin().then(setOn, () => setOn(false));
  }, []);
  const change = (want: boolean) => {
    setError("");
    setAgyPlugin(want).then(
      () => setOn(want),
      (e: unknown) => setError(String(e)),
    );
  };
  return (
    <Toggle
      label="Add thel's plugin to Antigravity"
      find="agy antigravity agent plugin skill"
      help={
        <>
          Links ~/.gemini/config/plugins/thel to thel's agy plugin, so agy
          learns thel's CLI. Claude Code
          and Copilot get theirs in thel's terminals without installing
          anything.
          {error && <span className="block text-destructive">{error}</span>}
        </>
      }
      checked={!!on}
      onChange={change}
    />
  );
}

// A label followed by its controls, and help below.
function Field({
  label,
  find = "",
  help,
  children,
}: {
  label: string;
  find?: string;
  help?: ReactNode;
  children: ReactNode;
}) {
  return (
    <Setting find={`${label} ${helpText(help)} ${find}`}>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span>{label}</span>
        {children}
      </div>
      {help && <p className="text-xs text-muted-foreground">{help}</p>}
    </Setting>
  );
}

// A titled group of settings, or with `tab` a whole tab in search results.
// Hidden when a search leaves it empty, and shown whole when the search names
// its title.
function Section({
  title,
  tab,
  children,
}: {
  title: string;
  tab?: boolean;
  children: ReactNode;
}) {
  const query = useContext(Query);
  return (
    <section
      className={cn(
        "space-y-4 [&:not(:has([data-setting]))]:hidden",
        // A rule between sections, except in search results, where the
        // section before may be hidden.
        !query && "[section+&]:border-t [section+&]:border-border [section+&]:pt-5",
      )}
    >
      <h3
        className={
          tab
            ? "border-b border-border pb-1 text-sm font-medium"
            : "text-xs font-medium uppercase tracking-wide text-muted-foreground"
        }
      >
        {title}
      </h3>
      <Query.Provider value={query && matches(query, title) ? "" : query}>
        {children}
      </Query.Provider>
    </section>
  );
}

// A terminal color scheme's background, as a small square.
function Swatch({ id }: { id: TerminalSchemeId }) {
  return (
    <span
      aria-hidden
      className="size-3 shrink-0 rounded-sm border border-border"
      style={{ background: TERMINAL_SCHEMES[id].theme.background }}
    />
  );
}

const TABS = [
  { value: "appearance", label: "Appearance", icon: Palette },
  { value: "terminal", label: "Terminal", icon: TerminalSquare },
  { value: "sessions", label: "Sessions", icon: FolderCog },
  { value: "notifications", label: "Notifications", icon: Bell },
  { value: "phone", label: "Remote", icon: Globe },
  { value: "machines", label: "Machines", icon: Server },
  { value: "profiles", label: "Profiles", icon: Users },
  { value: "launchers", label: "Launchers", icon: Rocket },
  { value: "keyboard", label: "Keyboard", icon: Keyboard },
  { value: "about", label: "About", icon: Info },
] as const;

// Machines run their sessions in a daemon, which Windows lacks.
const SHOWN_TABS = TABS.filter((t) => runsDaemon || t.value !== "machines");

type TabId = (typeof TABS)[number]["value"];

export function SettingsDialog() {
  const open = useUI((s) => s.settingsOpen);
  const settingsTab = useUI((s) => s.settingsTab);
  const browserAccess = useBuildFeatures((s) => s.browserAccess);
  // The Remote tab drives web.rs, which is omitted when browser-access is off.
  const shownTabs = SHOWN_TABS.filter((t) => browserAccess || t.value !== "phone");
  const activeTab = shownTabs.some((t) => t.value === settingsTab) ? settingsTab : shownTabs[0].value;
  const setOpen = useUI((s) => s.setSettingsOpen);
  const openLaunchers = useUI((s) => s.openLaunchers);
  const setInitialScreenOpen = useUI((s) => s.setInitialScreenOpen);
  const theme = useTheme((s) => s.theme);
  const setTheme = useTheme((s) => s.setTheme);
  const copyToasts = usePrefs((s) => s.copyToasts);
  const setCopyToasts = usePrefs((s) => s.setCopyToasts);
  const copyOnSelect = usePrefs((s) => s.copyOnSelect);
  const setCopyOnSelect = usePrefs((s) => s.setCopyOnSelect);
  const confirmMultilinePaste = usePrefs((s) => s.confirmMultilinePaste);
  const setConfirmMultilinePaste = usePrefs((s) => s.setConfirmMultilinePaste);
  const terminalScheme = usePrefs((s) => s.terminalScheme);
  const setTerminalScheme = usePrefs((s) => s.setTerminalScheme);
  const fontFamily = usePrefs((s) => s.fontFamily);
  const setFontFamily = usePrefs((s) => s.setFontFamily);
  const editorCommand = usePrefs((s) => s.editorCommand);
  const setEditorCommand = usePrefs((s) => s.setEditorCommand);
  const dimInactivePanes = usePrefs((s) => s.dimInactivePanes);
  const growActivePane = usePrefs((s) => s.growActivePane);
  const setGrowActivePane = usePrefs((s) => s.setGrowActivePane);
  const optionAsMeta = usePrefs((s) => s.optionAsMeta);
  const minimumContrast = usePrefs((s) => s.minimumContrast);
  const setMinimumContrast = usePrefs((s) => s.setMinimumContrast);
  const setOptionAsMeta = usePrefs((s) => s.setOptionAsMeta);
  const setDimInactivePanes = usePrefs((s) => s.setDimInactivePanes);
  const terminalZoom = usePrefs((s) => s.terminalZoom);
  const setTerminalZoom = usePrefs((s) => s.setTerminalZoom);
  const scrollback = usePrefs((s) => s.scrollback);
  const setScrollback = usePrefs((s) => s.setScrollback);
  const visualBell = usePrefs((s) => s.visualBell);
  const setVisualBell = usePrefs((s) => s.setVisualBell);
  const cursorStyle = usePrefs((s) => s.cursorStyle);
  const setCursorStyle = usePrefs((s) => s.setCursorStyle);
  const cursorBlink = usePrefs((s) => s.cursorBlink);
  const setCursorBlink = usePrefs((s) => s.setCursorBlink);
  const lineHeight = usePrefs((s) => s.lineHeight);
  const setLineHeight = usePrefs((s) => s.setLineHeight);
  const raiseOnAttention = usePrefs((s) => s.raiseOnAttention);
  const setRaiseOnAttention = usePrefs((s) => s.setRaiseOnAttention);
  const customTitlebar = usePrefs((s) => s.customTitlebar);
  const setCustomTitlebar = usePrefs((s) => s.setCustomTitlebar);
  const newTerminalInSessionDir = usePrefs((s) => s.newTerminalInSessionDir);
  const panelsAsTabs = usePrefs((s) => s.panelsAsTabs);
  const setPanelsAsTabs = usePrefs((s) => s.setPanelsAsTabs);
  const groupSessionsByRepo = usePrefs((s) => s.groupSessionsByRepo);
  const setGroupSessionsByRepo = usePrefs((s) => s.setGroupSessionsByRepo);
  const markIdle = usePrefs((s) => s.markIdle);
  const setMarkIdle = usePrefs((s) => s.setMarkIdle);
  const sessionCli = usePrefs((s) => s.sessionCli);
  const setSessionCli = usePrefs((s) => s.setSessionCli);
  const setNewTerminalInSessionDir = usePrefs(
    (s) => s.setNewTerminalInSessionDir,
  );
  const sessionsOnClose = usePrefs((s) => s.sessionsOnClose);
  const setSessionsOnClose = usePrefs((s) => s.setSessionsOnClose);
  const notifyDesktop = usePrefs((s) => s.notifyDesktop);
  const setNotifyDesktop = usePrefs((s) => s.setNotifyDesktop);
  const notifyBell = usePrefs((s) => s.notifyBell);
  const setNotifyBell = usePrefs((s) => s.setNotifyBell);
  const notifyAgentWaiting = usePrefs((s) => s.notifyAgentWaiting);
  const notifyAgentAsking = usePrefs((s) => s.notifyAgentAsking);
  const setNotifyAgentAsking = usePrefs((s) => s.setNotifyAgentAsking);
  const setNotifyAgentWaiting = usePrefs((s) => s.setNotifyAgentWaiting);
  const notifyCommandFinished = usePrefs((s) => s.notifyCommandFinished);
  const setNotifyCommandFinished = usePrefs((s) => s.setNotifyCommandFinished);
  const [query, setQuery] = useState("");
  const q = query.trim().toLowerCase();

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  // The field shows what is stored: an empty field keeps the old value, and
  // one out of bounds shows the bound it was clamped to.
  const commitScrollback = (input: HTMLInputElement) => {
    const v = Number.isNaN(input.valueAsNumber) ? scrollback : clampScrollback(input.valueAsNumber);
    setScrollback(v);
    input.value = String(v);
  };

  // Close this modal before opening another dialog/panel so overlays don't stack.
  const go = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };

  const panels: Record<TabId, ReactNode> = {
    appearance: (
      <>
        <Field label="Theme" find="light dark">
          <Button
            variant={theme === "light" ? "default" : "outline"}
            size="sm"
            onClick={() => setTheme("light")}
          >
            <Sun className="size-4" /> Light
          </Button>
          <Button
            variant={theme === "dark" ? "default" : "outline"}
            size="sm"
            onClick={() => setTheme("dark")}
          >
            <Moon className="size-4" /> Dark
          </Button>
        </Field>
        <Toggle
          label="Use thel's own window decoration"
          find="title bar titlebar"
          checked={customTitlebar}
          onChange={setCustomTitlebar}
        />
      </>
    ),
    terminal: (
      <>
        <Section title="Clipboard">
          <Toggle
            label="Show a toast when copying"
            checked={copyToasts}
            onChange={setCopyToasts}
          />
          <Toggle
            label="Copy text when you select it with the mouse"
            checked={copyOnSelect}
            onChange={setCopyOnSelect}
          />
          <Toggle
            label="Ask before pasting lines a program could run"
            find="paste multiline"
            checked={confirmMultilinePaste}
            onChange={setConfirmMultilinePaste}
          />
        </Section>
        <Section title="Look">
          <Field
            label="Colors"
            find={`scheme theme ${Object.values(TERMINAL_SCHEMES).map((t) => t.name).join(" ")}`}
          >
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" aria-label={`Terminal colors: ${TERMINAL_SCHEMES[terminalScheme].name}`}
                  className="w-56 justify-start text-sm font-normal">
                  <Swatch id={terminalScheme} />
                  {TERMINAL_SCHEMES[terminalScheme].name}
                  <ChevronDown className="ml-auto size-4 opacity-60" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-56">
                {(Object.keys(TERMINAL_SCHEMES) as TerminalSchemeId[]).map((id) => (
                  <DropdownMenuCheckboxItem
                    key={id}
                    checked={terminalScheme === id}
                    onSelect={() => setTerminalScheme(id)}
                  >
                    <Swatch id={id} />
                    {TERMINAL_SCHEMES[id].name}
                    <Check
                      className={cn("ml-auto size-4", terminalScheme !== id && "opacity-0")}
                    />
                  </DropdownMenuCheckboxItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          </Field>
          <Field label="Font" find="typeface monospace">
            <input
              // Re-mounts on a change from another window, so the field
              // shows it; edits apply on Enter or leaving the field.
              key={fontFamily}
              defaultValue={fontFamily}
              placeholder="System monospace font"
              spellCheck={false}
              onBlur={(e) => setFontFamily(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setFontFamily(e.currentTarget.value);
              }}
              aria-label="Terminal font"
              className={cn(inputClass, "w-56")}
            />
          </Field>
          <Field label="Default zoom" find="font size">
            <Button
              variant="outline"
              size="icon"
              onClick={() => setTerminalZoom(terminalZoom - 1)}
              aria-label="Decrease default zoom"
            >
              −
            </Button>
            <span className="w-12 text-center tabular-nums">
              {zoomedFontSize(terminalZoom)}px
            </span>
            <Button
              variant="outline"
              size="icon"
              onClick={() => setTerminalZoom(terminalZoom + 1)}
              aria-label="Increase default zoom"
            >
              +
            </Button>
            {terminalZoom !== 0 && (
              <Button variant="ghost" size="sm" onClick={() => setTerminalZoom(0)}>
                Reset
              </Button>
            )}
          </Field>
          <Field label="Line spacing" find="line height">
            <Button
              variant="outline"
              size="icon"
              onClick={() => setLineHeight(lineHeight - 0.1)}
              disabled={lineHeight <= 1}
              aria-label="Decrease line spacing"
            >
              −
            </Button>
            <span className="w-12 text-center tabular-nums">{lineHeight.toFixed(1)}×</span>
            <Button
              variant="outline"
              size="icon"
              onClick={() => setLineHeight(lineHeight + 0.1)}
              disabled={lineHeight >= 2}
              aria-label="Increase line spacing"
            >
              +
            </Button>
            {lineHeight !== 1 && (
              <Button variant="ghost" size="sm" onClick={() => setLineHeight(1)}>
                Reset
              </Button>
            )}
          </Field>
          <Field label="Cursor" find="block bar underline">
            {(["block", "bar", "underline"] as const).map((style) => (
              <Button
                key={style}
                variant={cursorStyle === style ? "default" : "outline"}
                size="sm"
                className="capitalize"
                aria-pressed={cursorStyle === style}
                onClick={() => setCursorStyle(style)}
              >
                {style}
              </Button>
            ))}
          </Field>
          <Toggle
            label="Blink the cursor"
            checked={cursorBlink}
            onChange={setCursorBlink}
          />
          <Toggle
            label="Dim split panes without focus"
            checked={dimInactivePanes}
            onChange={setDimInactivePanes}
          />
          <Toggle
            label="Grow the split pane with focus"
            help="The pane you are in takes most of the room and the others shrink. Dragging the line between panes is off while this is on."
            checked={growActivePane}
            onChange={setGrowActivePane}
          />
          <Toggle
            label="Flash the terminal on a bell"
            find="visual bell"
            checked={visualBell}
            onChange={setVisualBell}
          />
          <Toggle
            label="Adjust text colors that are hard to read"
            find="contrast"
            checked={minimumContrast}
            onChange={setMinimumContrast}
          />
        </Section>
        <Section title="Behavior">
          <Field
            label="Open paths with"
            find="editor file click code"
            help={
              <>
                {isMac ? "⌘-click" : "Ctrl+click"} a path like src/app.ts:12 in a
                terminal to open it. An editor command can use {"{file}"},{" "}
                {"{line}"} and {"{col}"}, e.g.{" "}
                <code>code -g {"{file}:{line}:{col}"}</code>. It runs without a
                shell, so pick a graphical editor.
              </>
            }
          >
            <input
              key={editorCommand}
              defaultValue={editorCommand}
              placeholder="The default app"
              spellCheck={false}
              onBlur={(e) => setEditorCommand(e.currentTarget.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") setEditorCommand(e.currentTarget.value);
              }}
              aria-label="Editor command"
              className={cn(inputClass, "w-56 font-mono")}
            />
          </Field>
          <Field
            label="Scrollback"
            find="history lines buffer"
            help={`Up to ${SCROLLBACK_MAX.toLocaleString()}. When you switch sessions, a terminal keeps about 512 bytes of output per line, 16 MB at most, so a long progress bar can cut it short.`}
          >
            <input
              key={scrollback}
              type="number"
              min={SCROLLBACK_MIN}
              max={SCROLLBACK_MAX}
              step={1000}
              defaultValue={scrollback}
              onBlur={(e) => commitScrollback(e.currentTarget)}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitScrollback(e.currentTarget);
              }}
              aria-label="Scrollback lines"
              className={cn(inputClass, "w-28 tabular-nums")}
            />
            <span>lines</span>
          </Field>
          {isMac && (
            <Toggle
              label="Use Option as Meta"
              find="alt key"
              checked={optionAsMeta}
              onChange={setOptionAsMeta}
            />
          )}
        </Section>
      </>
    ),
    sessions: (
      <>
        {runsDaemon && (
          <Field
            label="When you close a window"
            find="quit keep stop ask background running"
            help={
              <>
                {SESSIONS_ON_CLOSE.find((o) => o.value === sessionsOnClose)?.hint}{" "}
                If thel crashes instead, they survive either way and come back
                when you reopen it.
              </>
            }
          >
            <div
              role="radiogroup"
              aria-label="When you close a window"
              className="flex gap-1.5"
            >
              {SESSIONS_ON_CLOSE.map((o) => (
                <button
                  key={o.value}
                  role="radio"
                  aria-checked={sessionsOnClose === o.value}
                  onClick={() => setSessionsOnClose(o.value)}
                  className={cn(
                    "rounded-md border px-2.5 py-1 text-xs transition-colors",
                    sessionsOnClose === o.value
                      ? "border-primary bg-primary/10 text-foreground"
                      : "border-border text-muted-foreground hover:text-foreground",
                  )}
                >
                  {o.label}
                </button>
              ))}
            </div>
          </Field>
        )}
        <Toggle
          label="Always open terminals in the session's folder"
          find="directory cwd"
          help="A new terminal otherwise opens wherever the one you were last in had got to, and falls back to the session's folder when the shell doesn't report its directory."
          checked={newTerminalInSessionDir}
          onChange={setNewTerminalInSessionDir}
        />
        <Toggle
          label="Open panels as tabs"
          find="notes usage resources shortcuts markdown viewer panel tab"
          help="Notes, resource usage, keyboard shortcuts and Markdown files open as a tab in the active pane instead of a side panel. Each panel and tab can still be moved to the other."
          checked={panelsAsTabs}
          onChange={setPanelsAsTabs}
        />
        <Toggle
          label="Group sessions by repo"
          find="git worktree sidebar"
          help="Sessions in the same git repo, its worktrees included, sit under a header named after the repo's folder. Click the header to fold them away."
          checked={groupSessionsByRepo}
          onChange={setGroupSessionsByRepo}
        />
        <Toggle
          label="Mark idle terminals"
          help="A terminal that has run nothing but its shell for five minutes shows a gray dot instead of green."
          checked={markIdle}
          onChange={setMarkIdle}
        />
        {runsDaemon && (
          <Toggle
            label={
              <span>
                Let programs in terminals use{" "}
                <code className="rounded bg-muted px-1 font-mono">thel session</code>
              </span>
            }
            find="let programs in terminals use thel session agents cli sandbox"
            help={
              <>
                Programs such as coding agents can then open sessions and
                terminals, type into them and edit session notes, with your
                user's authority.{" "}
                {isMac
                  ? "On macOS that includes sandboxed programs."
                  : "Sandboxed programs still ask you first."}{" "}
                <button
                  className="underline underline-offset-2 hover:text-foreground"
                  onClick={() =>
                    void openUrl(
                      "https://github.com/joaquimrocha/thel/blob/main/docs/session-cli.md",
                    )
                  }
                >
                  Learn more
                </button>
              </>
            }
            checked={sessionCli}
            onChange={setSessionCli}
          />
        )}
        {runsDaemon && <AgyPluginToggle />}
        <Section title="Saved layouts">
          <Setting find="saved layouts panes splits template preset">
            <LayoutsSettings />
          </Setting>
        </Section>
      </>
    ),
    notifications: (
      <>
        <Toggle
          label="Desktop notifications"
          find="system os"
          help="Show an OS notification when a background terminal wants you and the window isn't focused. The in-app notification list works regardless."
          checked={notifyDesktop}
          onChange={setNotifyDesktop}
        />
        <ChimeSetting />
        <Toggle
          label="Move a session to the top of the list when it notifies"
          find="sidebar order raise"
          checked={raiseOnAttention}
          onChange={setRaiseOnAttention}
        />
        <Section title="Notify me when…">
          <Toggle
            label="A program rings the terminal bell"
            find="notify"
            checked={notifyBell}
            onChange={setNotifyBell}
          />
          <Toggle
            label="An agent finishes and waits for input"
            find="notify"
            help="Claude Code reports this itself. For other agents it is a guess from the terminal going quiet after activity."
            checked={notifyAgentWaiting}
            onChange={setNotifyAgentWaiting}
          />
          <Toggle
            label="An agent asks for permission or asks a question"
            find="notify claude permission question"
            help="Claude Code reports this. Other agents show it as waiting for input."
            checked={notifyAgentAsking}
            onChange={setNotifyAgentAsking}
          />
          <Toggle
            label="A command finishes in a background terminal"
            find="notify"
            checked={notifyCommandFinished}
            onChange={setNotifyCommandFinished}
          />
        </Section>
        <Setting find="thel notify script notifications">
          <p className="text-xs text-muted-foreground">
            Notify from a script with{" "}
            <code className="rounded bg-muted px-1 font-mono">thel notify</code>
            .{" "}
            <button
              className="underline underline-offset-2 hover:text-foreground"
              onClick={() =>
                void openUrl(
                  "https://github.com/joaquimrocha/thel/blob/main/docs/notifications.md",
                )
              }
            >
              Learn more
            </button>
          </p>
        </Setting>
      </>
    ),
    phone: (
      <Setting find="phone mobile remote tailscale web browser access">
        <PhoneSettings />
      </Setting>
    ),
    machines: (
      <Setting find="machines ssh remote mac computer host">
        <MachinesSettings />
      </Setting>
    ),
    profiles: (
      <Setting find="profiles windows new profile">
        <ProfilesSettings />
      </Setting>
    ),
    launchers: (
      <Setting find="launchers command claude shell">
        <p className="text-sm text-muted-foreground">
          Command profiles (Claude, a shell, …) you can launch into a session.
        </p>
        <Button variant="outline" size="sm" onClick={go(openLaunchers)}>
          <TerminalSquare className="size-4" /> Manage launchers…
        </Button>
      </Setting>
    ),
    keyboard: (
      <Setting find="keyboard shortcuts keys bindings rebind">
        <p className="text-sm text-muted-foreground">
          View and rebind keyboard shortcuts.
        </p>
        <Button variant="outline" size="sm" onClick={go(() => showShortcuts())}>
          <Keyboard className="size-4" /> Edit shortcuts…
        </Button>
      </Setting>
    ),
    about: (
      <Setting find="about version git tag license author website initial screen">
        <div className="space-y-4">
          <div className="flex items-center gap-4">
            <Logo className="size-14 shrink-0 text-emerald-500" />
            <div className="space-y-1">
              <p className="text-base font-semibold">thel</p>
              <p className="text-sm text-muted-foreground">
                Terminal helper built for AI coding agents and other
                long-running sessions
              </p>
            </div>
          </div>
          <dl className="space-y-1 text-sm">
            <div className="flex gap-3">
              <dt className="w-16 text-muted-foreground">Version</dt>
              <dd className="font-mono">{__APP_VERSION__}</dd>
            </div>
            <div className="flex gap-3">
              <dt className="w-16 text-muted-foreground">Git tag</dt>
              <dd className="font-mono">{__GIT_TAG__ || "unknown"}</dd>
            </div>
            <div className="flex gap-3">
              <dt className="w-16 text-muted-foreground">Website</dt>
              <dd>
                <button
                  className="underline underline-offset-2 hover:text-foreground"
                  onClick={() =>
                    void openUrl("https://github.com/joaquimrocha/thel")
                  }
                >
                  github.com/joaquimrocha/thel
                </button>
              </dd>
            </div>
            <div className="flex gap-3">
              <dt className="w-16 text-muted-foreground">Author</dt>
              <dd>
                <button
                  className="underline underline-offset-2 hover:text-foreground"
                  onClick={() => void openUrl("https://joaquimrocha.com")}
                >
                  Joaquim Rocha
                </button>
              </dd>
            </div>
            <div className="flex gap-3">
              <dt className="w-16 text-muted-foreground">License</dt>
              <dd>Apache-2.0</dd>
            </div>
          </dl>
          <Button
            variant="outline"
            size="sm"
            onClick={go(() => setInitialScreenOpen(true))}
          >
            <Sparkles className="size-4" /> Show initial screen
          </Button>
        </div>
      </Setting>
    ),
  };

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-2xl">
        <DialogHeader className="grid grid-cols-[1fr_auto_1fr] items-center gap-3 space-y-0">
          <DialogTitle>Settings</DialogTitle>
          <div className="relative w-72">
            <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
              placeholder="Search settings"
              aria-label="Search settings"
              spellCheck={false}
              className={cn(inputClass, "w-full pl-7")}
            />
          </div>
        </DialogHeader>

        <Tabs
          key={activeTab}
          defaultValue={activeTab}
          onValueChange={() => setQuery("")}
          orientation="vertical"
          className="flex min-w-0 gap-5"
        >
          <TabsList
            onClick={() => setQuery("")}
            className="flex h-auto w-40 shrink-0 flex-col items-stretch justify-start gap-1 bg-transparent p-0"
          >
            {shownTabs.map(({ value, label, icon: Icon }) => (
              <TabsTrigger
                key={value}
                value={value}
                className={cn(
                  "justify-start gap-2 data-[state=active]:shadow-none",
                  !q && "data-[state=active]:bg-muted",
                )}
              >
                <Icon className="size-4" /> {label}
              </TabsTrigger>
            ))}
          </TabsList>

          <div
            data-testid="settings-tab-content"
            className="thin-scrollbar h-[min(30rem,60vh)] min-w-0 flex-1 overflow-y-auto"
          >
            <Query.Provider value={q}>
              {q ? (
                <div className="group/results space-y-5">
                  {shownTabs.map(({ value, label }) => (
                    <Section key={value} title={label} tab>
                      {panels[value]}
                    </Section>
                  ))}
                  <p className="hidden text-sm text-muted-foreground group-[:not(:has([data-setting]))]/results:block">
                    No settings match “{query.trim()}”.
                  </p>
                </div>
              ) : (
                shownTabs.map(({ value }) => (
                  <TabsContent key={value} value={value} className="mt-0 space-y-5">
                    {panels[value]}
                  </TabsContent>
                ))
              )}
            </Query.Provider>
          </div>
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
