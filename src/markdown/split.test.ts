import { describe, expect, test } from "vitest";
import { Marked } from "marked";

import { FIRST_CHUNK_BYTES, MIN_SPLIT_BYTES, splitMarkdown } from "./split.ts";

/** The real parser: splitting is only correct relative to actual markdown rules. */
const marked = new Marked({ gfm: true, breaks: false });
const parse = (md: string): string => marked.parse(md) as string;

const normalize = (html: string): string => html.replace(/\s+/g, " ").trim();

/** Render chunks separately and joined, and compare. The invariant under test. */
function rendersIdentically(markdown: string, chunkBytes?: number): boolean {
  const chunks = [...splitMarkdown(markdown, parse, chunkBytes, chunkBytes)];
  const separate = normalize(chunks.map(parse).join(""));
  const whole = normalize(parse(markdown));
  return separate === whole;
}

/** Padding that always splits safely, to push a document over the size threshold. */
function padding(bytes: number): string {
  const block = "Filler paragraph with some words in it.\n\n";
  return block.repeat(Math.ceil(bytes / block.length));
}

/** A document larger than MIN_SPLIT_BYTES with `content` embedded in the middle. */
function large(content: string): string {
  const half = padding(MIN_SPLIT_BYTES);
  return `${half}\n${content}\n${half}`;
}

describe("splitMarkdown", () => {
  test("returns a single chunk for a short document", () => {
    // Short documents have no stall to fix, so splitting only adds risk.
    const markdown = "# Title\n\nSome prose.\n";
    expect([...splitMarkdown(markdown, parse)]).toEqual([markdown]);
  });

  test("splits a long document into several chunks", () => {
    const chunks = [...splitMarkdown(padding(MIN_SPLIT_BYTES * 4), parse)];
    expect(chunks.length).toBeGreaterThan(1);
  });

  test("chunks concatenate back to the original text", () => {
    // Nothing may be dropped or duplicated, whatever the boundaries. Holds exactly
    // for documents with no link reference definitions; when there are definitions
    // they're carried into every chunk, which is covered separately below.
    const markdown = padding(MIN_SPLIT_BYTES * 3);
    const chunks = [...splitMarkdown(markdown, parse)];
    expect(chunks.join("")).toBe(markdown);
  });

  test("carries definitions into chunks without losing source text", () => {
    // With definitions hoisted, chunks no longer concatenate to the original — but
    // the original text must still all be present, in order.
    const body = padding(MIN_SPLIT_BYTES * 2);
    const markdown = `Start [x][ref].\n\n${body}\n[ref]: https://example.test\n`;

    const chunks = [...splitMarkdown(markdown, parse)];
    // Strip the appended definitions block from each chunk before comparing.
    const stripped = chunks.map((chunk) =>
      chunk.replace(/\n\n\[ref\]: https:\/\/example\.test\n$/, ""),
    );

    expect(stripped.join("")).toBe(markdown);
  });

  test("respects the requested chunk size roughly", () => {
    const chunks = [...splitMarkdown(padding(MIN_SPLIT_BYTES * 4), parse, 16 * 1024, 16 * 1024)];
    const sizes = chunks.map((c) => c.length);
    // Boundaries move to stay safe, so this is a sanity range, not an exact bound.
    expect(Math.max(...sizes.slice(0, -1))).toBeLessThan(64 * 1024);
  });
});

describe("structural fidelity", () => {
  test("plain prose splits identically", () => {
    expect(rendersIdentically(padding(MIN_SPLIT_BYTES * 2))).toBe(true);
  });

  test("never splits inside a fenced code block", () => {
    // The worst failure mode: the remainder would be re-interpreted as markdown
    // rather than code.
    const fence = ["```ts", ...Array.from({ length: 400 }, (_, i) => `const v${i} = ${i};`), "```"].join("\n");
    expect(rendersIdentically(large(fence))).toBe(true);
  });

  test("handles a fence containing blank lines", () => {
    // Blank lines inside a fence are the trap: they look like safe boundaries.
    const fence = ["```ts", ...Array.from({ length: 200 }, (_, i) => `line ${i}\n`), "```"].join("\n");
    expect(rendersIdentically(large(fence))).toBe(true);
  });

  test("handles a fence containing a nested longer fence", () => {
    // ```` inside a ``` block is content, not a terminator.
    const fence = ["```md", "````", "not a fence", "````", "```"].join("\n");
    expect(rendersIdentically(large(fence))).toBe(true);
  });

  test("handles tilde fences", () => {
    const fence = ["~~~ts", ...Array.from({ length: 300 }, (_, i) => `x${i}`), "~~~"].join("\n");
    expect(rendersIdentically(large(fence))).toBe(true);
  });

  test("never splits a table between header and body", () => {
    // Measured failure: the body renders as literal `| 1 | 2 |` text.
    const rows = Array.from({ length: 400 }, (_, i) => `| ${i} | ${i * 2} |`).join("\n");
    const table = `| a | b |\n| - | - |\n${rows}`;
    expect(rendersIdentically(large(table))).toBe(true);
  });

  test("never splits a long list", () => {
    const list = Array.from({ length: 800 }, (_, i) => `- item ${i}`).join("\n");
    expect(rendersIdentically(large(list))).toBe(true);
  });

  test("handles adjacent lists", () => {
    // The unanticipated case: markdown treats blank-line-separated consecutive
    // lists as one *loose* list, so splitting between them changes both.
    const lists = Array.from({ length: 200 }, (_, i) => `- a${i}\n- b${i}\n`).join("\n");
    expect(rendersIdentically(large(lists))).toBe(true);
  });

  test("handles a long blockquote", () => {
    const quote = Array.from({ length: 400 }, (_, i) => `> quoted line ${i}`).join("\n");
    expect(rendersIdentically(large(quote))).toBe(true);
  });

  test("handles headings and prose", () => {
    const sections = Array.from(
      { length: 400 },
      (_, i) => `## Section ${i}\n\nProse for ${i}.\n`,
    ).join("\n");
    expect(rendersIdentically(sections)).toBe(true);
  });

  test("handles a mixed document at several chunk sizes", () => {
    // The real-world shape, and varying the size moves boundaries onto different
    // constructs — which is where a naive splitter breaks.
    const mixed = Array.from(
      { length: 300 },
      (_, i) =>
        `## Section ${i}\n\nProse with **bold** and \`code\`.\n\n` +
        `- one\n- two\n\n\`\`\`ts\nconst v${i} = ${i};\n\`\`\`\n\n` +
        `| a | b |\n| - | - |\n| ${i} | ${i * 2} |\n`,
    ).join("\n");

    for (const size of [8 * 1024, 16 * 1024, 32 * 1024, 64 * 1024]) {
      expect(rendersIdentically(mixed, size), `chunk size ${size}`).toBe(true);
    }
  });

  test("handles a document that is one enormous code block", () => {
    // No valid boundary exists, so this must yield one chunk rather than a corrupt
    // split. Slow, but correct.
    const fence = ["```ts", ...Array.from({ length: 4000 }, (_, i) => `const v${i} = ${i};`), "```"].join("\n");
    const chunks = [...splitMarkdown(fence, parse)];
    expect(chunks).toHaveLength(1);
    expect(rendersIdentically(fence)).toBe(true);
  });

  test("resolves reference links whose definition lands in a later chunk", () => {
    // Definitions apply document-wide but chunks render in isolation, so without
    // carrying them into every chunk `[text][ref]` renders as literal text.
    // Verified directly: marked produces `<p>See [the docs][ref].</p>` when split.
    const body = padding(MIN_SPLIT_BYTES * 2);
    const markdown = `See [the docs][ref].\n\n${body}\n[ref]: https://example.test\n`;

    const chunks = [...splitMarkdown(markdown, parse)];
    expect(chunks.length).toBeGreaterThan(1);

    // The reference must resolve in the chunk that *uses* it, not just the one that
    // defines it.
    expect(parse(chunks[0])).toContain('href="https://example.test"');
  });

  test("ignores definition-shaped lines inside code fences", () => {
    // `[ref]: url` inside a fence is code, not a definition, and hoisting it would
    // inject a stray link definition into every chunk.
    const fence = ["```", "[fake]: https://nope.test", "```"].join("\n");
    const markdown = large(fence);

    for (const chunk of [...splitMarkdown(markdown, parse)]) {
      expect(chunk).not.toMatch(/\n\[fake\]: https:\/\/nope\.test\n$/);
    }
  });

  test("does not append a definitions block when there are none", () => {
    // Most documents have no reference definitions; they shouldn't gain trailing
    // whitespace for nothing.
    const markdown = padding(MIN_SPLIT_BYTES * 2);
    const chunks = [...splitMarkdown(markdown, parse)];
    expect(chunks.join("")).toBe(markdown);
  });
});

describe("defaults", () => {
  test("the first chunk is smaller than the split threshold", () => {
    // Otherwise a document just over the threshold would never actually split.
    expect(FIRST_CHUNK_BYTES).toBeLessThan(MIN_SPLIT_BYTES);
  });
});
