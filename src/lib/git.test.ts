import { describe, expect, it } from "vitest";
import { parsePullRequest } from "./git";

describe("parsePullRequest", () => {
  const origin = ["origin/main"];

  it("reads a number, with or without #, from origin", () => {
    expect(parsePullRequest("42", origin)).toEqual({ source: "origin", number: 42 });
    expect(parsePullRequest(" #42 ", origin)).toEqual({ source: "origin", number: 42 });
  });

  it("prefers upstream for a bare number", () => {
    expect(parsePullRequest("7", ["origin/main", "upstream/main"])).toEqual({
      source: "upstream",
      number: 7,
    });
  });

  it("reads a github.com URL, with a trailing tab or query", () => {
    for (const u of [
      "https://github.com/joaquimrocha/thel/pull/12",
      "https://github.com/joaquimrocha/thel/pull/12/files",
      "https://github.com/joaquimrocha/thel/pull/12?w=1",
      "http://github.com/joaquimrocha/thel.git/pull/12",
    ]) {
      expect(parsePullRequest(u, origin)).toEqual({
        source: "https://github.com/joaquimrocha/thel.git",
        number: 12,
      });
    }
  });

  it("rejects anything else", () => {
    for (const s of [
      "",
      "0",
      "abc",
      "12a",
      "99999999999",
      "https://gitlab.com/a/b/pull/1",
      "https://github.com/a/b/issues/1",
      "https://github.com/a/b/pull/x",
      "--upload-pack=x",
    ]) {
      expect(parsePullRequest(s, origin)).toBeNull();
    }
  });
});
