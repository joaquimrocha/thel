import { useEffect, useRef, useState } from "react";
import { ExternalLink, Search } from "lucide-react";
import { Dialog, DialogPanel, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { effectiveCombo } from "@/store/keybindings";
import { comboMatches } from "@/lib/keymap";
import { isMac } from "@/lib/platform";
import { openUrl } from "@/lib/pty";
import { abbreviatePath } from "@/lib/paths";
import { dirOf, isMarkdown, linkTarget, openFile, readMarkdown } from "@/lib/pathLinks";
import { showMarkdown } from "@/lib/views";
import { Markdown } from "./Markdown";
import { OpenAsTab } from "./OpenAsTab";
import { ActionTooltip } from "./ActionTooltip";
import { PageFind } from "./PageFind";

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
      const focused = document.activeElement;
      if (e.key !== "Escape" || !panel.current?.contains(focused)) return;
      // The find bar closes itself first.
      if (focused?.closest("[data-page-find]")) return;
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

/** A Markdown file rendered, for the panel and for a tab. A link to another
 * Markdown file goes to `onOpen`. */
export function MarkdownBody({
  path,
  onOpen,
  autoFocus,
  inTab,
}: {
  path: string;
  onOpen: (path: string) => void;
  autoFocus: boolean;
  inTab?: boolean;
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
  // The terminal's find shortcut, and the usual one: no program here wants it.
  const onKeyDown = (e: React.KeyboardEvent) => {
    const combo = effectiveCombo("terminal-find");
    const usual = { code: "KeyF", [isMac ? "meta" : "ctrl"]: true };
    if (!comboMatches(e.nativeEvent, usual) && !(combo && comboMatches(e.nativeEvent, combo))) return;
    e.preventDefault();
    openFind();
  };

  useEffect(() => {
    let live = true;
    readMarkdown(path).then(
      (t) => live && setText({ path, text: t }),
      (e) => live && setText({ path, error: String(e) }),
    );
    // A followed link is gone with the old page; keep the keys in the view.
    view.current?.scrollTo(0, 0);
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
  return (
    <div className="relative flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      {find > 0 && (
        <PageFind view={view} content={shown?.text} request={find} onClose={closeFind} />
      )}
      <div
        ref={view}
        tabIndex={-1}
        data-testid="markdown-view"
        className="thin-scrollbar flex-1 overflow-y-auto px-4 py-3 text-sm outline-none"
      >
        {shown?.error ? (
          <p className="text-destructive">{shown.error}</p>
        ) : shown ? (
          <Markdown source={shown.text ?? ""} onLink={onLink} empty="This file is empty." />
        ) : null}
      </div>
      <div className="flex items-center justify-end gap-2 border-t border-border px-4 py-2">
        {inTab && (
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
