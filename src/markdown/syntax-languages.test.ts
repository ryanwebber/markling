/**
 * Language resolution.
 *
 * The interesting failure here is silent: a fence spelling that doesn't resolve produces a
 * code block with no colours and no error, which looks like "highlighting is broken" rather
 * than "that alias is missing". So the alias table is worth asserting directly, and the two
 * tables are worth checking against each other — an alias pointing at a language we can't
 * load would be exactly that silent failure.
 *
 * No DOM here: this file is pure string work, which is why it's separate from
 * `highlight.ts`.
 */

import { describe, expect, test } from "vitest";

import { ALIASES, LANGUAGES, resolveLanguage } from "./syntax-languages.ts";

describe("resolveLanguage", () => {
  test("resolves a canonical name to itself", () => {
    expect(resolveLanguage("rust")).toBe("rust");
    expect(resolveLanguage("python")).toBe("python");
    expect(resolveLanguage("typescript")).toBe("typescript");
  });

  test("resolves the aliases writers actually type", () => {
    // These are the spellings people write in a fence, and each one failing would look
    // like the feature not working for that language.
    expect(resolveLanguage("js")).toBe("javascript");
    expect(resolveLanguage("ts")).toBe("typescript");
    expect(resolveLanguage("py")).toBe("python");
    expect(resolveLanguage("rs")).toBe("rust");
    expect(resolveLanguage("sh")).toBe("bash");
    expect(resolveLanguage("yml")).toBe("yaml");
    expect(resolveLanguage("html")).toBe("xml");
  });

  test("is case-insensitive", () => {
    // ```JSON and ```Python are common, especially pasted from other docs.
    expect(resolveLanguage("JSON")).toBe("json");
    expect(resolveLanguage("Python")).toBe("python");
    expect(resolveLanguage("TypeScript")).toBe("typescript");
  });

  test("tolerates surrounding whitespace", () => {
    expect(resolveLanguage("  rust  ")).toBe("rust");
  });

  test("resolves aliases containing punctuation", () => {
    // `c++` and `c#` reach us through the fence regex, so the table has to carry them —
    // and a regex that dropped the punctuation would silently resolve `c++` to `c`.
    expect(resolveLanguage("c++")).toBe("cpp");
    expect(resolveLanguage("c#")).toBe("csharp");
    expect(resolveLanguage("obj-c")).toBe("objectivec");
  });

  test("maps toml onto the ini grammar", () => {
    // highlight.js ships no separate TOML grammar; INI is correct for nearly all of it.
    expect(resolveLanguage("toml")).toBe("ini");
  });

  test("returns null for an unknown language", () => {
    // Null means "leave the block alone", which is a supported outcome rather than an
    // error — the fence still renders as readable monospace.
    expect(resolveLanguage("brainfuck")).toBeNull();
    expect(resolveLanguage("not-a-language")).toBeNull();
  });

  test("returns null for an absent language", () => {
    // A bare ``` fence. Guessing with `highlightAuto` was the alternative and gets short
    // blocks confidently wrong.
    expect(resolveLanguage("")).toBeNull();
    expect(resolveLanguage("   ")).toBeNull();
  });
});

describe("language tables", () => {
  test("every alias points at a loadable language", () => {
    // A typo here would be invisible: the alias would resolve, the import would fail at
    // runtime, and the block would stay plain with only a console error.
    for (const [alias, canonical] of Object.entries(ALIASES)) {
      expect(LANGUAGES, `alias "${alias}" → "${canonical}"`).toHaveProperty(canonical);
    }
  });

  test("no alias shadows a canonical name", () => {
    // `resolveLanguage` checks LANGUAGES first, so such an entry would be dead code that
    // reads as though it does something.
    for (const alias of Object.keys(ALIASES)) {
      expect(LANGUAGES, `alias "${alias}" duplicates a canonical name`).not.toHaveProperty(
        alias,
      );
    }
  });

  test("aliases are declared in lowercase", () => {
    // `resolveLanguage` lowercases its input before the lookup, so an uppercase key could
    // never match.
    for (const alias of Object.keys(ALIASES)) {
      expect(alias).toBe(alias.toLowerCase());
    }
  });

  test("covers the languages a notes folder actually contains", () => {
    // A regression guard on the promise of "all major languages by default": removing one
    // of these to trim the table would quietly drop support.
    for (const name of [
      "javascript",
      "typescript",
      "python",
      "rust",
      "go",
      "java",
      "c",
      "cpp",
      "csharp",
      "swift",
      "kotlin",
      "ruby",
      "php",
      "bash",
      "sql",
      "json",
      "yaml",
      "xml",
      "css",
      "diff",
      "markdown",
      "dockerfile",
    ]) {
      expect(LANGUAGES).toHaveProperty(name);
    }
  });
});
