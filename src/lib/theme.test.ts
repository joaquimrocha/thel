import { describe, expect, it } from "vitest";
import {
  clampLineHeight,
  clampScrollback,
  DEFAULT_SCHEME,
  findDecorations,
  TERMINAL_SCHEMES,
  terminalFontFamily,
  terminalScheme,
} from "./theme";

type RGB = [number, number, number];

/** "#rrggbb" or "#rrggbbaa", composited over `under` when it has alpha. */
function parse(hex: string, under: RGB = [0, 0, 0]): RGB {
  const n = hex.replace("#", "");
  const c = [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16)) as RGB;
  const a = n.length === 8 ? parseInt(n.slice(6, 8), 16) / 255 : 1;
  return c.map((v, i) => v * a + under[i] * (1 - a)) as RGB;
}

// WCAG 2 relative luminance and contrast ratio.
function luminance(rgb: RGB): number {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: RGB, b: RGB): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe.each(Object.entries(TERMINAL_SCHEMES))("%s", (_id, { theme }) => {
  const bg = parse(theme.background!);
  const sel = parse(theme.selectionBackground!, bg);

  it("keeps plain text readable", () => {
    expect(contrast(parse(theme.foreground!), bg)).toBeGreaterThanOrEqual(4.5);
  });

  it("makes the selection, and copy mode's one-cell cursor, stand out from the background", () => {
    // WCAG 1.4.11 asks 3:1 for UI components.
    expect(contrast(sel, bg)).toBeGreaterThanOrEqual(3);
  });

  it("keeps selected text readable", () => {
    expect(contrast(parse(theme.selectionForeground!), sel)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps selected text readable in a pane without focus", () => {
    const inactive = parse(theme.selectionInactiveBackground!, bg);
    expect(contrast(parse(theme.selectionForeground!), inactive)).toBeGreaterThanOrEqual(4.5);
  });

  it("keeps text readable on a find match, and its border visible", () => {
    const d = findDecorations(theme);
    expect(d.matchBackground).toMatch(/^#[0-9a-f]{6}$/);
    expect(contrast(parse(theme.foreground!), parse(d.matchBackground))).toBeGreaterThanOrEqual(4.5);
    expect(contrast(parse(d.matchBorder), bg)).toBeGreaterThanOrEqual(3);
  });
});

describe("clampLineHeight", () => {
  it.each([
    [1.15, 1.2],
    [0.5, 1],
    [3, 2],
    [Number.NaN, 1],
  ])("%s becomes %s", (v, want) => expect(clampLineHeight(v)).toBe(want));
});

describe("clampScrollback", () => {
  it.each([
    [5000, 5000],
    [1234.6, 1235],
    [10, 100],
    [1e9, 50000],
    [NaN, 2000],
  ])("%s becomes %s", (v, want) => expect(clampScrollback(v)).toBe(want));
});

describe("terminalFontFamily", () => {
  it("quotes each family of a list, ahead of the fallbacks", () => {
    expect(terminalFontFamily(` Fira Code , "Iosevka",`)).toMatch(/^"Fira Code", "Iosevka", /);
  });
});

describe("terminalScheme with an id that is not a scheme", () => {
  it("falls back to the default, even for an Object property name", () => {
    for (const id of ["nope", "constructor", "toString"]) {
      expect(terminalScheme(id)).toBe(TERMINAL_SCHEMES[DEFAULT_SCHEME].theme);
    }
  });
});
