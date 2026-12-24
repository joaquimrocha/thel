import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ExternalLink, Search } from "lucide-react";
import { Dialog, DialogPanel, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useUI } from "@/store/ui";
import { findTerminal } from "@/store/sessions";
import { usePrefs } from "@/store/prefs";
import { openUrl } from "@/lib/pty";
import { abbreviatePath } from "@/lib/paths";
import { dirOf, isMarkdown, linkTarget, openFile, readMarkdown } from "@/lib/pathLinks";
import { showMarkdown } from "@/lib/views";
import { Markdown } from "./Markdown";
import { OpenAsTab } from "./OpenAsTab";
import { ActionTooltip } from "./ActionTooltip";
import { PageFind, inPageFind, isFindKey } from "./PageFind";

/** A read-only view of a Markdown file printed in a terminal, beside the
 * terminals like Notes. Links to other Markdown files open here too. */
export function MarkdownViewer() {
  const path = useUI((s) => s.markdownFile);
  const open = useUI((s) => s.openMarkdown);
  const close = useUI((s) => s.closeMarkdown);
  const panel = useRef<HTMLDivElement>(null);

  // Esc while the focus is in the panel, as Notes does, so a terminal that
  // wants Esc keeps getting it.
  useEffect(() => {
    if (!path) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !panel.current?.contains(document.activeElement)) return;
      if (inPageFind()) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [path, close]);

  return (
    <Dialog open={!!path} modal={false} onOpenChange={(o) => !o && close()}>
      <DialogPanel
        ref={panel}
        className="w-[640px]"
        widthKey="thel.markdownPanelWidth"
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        // The body focuses itself once the file is in.
        onOpenAutoFocus={(e) => e.preventDefault()}
      >
        <div className="border-b border-border px-4 py-3 pr-16">
          <DialogTitle className="truncate">{path?.slice(path.lastIndexOf("/") + 1)}</DialogTitle>
          <DialogDescription className="truncate">{path && abbreviatePath(path)}</DialogDescription>
        </div>
        {path && (
          <>
            <OpenAsTab
              onClick={() => {
                close();
                showMarkdown(path, "tab");
              }}
            />
            <MarkdownBody path={path} onOpen={open} autoFocus />
          </>
        )}
      </DialogPanel>
    </Dialog>
  );
}

// Where each tab's file was scrolled to, by tab id. A tab out of view is
// unmounted, so the element can't keep it.
const savedScroll = new Map<string, { path: string; top: number }>();

/** A Markdown file rendered, for the panel and for the tab `tabId`. A link to
 * another Markdown file goes to `onOpen`. */
export function MarkdownBody({
  path,
  onOpen,
  autoFocus,
  tabId,
}: {
  path: string;
  onOpen: (path: string) => void;
  autoFocus: boolean;
  tabId?: string;
}) {
  const editor = usePrefs((s) => s.editorCommand);
  const [text, setText] = useState<{ path: string; text?: string; error?: string } | null>(null);
  const view = useRef<HTMLDivElement>(null);
  // Counts the requests to find, 0 while the bar is closed.
  const [find, setFind] = useState(0);
  const openFind = () => setFind((n) => n + 1);
  const closeFind = () => {
    setFind(0);
    view.current?.focus();
  };
  useEffect(() => {
    let live = true;
    readMarkdown(path).then(
      (t) => live && setText({ path, text: t }),
      (e) => live && setText({ path, error: String(e) }),
    );
    // A followed link is gone with the old page; keep the keys in the view.
    if (autoFocus) view.current?.focus();
    return () => {
      live = false;
    };
  }, [path, autoFocus]);

  const onLink = (href: string) => {
    const t = linkTarget(path, href);
    if (!t) return;
    if ("url" in t) void openUrl(t.url);
    else if (isMarkdown(t.path)) onOpen(t.path);
    else void openFile(t.path, dirOf(path));
  };

  const shown = text?.path === path ? text : null;
  useEffect(
    () => () => {
      if (tabId && !findTerminal(tabId)) savedScroll.delete(tabId);
    },
    [tabId],
  );
  useLayoutEffect(() => {
    if (!shown) return;
    const saved = tabId ? savedScroll.get(tabId) : undefined;
    view.current?.scrollTo(0, saved?.path === shown.path ? saved.top : 0);
  }, [shown, tabId]);
  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onKeyDown={(e) => {
        if (!isFindKey(e)) return;
        e.preventDefault();
        openFind();
      }}
    >
      <div
        ref={view}
        tabIndex={-1}
        data-testid="markdown-view"
        onScroll={(e) => {
          if (tabId && shown) savedScroll.set(tabId, { path, top: e.currentTarget.scrollTop });
        }}
        className="thin-scrollbar flex-1 overflow-y-auto px-4 py-3 text-sm outline-none"
      >
        {shown?.error ? (
          <p className="text-destructive">{shown.error}</p>
        ) : shown ? (
          <Markdown source={shown.text ?? ""} onLink={onLink} empty="This file is empty." />
        ) : null}
      </div>
      {find > 0 && (
        <PageFind view={view} request={find} label="Find in this file" onClose={closeFind} />
      )}
      <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2">
        {tabId && (
          <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{abbreviatePath(path)}</span>
        )}
        <ActionTooltip label="Find" shortcutId="terminal-find">
          <Button variant="ghost" size="icon" className="size-8" aria-label="Find in this file" onClick={openFind}>
            <Search className="size-4" />
          </Button>
        </ActionTooltip>
        <Button variant="ghost" size="sm" onClick={() => void openFile(path, dirOf(path))}>
          <ExternalLink className="size-4" /> {editor ? "Open in editor" : "Open in default app"}
        </Button>
      </div>
    </div>
  );
}
