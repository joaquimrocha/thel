/**
 * GitHub Flavored Markdown for session notes: headings, lists with task
 * checkboxes, tables, fenced code, quotes, rules, paragraphs, and inline spans
 * including strikethrough and bare-URL autolinks. Parsing only; the notes panel
 * turns these into React nodes, so nothing is ever fed to innerHTML.
 *
 * ponytail: hand-rolled instead of a markdown dependency, which would also drag
 * in a sanitizer. Left out of GFM: nested emphasis, reference links, footnotes,
 * inline HTML, and setext headings. Reach for `marked` plus DOMPurify if notes
 * ever need those.
 */

export type Span =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "strong"; v: string }
  | { t: "em"; v: string }
  | { t: "del"; v: string }
  | { t: "link"; v: string; href: string }
  // Obsidian's [[target]] or [[target|label]]: a link to another note, by
  // session name, repo:<name> or profile:<name>.
  | { t: "wikilink"; v: string; target: string }
  // Obsidian's #tag: a letter first, so issue numbers like #12 stay text.
  | { t: "tag"; v: string };

export interface ListItem {
  text: string;
  indent: number;
  // Source line, so clicking a checkbox can rewrite exactly that line.
  line: number;
  task: boolean;
  done: boolean;
}

export type Align = "left" | "center" | "right";

export type Block =
  | { t: "h"; level: number; text: string }
  | { t: "p"; text: string }
  | { t: "code"; text: string }
  | { t: "quote"; text: string }
  | { t: "hr" }
  // Obsidian's ![[target]] on a line of its own: another session's notes,
  // shown in place.
  | { t: "embed"; target: string }
  // `start` is the first item's number, so a list written from 3. renders from 3.
  | { t: "list"; ordered: boolean; start: number; items: ListItem[] }
  | { t: "table"; header: string[]; align: (Align | null)[]; rows: string[][] };

// GFM's flanking rule, spelled as "no space just inside the delimiters" so a
// line like `rm *.log and *.tmp` or `2 * 3 * 4` stays literal. Written without
// lookbehind, which older WebKitGTK builds don't have.
const between = (inner: string) => `(\\S|\\S${inner}*?\\S)`;

const INLINE = new RegExp(
  [
    "`([^`]+)`", // code
    `\\*\\*${between("[^\\n]")}\\*\\*`, // **strong**
    `__${between("[^\\n]")}__`, // __strong__
    `\\*${between("[^*\\n]")}\\*`, // *em*
    `_${between("[^_\\n]")}_`, // _em_
    `~~${between("[^\\n]")}~~`, // ~~del~~
    "\\[\\[([^\\]|\\n]+)(?:\\|([^\\]\\n]+))?\\]\\]", // [[target|label]]
    "\\[([^\\]\\n]*)\\]\\(([^)\\s]+)\\)", // [text](href)
    "(https?://[^\\s<]+|www\\.[^\\s<]+)", // bare URL
    "#([A-Za-z][\\w/-]*)", // #tag
  ].join("|"),
  "g",
);

// Rendered as <a href>, so anything that could execute (javascript:, data:) is
// left as plain text instead. A relative link, or a file one, is for the
// Markdown viewer to follow.
const SAFE_HREF = /^(https?:\/\/|mailto:|file:\/\/|(?![a-z][a-z0-9+.-]*:))/i;

// GFM leaves intraword underscores alone, so snake_case_names survive.
const isWordChar = (c: string | undefined) => !!c && /\w/.test(c);

// Trailing sentence punctuation belongs to the sentence, not to the URL.
const TRAILING = /[.,;:!?)\]]+$/;

/** `src`'s inline spans. Wikilinks and tags are notes syntax: with `notes`
 * unset they stay plain text, so an ordinary file renders as on GitHub. */
export function parseInline(src: string, notes = false): Span[] {
  const out: Span[] = [];
  let last = 0;
  // Merges into the previous run, so a stretch that only looked like markup
  // (an intraword underscore) comes back as one span.
  const text = (v: string) => {
    if (!v) return;
    const prev = out[out.length - 1];
    if (prev?.t === "text") prev.v += v;
    else out.push({ t: "text", v });
  };

  for (const m of src.matchAll(INLINE)) {
    const at = m.index ?? 0;
    const [
      whole,
      code,
      strongStar,
      strongUnder,
      emStar,
      emUnder,
      del,
      wikiTarget,
      wikiLabel,
      label,
      href,
      url,
      tag,
    ] = m;
    text(src.slice(last, at));
    last = at + whole.length;

    if (code !== undefined) out.push({ t: "code", v: code });
    else if (strongStar !== undefined) out.push({ t: "strong", v: strongStar });
    else if (emStar !== undefined) out.push({ t: "em", v: emStar });
    else if (del !== undefined) out.push({ t: "del", v: del });
    else if (wikiTarget !== undefined) {
      const target = wikiTarget.trim();
      if (notes) out.push({ t: "wikilink", v: wikiLabel?.trim() || target, target });
      else text(whole);
    } else if (strongUnder !== undefined || emUnder !== undefined) {
      if (isWordChar(src[at - 1]) || isWordChar(src[last])) text(whole);
      else if (strongUnder !== undefined) out.push({ t: "strong", v: strongUnder });
      else out.push({ t: "em", v: emUnder });
    } else if (url !== undefined) {
      const trimmed = url.replace(TRAILING, "");
      out.push({
        t: "link",
        v: trimmed,
        href: trimmed.startsWith("www.") ? `https://${trimmed}` : trimmed,
      });
      text(url.slice(trimmed.length));
    } else if (tag !== undefined) {
      // Only at the start of a word, so C# and a#b stay text.
      if (!notes || isWordChar(src[at - 1]) || src[at - 1] === "#") text(whole);
      else out.push({ t: "tag", v: tag });
    } else if (SAFE_HREF.test(href)) {
      out.push({ t: "link", v: label || href, href });
    } else text(whole);
  }

  text(src.slice(last));
  return out;
}

const FENCE = /^\s*```/;
const HEADING = /^(#{1,6})\s+(.*)$/;
const RULE = /^\s*(-{3,}|\*{3,}|_{3,})\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const NUMBER = /^(\s*)\d+[.)]\s+(.*)$/;
const TASK = /^\[([ xX])\]\s*(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const EMBED = /^\s*!\[\[([^\]|\n]+)\]\]\s*$/;

const DELIMITER = /^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?\s*$/;

const itemMatch = (line: string) => BULLET.exec(line) ?? NUMBER.exec(line);

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((c) => c.trim());

const alignOf = (spec: string): Align | null => {
  const s = spec.trim();
  if (s.startsWith(":") && s.endsWith(":")) return "center";
  if (s.endsWith(":")) return "right";
  if (s.startsWith(":")) return "left";
  return null;
};

/** `src`'s blocks. Embeds are notes syntax, read only with `notes` set. */
export function parseBlocks(src: string, notes = false): Block[] {
  const lines = src.split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    if (FENCE.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i])) body.push(lines[i++]);
      i++; // closing fence, or past the end for an unterminated block
      blocks.push({ t: "code", text: body.join("\n") });
      continue;
    }

    if (!line.trim()) {
      i++;
      continue;
    }

    const h = HEADING.exec(line);
    if (h) {
      blocks.push({ t: "h", level: h[1].length, text: h[2] });
      i++;
      continue;
    }

    if (RULE.test(line)) {
      blocks.push({ t: "hr" });
      i++;
      continue;
    }

    const embed = notes && EMBED.exec(line);
    if (embed) {
      blocks.push({ t: "embed", target: embed[1].trim() });
      i++;
      continue;
    }

    if (QUOTE.test(line)) {
      const body: string[] = [];
      while (i < lines.length) {
        const q = QUOTE.exec(lines[i]);
        if (!q) break;
        body.push(q[1]);
        i++;
      }
      blocks.push({ t: "quote", text: body.join("\n") });
      continue;
    }

    // A table is a header row followed by a --- | :--: delimiter row.
    if (line.includes("|") && DELIMITER.test(lines[i + 1] ?? "")) {
      const header = cells(line);
      const align = cells(lines[i + 1]).map(alignOf);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        rows.push(cells(lines[i++]));
      }
      blocks.push({ t: "table", header, align, rows });
      continue;
    }

    if (itemMatch(line)) {
      const ordered = !BULLET.test(line);
      const start = ordered ? Number.parseInt(line.trim(), 10) || 1 : 1;
      const items: ListItem[] = [];
      while (i < lines.length) {
        const m = itemMatch(lines[i]);
        if (!m || !BULLET.test(lines[i]) !== ordered) break;
        const task = TASK.exec(m[2]);
        items.push({
          text: task ? task[2] : m[2],
          // Two spaces per level, the usual markdown convention.
          indent: Math.floor(m[1].length / 2),
          line: i,
          task: !!task,
          done: !!task && task[1].toLowerCase() === "x",
        });
        i++;
      }
      blocks.push({ t: "list", ordered, start, items });
      continue;
    }

    const body: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !FENCE.test(lines[i]) &&
      !HEADING.test(lines[i]) &&
      !RULE.test(lines[i]) &&
      !(notes && EMBED.test(lines[i])) &&
      !QUOTE.test(lines[i]) &&
      !itemMatch(lines[i]) &&
      !(lines[i].includes("|") && DELIMITER.test(lines[i + 1] ?? ""))
    ) {
      body.push(lines[i++]);
    }
    blocks.push({ t: "p", text: body.join("\n") });
  }

  return blocks;
}

const ITEM_PREFIX = /^(\s*)([-*+]|\d+[.)])(\s+)(\[[ xX]\]\s*)?/;

/**
 * GitHub's editor behaviour for Enter inside a list: continue the list with a
 * fresh marker (an unticked box under a task item), or drop the marker when the
 * item is empty, which is how you end a list. Returns the rewritten note and
 * the new caret, or null when the caret isn't in a list item and Enter should
 * do its usual thing.
 */
export function continueList(
  value: string,
  caret: number,
): { value: string; caret: number } | null {
  const start = value.lastIndexOf("\n", caret - 1) + 1;
  const end = value.indexOf("\n", caret) === -1 ? value.length : value.indexOf("\n", caret);
  const line = value.slice(start, end);
  const m = ITEM_PREFIX.exec(line);
  if (!m) return null;

  const [prefix, indent, marker, gap, box] = m;

  // Caret still inside the marker (Enter at the start of an item opens a line
  // above it), so there is no item to continue.
  if (caret < start + prefix.length) return null;

  // Nothing typed after the marker: clear the item instead of adding another.
  if (!line.slice(prefix.length).trim()) {
    return {
      value: value.slice(0, start) + value.slice(end),
      caret: start,
    };
  }

  const next = /\d/.test(marker)
    ? `${Number.parseInt(marker, 10) + 1}${marker.slice(-1)}`
    : marker;
  const insert = `\n${indent}${next}${gap}${box ? "[ ] " : ""}`;
  return {
    value: value.slice(0, caret) + insert + value.slice(caret),
    caret: caret + insert.length,
  };
}

/** Flip the checkbox on one source line, returning the rewritten note. */
export function toggleTask(src: string, line: number): string {
  const lines = src.split("\n");
  const l = lines[line];
  if (l === undefined) return src;
  const next = l.replace(
    /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])/,
    (_, open, mark, close) => `${open}${mark === " " ? "x" : " "}${close}`,
  );
  if (next === l) return src;
  lines[line] = next;
  return lines.join("\n");
}

/**
 * The session a wikilink points at: its id, or its name compared without
 * case, the way Obsidian matches note names. The first match wins when two
 * sessions share a name.
 */
export function resolveWikilink<S extends { id: string; name: string }>(
  sessions: S[],
  target: string,
): S | undefined {
  // The note renders [[repo: x]] as [[repo:x]].
  const bare = target.replace(/^(repo|profile):\s+/i, "$1:");
  const name = bare.toLowerCase();
  return (
    sessions.find((s) => s.id === bare) ??
    sessions.find((s) => s.name.trim().toLowerCase() === name)
  );
}

/** Every [[target]] and ![[target]] a note links to, outside code. */
export function wikilinkTargets(src: string): string[] {
  const blocks = parseBlocks(src, true);
  const texts = blocks.flatMap((b) => {
    switch (b.t) {
      case "h":
      case "p":
      case "quote":
        return [b.text];
      case "list":
        return b.items.map((item) => item.text);
      case "table":
        return [...b.header, ...b.rows.flat()];
      default:
        return [];
    }
  });
  return [
    ...blocks.flatMap((b) => (b.t === "embed" ? [b.target] : [])),
    ...texts.flatMap((t) =>
      parseInline(t, true).flatMap((s) => (s.t === "wikilink" ? [s.target] : [])),
    ),
  ];
}

/**
 * The [[ link being typed at `caret`: where its name starts and what has been
 * typed of it. Null when the caret is not inside an open [[ on its line.
 */
export function wikilinkQuery(
  value: string,
  caret: number,
): { start: number; query: string } | null {
  const lineStart = value.lastIndexOf("\n", caret - 1) + 1;
  if (caret < 2) return null;
  const open = value.lastIndexOf("[[", caret - 2);
  if (open < lineStart) return null;
  const query = value.slice(open + 2, caret);
  if (/[\]|]/.test(query)) return null;
  return { start: open + 2, query };
}

/** Put `name` in the [[ link whose name starts at `start`, and close it. */
export function completeWikilink(
  value: string,
  start: number,
  caret: number,
  name: string,
): { value: string; caret: number } {
  const after = value.slice(caret);
  // The rest of the link's old name, when the caret was inside one.
  const old = after.match(/^[^[\]|\n]*\]\]/);
  const rest = old ? after.slice(old[0].length) : after;
  return {
    value: `${value.slice(0, start)}${name}]]${rest}`,
    caret: start + name.length + 2,
  };
}

/** A node of a note's outline: a heading or a list item, and what it holds. */
export interface OutlineNode {
  label: string;
  /** The label with its markup, when it holds a link or a tag. */
  spans?: Span[];
  children: OutlineNode[];
}

const LINKS = new Set<Span["t"]>(["link", "wikilink", "tag"]);

function outlineNode(src: string): OutlineNode {
  const spans = parseInline(src, true);
  return {
    label: spans.map((s) => (s.t === "tag" ? `#${s.v}` : s.v)).join(""),
    ...(spans.some((s) => LINKS.has(s.t)) && { spans }),
    children: [],
  };
}

/**
 * A note as a tree for its mind map: `title` at the root, each heading under
 * the last heading of a higher level, each list item under its heading and
 * the item it is indented under. Paragraphs, quotes, code and tables are left
 * out, so the map shows the note's structure, not its prose.
 */
export function outline(src: string, title: string): OutlineNode {
  const root: OutlineNode = { label: title, children: [] };
  // The open headings, deepest last, with the root at level 0.
  const headings: { level: number; node: OutlineNode }[] = [{ level: 0, node: root }];
  for (const b of parseBlocks(src, true)) {
    if (b.t === "h") {
      while (headings[headings.length - 1].level >= b.level) headings.pop();
      const node = outlineNode(b.text);
      headings[headings.length - 1].node.children.push(node);
      headings.push({ level: b.level, node });
    } else if (b.t === "list") {
      const items: { indent: number; node: OutlineNode }[] = [];
      for (const item of b.items) {
        while (items.length && items[items.length - 1].indent >= item.indent) items.pop();
        const node = outlineNode(item.text);
        (items[items.length - 1]?.node ?? headings[headings.length - 1].node).children.push(
          node,
        );
        items.push({ indent: item.indent, node });
      }
    }
  }
  return root;
}

/**
 * Every link between sessions' notes, once per pair and direction, from the
 * session whose note holds it to the session it resolves to. Links a session
 * makes to itself are left out.
 */
export function noteLinks<S extends { id: string; name: string }>(
  sessions: S[],
  notes: Record<string, string>,
): { from: string; to: string }[] {
  const out: { from: string; to: string }[] = [];
  for (const s of sessions) {
    const to = new Set<string>();
    for (const target of wikilinkTargets(notes[s.id] ?? "")) {
      const t = resolveWikilink(sessions, target);
      if (t && t.id !== s.id) to.add(t.id);
    }
    for (const id of to) out.push({ from: s.id, to: id });
  }
  return out;
}

/** The first line of `text` that holds `term`, ignoring case, trimmed. A
 * `#tag` term matches that whole tag or one nested in it, outside code. */
const isTag = (v: string, tag: string) => v === tag || v.startsWith(`${tag}/`);

export function matchingLine(text: string, term: string): string | null {
  const t = term.trim().toLowerCase();
  if (!t) return null;
  const tag = /^#[a-z][\w/-]*$/.test(t) ? t.slice(1) : null;
  let fenced = false;
  for (const l of text.split("\n")) {
    if (FENCE.test(l)) fenced = !fenced;
    const hit = tag
      ? !fenced && parseInline(l, true).some((s) => s.t === "tag" && isTag(s.v.toLowerCase(), tag))
      : l.toLowerCase().includes(t);
    if (hit) return l.trim();
  }
  return null;
}

/**
 * `src` with every [[from]], [[from|label]] and ![[from]] pointed at `to`,
 * matching names without case, as Obsidian does when a note is renamed.
 * Fenced code is left alone.
 *
 * ponytail: inline `code` spans still get rewritten; tokenize each line with
 * parseInline if a note ever needs a literal [[name]] in backticks kept.
 */
export function renameWikilinks(src: string, from: string, to: string): string {
  const name = from.trim().toLowerCase();
  let fenced = false;
  return src
    .split("\n")
    .map((line) => {
      if (FENCE.test(line)) {
        fenced = !fenced;
        return line;
      }
      if (fenced) return line;
      return line.replace(/\[\[([^\]|\n]+)(\|[^\]\n]+)?\]\]/g, (whole, target, label) =>
        target.trim().toLowerCase() === name ? `[[${to}${label ?? ""}]]` : whole,
      );
    })
    .join("\n");
}
