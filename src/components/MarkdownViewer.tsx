import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { Dialog, DialogPanel, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useUI } from "@/store/ui";
import { usePrefs } from "@/store/prefs";
import { openUrl } from "@/lib/pty";
import { abbreviatePath } from "@/lib/paths";
import { dirOf, isMarkdown, linkTarget, openFile, readMarkdown } from "@/lib/pathLinks";
import { Markdown } from "./Markdown";

/** A read-only view of a Markdown file printed in a terminal, beside the
 * terminals like Notes. Links to other Markdown files open here too. */
export function MarkdownViewer() {
  const path = useUI((s) => s.markdownFile);
  const open = useUI((s) => s.openMarkdown);
  const close = useUI((s) => s.closeMarkdown);
  const editor = usePrefs((s) => s.editorCommand);
  const [text, setText] = useState<{ path: string; text?: string; error?: string } | null>(null);
  const view = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!path) return;
    let live = true;
    readMarkdown(path).then(
      (t) => live && setText({ path, text: t }),
      (e) => live && setText({ path, error: String(e) }),
    );
    // A followed link is gone with the old page; keep the keys in the panel.
    view.current?.scrollTo(0, 0);
    view.current?.focus();
    return () => {
      live = false;
    };
  }, [path]);

  // Esc while the focus is in the panel, as Notes does, so a terminal that
  // wants Esc keeps getting it.
  useEffect(() => {
    if (!path) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !panel.current?.contains(document.activeElement)) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [path, close]);

  const onLink = (href: string) => {
    if (!path) return;
    const t = linkTarget(path, href);
    if (!t) return;
    if ("url" in t) void openUrl(t.url);
    else if (isMarkdown(t.path)) open(t.path);
    else void openFile(t.path, dirOf(path));
  };

  const shown = text?.path === path ? text : null;
  return (
    <Dialog open={!!path} modal={false} onOpenChange={(o) => !o && close()}>
      <DialogPanel
        ref={panel}
        className="w-[640px]"
        widthKey="thel.markdownPanelWidth"
        onInteractOutside={(e) => e.preventDefault()}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          view.current?.focus();
        }}
      >
        <div className="border-b border-border px-4 py-3 pr-10">
          <DialogTitle className="truncate">{path?.slice(path.lastIndexOf("/") + 1)}</DialogTitle>
          <DialogDescription className="truncate">{path && abbreviatePath(path)}</DialogDescription>
        </div>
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
        <div className="flex items-center justify-end border-t border-border px-4 py-2">
          <Button variant="ghost" size="sm" onClick={() => path && void openFile(path, dirOf(path))}>
            <ExternalLink className="size-4" /> {editor ? "Open in editor" : "Open in default app"}
          </Button>
        </div>
      </DialogPanel>
    </Dialog>
  );
}
