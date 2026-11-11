import { test, expect, vi } from "vitest";

vi.mock("./pty", () => ({ homeDir: async () => null }));

const { fileUrl } = await import("./paths");

test("fileUrl encodes characters a URL would read as syntax", () => {
  expect(fileUrl("/home/u/my repo#2/a?b%")).toBe("file:///home/u/my%20repo%232/a%3Fb%25");
});
