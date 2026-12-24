import { useEffect, useState } from "react";
import { fetchNote, saveNote } from "./api";

/** A session's notes on the page: read from thel, edited here, saved by
 * thel's window. An edit made in thel meanwhile is not overwritten: the
 * page says so and keeps the text, and Save again replaces it. */
export function NotesScreen({ session }: { session: string }) {
  // What the notes read in thel, as last fetched; null while loading.
  const [base, setBase] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    fetchNote(session)
      .then((t) => {
        setBase(t);
        setText(t);
      })
      .catch((e: unknown) => setNote(e instanceof Error ? e.message : String(e)));
  }, [session]);
  const save = async () => {
    if (base === null) return;
    setSaving(true);
    setNote(null);
    try {
      const r = await saveNote(session, text, base);
      setBase(r.now);
      setNote(r.saved ? "Saved." : "The notes changed in thel meanwhile. Your text is still here: Save again to replace them.");
    } catch (e) {
      setNote(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 p-2">
      <textarea
        aria-label="Notes"
        disabled={base === null}
        value={text}
        onChange={(e) => setText(e.target.value)}
        placeholder={base === null ? "Loading…" : "Notes for this session, in Markdown"}
        className="min-h-0 flex-1 resize-none rounded border border-border bg-background p-2 font-mono text-sm outline-none focus:border-primary"
      />
      <div className="flex items-center gap-2">
        <p role="status" className="min-w-0 flex-1 text-xs text-muted-foreground">
          {note}
        </p>
        <button
          disabled={base === null || saving || text === base}
          onClick={() => void save()}
          className="rounded bg-primary px-4 py-2 text-sm text-primary-foreground active:opacity-70 disabled:opacity-40"
        >
          {saving ? "Saving…" : "Save"}
        </button>
      </div>
    </div>
  );
}
