import { useEffect, useState } from "react";
import { Command, defaultFilter } from "cmdk";
import {
  TerminalSquare,
  ArrowRight,
  FolderPlus,
  Settings,
  Keyboard,
  Zap,
  FileText,
} from "lucide-react";
import { addTerminal } from "@/lib/launch";
import { goToNextFinishedOrWorkingTerminal } from "@/lib/actions";
import { endSessionWalk } from "@/lib/sessionHistory";
import { useLaunchers } from "@/store/launchers";
import {
  useSessions,
  sessionTerminals,
  terminalDisplayTitle,
  type Session,
} from "@/store/sessions";
import { useUI } from "@/store/ui";
import { showShortcuts } from "@/lib/views";
import { SHORTCUTS } from "@/lib/keymap";
import { shortcutLabel } from "@/store/keybindings";
import { useNotes, reposOf, profileNoteId, type NoteScope } from "@/store/notes";
import { useProfiles } from "@/store/profiles";
import { matchingLine } from "@/lib/markdown";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

// Section prefixes: typing one narrows the palette to that section, with the
// rest of the query searched within it. Longest first so "set:" wins over "s:".
const SECTIONS = [
  { prefix: "set:", key: "settings" },
  { prefix: "s:", key: "sessions" },
  { prefix: "t:", key: "terminals" },
  { prefix: "l:", key: "launchers" },
  { prefix: "a:", key: "actions" },
  { prefix: "n:", key: "notes" },
] as const;

// Every shortcut the palette can run from here. Terminal-only ones run on the
// active terminal. The skipped ones are already palette items or reopen the
// palette itself.
const PALETTE_SKIPS = new Set([
  "palette",
  "launchers-palette",
  "terminals-palette",
  "new-session",
  "new-terminal",
  "next-finished-or-working",
  "settings",
  "help",
]);
const PALETTE_ACTIONS = SHORTCUTS.filter((s) => !PALETTE_SKIPS.has(s.id));

type SectionKey = (typeof SECTIONS)[number]["key"];

const sectionFor = (query: string) =>
  SECTIONS.find((s) => query.toLowerCase().startsWith(s.prefix));

function GroupHeading({ title, prefix }: { title: string; prefix: string }) {
  return (
    <span className="flex items-center gap-2">
      {title}
      <kbd className="rounded border border-border bg-muted px-1 font-mono text-[10px]">
        {prefix}
      </kbd>
    </span>
  );
}

const NO_SESSIONS: Session[] = [];
const NO_NOTES: Record<string, string> = {};
// Notes items are matched here by their text, not by cmdk's fuzzy score,
// which finds some scattered match in almost any long note.
const NOTE_MATCH = "note-match";

export function CommandPalette({ open, onOpenChange }: Props) {
  // Always mounted, so a closed palette must not re-render on every store change.
  const sessions = useSessions((s) => (open ? s.sessions : NO_SESSIONS));
  const setActiveSession = useSessions((s) => s.setActiveSession);
  const activeSessionId = useSessions((s) => s.activeSessionId);
  const setActiveTerminal = useSessions((s) => s.setActiveTerminal);
  const openNewSession = useUI((s) => s.openNewSession);
  const openSettings = useUI((s) => s.openSettings);
  const openLaunchers = useUI((s) => s.openLaunchers);
  const launchers = useLaunchers((s) => s.launchers);
  const notes = useNotes((s) => (open ? s.notes : NO_NOTES));
  const openSessionNotes = useUI((s) => s.openSessionNotes);

  // Sidebar rows load their own notes, but a folded group has no rows, and
  // nothing loads a repo note until its panel opens.
  useEffect(() => {
    const { loadNote } = useNotes.getState();
    for (const s of sessions) void loadNote(s.id);
    for (const r of reposOf(sessions)) void loadNote(r.noteId);
    void loadNote(profileNoteId(useProfiles.getState().currentId));
  }, [sessions]);

  const run = (fn: () => void) => {
    onOpenChange(false);
    fn();
  };

  const [query, setQuery] = useState("");
  // A fresh palette starts from the seed (e.g. "l:" from the launcher
  // shortcut) or empty, never from the previous query.
  useEffect(() => {
    setQuery(open ? useUI.getState().paletteSeed : "");
  }, [open]);
  const active = sectionFor(query);
  const term = active ? query.slice(active.prefix.length).trim() : query.trim();
  const noteHits = term
    ? sessions.flatMap((s) => {
        const line = matchingLine(notes[s.id] ?? "", term);
        return line ? [{ key: s.id, name: s.name, session: s, scope: "session" as NoteScope, line }] : [];
      })
    : [];
  // Repo and profile notes only under n:, so a plain search stays about
  // sessions. A profile note opens through the active session.
  if (term && active?.key === "notes") {
    for (const r of reposOf(sessions)) {
      const line = matchingLine(notes[r.noteId] ?? "", term);
      if (line) {
        noteHits.push({ key: r.noteId, name: `${r.name} repo`, session: r.via, scope: "repo", line });
      }
    }
    const { profiles, currentId } = useProfiles.getState();
    const via = sessions.find((s) => s.id === activeSessionId) ?? sessions[0];
    const line = matchingLine(notes[profileNoteId(currentId)] ?? "", term);
    if (via && line) {
      const name = profiles.find((p) => p.id === currentId)?.name ?? "Default";
      noteHits.push({ key: profileNoteId(currentId), name: `${name} profile`, session: via, scope: "profile", line });
    }
  }
  const show = (key: SectionKey) => !active || active.key === key;

  return (
    <Command.Dialog
      open={open}
      onOpenChange={onOpenChange}
      label="Command palette"
      className="fixed inset-0 z-50 flex items-start justify-center"
      // Score against the query with the section prefix stripped; a bare
      // prefix ("l:") keeps its whole section visible. An item with keywords
      // is scored on them alone: its value is an id, whose letters would
      // match queries by chance.
      filter={(value, search, keywords) => {
        if (keywords?.includes(NOTE_MATCH)) return 1;
        const m = sectionFor(search);
        const term = m ? search.slice(m.prefix.length).trim() : search;
        if (!term) return 1;
        return keywords?.length
          ? defaultFilter(keywords.join(" "), term)
          : defaultFilter(value, term);
      }}
    >
      <div
        className="fixed inset-0 bg-black/50"
        onClick={() => onOpenChange(false)}
      />
      <div className="relative mt-[12vh] w-full max-w-lg overflow-hidden rounded-lg border border-border bg-popover text-popover-foreground shadow-2xl">
        <Command.Input
          autoFocus
          value={query}
          onValueChange={setQuery}
          placeholder="Type a command or search sessions..."
          className="w-full border-b border-border bg-transparent px-4 py-3 text-sm outline-none placeholder:text-muted-foreground"
        />
        <Command.List className="thin-scrollbar max-h-80 overflow-y-auto p-2">
          <Command.Empty className="px-3 py-6 text-center text-sm text-muted-foreground">
            No results.
          </Command.Empty>

          {show("sessions") && (
            <Command.Group
              heading={<GroupHeading title="Sessions" prefix="s:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              <Item onSelect={() => run(openNewSession)}>
                <FolderPlus className="size-4" /> New session…
              </Item>
              {sessions.length > 0 && (
                <Item onSelect={() => run(goToNextFinishedOrWorkingTerminal)}>
                  <Zap className="size-4" /> Next finished or working terminal
                </Item>
              )}
              {/* Default-launcher terminal in the current session; the
                  per-launcher variants live under Launchers. */}
              {sessions.length > 0 && (
                <Item onSelect={() => run(() => void addTerminal())}>
                  <TerminalSquare className="size-4" /> New terminal
                </Item>
              )}
              {sessions.map((s) => {
                const count = sessionTerminals(s).length;
                return (
                  <Item
                    key={s.id}
                    // cmdk dedups by value, so the id keeps two same-named
                    // sessions apart.
                    value={s.id}
                    keywords={[s.name]}
                    onSelect={() => run(() => setActiveSession(s.id))}
                  >
                    <ArrowRight className="size-4" /> {s.name}
                    <span className="ml-auto text-xs text-muted-foreground">
                      {count} term{count === 1 ? "" : "s"}
                    </span>
                  </Item>
                );
              })}
            </Command.Group>
          )}

          {/* Listed only once you search, like Actions: a session with many
              tabs would bury the session list. */}
          {show("terminals") && query.trim() !== "" && sessions.length > 0 && (
            <Command.Group
              heading={<GroupHeading title="Terminals" prefix="t:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              {sessions.flatMap((s) =>
                sessionTerminals(s).map((t) => {
                  const title = terminalDisplayTitle(t);
                  return (
                    <Item
                      key={t.id}
                      value={t.id}
                      keywords={[title]}
                      onSelect={() => run(() => setActiveTerminal(s.id, t.id))}
                    >
                      <TerminalSquare className="size-4" /> {title}
                      <span className="ml-auto truncate pl-2 text-xs text-muted-foreground">
                        {s.name}
                      </span>
                    </Item>
                  );
                }),
              )}
            </Command.Group>
          )}

          {/* "in current session" only makes sense when one exists. */}
          {show("launchers") && sessions.length > 0 && launchers.length > 0 && (
            <Command.Group
              heading={<GroupHeading title="Launchers" prefix="l:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              {launchers.map((l) => (
                <Item key={l.id} onSelect={() => run(() => addTerminal(l))}>
                  <TerminalSquare className="size-4" /> {l.name} in current
                  session
                </Item>
              ))}
            </Command.Group>
          )}

          {/* Listed only once you search, so an empty palette stays a
              session switcher. */}
          {show("actions") && query.trim() !== "" && (
            <Command.Group
              heading={<GroupHeading title="Actions" prefix="a:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              {PALETTE_ACTIONS.map((a) => (
                // Deferred past the palette's close, which hands focus back
                // and would otherwise pull it out of whatever the action opens.
                // No modifier is held to release, so a session walk ends here.
                <Item
                  key={a.id}
                  value={a.description}
                  onSelect={() =>
                    run(() =>
                      setTimeout(() => {
                        a.run();
                        endSessionWalk();
                      }, 0),
                    )
                  }
                >
                  <Zap className="size-4" /> {a.description}
                  <span className="ml-auto text-xs text-muted-foreground">
                    {shortcutLabel(a.id)}
                  </span>
                </Item>
              ))}
            </Command.Group>
          )}

          {show("notes") && noteHits.length > 0 && (
            <Command.Group
              heading={<GroupHeading title="Notes" prefix="n:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              {noteHits.map(({ key, name, session, scope, line }) => (
                <Item
                  key={key}
                  value={`note ${key}`}
                  keywords={[NOTE_MATCH]}
                  onSelect={() =>
                    run(() => {
                      setActiveSession(session.id);
                      openSessionNotes(session.id, scope);
                    })
                  }
                >
                  <FileText className="size-4 shrink-0" />
                  <span className="shrink-0">{name}</span>
                  <span className="min-w-0 truncate text-xs text-muted-foreground">
                    {line}
                  </span>
                </Item>
              ))}
            </Command.Group>
          )}

          {show("settings") && (
            <Command.Group
              heading={<GroupHeading title="Settings" prefix="set:" />}
              className="px-1 py-1 text-xs text-muted-foreground [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5"
            >
              <Item onSelect={() => run(openSettings)}>
                <Settings className="size-4" /> Settings…
              </Item>
              <Item onSelect={() => run(openLaunchers)}>
                <TerminalSquare className="size-4" /> Launchers…
              </Item>
              <Item onSelect={() => run(() => showShortcuts())}>
                <Keyboard className="size-4" /> Keyboard shortcuts…
              </Item>
            </Command.Group>
          )}

        </Command.List>
      </div>
    </Command.Dialog>
  );
}

function Item({
  children,
  onSelect,
  value,
  keywords,
}: {
  children: React.ReactNode;
  onSelect: () => void;
  value?: string;
  keywords?: string[];
}) {
  return (
    <Command.Item
      value={value}
      keywords={keywords}
      onSelect={onSelect}
      className="flex cursor-pointer items-center gap-2 rounded-md px-3 py-2 text-sm text-foreground aria-selected:bg-accent aria-selected:text-accent-foreground"
    >
      {children}
    </Command.Item>
  );
}
