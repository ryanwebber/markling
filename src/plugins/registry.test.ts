import { describe, expect, test } from "vitest";

import { createPluginRegistry } from "./registry.ts";
import type { ContentPlugin } from "./types.ts";

/** A plugin that records nothing and renders nothing; only its claim matters here. */
function fake(id: string, claim: ContentPlugin["claim"]): ContentPlugin {
  return { id, claim, render: () => { throw new Error("not called"); } };
}

const MERMAID = fake("mermaid", { fences: ["mermaid"] });
const LATEX = fake("latex", {
  delimiters: [
    { open: "$$", close: "$$", display: "block" },
    { open: "$", close: "$", display: "inline" },
  ],
});

describe("fence claims", () => {
  test("routes a fence language to its plugin", () => {
    const registry = createPluginRegistry();
    registry.register(MERMAID);

    expect(registry.forFence("mermaid")).toBe(MERMAID);
  });

  test("returns null for an unclaimed language", () => {
    // The overwhelmingly common case: ordinary code blocks must be left alone.
    const registry = createPluginRegistry();
    registry.register(MERMAID);

    expect(registry.forFence("ts")).toBeNull();
  });

  test("the first registration of a language wins", () => {
    // So a plugin loaded later can't silently take over a built-in's content type.
    const registry = createPluginRegistry();
    const other = fake("other", { fences: ["mermaid"] });
    registry.register(MERMAID);
    registry.register(other);

    expect(registry.forFence("mermaid")).toBe(MERMAID);
  });

  test("ignores a duplicate id", () => {
    // Registering twice would render every match twice.
    const registry = createPluginRegistry();
    registry.register(MERMAID);
    registry.register(fake("mermaid", { fences: ["other"] }));

    expect(registry.plugins).toHaveLength(1);
  });
});

describe("delimiter scanning", () => {
  const registry = createPluginRegistry();
  registry.register(LATEX);

  test("finds a block delimiter", () => {
    const hits = registry.findDelimiters("before $$E = mc^2$$ after");

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "E = mc^2", display: "block" });
  });

  test("finds an inline delimiter", () => {
    const hits = registry.findDelimiters("the value $x$ here");

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "x", display: "inline" });
  });

  test("prefers the longer opener", () => {
    // The bug this guards: scanning in registration order lets `$` claim the first
    // character of `$$x$$`, matching an empty span and leaving stray dollars behind.
    const hits = registry.findDelimiters("$$x$$");

    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ source: "x", display: "block" });
  });

  test("reports offsets that bracket the delimiters", () => {
    // The host slices text nodes with these, so they must cover the markers too —
    // otherwise the dollars stay visible beside the rendered maths.
    const text = "a $x$ b";
    const [hit] = registry.findDelimiters(text);

    expect(text.slice(hit.start, hit.end)).toBe("$x$");
  });

  test("finds several matches in one string", () => {
    const hits = registry.findDelimiters("$a$ and $b$ and $c$");

    expect(hits.map((h) => h.source)).toEqual(["a", "b", "c"]);
  });

  test("does not let matches overlap", () => {
    // Resuming mid-match would reconsider a `$` that already closed a span.
    const hits = registry.findDelimiters("$a$$b$");

    for (let i = 1; i < hits.length; i += 1) {
      expect(hits[i].start).toBeGreaterThanOrEqual(hits[i - 1].end);
    }
  });

  test("leaves an unclosed opener alone", () => {
    // A lone dollar is a currency amount, not maths. Claiming it would swallow the rest
    // of the paragraph.
    expect(registry.findDelimiters("costs $5 to make")).toEqual([]);
  });

  test("ignores empty content", () => {
    expect(registry.findDelimiters("$$$$")).toEqual([]);
  });

  test("finds nothing in ordinary prose", () => {
    expect(registry.findDelimiters("no maths at all here")).toEqual([]);
  });

  test("hasDelimiters is false with only fence plugins", () => {
    // Lets the host skip the text walk entirely, which is the expensive part.
    const fences = createPluginRegistry();
    fences.register(MERMAID);

    expect(fences.hasDelimiters).toBe(false);
  });

  test("hasDelimiters is true once a delimiter plugin registers", () => {
    expect(registry.hasDelimiters).toBe(true);
  });
});

describe("delimiterOpeners", () => {
  // The host scans every text node against these, so what's in the list decides how much
  // work a document with no maths in it does.
  test("is empty for a fence-only registry", () => {
    const fences = createPluginRegistry();
    fences.register(MERMAID);

    expect(fences.delimiterOpeners).toEqual([]);
  });

  test("keeps only the shortest distinct prefixes", () => {
    // `$$` starts with `$`, so scanning for `$` already catches it. Keeping both would
    // double the pre-filter's work for no additional rejections.
    const registry = createPluginRegistry();
    registry.register(LATEX);

    expect(registry.delimiterOpeners).toEqual(["$"]);
  });

  test("keeps genuinely different openers", () => {
    const registry = createPluginRegistry();
    registry.register(
      fake("multi", {
        delimiters: [
          { open: "$", close: "$", display: "inline" },
          { open: "\\(", close: "\\)", display: "inline" },
        ],
      }),
    );

    expect([...registry.delimiterOpeners].sort()).toEqual(["$", "\\("]);
  });

  test("dedupes an opener claimed by two plugins", () => {
    const registry = createPluginRegistry();
    registry.register(
      fake("a", { delimiters: [{ open: "$", close: "$", display: "inline" }] }),
    );
    registry.register(
      fake("b", { delimiters: [{ open: "$", close: "$", display: "block" }] }),
    );

    expect(registry.delimiterOpeners).toEqual(["$"]);
  });
});
