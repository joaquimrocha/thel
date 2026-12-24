import { useSessions, type Session, type TabView } from "@/store/sessions";
import { viewTitle } from "@/lib/views";
import { NotesBody } from "./SessionNotesPanel";
import { UsageBody } from "./UsageDialog";
import { ShortcutsBody } from "./ShortcutsDialog";
import { MarkdownBody } from "./MarkdownViewer";

/** What a view tab shows in its pane, in place of a terminal. */
export function ViewPane({
  session,
  id,
  view: v,
  focused,
}: {
  session: Session;
  id: string;
  view: TabView;
  focused: boolean;
}) {
  const setView = useSessions((s) => s.setView);
  const show = (next: TabView) => setView(id, next, viewTitle(next));
  return (
    <div
      data-testid="view-pane"
      data-view={v.kind}
      className="flex h-full flex-col overflow-hidden rounded-md border border-border bg-background text-foreground"
    >
      {v.kind === "notes" ? (
        <NotesBody
          sessionId={session.id}
          scope={v.scope ?? "session"}
          onScope={(scope) => show({ kind: "notes", scope })}
          autoFocus={focused}
        />
      ) : v.kind === "usage" ? (
        <UsageBody
          sessionId={v.session}
          onLevel={(id) => show({ kind: "usage", session: id })}
          Title="h2"
          Description="p"
        />
      ) : v.kind === "shortcuts" ? (
        <ShortcutsBody autoFocus={focused} inTab />
      ) : (
        <MarkdownBody
          path={v.path}
          onOpen={(path) => show({ kind: "markdown", path })}
          autoFocus={focused}
          tabId={id}
        />
      )}
    </div>
  );
}
