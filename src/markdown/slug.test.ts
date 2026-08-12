import { describe, expect, test } from "vitest";

import { createSlugger, elementIdForFragment, ID_PREFIX, slugify } from "./slug.ts";

describe("slugify", () => {
  test("lowercases and dashes spaces", () => {
    expect(slugify("A Section")).toBe("a-section");
  });

  test("drops punctuation", () => {
    expect(slugify("What's new? (v2)")).toBe("whats-new-v2");
  });

  test("decodes the entities marked emits", () => {
    // `marked` escapes `'` to `&#39;`; slugging that literally leaves digits
    // behind and produces `what39s-new`.
    expect(slugify("What&#39;s new")).toBe("whats-new");
    expect(slugify("A &amp; B")).toBe("a-b");
  });

  test("collapses runs of dashes left by dropped punctuation", () => {
    expect(slugify("a -- b")).toBe("a-b");
    expect(slugify("a / b")).toBe("a-b");
  });

  test("trims leading and trailing dashes", () => {
    expect(slugify("...leading")).toBe("leading");
    expect(slugify("trailing!!!")).toBe("trailing");
  });

  test("collapses runs of whitespace", () => {
    expect(slugify("a   b")).toBe("a-b");
  });

  test("preserves non-Latin characters", () => {
    // A naive [^a-z0-9] filter would empty these, so every non-Latin heading
    // would share one fallback id and links would all jump to the first.
    expect(slugify("日本語")).toBe("日本語");
    expect(slugify("Ünïcödé")).toBe("ünïcödé");
  });

  test("preserves digits", () => {
    expect(slugify("Chapter 12")).toBe("chapter-12");
  });

  test("returns empty for text with nothing sluggable", () => {
    // The caller substitutes a fallback; slugify itself reports honestly.
    expect(slugify("***")).toBe("");
    expect(slugify("")).toBe("");
  });
});

describe("createSlugger", () => {
  test("returns the plain slug for a first occurrence", () => {
    expect(createSlugger()("Notes")).toBe("notes");
  });

  test("suffixes duplicates so ids stay unique", () => {
    // Duplicate ids would make every link jump to the first heading.
    const slug = createSlugger();
    expect(slug("Notes")).toBe("notes");
    expect(slug("Notes")).toBe("notes-1");
    expect(slug("Notes")).toBe("notes-2");
  });

  test("treats headings that slug alike as duplicates", () => {
    const slug = createSlugger();
    expect(slug("A Section")).toBe("a-section");
    expect(slug("a section!")).toBe("a-section-1");
  });

  test("counts per slug, not globally", () => {
    const slug = createSlugger();
    slug("Notes");
    expect(slug("Other")).toBe("other");
  });

  test("substitutes a fallback for unsluggable headings", () => {
    const slug = createSlugger();
    expect(slug("***")).toBe("section");
    expect(slug("###")).toBe("section-1");
  });

  test("instances are independent", () => {
    // One slugger per document: sharing across renders would suffix every
    // heading on a hot reload and break links that previously resolved.
    expect(createSlugger()("Notes")).toBe("notes");
    expect(createSlugger()("Notes")).toBe("notes");
  });
});

describe("elementIdForFragment", () => {
  test("applies the clobbering-guard prefix", () => {
    expect(elementIdForFragment("a-section")).toBe(`${ID_PREFIX}a-section`);
  });

  test("does not double-prefix an already-prefixed fragment", () => {
    // A document author may have written the prefixed form by hand.
    expect(elementIdForFragment(`${ID_PREFIX}a-section`)).toBe(
      `${ID_PREFIX}a-section`,
    );
  });

  test("percent-decodes a fragment", () => {
    expect(elementIdForFragment("a%20section")).toBe(`${ID_PREFIX}a section`);
  });

  test("tolerates a malformed escape rather than throwing", () => {
    // A stray `%` in a heading shouldn't break navigation.
    expect(elementIdForFragment("100%")).toBe(`${ID_PREFIX}100%`);
  });

  test("handles a non-Latin fragment", () => {
    expect(elementIdForFragment("日本語")).toBe(`${ID_PREFIX}日本語`);
  });
});
