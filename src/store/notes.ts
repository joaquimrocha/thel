import { create } from "zustand";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen, type UnlistenFn } from "@tauri-apps/api/event";
import { debouncedWriter } from "@/lib/persistDebounce";
import { renameWikilinks } from "@/lib/markdown";

// Markdown notes, one file per session, repo or profile under thel's config
// dir. Plain .md rather than a store file: they are the user's own text, so
// they stay readable and editable outside the app. A note is read when its
// panel first opens, and closing a session removes its own file.
interface NotesState {
  /** Loaded notes. A missing key means "not read from disk yet", not "empty". */
  notes: Record<string, string>;
  setNote: (sessionId: string, text: string) => void;
  /** Drop a session's notes (its session was closed). */
  removeNote: (sessionId: string) => void;
  /** Take a note `thel session note` already saved as `text`. An append
   * also goes after what the user typed but has not saved yet, which the
   * daemon never saw, and that is saved again; a replace drops it. */
  receiveNote: (sessionId: string, text: string, edit: NoteEdit) => void;
  /** Save a pending edit and forget the note here, keeping its file: its
   * session moved to another window, and this one must read it fresh if the
   * session comes back. */
  releaseNote: (sessionId: string) => Promise<void>;
  /** Read a session's note into the store, once. */
  loadNote: (sessionId: string) => Promise<void>;
  /** Point the [[from]] links of every loaded note at `to` (a session was
   * renamed). Notes not loaded in this window keep the old name. */
  renameLinks: (from: string, to: string) => void;
}

/** How `thel session note` changed a note (session::NoteEdit). */
export type NoteEdit = { kind: "set" | "append"; text: string };

// The same rule as NoteEdit::apply in session.rs, so a merged append reads as
// one the daemon made.
function appendNote(old: string, text: string) {
  if (text === "") return old;
  const out = (old === "" || old.endsWith("\n") ? old : `${old}\n`) + text;
  return out.endsWith("\n") ? out : `${out}\n`;
}

// One debounced writer per session, so two panels can't overwrite each other.
const writers = new Map<string, ReturnType<typeof debouncedWriter<string>>>();
// The save of each session's note that is on its way to disk.
const saving = new Map<string, Promise<unknown>>();
// Each session's note as this window last read, saved or heard it is on disk,
// to tell unsaved typing from a note that already has a change it hears of.
const disk = new Map<string, string>();
// Repo and profile notes are shared by every window, so a save tells the
// others, and their next save starts from it rather than overwriting it.
const SAVED_EVENT = "thel://shared-note-saved";
const shared = (id: string) => id.startsWith("repo-") || id.startsWith("profile-");
const self = crypto.randomUUID();
type Saved = { id: string; text: string; from: string };

// How long a save that found the note changed waits for the event of the
// `thel session note` edit that changed it.
const CHANGE_WAIT_MS = 1000;
function writerFor(sessionId: string) {
  let w = writers.get(sessionId);
  if (!w) {
    w = debouncedWriter<string>(async (text) => {
      const base = disk.get(sessionId);
      const done = invoke<string | null>("write_note", { sessionId, text, base: base ?? null });
      saving.set(sessionId, done);
      try {
        const changed = await done;
        // An event heard meanwhile moved `disk` on already.
        if (disk.get(sessionId) !== base) return;
        if (changed === null) {
          disk.set(sessionId, text);
          if (shared(sessionId)) void emit(SAVED_EVENT, { id: sessionId, text, from: self } satisfies Saved).catch(() => {});
        } else setTimeout(() => overwrite(sessionId, base, changed), CHANGE_WAIT_MS);
      } catch (e) {
        console.error("failed to save notes", e);
      } finally {
        if (saving.get(sessionId) === done) saving.delete(sessionId);
      }
    }, 400);
    writers.set(sessionId, w);
  }
  return w;
}

// A note changed on disk with no event: something outside thel edited it,
// and this window's text goes over it.
// ponytail: an event slower than CHANGE_WAIT_MS loses its edit the same way.
function overwrite(sessionId: string, base: string | undefined, now: string) {
  const text = useNotes.getState().notes[sessionId];
  if (disk.get(sessionId) !== base || text === undefined || !writers.has(sessionId)) return;
  disk.set(sessionId, now);
  writerFor(sessionId).schedule(text);
}

function forget(sessionId: string) {
  useNotes.setState((s) => {
    if (!(sessionId in s.notes)) return s;
    const notes = { ...s.notes };
    delete notes[sessionId];
    return { notes };
  });
}

export const useNotes = create<NotesState>((set, get) => ({
  notes: {},
  setNote: (sessionId, text) => {
    set((s) => ({ notes: { ...s.notes, [sessionId]: text } }));
    writerFor(sessionId).schedule(text);
  },
  removeNote: (sessionId) => {
    // Cancel first: a write scheduled seconds ago would otherwise land after
    // the delete and put the file back.
    writers.get(sessionId)?.cancel();
    writers.delete(sessionId);
    // A shared note is deleted only if no other window wrote it since.
    const base = shared(sessionId) ? (disk.get(sessionId) ?? "") : null;
    disk.delete(sessionId);
    void invoke("write_note", { sessionId, text: "", base }).catch((e) =>
      console.error("failed to delete notes", e),
    );
    forget(sessionId);
  },
  receiveNote: (sessionId, text, edit) => {
    // A note read or saved after the daemon's write has its edit already.
    if (disk.get(sessionId) === text) return;
    const local = get().notes[sessionId];
    const unsaved = local !== undefined && local !== disk.get(sessionId);
    const merged = edit.kind === "append" && unsaved ? appendNote(local, edit.text) : text;
    disk.set(sessionId, text);
    if (merged === text) writers.get(sessionId)?.cancel();
    else writerFor(sessionId).schedule(merged);
    set((s) => ({ notes: { ...s.notes, [sessionId]: merged } }));
  },
  releaseNote: async (sessionId) => {
    const writer = writers.get(sessionId);
    const inFlight = saving.get(sessionId);
    writers.delete(sessionId);
    disk.delete(sessionId);
    forget(sessionId);
    await writer?.flush();
    await inFlight?.catch(() => {});
  },
  renameLinks: (from, to) => {
    // A link can't hold these, so the old links stay as they are.
    if (/[[\]|\n]/.test(to)) return;
    for (const [id, text] of Object.entries(get().notes)) {
      const next = renameWikilinks(text, from, to);
      if (next !== text) get().setNote(id, next);
    }
  },
  loadNote: async (sessionId) => {
    if (get().notes[sessionId] !== undefined) return;
    try {
      const text = await invoke<string>("read_note", { sessionId });
      // An edit may have landed while the read was in flight; it wins.
      set((s) => {
        if (s.notes[sessionId] !== undefined) return s;
        disk.set(sessionId, text);
        return { notes: { ...s.notes, [sessionId]: text } };
      });
    } catch (e) {
      // A missing file reads as "" on the backend, so this is a real failure.
      // Leave the key unset so the next load retries instead of showing an
      // empty note in place of one that exists.
      console.error("failed to load notes", e);
    }
  },
}));

/** Write any pending note change immediately (e.g. before the app closes). */
export const flushNotes = async (): Promise<void> => {
  await Promise.all([...writers.values()].map((w) => w.flush()));
};

/**
 * The note id of a repo's shared note, from its main checkout's path. A hash,
 * since the backend only takes [A-Za-z0-9_-] ids, and it never clashes with a
 * session id, which has no "repo-" prefix.
 */
export function repoNoteId(repoMain: string): string {
  // 64-bit FNV-1a: stable across runs and windows, and collisions between the
  // handful of repos one user has are negligible.
  let h = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(repoMain)) {
    h = ((h ^ BigInt(byte)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return `repo-${h.toString(16).padStart(16, "0")}`;
}

/** Whose note the notes panel shows: the session's own, the one its repo's
 * sessions share, or the one of the window's profile. */
export type NoteScope = "session" | "repo" | "profile";

/** The note id of a profile's note. Profile ids are UUIDs or "default", so
 * the backend takes it, and the prefix keeps it apart from other notes. */
export const profileNoteId = (profileId: string) => `profile-${profileId}`;

/** A repo's name as the sidebar shows it: its main checkout's folder. */
export const repoName = (repoMain: string) =>
  repoMain.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || repoMain;

/** The repos `sessions` belong to, once each, with the first session of each
 * as the way to open its note (the notes panel shows a repo note through one
 * of its sessions). */
export function reposOf<S extends { repoMain?: string }>(
  sessions: S[],
): { noteId: string; name: string; via: S }[] {
  const seen = new Map<string, { noteId: string; name: string; via: S }>();
  for (const s of sessions) {
    if (s.repoMain && !seen.has(s.repoMain)) {
      seen.set(s.repoMain, { noteId: repoNoteId(s.repoMain), name: repoName(s.repoMain), via: s });
    }
  }
  return [...seen.values()];
}

/** Takes the repo and profile notes other windows save, once per window.
 * ponytail: typing not yet saved here when one comes in is dropped, as for
 * a replace by `thel session note`; merge the two if that bites. */
export function startSharedNoteSync(): Promise<UnlistenFn> {
  return listen<Saved>(SAVED_EVENT, ({ payload: p }) => {
    if (p.from === self || useNotes.getState().notes[p.id] === undefined) return;
    useNotes.getState().receiveNote(p.id, p.text, { kind: "set", text: p.text });
  });
}
