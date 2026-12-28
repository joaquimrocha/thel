import { describe, expect, it } from "vitest";
import { envToRows, rowsToEnv } from "./machineEnv";

describe("machineEnv", () => {
  it("converts maps to sorted rows and back", () => {
    const rows = envToRows({ ZED: "2", ALPHA: "1", EMPTY: "" });
    expect(rows.map((r) => [r.key, r.value])).toEqual([
      ["ALPHA", "1"],
      ["EMPTY", ""],
      ["ZED", "2"],
    ]);
    expect(rowsToEnv(rows)).toEqual({
      env: { ALPHA: "1", EMPTY: "", ZED: "2" },
      error: null,
    });
  });

  it("ignores blank rows and preserves whitespace in values", () => {
    const res = rowsToEnv([
      { id: 1, key: "", value: "" },
      { id: 2, key: "  FOO  ", value: " bar=baz " },
    ]);
    expect(res).toEqual({ env: { FOO: " bar=baz " }, error: null });
  });

  it("rejects missing, invalid, reserved, NUL-containing, or duplicate entries", () => {
    expect(rowsToEnv([{ id: 1, key: "", value: "1" }]).error).toMatch(/Give each variable a name/);
    expect(rowsToEnv([{ id: 1, key: "1BAD", value: "1" }]).error).toMatch(/does not start with a digit/);
    expect(rowsToEnv([{ id: 1, key: "A=B", value: "1" }]).error).toMatch(/letters, digits and _/);
    expect(rowsToEnv([{ id: 1, key: "THEL", value: "0" }]).error).toMatch(/reserved/);
    expect(rowsToEnv([{ id: 1, key: "THEL_TERMINAL_ID", value: "x" }]).error).toMatch(/reserved/);
    expect(rowsToEnv([{ id: 1, key: "OK", value: "a\0b" }]).error).toMatch(/NUL/);
    expect(
      rowsToEnv([
        { id: 1, key: "FOO", value: "1" },
        { id: 2, key: "FOO", value: "2" },
      ]).error,
    ).toMatch(/already in the list/);
  });

  it("handles Object.prototype property names safely", () => {
    const res = rowsToEnv([
      { id: 1, key: "toString", value: "1" },
      { id: 2, key: "__proto__", value: "2" },
    ]);
    expect(res.error).toBeNull();
    expect(Object.getOwnPropertyDescriptor(res.env, "toString")?.value).toBe("1");
    expect(Object.getOwnPropertyDescriptor(res.env, "__proto__")?.value).toBe("2");
  });
});
