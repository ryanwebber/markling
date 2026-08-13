/**
 * The syntax palette's wiring.
 *
 * Highlighting spans three files that have to agree, and every way they can disagree fails
 * *silently* — a code block that renders in body-text colour looks like "highlighting didn't
 * run" rather than "a token name is misspelled". Nothing in the node suite can compute a
 * colour, so these tests check the agreement instead:
 *
 *   - every `--mk-syntax-*` role that `markdown.css` references is defined in `tokens.css`
 *   - every role is *derived* from a theme token, not an absolute colour
 *   - the classes highlight.js actually emits are all mapped to some role
 *
 * The third is the one most likely to rot: highlight.js adding or renaming a scope is a
 * silent visual regression, so the emitted classes are taken from real highlighter output
 * rather than a hardcoded list.
 */

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

// Plain relative paths, matching `plugin-theme.test.ts`: vitest runs from the project root.
const tokensCss = readFileSync("src/styles/tokens.css", "utf8");
const markdownCss = readFileSync("src/styles/markdown.css", "utf8");

/** Every `--mk-syntax-*` name referenced via `var()` in the article stylesheet. */
const referenced = new Set(
  [...markdownCss.matchAll(/var\((--mk-syntax-[\w-]+)\)/g)].map((m) => m[1]),
);

/** Every `--mk-syntax-*` name declared in the token sheet. */
const declared = new Set(
  [...tokensCss.matchAll(/(--mk-syntax-[\w-]+)\s*:/g)].map((m) => m[1]),
);

describe("syntax tokens", () => {
  test("the stylesheet references at least the seven roles", () => {
    // A guard on the guard: if the regex above ever stopped matching, every test below
    // would pass vacuously.
    expect(referenced.size).toBeGreaterThanOrEqual(7);
  });

  test("every referenced role is declared", () => {
    // An undeclared `var()` resolves to nothing, so the span inherits body text — which
    // reads as highlighting silently not working.
    for (const name of referenced) {
      expect([...declared], `${name} is used in markdown.css`).toContain(name);
    }
  });

  test("every declared role is used", () => {
    // The reverse: a role nothing consumes is a token a theme author would reasonably
    // expect to have an effect.
    for (const name of declared) {
      // The lightness step is an input to another role rather than a colour of its own.
      if (name === "--mk-syntax-lift") continue;
      expect([...referenced], `${name} is declared in tokens.css`).toContain(name);
    }
  });

  test("no role is an absolute colour", () => {
    // The reason highlighting works in all twelve bundled themes without editing any of
    // them. Several themes (gruvbox-dark, neon-terminal) set a dark palette directly at
    // `:root` with no `prefers-color-scheme` block, so a hex literal here would paint
    // light syntax colours onto their dark background. Deriving cannot get that wrong.
    const declarations = [
      ...tokensCss.matchAll(/--mk-syntax-[\w-]+\s*:\s*([^;]+);/g),
    ];
    expect(declarations.length).toBeGreaterThan(0);

    for (const [, value] of declarations) {
      // `--mk-syntax-lift` is a number, not a colour.
      if (/^-?[\d.]+$/.test(value.trim())) continue;
      expect(value, "syntax roles must derive from theme tokens").toMatch(
        /var\(--mk-color-/,
      );
      expect(value, "syntax roles must not hardcode a colour").not.toMatch(/#[0-9a-f]{3,8}/i);
    }
  });

  test("the lightness step is defined for both schemes", () => {
    // One value would make the `function` role step the wrong way in one of them, which
    // measured as the weakest contrast of any role (3.0:1 on sepia).
    const lifts = [...tokensCss.matchAll(/--mk-syntax-lift\s*:\s*(-?[\d.]+)/g)].map((m) =>
      Number(m[1]),
    );
    expect(lifts).toHaveLength(2);
    // Opposite directions: away from the background in each scheme.
    expect(Math.min(...lifts)).toBeLessThan(0);
    expect(Math.max(...lifts)).toBeGreaterThan(0);
  });

  test("the relative-colour upgrade is behind @supports", () => {
    // Relative colour syntax is the whole hue-rotation palette. Unguarded, an engine that
    // couldn't parse it would drop the declarations and leave code blocks in body text —
    // the silent failure this file exists to prevent.
    expect(tokensCss).toMatch(/@supports\s*\(color:\s*oklch\(from/);
  });
});

describe("highlight.js class coverage", () => {
  test("every class the highlighter emits is styled", async () => {
    // Taken from real output rather than a fixed list, so a highlight.js upgrade that
    // introduces or renames a scope fails here instead of shipping as unstyled code.
    const hljs = (await import("highlight.js/lib/core")).default;

    const samples: [string, () => Promise<{ default: unknown }>, string][] = [
      [
        "typescript",
        () => import("highlight.js/lib/languages/typescript"),
        'export class A<T> { /** doc */\n  #x = 1;\n  m(p: string): void { const s = `t ${p}`; }\n}',
      ],
      [
        "python",
        () => import("highlight.js/lib/languages/python"),
        'import os\n\nclass C:\n  """doc"""\n  def m(self, x=1): return f"{x}" % os.name',
      ],
      [
        "css",
        () => import("highlight.js/lib/languages/css"),
        "a#id.cls[attr]:hover { color: #fff; margin: 1px !important; }",
      ],
      [
        "diff",
        () => import("highlight.js/lib/languages/diff"),
        "--- a\n+++ b\n@@ -1 +1 @@\n-old\n+new",
      ],
      [
        "bash",
        () => import("highlight.js/lib/languages/bash"),
        'if [ "$x" -eq 1 ]; then echo "hi" # c\nfi',
      ],
      [
        "markdown",
        () => import("highlight.js/lib/languages/markdown"),
        "# H\n\n**b** and *i* and [l](u)\n\n- item",
      ],
      [
        "xml",
        () => import("highlight.js/lib/languages/xml"),
        '<!-- c --><a href="u">t</a>',
      ],
    ];

    const emitted = new Set<string>();
    for (const [name, load, source] of samples) {
      hljs.registerLanguage(name, (await load()).default as never);
      const { value } = hljs.highlight(source, { language: name, ignoreIllegals: true });
      for (const [, classes] of value.matchAll(/class="([^"]+)"/g)) {
        // A tiered scope emits two classes (`hljs-title function_`); the `hljs-`-prefixed
        // one is what the stylesheet matches.
        for (const cls of classes.split(/\s+/)) {
          if (cls.startsWith("hljs-")) emitted.add(cls);
        }
      }
    }

    // Guard against the sample set silently producing nothing.
    expect(emitted.size).toBeGreaterThan(10);

    const unstyled = [...emitted].filter((cls) => !markdownCss.includes(`.${cls}`));
    expect(unstyled, "unstyled highlight.js classes — add them to a role").toEqual([]);
  });
});
