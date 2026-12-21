import { test, expect, describe } from "vitest";
import {
  parseBlocks,
  parseInline,
  toggleTask,
  continueList,
  resolveWikilink,
  wikilinkTargets,
  wikilinkQuery,
  completeWikilink,
  outline,
  noteLinks,
  matchingLine,
  renameWikilinks,
} from "./markdown";

describe("parseBlocks", () => {
  test("headings, rules and paragraphs", () => {
    expect(parseBlocks("## Plan\n\ntwo\nlines\n\n---")).toEqual([
      { t: "h", level: 2, text: "Plan" },
      { t: "p", text: "two\nlines" },
      { t: "hr" },
    ]);
  });

  test("task items carry their state and source line", () => {
    const [list] = parseBlocks("- [ ] todo\n- [x] done\n  - plain");
    expect(list).toEqual({
      t: "list",
      ordered: false,
      start: 1,
      items: [
        { text: "todo", indent: 0, line: 0, task: true, done: false },
        { text: "done", indent: 0, line: 1, task: true, done: true },
        { text: "plain", indent: 1, line: 2, task: false, done: false },
      ],
    });
  });

  test("an ordered list is its own block", () => {
    const blocks = parseBlocks("- a\n1. b");
    expect(blocks.map((b) => b.t === "list" && b.ordered)).toEqual([false, true]);
  });

  test("an ordered list keeps the number it starts from", () => {
    const [list] = parseBlocks("3. three\n4. four");
    expect(list.t === "list" && list.start).toBe(3);
  });

  test("![[name]] alone on a line embeds that session's notes", () => {
    expect(parseBlocks("intro\n![[ api ]]\nsee ![[web]] inline", true)).toEqual([
      { t: "p", text: "intro" },
      { t: "embed", target: "api" },
      { t: "p", text: "see ![[web]] inline" },
    ]);
    expect(wikilinkTargets("![[api]]\n[[web]]")).toEqual(["api", "web"]);
  });

  test("fenced code keeps its lines verbatim", () => {
    expect(parseBlocks("```\n- not a list\n```")).toEqual([
      { t: "code", text: "- not a list" },
    ]);
  });

  test("an unterminated fence does not loop forever", () => {
    expect(parseBlocks("```\nstill open")).toEqual([
      { t: "code", text: "still open" },
    ]);
  });

  test("quote lines fold into one block", () => {
    expect(parseBlocks("> one\n> two")).toEqual([
      { t: "quote", text: "one\ntwo" },
    ]);
  });

  test("a table takes its alignment from the delimiter row", () => {
    expect(parseBlocks("| a | b |\n| :-- | --: |\n| 1 | 2 |")).toEqual([
      {
        t: "table",
        header: ["a", "b"],
        align: ["left", "right"],
        rows: [["1", "2"]],
      },
    ]);
  });

  test("a pipe without a delimiter row is just a paragraph", () => {
    expect(parseBlocks("a | b")).toEqual([{ t: "p", text: "a | b" }]);
  });
});

describe("parseInline", () => {
  test("#tags start a word with a letter", () => {
    expect(parseInline("#todo for C# and #12, see https://a.b/#x `#no`", true)).toEqual([
      { t: "tag", v: "todo" },
      { t: "text", v: " for C# and #12, see " },
      { t: "link", v: "https://a.b/#x", href: "https://a.b/#x" },
      { t: "text", v: " " },
      { t: "code", v: "#no" },
    ]);
    expect(parseInline("(#area/ui)", true)).toEqual([
      { t: "text", v: "(" },
      { t: "tag", v: "area/ui" },
      { t: "text", v: ")" },
    ]);
  });

  test("wikilinks name a session, with an optional label", () => {
    expect(parseInline("see [[ api ]] and [[web|the site]], not [[]]", true)).toEqual([
      { t: "text", v: "see " },
      { t: "wikilink", v: "api", target: "api" },
      { t: "text", v: " and " },
      { t: "wikilink", v: "the site", target: "web" },
      { t: "text", v: ", not [[]]" },
    ]);
  });

  test("a wikilink keeps snake_case and markup inside its name", () => {
    expect(parseInline("[[fix_login_bug]]", true)).toEqual([
      { t: "wikilink", v: "fix_login_bug", target: "fix_login_bug" },
    ]);
  });

  test("wikilinks and tags are plain text outside notes", () => {
    expect(parseInline("[[api]] #todo")).toEqual([{ t: "text", v: "[[api]] #todo" }]);
  });

  test("code, emphasis and links", () => {
    expect(parseInline("run `ls` **now** [docs](https://a.b)")).toEqual([
      { t: "text", v: "run " },
      { t: "code", v: "ls" },
      { t: "text", v: " " },
      { t: "strong", v: "now" },
      { t: "text", v: " " },
      { t: "link", v: "docs", href: "https://a.b" },
    ]);
  });

  test("bare URLs autolink, without the trailing period", () => {
    expect(parseInline("see https://a.b/c.")).toEqual([
      { t: "text", v: "see " },
      { t: "link", v: "https://a.b/c", href: "https://a.b/c" },
      { t: "text", v: "." },
    ]);
    expect(parseInline("www.a.b")).toEqual([
      { t: "link", v: "www.a.b", href: "https://www.a.b" },
    ]);
  });

  test("underscores inside a word are left alone", () => {
    expect(parseInline("snake_case_name")).toEqual([
      { t: "text", v: "snake_case_name" },
    ]);
    expect(parseInline("_yes_")).toEqual([{ t: "em", v: "yes" }]);
  });

  test("a space inside the delimiters keeps the text literal", () => {
    // Shell globs and arithmetic are ordinary things to jot in a note.
    expect(parseInline("rm *.log and *.tmp")).toEqual([
      { t: "text", v: "rm *.log and *.tmp" },
    ]);
    expect(parseInline("2 * 3 * 4")).toEqual([{ t: "text", v: "2 * 3 * 4" }]);
    expect(parseInline("*em*")).toEqual([{ t: "em", v: "em" }]);
    expect(parseInline("**bold**")).toEqual([{ t: "strong", v: "bold" }]);
  });

  test("a script URL never becomes a link", () => {
    const spans = parseInline("[x](javascript:alert(1)) [y](data:text/html,x)");
    expect(spans.every((s) => s.t === "text")).toBe(true);
  });
});

describe("continueList", () => {
  test("a task item continues with an unticked box", () => {
    const src = "- [x] done";
    expect(continueList(src, src.length)).toEqual({
      value: "- [x] done\n- [ ] ",
      caret: 17,
    });
  });

  test("an ordered item continues with the next number", () => {
    const src = "  2. two";
    expect(continueList(src, src.length)?.value).toBe("  2. two\n  3. ");
  });

  test("an empty item ends the list", () => {
    const src = "- [ ] a\n- [ ] ";
    expect(continueList(src, src.length)).toEqual({
      value: "- [ ] a\n",
      caret: 8,
    });
  });

  test("outside a list Enter is left alone", () => {
    expect(continueList("plain text", 4)).toBeNull();
  });

  test("Enter at the start of an item opens a line above it", () => {
    expect(continueList("- a", 0)).toBeNull();
    expect(continueList("- [ ] a", 3)).toBeNull();
  });
});

describe("toggleTask", () => {
  test("flips only the given line", () => {
    const src = "- [ ] a\n- [x] b";
    expect(toggleTask(src, 0)).toBe("- [x] a\n- [x] b");
    expect(toggleTask(src, 1)).toBe("- [ ] a\n- [ ] b");
  });

  test("leaves non-task lines alone", () => {
    expect(toggleTask("- plain", 0)).toBe("- plain");
    expect(toggleTask("- [ ] a", 9)).toBe("- [ ] a");
  });
});

test("relative and file links are kept for the viewer to follow", () => {
  expect(parseInline("[a](../b.md#c) [d](file:///e.md)")).toEqual([
    { t: "link", v: "a", href: "../b.md#c" },
    { t: "text", v: " " },
    { t: "link", v: "d", href: "file:///e.md" },
  ]);
});

describe("resolveWikilink", () => {
  const sessions = [
    { id: "s1", name: "API" },
    { id: "s2", name: "web" },
    { id: "s3", name: "api" },
  ];

  test("matches a name without case, the first one first", () => {
    expect(resolveWikilink(sessions, "api")?.id).toBe("s1");
  });

  test("matches an id, and nothing for an unknown name", () => {
    expect(resolveWikilink(sessions, "s2")?.name).toBe("web");
    expect(resolveWikilink(sessions, "docs")).toBeUndefined();
  });

  test("reads a space after repo: or profile: as none", () => {
    expect(resolveWikilink([{ id: "r", name: "repo:thel" }], "repo: thel")?.id).toBe("r");
  });
});

describe("wikilinkTargets", () => {
  test("finds links in text, lists and tables, not in code", () => {
    const src = [
      "# About [[a]]",
      "- [ ] ask [[b|bee]]",
      "",
      "| x |",
      "| - |",
      "| [[c]] |",
      "",
      "```",
      "[[not-a-link]]",
      "```",
      "and `[[nor-this]]`",
    ].join("\n");
    expect(wikilinkTargets(src)).toEqual(["a", "b", "c"]);
  });
});

describe("wikilinkQuery", () => {
  test("finds the name typed so far after an open [[", () => {
    expect(wikilinkQuery("see [[ap", 8)).toEqual({ start: 6, query: "ap" });
    expect(wikilinkQuery("see [[", 6)).toEqual({ start: 6, query: "" });
  });

  test("nothing once the link is closed, labelled, or on another line", () => {
    expect(wikilinkQuery("[[api]] x", 9)).toBeNull();
    expect(wikilinkQuery("[[api|x", 7)).toBeNull();
    expect(wikilinkQuery("[[api\nx", 7)).toBeNull();
    expect(wikilinkQuery("[x", 2)).toBeNull();
  });

  test("nothing before or inside the [[ that starts the note", () => {
    expect(wikilinkQuery("[[api]] notes", 0)).toBeNull();
    expect(wikilinkQuery("[[api]] notes", 1)).toBeNull();
  });
});

describe("completeWikilink", () => {
  test("closes the link and puts the caret after it", () => {
    expect(completeWikilink("see [[ap and", 6, 8, "api")).toEqual({
      value: "see [[api]] and",
      caret: 11,
    });
  });

  test("reuses a closing ]] that is already there", () => {
    expect(completeWikilink("[[a]]", 2, 3, "api").value).toBe("[[api]]");
  });

  test("replaces the rest of the old name when the caret is inside a link", () => {
    expect(completeWikilink("see [[api]] x", 6, 8, "api").value).toBe("see [[api]] x");
    expect(completeWikilink("a [[ap and [[web]] b", 4, 6, "api").value).toBe("a [[api]] and [[web]] b");
  });
});

describe("outline", () => {
  test("nests headings by level and list items by indent", () => {
    const src = [
      "# Plan",
      "intro prose is left out",
      "- **one**",
      "  - one.a",
      "- [ ] two",
      "## Later",
      "- three",
      "# Done",
    ].join("\n");
    const leaf = (label: string) => ({ label, children: [] });
    expect(outline(src, "api")).toEqual({
      label: "api",
      children: [
        {
          label: "Plan",
          children: [
            { label: "one", children: [leaf("one.a")] },
            leaf("two"),
            { label: "Later", children: [leaf("three")] },
          ],
        },
        leaf("Done"),
      ],
    });
  });

  test("a label with a link keeps its markup", () => {
    expect(outline("- fix [[api]] **now**", "s").children).toEqual([
      {
        label: "fix api now",
        spans: [
          { t: "text", v: "fix " },
          { t: "wikilink", v: "api", target: "api" },
          { t: "text", v: " " },
          { t: "strong", v: "now" },
        ],
        children: [],
      },
    ]);
  });

  test("a list before any heading hangs off the root", () => {
    expect(outline("- a", "s").children).toEqual([{ label: "a", children: [] }]);
  });
});

describe("noteLinks", () => {
  test("one link per pair, resolved, without self links", () => {
    const sessions = [
      { id: "a", name: "api" },
      { id: "w", name: "web" },
    ];
    const notes = { a: "[[web]] [[WEB]] [[api]] [[gone]]", w: "[[api]]" };
    expect(noteLinks(sessions, notes)).toEqual([
      { from: "a", to: "w" },
      { from: "w", to: "a" },
    ]);
  });
});

describe("matchingLine", () => {
  test("the first line holding the term, any case", () => {
    expect(matchingLine("# Plan\n  - Fix LOGIN\n- login again", "login")).toBe("- Fix LOGIN");
    expect(matchingLine("a\nb", "zzz")).toBeNull();
    expect(matchingLine("a", "  ")).toBeNull();
  });

  test("a #tag matches that whole tag, outside code", () => {
    const note = "#tagging\n```\n#tag in code\n```\nsee `#tag`\n- real #Tag here";
    expect(matchingLine(note, "#tag")).toBe("- real #Tag here");
    expect(matchingLine("#tagging", "#tag")).toBeNull();
    expect(matchingLine("- #area/ui", "#area")).toBe("- #area/ui");
  });
});

describe("renameWikilinks", () => {
  test("repoints links, labels and embeds, not other names or code", () => {
    const src = "[[API]] [[ api |the api]] [[apis]]\n![[api]]\n```\n[[api]]\n```";
    expect(renameWikilinks(src, "api", "backend")).toBe(
      "[[backend]] [[backend|the api]] [[apis]]\n![[backend]]\n```\n[[api]]\n```",
    );
  });
});
