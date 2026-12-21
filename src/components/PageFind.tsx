import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { cn } from "@/lib/utils";
import { comboMatches } from "@/lib/keymap";
import { findRanges, paintRanges, revealRange } from "@/lib/pageFind";
import { isMac } from "@/lib/platform";
import { effectiveCombo } from "@/store/keybindings";

/** Whether a key opens the find bar: the terminal's find shortcut, or the
 * usual Ctrl+F (⌘F), which no program wants outside a terminal. */
export function isFindKey(e: React.KeyboardEvent): boolean {
  const combo = effectiveCombo("terminal-find");
  return (
    comboMatches(e.nativeEvent, { code: "KeyF", [isMac ? "meta" : "ctrl"]: true }) ||
    (!!combo && comboMatches(e.nativeEvent, combo))
  );
}

/** Whether the focus is in a find bar, which closes itself on Esc. */
export const inPageFind = () => !!document.activeElement?.closest("[data-page-find]");

/** A find bar over the rendered text of `view`, at the top right of its
 * positioned parent. Searches again when that text changes. Goes after
 * `view` in the tree, so the element is there when the bar mounts. A new
 * `request` puts the focus back in the field, which `label` names. */
export function PageFind({
  view,
  request,
  label,
  onClose,
}: {
  view: RefObject<HTMLElement>;
  request: number;
  label: string;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  const [changes, setChanges] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  // Where in the view a search starts from: where the reader was, then the
  // match last stepped to.
  const origin = useRef(0);
  const revealed = useRef("");
  const current = ranges[index];
  const currentRef = useRef(current);
  currentRef.current = current;

  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [request]);

  const offsetOf = (el: Element, r: Range) =>
    r.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;

  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    origin.current = el.scrollTop;
    const observer = new MutationObserver(() => {
      const at = currentRef.current;
      // A range whose text was replaced or removed is left empty.
      origin.current = at && !at.collapsed ? offsetOf(el, at) : el.scrollTop;
      setChanges((n) => n + 1);
    });
    observer.observe(el, { childList: true, characterData: true, subtree: true });
    return () => observer.disconnect();
  }, [view]);

  useLayoutEffect(() => {
    const el = view.current;
    if (!el) return;
    const found = findRanges(el, query);
    const top = el.getBoundingClientRect().top + origin.current - el.scrollTop;
    const next = Math.max(0, found.findIndex((r) => r.getBoundingClientRect().bottom > top));
    setRanges(found);
    setIndex(next);
    // Text that changed under the same query must not move the reader.
    if (revealed.current !== query && found[next]) revealRange(el, found[next]);
    revealed.current = query;
    return paintRanges("page-find", found);
  }, [view, query, changes]);

  useLayoutEffect(() => {
    if (current) return paintRanges("page-find-current", [current]);
  }, [current]);

  const step = (by: 1 | -1) => {
    const el = view.current;
    if (!el || !ranges.length) return;
    const next = (index + by + ranges.length) % ranges.length;
    setIndex(next);
    origin.current = offsetOf(el, ranges[next]);
    revealRange(el, ranges[next]);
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
        aria-label={label}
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
