import { useSessions, type TabView } from "@/store/sessions";
import { usePrefs } from "@/store/prefs";
import { useUI } from "@/store/ui";
import type { NoteScope } from "@/store/notes";

/** Where a panel opens: a side panel, or a tab of the active pane. */
export type ViewPlace = "panel" | "tab";

/** The tab title for a view. */
export function viewTitle(v: TabView): string {
  switch (v.kind) {
    case "notes":
      return "Notes";
    case "usage":
      return "Resource usage";
    case "shortcuts":
      return "Keyboard shortcuts";
    case "markdown":
      return v.path.slice(v.path.lastIndexOf("/") + 1);
  }
}

const place = (p?: ViewPlace) => p ?? (usePrefs.getState().panelsAsTabs ? "tab" : "panel");

function openTab(sessionId: string | null | undefined, view: TabView) {
  const id = sessionId ?? useSessions.getState().activeSessionId;
  if (id) useSessions.getState().openView(id, view, viewTitle(view));
}

/** Shows a session's notes, or those of its repo or this profile, in a panel
 * or a tab of that session. */
export function showNotes(sessionId: string, p?: ViewPlace, scope?: NoteScope) {
  if (place(p) === "panel") return useUI.getState().openSessionNotes(sessionId, scope);
  openTab(sessionId, { kind: "notes", scope });
}

/** Shows the resource usage of one session, or of every session for null. */
export function showUsage(sessionId: string | null, p?: ViewPlace) {
  if (place(p) === "panel") return useUI.getState().openUsage(sessionId);
  openTab(sessionId, { kind: "usage", session: sessionId });
}

/** Shows the keyboard shortcuts. */
export function showShortcuts(p?: ViewPlace) {
  if (place(p) === "panel") return useUI.getState().setHelpOpen(true);
  openTab(null, { kind: "shortcuts" });
}

/** Shows a Markdown file rendered. */
export function showMarkdown(path: string, p?: ViewPlace) {
  if (place(p) === "panel") return useUI.getState().openMarkdown(path);
  openTab(null, { kind: "markdown", path });
}

/** Shows what a view tab shows in a panel instead, and closes the tab. */
export function viewToPanel(terminalId: string, view: TabView, sessionId: string) {
  useSessions.getState().closeTerminal(terminalId);
  if (view.kind === "notes") showNotes(sessionId, "panel", view.scope);
  else if (view.kind === "usage") showUsage(view.session, "panel");
  else if (view.kind === "shortcuts") showShortcuts("panel");
  else showMarkdown(view.path, "panel");
}

/** The active session's active tab, when it shows a view of `kind`. */
export function activeViewTab(kind: TabView["kind"]): string | undefined {
  const { sessions, activeSessionId } = useSessions.getState();
  const s = sessions.find((x) => x.id === activeSessionId);
  const g = s?.groups.find((x) => x.id === s.activeGroupId);
  const t = g?.terminals.find((x) => x.id === g.activeTerminalId);
  return t?.view?.kind === kind ? t.id : undefined;
}
