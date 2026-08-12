/**
 * Theme preview extraction.
 *
 * @vitest-environment jsdom
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { defaultPalette, extractPreview } from "./mk-theme-picker.ts";

// Plain relative path rather than `import.meta.url`: under the jsdom environment
// that resolves to an http URL, which `readFileSync` rejects. Vitest runs from the
// project root.
const tokensCss = readFileSync("src/styles/tokens.css", "utf8");

describe("extractPreview", () => {
  test("reads tokens out of a theme's CSS", () => {
    const css = `
      :root {
        --mk-color-bg: #f4ecd8;
        --mk-color-text: #3b3222;
        --mk-color-accent: #8a5a2b;
      }
    `;

    const preview = extractPreview(css);

    expect(preview.background).toBe("#f4ecd8");
    expect(preview.text).toBe("#3b3222");
    expect(preview.accent).toBe("#8a5a2b");
  });

  test("tolerates varied spacing", () => {
    expect(extractPreview("--mk-color-bg:#000;").background).toBe("#000");
    expect(extractPreview("--mk-color-bg   :   #111 ;").background).toBe("#111");
  });

  test("handles a value containing a function call", () => {
    const preview = extractPreview("--mk-color-accent: rgb(122 167 217 / 16%);");
    expect(preview.accent).toBe("rgb(122 167 217 / 16%)");
  });

  test("falls back to the built-in palette for tokens a theme omits", () => {
    // Themes are layered over the defaults rather than replacing them, so an
    // omitted token really does inherit the default value.
    const preview = extractPreview("--mk-color-bg: #000;");
    expect(preview.text).toBe(defaultPalette().text);
    expect(preview.accent).toBe(defaultPalette().accent);
  });

  test("ignores a commented-out token", () => {
    // Themes routinely document their tokens in a header comment, so reading the
    // commented example instead of the live declaration would preview the wrong
    // colours for exactly the themes most likely to be well documented.
    const css = "/* --mk-color-bg: #commented; */\n:root { --mk-color-bg: #real; }";
    expect(extractPreview(css).background).toBe("#real");
  });

  test("ignores a multi-line comment block", () => {
    const css = `
      /* sepia
       *   --mk-color-bg: #ignored;
       */
      :root { --mk-color-bg: #f4ecd8; }
    `;
    expect(extractPreview(css).background).toBe("#f4ecd8");
  });

  test("does not throw on empty css", () => {
    expect(() => extractPreview("")).not.toThrow();
  });
});

describe("the Default cell", () => {
  test("previews the built-in palette, not whatever is live", () => {
    // The bug this covers: the fallback used to read `getComputedStyle`, which
    // resolves the *cascaded* value — so with sepia applied, the "Default" cell
    // previewed sepia and looked identical to it.
    //
    // Asserted against the palette directly rather than by applying a theme:
    // jsdom doesn't implement `adoptedStyleSheets`, and the meaningful claim is
    // that this function ignores document state entirely.
    expect(extractPreview(null)).toEqual(defaultPalette());
  });

  test("does not consult the document", () => {
    // A stray token on the root element must not leak into the preview — that's
    // exactly the coupling that caused the bug.
    document.documentElement.style.setProperty("--mk-color-bg", "#f4ecd8");
    try {
      expect(extractPreview(null).background).not.toBe("#f4ecd8");
    } finally {
      document.documentElement.style.removeProperty("--mk-color-bg");
    }
  });

  test("differs from a theme's preview", () => {
    const sepia = ":root { --mk-color-bg: #f4ecd8; }";
    expect(extractPreview(null).background).not.toBe(
      extractPreview(sepia).background,
    );
  });
});

describe("palette agreement with tokens.css", () => {
  /** Read a token from a specific block of the real stylesheet. */
  function tokenIn(block: string, name: string): string {
    const match = new RegExp(`--mk-${name}\\s*:\\s*([^;}]+)`).exec(block);
    if (!match) throw new Error(`--mk-${name} not found`);
    return match[1].trim();
  }

  /** Everything before the dark-scheme media query is the light palette. */
  const lightBlock = tokensCss.split("@media")[0];
  const darkBlock = tokensCss.slice(tokensCss.indexOf("@media"));

  // The palettes are hardcoded in the component (computed styles can't be used —
  // see the Default cell tests), so they can drift from the source of truth.
  // These assertions are the guard.
  for (const token of ["color-bg", "color-surface", "color-text", "color-muted", "color-accent", "color-border"]) {
    test(`light ${token} matches tokens.css`, () => {
      const key = tokenKey(token);
      expect(paletteFor("light")[key]).toBe(tokenIn(lightBlock, token));
    });

    test(`dark ${token} matches tokens.css`, () => {
      const key = tokenKey(token);
      expect(paletteFor("dark")[key]).toBe(tokenIn(darkBlock, token));
    });
  }
});

/** `color-bg` -> `background`, etc. Mirrors the ThemePreview field names. */
function tokenKey(token: string): keyof ReturnType<typeof defaultPalette> {
  const map: Record<string, keyof ReturnType<typeof defaultPalette>> = {
    "color-bg": "background",
    "color-surface": "surface",
    "color-text": "text",
    "color-muted": "muted",
    "color-accent": "accent",
    "color-border": "border",
  };
  const key = map[token];
  if (!key) throw new Error(`no preview field for ${token}`);
  return key;
}

/**
 * The palette for a given scheme.
 *
 * `matchMedia` is stubbed rather than exported-and-inspected so the test exercises
 * the same selection logic the component uses.
 */
function paletteFor(scheme: "light" | "dark"): ReturnType<typeof defaultPalette> {
  const original = globalThis.matchMedia;
  globalThis.matchMedia = ((query: string) => ({
    matches: scheme === "dark" && query.includes("dark"),
    media: query,
  })) as typeof globalThis.matchMedia;

  try {
    return defaultPalette();
  } finally {
    globalThis.matchMedia = original;
  }
}
