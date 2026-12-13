import type { ITheme } from "@xterm/xterm";
import { monospaceFont } from "./pty";

export { DEFAULT_SCHEME, TERMINAL_SCHEMES, terminalScheme, type TerminalSchemeId } from "./schemes";

/** `a` laid over `b` at `amount` (0 to 1). Both and the result are "#rrggbb". */
function mix(a: string, b: string, amount: number): string {
  const ch = (hex: string, i: number) => parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16);
  return (
    "#" +
    [0, 1, 2]
      .map((i) => Math.round(ch(a, i) * amount + ch(b, i) * (1 - amount)))
      .map((v) => v.toString(16).padStart(2, "0"))
      .join("")
  );
}

function luminance(hex: string): number {
  const [r, g, b] = [0, 1, 2].map((i) => {
    const v = parseInt(hex.slice(1 + i * 2, 3 + i * 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two "#rrggbb" colors. */
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** Find's match highlights in `theme`'s own colors: every match a yellow
 * box, the current one the selection's color. The search addon only takes
 * opaque "#rrggbb" colors. */
export function findDecorations(theme: ITheme) {
  const bg = theme.background ?? "#000000";
  const fg = theme.foreground ?? "#ffffff";
  const yellow = theme.yellow ?? "#f5c211";
  const active = theme.selectionBackground ?? "#1c71d8";
  // The strongest yellow tint that keeps the scheme's text at 4.5:1. Low
  // contrast schemes like Solarized get none, and only the border.
  const tint = [0.3, 0.25, 0.2, 0.15, 0.1]
    .map((a) => mix(yellow, bg, a))
    .find((c) => contrast(fg, c) >= 4.5);
  // Yellow, pulled toward the text color until it shows at 3:1.
  const border =
    [1, 0.75, 0.5].map((a) => mix(yellow, fg, a)).find((c) => contrast(c, bg) >= 3) ?? fg;
  return {
    matchBackground: tint ?? bg,
    matchBorder: border,
    matchOverviewRuler: border,
    activeMatchBackground: active,
    activeMatchBorder: fg,
    activeMatchColorOverviewRuler: active,
  };
}

export interface TermFont {
  fontFamily: string;
  fontSize: number;
}

// Web fonts fall back to whatever the system provides; the leading family is
// the GNOME monospace font resolved at runtime. The trailing symbol/emoji
// families give xterm's glyph atlas a per-glyph fallback for Nerd Font PUA
// icons (shell MOTDs, prompts) and emoji, which the code fonts lack -- without
// them those glyphs render blank, unlike a native terminal that gets fontconfig
// fallback for free.
const FALLBACK_STACK =
  '"Cascadia Code", "JetBrains Mono", "DejaVu Sans Mono", "Source Code Pro", "Symbols Nerd Font Mono", "Symbols Nerd Font", "Noto Color Emoji", monospace';

const DEFAULT_FONT: TermFont = { fontFamily: FALLBACK_STACK, fontSize: 14 };

let cached: TermFont = DEFAULT_FONT;

// Zoom is a px offset from the resolved system font size, applied per terminal.
export const ZOOM_FONT_MIN = 6;
export const ZOOM_FONT_MAX = 40;

/** Clamp a zoom offset so base + offset stays in the legible font-size range. */
export function clampZoomOffset(offset: number): number {
  const base = cached.fontSize;
  return Math.max(ZOOM_FONT_MIN - base, Math.min(ZOOM_FONT_MAX - base, offset));
}

/**
 * xterm's minimum contrast ratio for the setting: WCAG's 4.5:1 for body text
 * when on, 1 (no adjustment) when off.
 */
export const contrastRatio = (on: boolean) => (on ? 4.5 : 1);

/** Lines of scrollback a terminal keeps when the setting is untouched. */
export const SCROLLBACK_DEFAULT = 2000;
/** The most lines of scrollback the setting allows. */
export const SCROLLBACK_MAX = 50000;
/** The fewest lines of scrollback the setting allows. */
export const SCROLLBACK_MIN = 100;

/** `v` as a whole number of scrollback lines within the setting's bounds. */
export function clampScrollback(v: number): number {
  return Number.isFinite(v)
    ? Math.round(Math.min(SCROLLBACK_MAX, Math.max(SCROLLBACK_MIN, v)))
    : SCROLLBACK_DEFAULT;
}

/** Line height as a multiple of the font's, in tenths from 1 to 2. */
export function clampLineHeight(v: number): number {
  return Number.isFinite(v) ? Math.round(Math.min(2, Math.max(1, v)) * 10) / 10 : 1;
}

/** Effective terminal font size (px) for a given zoom offset. */
export function zoomedFontSize(offset: number): number {
  return Math.max(ZOOM_FONT_MIN, Math.min(ZOOM_FONT_MAX, cached.fontSize + offset));
}

/**
 * The CSS font stack for a user-chosen family, or a comma-separated list of
 * them, or the system font's stack when `family` is blank. The fallbacks stay
 * behind it for missing glyphs.
 */
export function terminalFontFamily(family: string): string {
  const names = family
    .split(",")
    .map((n) => n.trim().replace(/["']/g, ""))
    .filter(Boolean);
  return names.length
    ? `${names.map((n) => `"${n}"`).join(", ")}, ${FALLBACK_STACK}`
    : cached.fontFamily;
}

/** Resolve (and cache) the system monospace font. Safe to call repeatedly. */
export async function loadTerminalFont(): Promise<TermFont> {
  try {
    const f = await monospaceFont();
    if (f && f.family) {
      // gsettings reports point size; CSS wants px (96/72 dpi ratio).
      const px = f.size_pt ? Math.round((f.size_pt * 96) / 72) : DEFAULT_FONT.fontSize;
      cached = {
        fontFamily: `"${f.family}", ${FALLBACK_STACK}`,
        fontSize: px,
      };
    }
  } catch {
    // Keep the fallback stack.
  }
  return cached;
}

// Warm the cache as soon as the app loads so the first terminal opens with the
// right font.
void loadTerminalFont();
