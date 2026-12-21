import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { findRanges, paintRanges, revealRange } from "@/lib/pageFind";

/** A find bar over the rendered text of `view`, at the top right of its
 * positioned parent. `content` is what the text comes from: a new value
 * searches again. A new `request` puts the focus back in the field. */
export function PageFind({
  view,
  content,
  request,
  onClose,
}: {
  view: RefObject<HTMLElement>;
  content: string | undefined;
  request: number;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // Where in the view a changed query searches from: where the reader was,
  // then the match last stepped to.
  const origin = useRef(view.current?.scrollTop ?? 0);

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [request]);

  useLayoutEffect(() => {
    origin.current = view.current?.scrollTop ?? 0;
  }, [view, content]);

  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    const found = findRanges(el, query);
    const top = el.getBoundingClientRect().top + origin.current - el.scrollTop;
    const next = found.findIndex((r) => r.getBoundingClientRect().bottom > top);
    setRanges(found);
    setIndex(Math.max(0, next));
    return paintRanges("page-find", found);
  }, [view, content, query]);

  const current = ranges[index];
  useLayoutEffect(() => {
    if (!current || !view.current) return;
    revealRange(view.current, current);
    return paintRanges("page-find-current", [current]);
  }, [view, current]);

  const step = (by: 1 | -1) => {
    const el = view.current;
    if (!el || !ranges.length) return;
    const next = (index + by + ranges.length) % ranges.length;
    setIndex(next);
    origin.current =
      ranges[next].getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
  };
  const noMatch = !!query.trim() && !ranges.length;

  return (
    <div
      data-page-find
      className="absolute right-3 top-2 z-10 flex items-center gap-1 rounded-md border border-border bg-popover px-2 py-1 shadow-md"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        onClose();
      }}
    >
      <input
        ref={input}
        value={query}
        placeholder="Find"
        spellCheck={false}
        aria-label="Find in this file"
        aria-invalid={noMatch}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
          e.preventDefault();
          step(e.shiftKey ? -1 : 1);
        }}
        className={cn("w-40 bg-transparent text-sm outline-none", noMatch && "text-destructive")}
      />
      {query.trim() && (
        <span className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {ranges.length ? index + 1 : 0}/{ranges.length}
        </span>
      )}
      <button onClick={() => step(-1)} aria-label="Find previous" className="rounded hover:bg-secondary">
        <ChevronUp className="size-4" />
      </button>
      <button onClick={() => step(1)} aria-label="Find next" className="rounded hover:bg-secondary">
        <ChevronDown className="size-4" />
      </button>
      <button onClick={onClose} aria-label="Close find" className="rounded hover:bg-secondary">
        <X className="size-4" />
      </button>
    </div>
  );
}
