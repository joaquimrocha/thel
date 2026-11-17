import type { ITheme } from "@xterm/xterm";
import { monospaceFont } from "./pty";

// Selection colours for every scheme that does not pick its own. Opaque, with
// its own text colour: copy mode's cursor is a one-cell selection. A pane
// without focus shows it in a duller blue that keeps white text readable.
const SELECTION = {
  selectionBackground: "#1c71d8",
  selectionForeground: "#ffffff",
  selectionInactiveBackground: "#3a5f8f",
};

function scheme(bg: string, fg: string, ansi: string[], selection = SELECTION): ITheme {
  const [black, red, green, yellow, blue, magenta, cyan, white] = ansi;
  const [
    brightBlack,
    brightRed,
    brightGreen,
    brightYellow,
    brightBlue,
    brightMagenta,
    brightCyan,
    brightWhite,
  ] = ansi.slice(8);
  return {
    background: bg,
    foreground: fg,
    cursor: fg,
    cursorAccent: bg,
    ...selection,
    black,
    red,
    green,
    yellow,
    blue,
    magenta,
    cyan,
    white,
    brightBlack,
    brightRed,
    brightGreen,
    brightYellow,
    brightBlue,
    brightMagenta,
    brightCyan,
    brightWhite,
  };
}

// A selection in one of the scheme's own light colours with dark text, for a
// background too light for the shared blue to stand out from.
const lightSelection = (bg: string, fg: string) => ({
  selectionBackground: bg,
  selectionForeground: fg,
  selectionInactiveBackground: bg,
});

const SOLARIZED = {
  base03: "#002b36",
  base02: "#073642",
  base01: "#586e75",
  base00: "#657b83",
  base0: "#839496",
  base1: "#93a1a1",
  base2: "#eee8d5",
  base3: "#fdf6e3",
};
// Solarized's own 16-colour terminal mapping.
const SOLARIZED_ANSI = [
  SOLARIZED.base02, "#dc322f", "#859900", "#b58900",
  "#268bd2", "#d33682", "#2aa198", SOLARIZED.base2,
  SOLARIZED.base03, "#cb4b16", SOLARIZED.base01, SOLARIZED.base00,
  SOLARIZED.base0, "#6c71c4", SOLARIZED.base1, SOLARIZED.base3,
];

/** The built-in terminal colour schemes, by id. */
export const TERMINAL_SCHEMES = {
  // GNOME Adwaita's palette, so coloured output looks like a modern system
  // terminal rather than xterm's harsh defaults.
  "adwaita-dark": {
    name: "Adwaita Dark",
    theme: scheme("#1e1e1e", "#ffffff", [
      "#241f31", "#c01c28", "#2ec27e", "#f5c211", "#3584e4", "#9841bb", "#2aa1b3", "#c0bfbc",
      "#5e5c64", "#ed333b", "#57e389", "#f8e45c", "#78aeed", "#c061cb", "#4fd2fd", "#f6f5f4",
    ]),
  },
  // Adwaita's darker shades, which stay readable on white.
  "adwaita-light": {
    name: "Adwaita Light",
    theme: scheme("#ffffff", "#241f31", [
      "#241f31", "#c01c28", "#26a269", "#a2734c", "#1c71d8", "#813d9c", "#1f8a9c", "#c0bfbc",
      "#5e5c64", "#e01b24", "#2ec27e", "#c88800", "#3584e4", "#9141ac", "#2aa1b3", "#deddda",
    ]),
  },
  "solarized-dark": {
    name: "Solarized Dark",
    theme: scheme(SOLARIZED.base03, SOLARIZED.base0, SOLARIZED_ANSI),
  },
  // base01 rather than Solarized's base00 for text: base00 on base3 is below
  // the 4.5:1 contrast the scheme test asks for.
  "solarized-light": {
    name: "Solarized Light",
    theme: scheme(SOLARIZED.base3, SOLARIZED.base01, SOLARIZED_ANSI),
  },
  "gruvbox-dark": {
    name: "Gruvbox Dark",
    theme: scheme("#282828", "#ebdbb2", [
      "#282828", "#cc241d", "#98971a", "#d79921", "#458588", "#b16286", "#689d6a", "#a89984",
      "#928374", "#fb4934", "#b8bb26", "#fabd2f", "#83a598", "#d3869b", "#8ec07c", "#ebdbb2",
    ]),
  },
  nord: {
    name: "Nord",
    theme: scheme("#2e3440", "#d8dee9", [
      "#3b4252", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#88c0d0", "#e5e9f0",
      "#4c566a", "#bf616a", "#a3be8c", "#ebcb8b", "#81a1c1", "#b48ead", "#8fbcbb", "#eceff4",
    ], lightSelection("#88c0d0", "#2e3440")),
  },
  dracula: {
    name: "Dracula",
    theme: scheme("#282a36", "#f8f8f2", [
      "#21222c", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
      "#6272a4", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff",
    ], lightSelection("#bd93f9", "#282a36")),
  },
  "tokyo-night": {
    name: "Tokyo Night",
    theme: scheme("#1a1b26", "#c0caf5", [
      "#15161e", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
      "#414868", "#f7768e", "#9ece6a", "#e0af68", "#7aa2f7", "#bb9af7", "#7dcfff", "#c0caf5",
    ]),
  },
} satisfies Record<string, { name: string; theme: ITheme }>;

/** The id a terminal color scheme is stored and picked by. */
export type TerminalSchemeId = keyof typeof TERMINAL_SCHEMES;

/** The scheme a terminal uses until one is picked. */
export const DEFAULT_SCHEME: TerminalSchemeId = "adwaita-dark";

/** The scheme for a stored id, falling back to the default for unknown ones. */
export function terminalScheme(id: string): ITheme {
  const known = Object.prototype.hasOwnProperty.call(TERMINAL_SCHEMES, id) ? (id as TerminalSchemeId) : DEFAULT_SCHEME;
  return TERMINAL_SCHEMES[known].theme;
}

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
