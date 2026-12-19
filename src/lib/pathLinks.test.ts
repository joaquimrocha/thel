import { test, expect } from "vitest";
import { editorArgv, findPaths, linkRange, linkTarget, locate, resolvePath, urlElsewhere } from "./pathLinks";

const paths = (s: string) => findPaths(s).map((m) => s.slice(m.start, m.end));

test("finds paths, with their line and column", () => {
  expect(paths("error in src/lib/a.ts:12:5 here")).toEqual(["src/lib/a.ts:12:5"]);
  expect(findPaths("src/a.ts:12:5")[0]).toMatchObject({ path: "src/a.ts", line: 12, col: 5 });
  expect(paths("see ./run.sh, ~/notes.md and /etc/hosts.")).toEqual([
    "./run.sh",
    "~/notes.md",
    "/etc/hosts",
  ]);
  expect(paths("main.go:7: undefined")).toEqual(["main.go:7"]);
  expect(paths("(src/a.ts)")).toEqual(["src/a.ts"]);
});

test("skips prose, numbers and URLs", () => {
  expect(paths("and/or 1/2 12:30 e.g. README.md v1.2.3 error:12")).toEqual([]);
  expect(paths("https://example.com/a/b.html")).toEqual([]);
  expect(paths("src/components")).toEqual([]);
});

test("resolves against the folder and home", () => {
  expect(resolvePath("/etc/hosts", "/w", "/h")).toBe("/etc/hosts");
  expect(resolvePath("~/n.md", "/w", "/h")).toBe("/h/n.md");
  expect(resolvePath("./a.ts", "/w/", "/h")).toBe("/w/a.ts");
  expect(resolvePath("src/a.ts", "/w", "/h")).toBe("/w/src/a.ts");
});

test("fills the editor command", () => {
  expect(editorArgv("code -g {file}:{line}:{col}", "/w/a.ts", 12)).toEqual(["code", "-g", "/w/a.ts:12:1"]);
  expect(editorArgv("gedit", "/w/a b.ts")).toEqual(["gedit", "/w/a b.ts"]);
  expect(editorArgv("zed '{file}:{line}'", "/w/a.ts")).toEqual(["zed", "/w/a.ts:1"]);
});

test("locate finds a character's row part and its place in it", () => {
  const parts = ["abc", "def", "g"];
  expect(locate(parts, 0)).toEqual({ part: 0, index: 0 });
  expect(locate(parts, 4)).toEqual({ part: 1, index: 1 });
  expect(locate(parts, 6)).toEqual({ part: 2, index: 0 });
});

test("an editor template keeps a path's own $ and braces", () => {
  expect(editorArgv("code -g {file}:{line}", "/home/u/a$$b/{line}.ts", 3)).toEqual([
    "code",
    "-g",
    "/home/u/a$$b/{line}.ts:3",
  ]);
});

test("takes linear time on long runs of path characters", () => {
  for (const s of ["a".repeat(200_000), "a.".repeat(100_000), "a/".repeat(100_000)]) {
    const t = performance.now();
    findPaths(s);
    expect(performance.now() - t).toBeLessThan(200);
  }
});

test("skips text that only looks like a path", () => {
  expect(paths("<div></div> <br/>")).toEqual([]);
  expect(paths("listening on example.com:8080 and localhost.local:3000")).toEqual([]);
});

test("reads framework, non-ASCII and git diff paths whole", () => {
  expect(paths("see app/[id]/page.tsx")).toEqual(["app/[id]/page.tsx"]);
  expect(paths("/home/josé/a.ts:3")).toEqual(["/home/josé/a.ts:3"]);
  expect(findPaths("--- a/src/foo.ts")[0]).toMatchObject({ path: "src/foo.ts" });
  expect(findPaths("+++ b/src/foo.ts")[0]).toMatchObject({ path: "src/foo.ts" });
  expect(findPaths("diff --git a/x.ts b/x.ts").map((m) => m.path)).toEqual(["x.ts", "x.ts"]);
  expect(findPaths("cat a/b.ts")[0]).toMatchObject({ path: "a/b.ts" });
});

test("a remote terminal's files and loopback addresses are not opened here", () => {
  for (const url of [
    "http://localhost:3000/",
    "http://127.0.0.1:8080",
    "http://0.0.0.0:5173",
    "http://[::1]:4000",
    "file:///Users/me/notes.md",
  ])
    expect(urlElsewhere("mac", url)).toBe(`${url} is on mac, not this computer`);
  expect(urlElsewhere("mac", "https://github.com/x")).toBeNull();
  expect(urlElsewhere("mac", "http://localhost.example.com")).toBeNull();
  expect(urlElsewhere(undefined, "http://localhost:3000")).toBeNull();
});

test("a link the terminal wrapped is one range on every row it covers", () => {
  // Rows 10 to 12 (0-based), 10 columns wide, all wrapped by the terminal.
  const line = { first: 10, parts: ["0123456789", "abcdefghij", "klm"], cols: [0, 0, 0] };
  const whole = { start: { x: 5, y: 11 }, end: { x: 2, y: 13 } };
  for (const y of [11, 12, 13]) expect(linkRange(line, y, 4, 22)).toEqual(whole);
  expect(linkRange(line, 11, 0, 3)).toEqual({ start: { x: 1, y: 11 }, end: { x: 3, y: 11 } });
  expect(linkRange(line, 12, 0, 3)).toBeNull();
});

test("a link broken over indented rows gets a range per row", () => {
  const line = { first: 0, parts: ["/tmp/a-long-fold", "er/b.png"], cols: [4, 2] };
  expect(linkRange(line, 1, 0, 24)).toEqual({ start: { x: 5, y: 1 }, end: { x: 20, y: 1 } });
  expect(linkRange(line, 2, 0, 24)).toEqual({ start: { x: 3, y: 2 }, end: { x: 10, y: 2 } });
});

test("a link in a Markdown file resolves against the file's folder", () => {
  const from = "/work/app/docs/README.md";
  expect(linkTarget(from, "https://x.dev/a")).toEqual({ url: "https://x.dev/a" });
  expect(linkTarget(from, "guide.md#start")).toEqual({ path: "/work/app/docs/guide.md" });
  expect(linkTarget(from, "100%.md")).toEqual({ path: "/work/app/docs/100%.md" });
  expect(linkTarget(from, "../src/a%20b.ts")).toEqual({ path: "/work/app/src/a b.ts" });
  expect(linkTarget(from, "/etc/x.md")).toEqual({ path: "/etc/x.md" });
  expect(linkTarget(from, "file:///tmp/y.md")).toEqual({ path: "/tmp/y.md" });
  expect(linkTarget(from, "#section")).toBeNull();
});
