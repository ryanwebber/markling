import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

import { __test, EXPOSED_TOKENS } from "./plugin-theme.ts";

const { isDark } = __test;

// Plain relative path rather than `import.meta.url`: vitest runs from the project root, and
// under jsdom that URL resolves to http, which readFileSync rejects.
const tokensCss = readFileSync("src/styles/tokens.css", "utf8");

describe("exposed tokens", () => {
  // The plugin API promises these names resolve to real values. A token renamed in
  // tokens.css would otherwise silently start handing plugins empty strings — and mermaid
  // derives its whole palette from them, so diagrams would go transparent rather than
  // error.
  for (const [name, property] of Object.entries(EXPOSED_TOKENS)) {
    test(`${name} maps to a token that exists`, () => {
      expect(tokensCss).toContain(`${property}:`);
    });
  }
});

describe("isDark", () => {
  test("recognises the default light background", () => {
    expect(isDark("#fdfdfc")).toBe(false);
  });

  test("recognises a dark background", () => {
    expect(isDark("#1b1b19")).toBe(true);
  });

  test("reads the rgb() form getComputedStyle returns", () => {
    // Browsers normalise colours to `rgb(...)`, so this is the form that actually arrives —
    // handling only hex would misclassify every theme.
    expect(isDark("rgb(27, 27, 25)")).toBe(true);
    expect(isDark("rgb(253, 253, 252)")).toBe(false);
  });

  test("reads rgba()", () => {
    expect(isDark("rgba(27, 27, 25, 1)")).toBe(true);
  });

  test("weights green over blue", () => {
    // A plain channel average calls saturated blue light and yellow dark, which is backwards.
    // Perceived luminance gets both right.
    expect(isDark("#0000ff")).toBe(true);
    expect(isDark("#ffff00")).toBe(false);
  });

  test("tolerates surrounding whitespace", () => {
    // `getPropertyValue` returns a leading space for many declarations.
    expect(isDark(" #1b1b19 ")).toBe(true);
  });

  test("falls back to light for an unparseable value", () => {
    // Better to assume the app default than to flip every diagram to a dark palette on an
    // unexpected colour format.
    expect(isDark("")).toBe(false);
    expect(isDark("color-mix(in srgb, red, blue)")).toBe(false);
  });
});
