import { Fragment, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { openUrl } from "@/lib/pty";
import { parseBlocks, parseInline, type Span } from "@/lib/markdown";

/** How session notes draw their own syntax. Without it the source reads as
 * plain GitHub markdown. */
export interface NoteParts {
  wikilink: (s: Extract<Span, { t: "wikilink" }>) => ReactNode;
  code: (text: string) => ReactNode;
  tag: (name: string) => ReactNode;
  embed: (target: string) => ReactNode;
}

const openWebLink = (href: string) =>
  void (/^(https?:|mailto:)/i.test(href) && openUrl(href));

/** GitHub-flavored markdown `source` as React nodes (see lib/markdown for
 * what is supported); never as HTML. Task checkboxes call `onToggle` with
 * their source line, and are read-only without it. Links go to `onLink`,
 * else to the system browser. `empty` shows when there is nothing. `notes`
 * turns on the notes syntax. */
export function Markdown({
  source,
  onToggle,
  onLink = openWebLink,
  empty,
  notes,
}: {
  source: string;
  onToggle?: (line: number) => void;
  onLink?: (href: string) => void;
  empty?: string;
  notes?: NoteParts;
}) {
  const inline = (text: string) => (
    <Inline onLink={onLink} notes={notes} spans={parseInline(text, !!notes)} />
  );
  const blocks = parseBlocks(source, !!notes);
  if (blocks.length === 0) {
    return empty ? <p className="text-muted-foreground">{empty}</p> : null;
  }
  return (
    <div className="space-y-2">
      {blocks.map((b, i) => {
        switch (b.t) {
          case "h":
            return (
              <p
                key={i}
                className={cn(
                  "font-semibold",
                  b.level === 1 && "text-base",
                  b.level >= 3 && "text-xs uppercase tracking-wide",
                )}
              >
                {inline(b.text)}
              </p>
            );
          case "hr":
            return <hr key={i} className="border-border" />;
          case "embed":
            return <Fragment key={i}>{notes?.embed(b.target)}</Fragment>;
          case "code":
            if (notes) return <Fragment key={i}>{notes.code(b.text)}</Fragment>;
            return (
              <pre
                key={i}
                className="overflow-x-auto rounded-md bg-muted p-2 font-mono text-xs"
              >
                {b.text}
              </pre>
            );
          case "quote":
            return (
              <p
                key={i}
                className="whitespace-pre-wrap border-l-2 border-border pl-3 text-muted-foreground"
              >
                {inline(b.text)}
              </p>
            );
          case "table":
            return (
              <div key={i} className="overflow-x-auto">
                <table className="w-full border-collapse text-left">
                  <thead>
                    <tr>
                      {b.header.map((h, c) => (
                        <th
                          key={c}
                          style={{ textAlign: b.align[c] ?? undefined }}
                          className="border-b border-border px-2 py-1 font-semibold"
                        >
                          {inline(h)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {b.rows.map((row, r) => (
                      <tr key={r}>
                        {row.map((cell, c) => (
                          <td
                            key={c}
                            style={{ textAlign: b.align[c] ?? undefined }}
                            className="border-b border-border/50 px-2 py-1"
                          >
                            {inline(cell)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );
          case "list":
            return (
              <ul key={i} className="space-y-1">
                {b.items.map((item, n) => (
                  <li
                    key={item.line}
                    style={{ paddingLeft: `${item.indent * 16}px` }}
                    className="flex items-start gap-2"
                  >
                    {item.task ? (
                      <input
                        type="checkbox"
                        checked={item.done}
                        readOnly={!onToggle}
                        disabled={!onToggle}
                        onChange={() => onToggle?.(item.line)}
                        className="mt-1 size-3.5 shrink-0 accent-emerald-500"
                      />
                    ) : (
                      <span className="mt-px shrink-0 text-muted-foreground">
                        {b.ordered ? `${b.start + n}.` : "•"}
                      </span>
                    )}
                    <span
                      className={cn(
                        "min-w-0 flex-1",
                        item.done && "text-muted-foreground line-through",
                      )}
                    >
                      {inline(item.text)}
                    </span>
                  </li>
                ))}
              </ul>
            );
          default:
            return (
              <p key={i} className="whitespace-pre-wrap">
                {inline(b.text)}
              </p>
            );
        }
      })}
    </div>
  );
}

/** Inline `spans` as React nodes, with the links and notes syntax of
 * `Markdown`. */
export function Inline({
  spans,
  onLink = openWebLink,
  notes,
}: {
  spans: Span[];
  onLink?: (href: string) => void;
  notes?: NoteParts;
}) {
  return (
    <>
      {spans.map((s, i) => {
        switch (s.t) {
          case "code":
            return (
              <code key={i} className="rounded bg-muted px-1 font-mono text-xs">
                {s.v}
              </code>
            );
          case "strong":
            return (
              <strong key={i} className="font-semibold">
                {s.v}
              </strong>
            );
          case "em":
            return <em key={i}>{s.v}</em>;
          case "del":
            return (
              <span key={i} className="line-through">
                {s.v}
              </span>
            );
          case "link":
            return (
              // Never followed by the webview: there is nowhere for it to
              // navigate to, and letting it try would strand the app window.
              // Only a web or mail link keeps its address, so a middle click or
              // a drag can never carry anything else out of the page.
              <a
                key={i}
                href={/^(https?:\/\/|mailto:)/i.test(s.href) ? s.href : "#"}
                onClick={(e) => {
                  e.preventDefault();
                  onLink(s.href);
                }}
                className="text-blue-400 underline underline-offset-2"
              >
                {s.v}
              </a>
            );
          case "tag":
            return <Fragment key={i}>{notes ? notes.tag(s.v) : `#${s.v}`}</Fragment>;
          case "wikilink":
            return <Fragment key={i}>{notes ? notes.wikilink(s) : s.v}</Fragment>;
          default:
            return <span key={i}>{s.v}</span>;
        }
      })}
    </>
  );
}
