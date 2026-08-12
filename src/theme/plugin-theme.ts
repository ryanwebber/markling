/**
 * Reading resolved theme tokens for plugins.
 *
 * Separate from `host.ts` because this is the one part that needs `getComputedStyle`, and
 * keeping it here lets the host be tested with an injected reader instead of a real window.
 *
 * Plugins get *resolved* values — `#3b6ea5`, not `var(--mk-color-accent)` — because a
 * library like mermaid derives shades and contrast colours arithmetically and can't do that
 * with a CSS variable reference.
 *
 * The tokens are read fresh on each call rather than cached: switching theme replaces the
 * theme layer's contents, and a cached palette would leave diagrams in the old colours until
 * the next reload.
 */

import type { PluginTheme } from "../plugins/types.ts";

/**
 * Which tokens plugins can see, mapped from `--mk-*` to a short name.
 *
 * An explicit list rather than everything on `:root`: it documents the contract, and it means
 * adding an internal token doesn't silently become part of the plugin API.
 */
export const EXPOSED_TOKENS = {
  bg: "--mk-color-bg",
  surface: "--mk-color-surface",
  text: "--mk-color-text",
  muted: "--mk-color-muted",
  faint: "--mk-color-faint",
  border: "--mk-color-border",
  accent: "--mk-color-accent",
  codeBg: "--mk-color-code-bg",
  danger: "--mk-color-danger",
  fontBody: "--mk-font-body",
  fontMono: "--mk-font-mono",
} as const;

/**
 * Decide light vs dark from the resolved background.
 *
 * Computed from the actual colour rather than read from a preference, because a user's
 * `custom.css` can override `--mk-color-bg` directly — so the background is the truth about
 * whether a theme is dark, and the stored preference isn't.
 */
function isDark(background: string): boolean {
  // Handles `rgb(r, g, b)` and `#rrggbb`, which is what `getComputedStyle` returns for a
  // colour. Anything unrecognised falls back to light, matching the app's default.
  const rgb = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(background);
  const hex = /^#([0-9a-f]{6})$/i.exec(background.trim());

  let r: number;
  let g: number;
  let b: number;

  if (rgb) {
    [r, g, b] = [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
  } else if (hex) {
    const value = parseInt(hex[1], 16);
    [r, g, b] = [(value >> 16) & 255, (value >> 8) & 255, value & 255];
  } else {
    return false;
  }

  // Perceived luminance, not a plain average: green contributes far more to how light a
  // colour looks than blue does, so an average misjudges blues and yellows.
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
}

/** Read the live theme, for handing to a plugin. */
export function readPluginTheme(): PluginTheme {
  const computed = getComputedStyle(document.documentElement);
  const tokens: Record<string, string> = {};

  for (const [name, property] of Object.entries(EXPOSED_TOKENS)) {
    tokens[name] = computed.getPropertyValue(property).trim();
  }

  return { dark: isDark(tokens.bg), tokens };
}

/** Exported for testing the luminance decision without a document. */
export const __test = { isDark };
