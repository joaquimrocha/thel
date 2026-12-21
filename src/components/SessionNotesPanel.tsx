import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Pencil,
  Check,
  Network,
  FileText,
  Copy,
  Waypoints,
  Search,
  SquareTerminal,
} from "lucide-react";
import { pasteCheckedIntoTerminal } from "./TerminalPane";
import { copyText } from "@/lib/clipboard";
import { NoteMindMap } from "./NoteMindMap";
import { NotesGraph, useNoteGraph, useNoteNodes } from "./NotesGraph";
import {
  Dialog,
  DialogPanel,
  DialogTitle,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { ActionTooltip } from "./ActionTooltip";
import { isMac } from "@/lib/platform";
import { useUI } from "@/store/ui";
import { showNotes } from "@/lib/views";
import { OpenAsTab } from "./OpenAsTab";
import { useSessions, activeGroupOf } from "@/store/sessions";
import { useNotes, repoNoteId, repoName, profileNoteId, type NoteScope } from "@/store/notes";
import { useProfiles } from "@/store/profiles";
import {
  toggleTask,
  continueList,
  resolveWikilink,
  wikilinkQuery,
  completeWikilink,
  outline,
} from "@/lib/markdown";
import { cn } from "@/lib/utils";
import { Markdown, type NoteParts } from "./Markdown";
import { PageFind, inPageFind, isFindKey } from "./PageFind";

// The panel's own keys, so they aren't part of the rebindable global keymap.
const EDIT_KEYS = isMac ? "⌘⏎" : "Ctrl+Enter";
const SAVE_KEYS = isMac ? "⌘S" : "Ctrl+S";

const MODES = [
  { id: "text", label: "Text", Icon: FileText },
  { id: "map", label: "Mind map", Icon: Network },
  { id: "graph", label: "Graph", Icon: Waypoints },
] as const;

export function SessionNotesPanel() {
  const sessionId = useUI((s) => s.sessionNotes);
  const close = useUI((s) => s.closeSessionNotes);
  const session = useSessions((s) => s.sessions.find((x) => x.id === sessionId));
  const openSessionNotes = useUI((s) => s.openSessionNotes);
  const asked = useUI((s) => s.sessionNotesScope);
  const scope = asked === "repo" && !session?.repoMain ? "session" : asked;
  const profileName = useProfileName();

  // The panel belongs to one session, so navigating away would leave it stale:
  // close it. Keyed on the change, so opening it for a session that isn't the
  // active one still works.
  useEffect(() => {
    if (!sessionId) return;
    return useSessions.subscribe((s, prevState) => {
      if (
        s.activeSessionId !== prevState.activeSessionId &&
        s.activeSessionId !== sessionId
      ) {
        close();
      }
    });
  }, [sessionId, close]);

  return (
    <Dialog open={!!sessionId} modal={false} onOpenChange={(o) => !o && close()}>
      <DialogPanel
        className="w-[560px]"
        widthKey="thel.notesPanelWidth"
        onInteractOutside={(e) => e.preventDefault()}
        // Esc is handled by the notes themselves, so the dismissable layer
        // never acts on it.
        onEscapeKeyDown={(e) => e.preventDefault()}
        // The notes focus themselves rather than letting the focus scope land
        // on the close button, so their keys work as soon as they appear.
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="border-b border-border px-4 py-3 pr-16">
          <DialogTitle>Notes</DialogTitle>
          <DialogDescription>
            {scope === "repo"
              ? `${repoName(session!.repoMain!)} repo · shared by its sessions`
              : scope === "profile"
                ? `${profileName} profile · shared by this window's sessions`
                : `${session?.name ?? "Session"} · Markdown, [[session]] links to another session's notes`}
          </DialogDescription>
        </div>
        {sessionId && (
          <>
            <OpenAsTab
              onClick={() => {
                close();
                showNotes(sessionId, "tab");
              }}
            />
            <NotesBody
              sessionId={sessionId}
              scope={scope}
              onScope={(next) => openSessionNotes(sessionId, next)}
              onClose={close}
              autoFocus
            />
          </>
        )}
      </DialogPanel>
    </Dialog>
  );
}

/** A session's notes, rendered or in the editor, for the panel and for a
 * tab. Esc leaves the editor, or calls `onClose` outside it. The notes switch
 * between the session's own note, the one its repo's sessions share (in a
 * git repo) and the window's profile's: `scope` and `onScope` hold that
 * choice, else the notes keep it. */
export function NotesBody({
  sessionId,
  scope: scopeProp,
  onScope,
  onClose,
  autoFocus,
}: {
  sessionId: string;
  scope?: NoteScope;
  onScope?: (scope: NoteScope) => void;
  onClose?: () => void;
  autoFocus: boolean;
}) {
  const sessions = useSessions((s) => s.sessions);
  const repoMain = sessions.find((s) => s.id === sessionId)?.repoMain;
  const profileId = useProfiles((s) => s.currentId);
  const profileName = useProfileName();
  const [ownScope, setOwnScope] = useState<NoteScope>("session");
  const asked = scopeProp ?? ownScope;
  const scope = asked === "repo" && !repoMain ? "session" : asked;
  const setScope = onScope ?? setOwnScope;
  const noteId =
    scope === "repo"
      ? repoNoteId(repoMain!)
      : scope === "profile"
        ? profileNoteId(profileId)
        : sessionId;
  const text = useNotes((s) => s.notes[noteId] ?? "");
  const parts = useNoteParts(sessionId);
  const setNote = useNotes((s) => s.setNote);
  const [editing, setEditing] = useState(false);
  // What the rendered view shows: the note, its outline as a mind map, or
  // the graph of links between sessions' notes.
  const [mode, setMode] = useState<"text" | "map" | "graph">("text");
  // Counts the requests to find, 0 while the bar is closed.
  const [find, setFind] = useState(0);
  // The note has been read from disk, so there is something to show.
  const [ready, setReady] = useState(false);
  const editor = useRef<HTMLTextAreaElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // Where the caret goes once a rewritten note has been committed to the DOM.
  const caret = useRef<number | null>(null);
  // The [[ link being typed, offered session names to complete it with.
  const [link, setLink] = useState<{ start: number; query: string } | null>(null);
  const [pick, setPick] = useState(0);
  const name =
    scope === "repo"
      ? repoName(repoMain!)
      : scope === "profile"
        ? profileName
        : (sessions.find((s) => s.id === sessionId)?.name ?? "Notes");
  const { nodes } = useNoteGraph();
  const query = link?.query.trim().toLowerCase();
  const names =
    query === undefined
      ? []
      : nodes
          .filter(
            (n) =>
              n.id !== noteId &&
              (n.name.toLowerCase().includes(query) ||
                n.label.toLowerCase().includes(query)),
          )
          .slice(0, 6);
  const completing = useRef(false);
  completing.current = names.length > 0;

  // Notes are read from disk on demand, so wait for the file before choosing
  // between the editor and the rendered view: a session with nothing saved
  // opens straight into the editor.
  useEffect(() => {
    let live = true;
    setReady(false);
    setFind(0);
    void useNotes
      .getState()
      .loadNote(noteId)
      .then(() => {
        if (!live) return;
        setEditing(!useNotes.getState().notes[noteId]);
        setReady(true);
      });
    return () => {
      live = false;
    };
  }, [noteId]);

  // A note holding nothing but the blank lines someone typed and abandoned is
  // not worth keeping; prune it once the notes leave that session.
  useEffect(() => {
    return () => {
      const { notes, removeNote } = useNotes.getState();
      if (notes[noteId] !== undefined && !notes[noteId].trim()) {
        removeNote(noteId);
      }
    };
  }, [noteId]);

  // Take focus when the notes appear (and when they leave the editor) so
  // their own keys work right away and they scroll with the keyboard. The
  // editor focuses itself on mount, so this only covers the rendered view.
  useEffect(() => {
    if (autoFocus && ready && !editing && !find) view.current?.focus();
  }, [autoFocus, ready, editing, find]);

  // Esc, on the window in the capture phase, ahead of the dismissable layers.
  // Radix would otherwise decide this: a menu that has just closed can still
  // swallow the key, and either way Esc in the editor has to mean "leave the
  // editor", not "close the panel". Only while the focus is inside the notes,
  // so a terminal that wants Esc keeps getting it.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!root.current?.contains(document.activeElement) || inPageFind()) return;
      if (completing.current) setLink(null);
      else if (editor.current && useNotes.getState().notes[noteId]?.trim()) setEditing(false);
      else if (onClose) onClose();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [noteId, onClose]);

  // Typing writes straight through to the store (debounced to disk), so
  // "Done" only switches to the rendered view and nothing is ever lost by
  // closing the panel mid-edit.
  const edit = (value: string) => setNote(noteId, value);

  const startEditing = () => {
    setFind(0);
    setEditing(true);
  };

  // Matches are marked in the rendered note, so finding leaves the editor and
  // the drawings. Edits are in the store already.
  const openFind = () => {
    if (!ready || !text.trim()) return;
    setEditing(false);
    setMode("text");
    setFind((n) => n + 1);
  };

  const trackLink = (el: HTMLTextAreaElement) => {
    const next =
      el.selectionStart === el.selectionEnd
        ? wikilinkQuery(el.value, el.selectionStart)
        : null;
    if (next?.start !== link?.start || next?.query !== link?.query) setPick(0);
    setLink(next);
  };

  const completeLink = (name: string) => {
    const el = editor.current;
    if (!el || !link) return;
    const next = completeWikilink(el.value, link.start, el.selectionStart, name);
    caret.current = next.caret;
    setLink(null);
    edit(next.value);
  };

  // Enter inside a list continues it, like GitHub's own editor. Rewriting the
  // value by hand loses the browser's undo entry for that keystroke, which is
  // the usual trade for this behaviour in a plain textarea.
  const onEditorKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (names.length > 0) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const step = e.key === "ArrowDown" ? 1 : -1;
        setPick((p) => (p + step + names.length) % names.length);
        return;
      }
      if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey) {
        e.preventDefault();
        completeLink(names[Math.min(pick, names.length - 1)].name);
        return;
      }
    }
    if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      setEditing(false);
      return;
    }
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      setEditing(false);
      return;
    }
    if (e.key !== "Enter" || e.shiftKey || el.selectionStart !== el.selectionEnd) {
      return;
    }
    const next = continueList(el.value, el.selectionStart);
    if (!next) return;
    e.preventDefault();
    caret.current = next.caret;
    edit(next.value);
  };

  // The value goes through the store, so the caret can only be placed once the
  // new text is in the DOM. Before paint, not in a frame callback: a keystroke
  // landing between the two would be inserted at the stale caret.
  useLayoutEffect(() => {
    if (caret.current === null) {
      if (kept) editor.current?.setSelectionRange(kept.start, kept.end, kept.direction);
      return;
    }
    editor.current?.setSelectionRange(caret.current, caret.current);
    caret.current = null;
  });

  // A note changed from outside (`thel session note`) reaches the editor as a
  // new value, which moves a textarea's caret to the end. Read before React
  // commits it, so the effect above can put the caret back.
  const el = editor.current;
  const kept =
    el && document.activeElement === el && el.value !== text
      ? { start: el.selectionStart, end: el.selectionEnd, direction: el.selectionDirection }
      : null;

  return (
    <div
      ref={root}
      className="relative flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (!isFindKey(e)) return;
        e.preventDefault();
        openFind();
      }}
    >
      {!ready ? (
        <div className="flex-1" />
      ) : editing ? (
        <textarea
          ref={editor}
          autoFocus={autoFocus}
          value={text}
          onChange={(e) => {
            edit(e.target.value);
            trackLink(e.target);
          }}
          onSelect={(e) => trackLink(e.currentTarget)}
          onBlur={() => setLink(null)}
          onKeyDown={onEditorKeyDown}
          placeholder={"# Plan\n\n- [ ] first step\n- [x] done step"}
          spellCheck={false}
          className="thin-scrollbar flex-1 resize-none bg-transparent px-4 py-3 font-mono text-xs leading-relaxed outline-none placeholder:text-muted-foreground"
        />
      ) : (
        <div
          ref={view}
          tabIndex={-1}
          // No click opens the editor: double-click is how you select a word
          // here, and the editor would replace the text being selected. The
          // Edit button and the key below are the way in.
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault();
              startEditing();
            }
          }}
          title={`${EDIT_KEYS} to edit`}
          className={cn(
            "thin-scrollbar flex-1 px-4 py-3 text-sm outline-none",
            mode === "map" ? "overflow-auto" : "overflow-y-auto",
          )}
        >
          {mode === "map" ? (
            <NoteMindMap root={outline(text, name)} parts={parts} />
          ) : mode === "graph" ? (
            <NotesGraph noteId={noteId} />
          ) : (
            <Markdown
              source={text}
              empty="No notes yet."
              notes={parts}
              onToggle={(line) => edit(toggleTask(text, line))}
            />
          )}
        </div>
      )}

      {find > 0 && ready && !editing && (
        <PageFind
          view={view}
          request={find}
          label="Find in this note"
          onClose={() => {
            setFind(0);
            view.current?.focus();
          }}
        />
      )}

      {editing && names.length > 0 && (
        <div
          role="listbox"
          aria-label="Notes to link"
          className="flex flex-wrap gap-1 border-t border-border px-4 py-2 text-xs"
        >
          {names.map((s, n) => (
            <div
              key={s.id}
              role="option"
              aria-selected={n === pick}
              // Keep the focus, and so the caret, in the editor.
              onMouseDown={(e) => {
                e.preventDefault();
                completeLink(s.name);
              }}
              className={cn(
                "cursor-pointer rounded px-2 py-0.5",
                n === pick ? "bg-accent text-accent-foreground" : "text-muted-foreground",
              )}
            >
              {s.label}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-border px-4 py-2">
        <div role="group" aria-label="Whose notes" className="flex shrink-0">
          {(
            [
              ["session", "Session"],
              ...(repoMain ? ([["repo", "Repo"]] as const) : []),
              ["profile", "Profile"],
            ] as const
          ).map(([id, label]) => (
            <Button
              key={id}
              variant="ghost"
              size="sm"
              aria-pressed={scope === id}
              onClick={() => setScope(id)}
              className={cn("h-7 px-2", scope === id && "bg-accent text-accent-foreground")}
            >
              {label}
            </Button>
          ))}
        </div>
        <Backlinks noteId={noteId} />
        {!editing && (
          <div className="ml-auto flex">
            <ActionTooltip label="Find" shortcutId="terminal-find">
              <Button
                variant="ghost"
                size="icon"
                aria-label="Find in this note"
                disabled={!text.trim()}
                onClick={openFind}
                className="size-8"
              >
                <Search className="size-4" />
              </Button>
            </ActionTooltip>
            {MODES.map(({ id, label, Icon }) => (
              <ActionTooltip key={id} label={label}>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={label}
                  aria-pressed={mode === id}
                  onClick={() => {
                    setFind(0);
                    setMode(id);
                  }}
                  className={cn("size-8", mode === id && "bg-accent text-accent-foreground")}
                >
                  <Icon className="size-4" />
                </Button>
              </ActionTooltip>
            ))}
          </div>
        )}
        <ActionTooltip label={editing ? `Save (${SAVE_KEYS})` : `Edit (${EDIT_KEYS})`}>
          <Button
            className={cn(editing && "ml-auto")}
            variant={editing ? "default" : "ghost"}
            size="sm"
            onClick={() => (editing ? setEditing(false) : startEditing())}
          >
            {editing ? (
              <>
                <Check className="size-4" /> Save
              </>
            ) : (
              <>
                <Pencil className="size-4" /> Edit
              </>
            )}
          </Button>
        </ActionTooltip>
      </div>
    </div>
  );
}

// The sessions whose notes link to this one, like Obsidian's backlinks pane.
function Backlinks({ noteId }: { noteId: string }) {
  const { nodes, links } = useNoteGraph();
  const linking = nodes.filter((n) =>
    links.some((l) => l.to === noteId && l.from === n.id),
  );

  if (linking.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
      Linked from
      {linking.map((n) => (
        <button
          key={n.id}
          type="button"
          onClick={n.open}
          className="text-violet-600 underline underline-offset-2 dark:text-violet-400"
        >
          {n.label}
        </button>
      ))}
    </div>
  );
}

function CodeBlock({ text, owner }: { text: string; owner: string }) {
  const [copied, setCopied] = useState(false);
  // The terminal in focus in the session the notes belong to, skipping a tab
  // that shows a view. Only the active session's terminals are mounted, so
  // there is none to paste into while another session is shown.
  const target = useSessions((s) => {
    const session = s.sessions.find((x) => x.id === owner && x.id === s.activeSessionId);
    if (!session) return undefined;
    return [activeGroupOf(session), ...session.groups]
      .map((g) => g?.terminals.find((t) => t.id === g.activeTerminalId))
      .find((t) => t && !t.view)?.id;
  });
  useEffect(() => {
    if (!copied) return;
    const t = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(t);
  }, [copied]);
  return (
    <div className="group relative">
      <pre className="overflow-x-auto rounded-md bg-muted p-2 pr-16 font-mono text-xs">
        {text}
      </pre>
      {target && (
        <ActionTooltip label="Paste into terminal">
          <Button
            variant="ghost"
            size="icon"
            aria-label="Paste into terminal"
            onClick={() => pasteCheckedIntoTerminal(target, text)}
            className="absolute right-8 top-1 size-6 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
          >
            <SquareTerminal className="size-3.5" />
          </Button>
        </ActionTooltip>
      )}
      <ActionTooltip label={copied ? "Copied" : "Copy code"}>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Copy code"
          onClick={() => {
            void copyText(text);
            setCopied(true);
          }}
          className="absolute right-1 top-1 size-6 opacity-0 focus-visible:opacity-100 group-hover:opacity-100"
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </Button>
      </ActionTooltip>
    </div>
  );
}

// Another note shown in place, editable through its checkboxes.
// One level deep: embeds inside it show as plain links.
function Embed({ target, owner }: { target: string; owner: string }) {
  const node = resolveWikilink(useNoteNodes(), target);
  const text = useNotes((s) => (node ? s.notes[node.id] : undefined));
  const setNote = useNotes((s) => s.setNote);
  const parts = useNoteParts(owner, true);
  const id = node?.id;

  useEffect(() => {
    if (id) void useNotes.getState().loadNote(id);
  }, [id]);

  if (!node) {
    return (
      <p className="text-muted-foreground">
        {parts.wikilink({ t: "wikilink", v: target, target })}
      </p>
    );
  }
  return (
    <section
      aria-label={`Notes of ${node.label}`}
      className="rounded-md border border-border p-3"
    >
      <button
        type="button"
        onClick={node.open}
        className="mb-2 text-xs font-semibold text-violet-600 dark:text-violet-400"
      >
        {node.label}
      </button>
      <Markdown
        source={text ?? ""}
        empty="No notes yet."
        notes={parts}
        onToggle={(line) => text && setNote(node.id, toggleTask(text, line))}
      />
    </section>
  );
}

/** How the notes of session `owner` draw their own syntax. An `embedded`
 * note, shown inside another, draws its embeds as plain links so they never
 * nest. */
function useNoteParts(owner: string, embedded = false): NoteParts {
  const sessions = useSessions((s) => s.sessions);
  const openSessionNotes = useUI((s) => s.openSessionNotes);
  const openPaletteWith = useUI((s) => s.openPaletteWith);
  const profileName = useProfileName();
  const parts: NoteParts = {
    embed: (target) =>
      embedded ? (
        <p>{parts.wikilink({ t: "wikilink", v: target, target })}</p>
      ) : (
        <Embed target={target} owner={owner} />
      ),
    code: (text) => <CodeBlock text={text} owner={owner} />,
    tag: (name) => (
      <button
        type="button"
        title={`Find notes tagged #${name}`}
        onClick={() => openPaletteWith(`n:#${name}`)}
        className="rounded bg-violet-500/15 px-1 text-violet-700 dark:text-violet-300"
      >
        #{name}
      </button>
    ),
    wikilink: (s) => {
      // [[profile:name]] opens this window's profile's note.
      const profileLink = /^profile:/i.exec(s.target)
        ? s.target.slice(8).trim().toLowerCase()
        : null;
      if (profileLink !== null && profileLink === profileName.toLowerCase()) {
        return (
          <a
            href="#"
            title={`Notes of the ${profileName} profile`}
            onClick={(e) => {
              e.preventDefault();
              openSessionNotes(owner, "profile");
            }}
            className="text-violet-600 underline underline-offset-2 dark:text-violet-400"
          >
            {s.v}
          </a>
        );
      }
      // [[repo:name]] opens the repo note through any of its sessions.
      const repoLink = /^repo:/i.exec(s.target)
        ? s.target.slice(5).trim().toLowerCase()
        : null;
      if (repoLink !== null) {
        const via = sessions.find(
          (x) => x.repoMain && repoName(x.repoMain).toLowerCase() === repoLink,
        );
        if (via) {
          return (
            <a
              href="#"
              title={`Notes of the ${repoName(via.repoMain!)} repo`}
              onClick={(e) => {
                e.preventDefault();
                openSessionNotes(via.id, "repo");
              }}
              className="text-violet-600 underline underline-offset-2 dark:text-violet-400"
            >
              {s.v}
            </a>
          );
        }
      }
      const target = resolveWikilink(sessions, s.target);
      if (!target) {
        return (
          <span
            title={`No session named ${s.target}`}
            className="text-muted-foreground underline decoration-dashed underline-offset-2"
          >
            {s.v}
          </span>
        );
      }
      return (
        <a
          href="#"
          title={`Notes of ${target.name}`}
          onClick={(e) => {
            e.preventDefault();
            openSessionNotes(target.id);
          }}
          className="text-violet-600 underline underline-offset-2 dark:text-violet-400"
        >
          {s.v}
        </a>
      );
    },
  };
  return parts;
}

/** The name of this window's profile. */
function useProfileName(): string {
  return useProfiles((s) => s.profiles.find((p) => p.id === s.currentId)?.name ?? "Default");
}
