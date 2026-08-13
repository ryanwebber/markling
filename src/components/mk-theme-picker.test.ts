/**
 * Theme preview extraction.
 *
 * @vitest-environment jsdom
 */
import { readFileSync, readdirSync } from "node:fs";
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

describe("a theme with light and dark palettes", () => {
  /** Run `fn` with the system reporting a dark appearance. */
  function asDark<T>(fn: () => T): T {
    const original = globalThis.matchMedia;
    globalThis.matchMedia = ((query: string) => ({
      matches: query.includes("dark"),
      media: query,
    })) as typeof globalThis.matchMedia;
    try {
      return fn();
    } finally {
      globalThis.matchMedia = original;
    }
  }

  const TWO_SCHEME = `
    :root { --mk-color-bg: #ffffff; --mk-color-text: #000000; }
    @media (prefers-color-scheme: dark) {
      :root { --mk-color-bg: #111111; --mk-color-text: #eeeeee; }
      .mk-article code { color: #abcdef; }
    }
  `;

  test("previews the dark palette under a dark preference", () => {
    // The bug: `extractPreview` took the *first* match in the file, so a theme shipping
    // both palettes previewed its light one — a near-white swatch beside an app that had
    // rendered near-black. `default.css` is the only bundled theme with a dark block, so
    // it was the only cell that looked wrong.
    expect(asDark(() => extractPreview(TWO_SCHEME)).background).toBe("#111111");
    expect(asDark(() => extractPreview(TWO_SCHEME)).text).toBe("#eeeeee");
  });

  test("previews the light palette under a light preference", () => {
    expect(extractPreview(TWO_SCHEME).background).toBe("#ffffff");
  });

  test("falls back to the light block for a token the dark one omits", () => {
    // How the cascade resolves it: the media block overrides only what it declares.
    const css = `
      :root { --mk-color-bg: #ffffff; --mk-color-accent: #ff0000; }
      @media (prefers-color-scheme: dark) { :root { --mk-color-bg: #111111; } }
    `;

    expect(asDark(() => extractPreview(css)).accent).toBe("#ff0000");
  });

  test("reads past a nested rule inside the dark block", () => {
    // Brace-counting rather than a lazy regex: `\{[\s\S]*?\}` stops at the first inner
    // closing brace, so a token declared after a nested rule would be invisible.
    const css = `
      :root { --mk-color-bg: #ffffff; }
      @media (prefers-color-scheme: dark) {
        .mk-article code { color: #abcdef; }
        :root { --mk-color-bg: #111111; }
      }
    `;

    expect(asDark(() => extractPreview(css)).background).toBe("#111111");
  });

  test("is unaffected for a theme with no dark block", () => {
    // Ten of the bundled themes are single-palette; the new scoping must not change
    // them.
    const css = ":root { --mk-color-bg: #2e3440; }";

    expect(asDark(() => extractPreview(css)).background).toBe("#2e3440");
  });

  test("the shipped default theme previews its real dark background", () => {
    // Against the actual file rather than a fixture, since this is the theme the bug was
    // reported on.
    const css = readFileSync("src-tauri/resources/themes/default.css", "utf8");

    const dark = asDark(() => extractPreview(css));

    expect(dark.background).not.toBe("#fdfcfa");
    expect(dark.background).toBe("#17181c");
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

describe("the bundled themes", () => {
  const DIR = "src-tauri/resources/themes";

  /** Every bundled theme as `[filename, css]`. */
  function bundled(): [string, string][] {
    return readdirSync(DIR)
      .filter((name) => name.endsWith(".css"))
      .map((name) => [name, readFileSync(`${DIR}/${name}`, "utf8")]);
  }

  test("there are several to choose from", () => {
    // One theme makes the picker look like a placeholder.
    expect(bundled().length).toBeGreaterThanOrEqual(4);
  });

  test("each declares every token its preview swatch needs", () => {
    // `extractPreview` falls back to the *built-in* palette for anything a theme
    // omits — which is correct for the live cascade, but in a preview it mixes
    // palettes: a dark theme that forgot `--mk-color-text` would render its own dark
    // background behind the default's dark text and preview as an unreadable smear.
    //
    // Checked as *declarations present* rather than by comparing values against the
    // fallback. `default.css` legitimately shares colours with the built-in palette —
    // that palette is derived from it — so a value comparison reported the default
    // theme as having omitted a token it declares on the very first line.
    for (const [name, css] of bundled()) {
      const source = css.replace(/\/\*[\s\S]*?\*\//g, "");

      for (const token of [
        "--mk-color-bg",
        "--mk-color-surface",
        "--mk-color-text",
        "--mk-color-muted",
        "--mk-color-accent",
        "--mk-color-border",
      ]) {
        expect(
          source.includes(token),
          `${name} never declares ${token}, so its swatch borrows the default palette`,
        ).toBe(true);
      }
    }
  });

  test("each is legible: background and text are far apart", () => {
    // A theme whose text nearly matches its background renders an unreadable
    // document, and the preview would look like an empty card. A coarse luminance
    // gap is enough to catch a copy-paste slip without pretending to be a contrast
    // checker.
    for (const [name, css] of bundled()) {
      const preview = extractPreview(css);
      const gap = Math.abs(luminance(preview.background) - luminance(preview.text));

      expect(gap, `${name} has too little contrast between bg and text`).toBeGreaterThan(
        0.4,
      );
    }
  });

  test("each documents itself with a leading comment", () => {
    // The themes are the documentation for writing one, and the first thing a user
    // opening the folder sees. A bare token block teaches nothing.
    for (const [name, css] of bundled()) {
      expect(css.trimStart().startsWith("/*"), `${name} has no header comment`).toBe(true);
      expect(css, `${name} does not name itself`).toMatch(/markling theme/i);
    }
  });
});

/** Perceived luminance of a `#rrggbb` colour, 0–1. Coarse but sufficient here. */
function luminance(hex: string): number {
  const value = hex.trim().replace("#", "");
  if (value.length !== 6) return 0.5;

  const [r, g, b] = [0, 2, 4].map((i) => parseInt(value.slice(i, i + 2), 16) / 255);
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

describe("themes that restyle elements", () => {
  const DIR = "src-tauri/resources/themes";

  /**
   * Element selectors in a theme, i.e. anything targeting the article rather than
   * declaring tokens on `:root`.
   */
  function elementSelectors(css: string): string[] {
    // Comments stripped first, or the documented examples in a header would be read
    // as live rules.
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");

    return [...source.matchAll(/(^|[}])\s*([^{}@]+)\{/g)]
      .map((match) => match[2].trim())
      .flatMap((group) => group.split(",").map((s) => s.trim()))
      .filter((selector) => selector !== "" && selector !== ":root");
  }

  /**
   * Selectors a theme may use outside `.mk-article`.
   *
   * `mk-content` is the light-DOM element that fills the scroller, so it's the only way
   * a theme can paint the whole reading pane rather than just the text column — which is
   * what a texture theme needs. The app's own rule for it (`reset.css`) is a bare type
   * selector at the same specificity, and a theme is in an adopted sheet that sorts
   * later, so the theme still wins. That's the condition the rest of this test is really
   * asserting; these are the cases where it's met without a `.mk-article` prefix.
   */
  const UNSCOPED_ALLOWED = new Set(["mk-content"]);

  test("scope every element selector under .mk-article", () => {
    // This is what makes such a theme work at all, and it's invisible until it
    // doesn't.
    //
    // The app's own rules are `.mk-article h1` — one class plus one type. A theme is
    // in an adopted stylesheet, which the cascade sorts *after* document sheets, so
    // it wins at *equal* specificity. A bare `h1 { font-size: 1em }` is one type and
    // loses to `.mk-article h1` regardless of ordering, so the heading would keep the
    // app's size and only some of the theme would apply — the confusing half-broken
    // case.
    //
    // Matching the scope is therefore the requirement, not a stylistic preference.
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".css"))) {
      const css = readFileSync(`${DIR}/${name}`, "utf8");

      for (const selector of elementSelectors(css)) {
        if (UNSCOPED_ALLOWED.has(selector)) continue;

        expect(
          selector.includes(".mk-article"),
          `${name}: "${selector}" is not scoped to .mk-article, so the app's own rule wins`,
        ).toBe(true);
      }
    }
  });

  test("a theme that resizes headings resizes every level", () => {
    // The app declares `font-size` on each heading individually, so a theme that
    // rescales *some* levels leaves the rest at the app's scale. In a flat-hierarchy
    // theme one heading rendering large is the most visible possible bug.
    //
    // Gated on the theme actually setting a heading `font-size`, not on mentioning a
    // heading at all: `default.css` marks h1–h3 with a `::before` glyph and deliberately
    // leaves the type scale alone, which is a decoration, not a rescale. Requiring all
    // six there would have forced six pointless rules.
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".css"))) {
      const css = readFileSync(`${DIR}/${name}`, "utf8").replace(
        /\/\*[\s\S]*?\*\//g,
        "",
      );

      // A heading rule that sets font-size, i.e. an actual rescale.
      const rescales = [...css.matchAll(/\.mk-article h[1-6][^{}]*\{([^}]*)\}/g)].some(
        (match) => /font-size/.test(match[1]),
      );
      if (!rescales) continue;

      for (const level of ["h1", "h2", "h3", "h4", "h5", "h6"]) {
        const sized = [
          ...css.matchAll(new RegExp(`\\.mk-article ${level}\\b[^{}]*\\{([^}]*)\\}`, "g")),
        ].some((match) => /font-size/.test(match[1]));

        expect(
          sized,
          `${name} rescales headings but never sets a font-size for ${level}`,
        ).toBe(true);
      }
    }
  });
});

/**
 * Parse guard.
 *
 * @vitest-environment jsdom is set for this whole file, which is what makes this
 * possible: a real CSS parser is the only thing that can tell a valid theme from one
 * with a stray brace.
 */
describe("theme CSS validity", () => {
  const DIR = "src-tauri/resources/themes";

  test("every theme parses without dropping rules", () => {
    // A malformed theme fails *silently* at runtime — `replaceSync` drops the offending
    // rule and carries on, so a missing brace shows up as "half my theme doesn't work"
    // rather than as an error.
    //
    // Counting against the source is fragile once at-rules nest (an `@media` holding
    // three rules is one top-level rule but four braces), so this compares against the
    // parser's own *total* rule count, walking into at-rules. That number is what the
    // source's brace count actually corresponds to.
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".css"))) {
      const css = readFileSync(`${DIR}/${name}`, "utf8");

      const style = document.createElement("style");
      style.textContent = css;
      document.head.appendChild(style);

      try {
        const total = countRules(style.sheet?.cssRules);
        // Comments stripped so a documented example in a header isn't counted.
        const blocks = (css.replace(/\/\*[\s\S]*?\*\//g, "").match(/\{/g) ?? []).length;

        expect(total, `${name} lost rules to a parse error`).toBe(blocks);
      } finally {
        style.remove();
      }
    }
  });

  /** Every rule in a sheet, including those inside at-rules like `@media`. */
  function countRules(rules: CSSRuleList | undefined): number {
    if (!rules) return 0;
    let total = 0;
    for (const rule of rules) {
      total += 1;
      total += countRules((rule as CSSMediaRule).cssRules);
    }
    return total;
  }
});

/**
 * Contrast floors.
 *
 * Real WCAG relative-luminance math, not the coarse perceived-brightness check used
 * for the "is it legible at all" guard above. That one catches a copy-paste slip; this
 * one catches a palette that reads fine to me and not to someone else.
 *
 * The thresholds are deliberately below the WCAG AA/AAA marks for their roles, because
 * `faint` is used for de-emphasised metadata rather than body copy — a strict 4.5 would
 * stop it being faint at all. They're floors against *unreadable*, not certification.
 */
describe("theme contrast", () => {
  const DIR = "src-tauri/resources/themes";

  /** WCAG relative luminance of a `#rgb`/`#rrggbb` colour. */
  function luminance(hex: string): number | null {
    let v = hex.trim().replace("#", "");
    if (v.length === 3) {
      v = v
        .split("")
        .map((c) => c + c)
        .join("");
    }
    if (v.length !== 6 || /[^0-9a-f]/i.test(v)) return null;

    const [r, g, b] = [0, 2, 4].map((i) => {
      const c = parseInt(v.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /** WCAG contrast ratio, 1–21, or null if either colour isn't a plain hex. */
  function contrast(a: string, b: string): number | null {
    const [la, lb] = [luminance(a), luminance(b)];
    if (la === null || lb === null) return null;
    return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
  }

  function tokensOf(css: string): Record<string, string> {
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const out: Record<string, string> = {};
    for (const match of source.matchAll(/(--mk-[a-z-]+)\s*:\s*([^;}]+)/g)) {
      out[match[1]] = match[2].trim();
    }
    return out;
  }

  /** Role, and the ratio against the page background it must clear. */
  const FLOORS: [string, number][] = [
    // Body copy. AAA is 7; every theme already clears it, so hold the line there.
    ["--mk-color-text", 7],
    // Secondary prose — AA for body text.
    ["--mk-color-muted", 4.5],
    // De-emphasised metadata. AA for *large* text; below this it stops being visible
    // at all rather than merely quiet.
    ["--mk-color-faint", 3],
    // Links and headings in several themes, so it carries meaning, not just colour.
    ["--mk-color-accent", 4.5],
  ];

  test("every palette clears its contrast floors", () => {
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".css"))) {
      const t = tokensOf(readFileSync(`${DIR}/${name}`, "utf8"));
      const bg = t["--mk-color-bg"];
      expect(bg, `${name} sets no background`).toBeTruthy();

      for (const [token, floor] of FLOORS) {
        const ratio = contrast(bg, t[token]);
        expect(ratio, `${name}: ${token} is not a plain hex colour`).not.toBeNull();
        expect(
          ratio,
          `${name}: ${token} is ${ratio?.toFixed(2)}:1 against the background, below ${floor}:1`,
        ).toBeGreaterThanOrEqual(floor);
      }
    }
  });

  test("find highlights are legible against their own background", () => {
    // These are a *pair* — a highlight colour and the text drawn on it — so they can't
    // be checked against the page. A theme that tuned the background and forgot the
    // text renders a match as an unreadable smear, which is worse than no highlight.
    for (const name of readdirSync(DIR).filter((n) => n.endsWith(".css"))) {
      const t = tokensOf(readFileSync(`${DIR}/${name}`, "utf8"));

      for (const [bgToken, textToken] of [
        ["--mk-color-find", "--mk-color-find-text"],
        ["--mk-color-find-current", "--mk-color-find-current-text"],
      ]) {
        const ratio = contrast(t[bgToken], t[textToken]);
        expect(
          ratio,
          `${name}: ${textToken} on ${bgToken} is ${ratio?.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });
});

/**
 * Neon terminal's palette discipline.
 *
 * The theme's identity is a three-hue CRT triad — cyan, pink, yellow. Nothing enforces
 * that but this: adding a fourth theme-local colour is a one-line change that would
 * quietly turn it into a generic dark palette, and it would look fine in isolation.
 */
describe("neon terminal palette", () => {
  const THEMES_DIR = "src-tauri/resources/themes";
  const CSS = readFileSync(`${THEMES_DIR}/neon-terminal.css`, "utf8");

  test("declares exactly three theme-local hues", () => {
    const declared = [...CSS.matchAll(/^\s*(--neon-[a-z-]+)\s*:/gm)].map((m) => m[1]);

    expect(new Set(declared)).toEqual(
      new Set(["--neon-cyan", "--neon-pink", "--neon-yellow"]),
    );
  });

  test("references no hue it doesn't declare", () => {
    // An undeclared `var()` resolves to nothing, so a leftover reference to a removed
    // colour renders as *inherited* text — the rule silently does nothing rather than
    // failing. That's how a partial palette swap hides.
    const declared = new Set(
      [...CSS.matchAll(/^\s*(--neon-[a-z-]+)\s*:/gm)].map((m) => m[1]),
    );
    const used = new Set([...CSS.matchAll(/var\((--neon-[a-z-]+)\)/g)].map((m) => m[1]));

    for (const hue of used) {
      expect(declared.has(hue), `${hue} is used but never declared`).toBe(true);
    }
  });

  test("uses all three, so none is decoration", () => {
    for (const hue of ["--neon-cyan", "--neon-pink", "--neon-yellow"]) {
      expect(CSS, `${hue} is declared but never used`).toContain(`var(${hue})`);
    }
  });

  test("keeps strong and em visually distinct", () => {
    // Both carry emphasis, and with one typeface and one size at every heading level,
    // colour is most of what separates them. Collapsing them to one hue — easy to do
    // when reducing a palette — would make bold and italic indistinguishable.
    const colourOf = (element: string): string | undefined =>
      new RegExp(`\\.mk-article ${element}\\s*\\{([^}]*)\\}`)
        .exec(CSS)?.[1]
        .match(/color:\s*([^;]+)/)?.[1]
        .trim();

    const strong = colourOf("strong");
    const em = colourOf("em");

    expect(strong).toBeTruthy();
    expect(em).toBeTruthy();
    expect(strong).not.toBe(em);
  });

  test("stays disjoint from the default theme's hues", () => {
    // The two are the app's flagship pair — one ships selected, the other is the
    // showcase. Sharing an accent would make them read as variations rather than as
    // distinct choices.
    const defaultCss = readFileSync(`${THEMES_DIR}/default.css`, "utf8");
    const hexes = (css: string) =>
      new Set(
        [...css.matchAll(/#([0-9a-f]{6})\b/gi)].map((m) => m[1].toLowerCase()),
      );

    const neonHues = [...CSS.matchAll(/^\s*--neon-[a-z-]+:\s*#([0-9a-f]{6})/gim)].map(
      (m) => m[1].toLowerCase(),
    );

    for (const hue of neonHues) {
      expect(
        hexes(defaultCss).has(hue),
        `#${hue} appears in both neon-terminal and default`,
      ).toBe(false);
    }
  });
});
