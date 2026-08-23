/**
 * Outline extraction.
 *
 * @vitest-environment jsdom
 *
 * Most of these run the **real renderer** rather than hand-written HTML. That's
 * deliberate: the point of reading the DOM is to get the ids the renderer and
 * DOMPurify actually produce, so a test asserting against markup I typed myself would
 * verify my assumptions instead of the pipeline's behaviour.
 */
import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

import { createMarkedRenderer, type Sanitizer } from "../markdown/marked-renderer.ts";
import { ID_PREFIX } from "../markdown/slug.ts";
import { ancestorTrails, extractOutline, TRAIL_SEPARATOR } from "./outline.ts";

/** Render markdown the way the app does, and return the mounted article. */
async function article(markdown: string): Promise<Element> {
  const { window } = new JSDOM("");
  const renderer = createMarkedRenderer({
    sanitizer: createDOMPurify(
      window as unknown as Window & typeof globalThis,
    ) as unknown as Sanitizer,
  });

  const html = await renderer.render(markdown, { path: "/w/a.md" });
  const host = document.createElement("div");
  host.className = "mk-article";
  host.innerHTML = html;
  return host;
}

/** Outline of rendered markdown. */
async function outlineOf(markdown: string) {
  return extractOutline(await article(markdown));
}

describe("extractOutline", () => {
  test("lists headings in document order", async () => {
    const entries = await outlineOf("# One\n\ntext\n\n## Two\n\n### Three\n");

    expect(entries.map((e) => e.text)).toEqual(["One", "Two", "Three"]);
  });

  test("records the tag level", async () => {
    const entries = await outlineOf("# One\n\n## Two\n\n#### Four\n");

    expect(entries.map((e) => e.level)).toEqual([1, 2, 4]);
  });

  test("carries the id the renderer actually emitted", async () => {
    // Including DOMPurify's clobbering-guard prefix. Without it the id wouldn't match
    // anything in the page, and every jump would silently do nothing.
    const entries = await outlineOf("# A Section\n");

    expect(entries[0].id).toBe(`${ID_PREFIX}a-section`);
  });

  test("preserves the slugger's collision suffix", async () => {
    // Two headings with the same text get `notes` and `notes-1`. This is the case that
    // makes re-deriving slugs here dangerous: a second implementation would have to
    // reproduce the counter exactly.
    const entries = await outlineOf("## Notes\n\n## Notes\n\n## Notes\n");

    expect(entries.map((e) => e.id)).toEqual([
      `${ID_PREFIX}notes`,
      `${ID_PREFIX}notes-1`,
      `${ID_PREFIX}notes-2`,
    ]);
  });

  test("takes the words out of a heading containing markup", async () => {
    // The jump list wants text, not `<code>` tags.
    const entries = await outlineOf("## The `render` method\n");

    expect(entries[0].text).toBe("The render method");
  });

  test("decodes entities in heading text", async () => {
    // `marked` escapes an apostrophe to `&#39;`, which would otherwise show literally.
    const entries = await outlineOf("## What's new\n");

    expect(entries[0].text).toBe("What's new");
  });

  test("finds a heading written as raw HTML", async () => {
    // Reading the DOM picks these up for free. They only appear if the sanitizer kept
    // the id, which it does — `id` is in `ADD_ATTR`.
    const entries = await outlineOf('<h2 id="manual">Manual</h2>\n');

    expect(entries.map((e) => e.text)).toContain("Manual");
  });

  test("is empty for a document with no headings", async () => {
    expect(await outlineOf("Just a paragraph.\n\n- and a list\n")).toEqual([]);
  });

  test("is empty for a null root", () => {
    // The article may not be mounted yet; the caller shouldn't have to branch.
    expect(extractOutline(null)).toEqual([]);
  });
});

describe("depth normalization", () => {
  test("the shallowest heading is depth 0", async () => {
    const entries = await outlineOf("# One\n\n## Two\n\n### Three\n");

    expect(entries.map((e) => e.depth)).toEqual([0, 1, 2]);
  });

  test("a document starting at h2 is not indented", async () => {
    // Common: the `#` is the filename, so the document's own top level is `##`.
    // Indenting by tag name would push every row one step right for no reason.
    const entries = await outlineOf("## Two\n\n### Three\n");

    expect(entries.map((e) => e.depth)).toEqual([0, 1]);
    // The tag level is still reported truthfully.
    expect(entries.map((e) => e.level)).toEqual([2, 3]);
  });

  test("a document of one heading level is flat", async () => {
    const entries = await outlineOf("### A\n\n### B\n\n### C\n");

    expect(entries.map((e) => e.depth)).toEqual([0, 0, 0]);
  });

  test("a skipped level still steps by its real distance", async () => {
    // `#` then `###` is a two-step jump. Collapsing it to one would misreport the
    // document's structure; the outline shows what's written, not what's tidy.
    const entries = await outlineOf("# One\n\n### Three\n");

    expect(entries.map((e) => e.depth)).toEqual([0, 2]);
  });

  test("depth is relative to the document, not to the first heading", async () => {
    // The first heading here is `##` but a shallower `#` appears later, so `#` is
    // depth 0 and `##` is depth 1 — using the *first* heading as the baseline would
    // give the later `#` a negative depth.
    const entries = await outlineOf("## Second\n\n# First\n");

    expect(entries.map((e) => e.depth)).toEqual([1, 0]);
  });
});

describe("jumping to a heading", () => {
  // Read from the sheet rather than a mounted document: jsdom applies no stylesheet and
  // computes no layout, so `getComputedStyle` would report an empty string here and the
  // assertion would pass against a deleted rule. Same approach as the tokens drift
  // guard in `plugin-theme.test.ts`.
  const markdownCss = readFileSync("src/styles/markdown.css", "utf8");

  test("headings reserve space above themselves when scrolled to", () => {
    // Without this, `scrollIntoView` puts the heading text against the very first
    // visible pixel and the document reads as though it were cut off above.
    //
    // It lives in CSS rather than JS deliberately: the browser honours
    // `scroll-margin-top` for its own scrolling, so the outline's jump list *and*
    // in-document anchor links both get the offset without either computing one. A
    // JS offset would have to be duplicated per caller.
    expect(markdownCss).toMatch(/scroll-margin-top:\s*[^0]/);
  });

  test("the offset applies to every heading level", () => {
    // Declared inside the shared `h1…h6` block, so an `h3` jumped to from the outline
    // is spaced like an `h1`. A rule that only covered `h1` would look correct on the
    // document title and broken everywhere else.
    const block = /\.mk-article h1,[\s\S]*?scroll-margin-top[\s\S]*?\}/.exec(markdownCss);

    expect(block).not.toBeNull();
    for (const level of ["h2", "h3", "h4", "h5", "h6"]) {
      expect(block?.[0]).toContain(`.mk-article ${level}`);
    }
  });
});

describe("edge cases", () => {
  test("skips a heading with no id", () => {
    // Nothing to navigate to. A row that does nothing when clicked is worse than an
    // absent one. Hand-written HTML rather than rendered, since the renderer always
    // assigns ids.
    const host = document.createElement("div");
    host.innerHTML = '<h1>No id</h1><h2 id="real">Real</h2>';

    expect(extractOutline(host).map((e) => e.text)).toEqual(["Real"]);
  });

  test("skips an empty heading", () => {
    // `##` alone renders an id'd but textless heading; a blank row is not a jump
    // target anyone can read.
    const host = document.createElement("div");
    host.innerHTML = '<h2 id="blank"></h2><h2 id="real">Real</h2>';

    expect(extractOutline(host).map((e) => e.text)).toEqual(["Real"]);
  });

  test("collapses whitespace in a wrapped heading", () => {
    const host = document.createElement("div");
    host.innerHTML = '<h2 id="a">A  heading\n   that wrapped</h2>';

    expect(extractOutline(host)[0].text).toBe("A heading that wrapped");
  });

  test("finds headings nested inside other elements", async () => {
    // A heading inside a blockquote is still a heading, and still has an id.
    const entries = await outlineOf("> ## Quoted\n");

    expect(entries.map((e) => e.text)).toContain("Quoted");
  });

  test("handles a document of only punctuation headings", async () => {
    // The slugger falls back to "section" for a heading that slugs to nothing, so
    // these are still navigable rather than being dropped.
    const entries = await outlineOf("## ...\n\n## ???\n");

    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.id !== "")).toBe(true);
  });
});

describe("ancestorTrails", () => {
  /** Trails of rendered markdown, which is what the palette shows. */
  async function trailsOf(markdown: string): Promise<string[]> {
    return ancestorTrails(await outlineOf(markdown));
  }

  test("a top-level heading has no ancestors", async () => {
    expect(await trailsOf("# One\n")).toEqual([""]);
  });

  test("names the chain above a nested heading", async () => {
    // This is what replaces indentation in a *ranked* list: the parent of a match
    // generally isn't in the list, so there's nothing to indent against.
    const trails = await trailsOf("# Guide\n\n## Install\n\n### macOS\n");

    expect(trails).toEqual([
      "",
      "Guide",
      `Guide${TRAIL_SEPARATOR}Install`,
    ]);
  });

  test("same-level headings are siblings, not a chain", async () => {
    // The `>=` in the pop condition. With `>`, each `##` would nest under the previous
    // one and the trail would grow without bound down a flat document.
    const trails = await trailsOf("# Top\n\n## A\n\n## B\n\n## C\n");

    expect(trails).toEqual(["", "Top", "Top", "Top"]);
  });

  test("a deeper heading closes back to its real parent", async () => {
    const trails = await trailsOf("# Top\n\n## A\n\n### Deep\n\n## B\n");

    expect(trails).toEqual([
      "",
      "Top",
      `Top${TRAIL_SEPARATOR}A`,
      // Back out to Top: the `###` is not an ancestor of the `##` that follows it.
      "Top",
    ]);
  });

  test("nests across a skipped level", async () => {
    // `#` then `###` are two steps apart, but one is unambiguously inside the other —
    // which is why nesting is decided by `level` rather than the normalized `depth`.
    const trails = await trailsOf("# Top\n\n### Deep\n");

    expect(trails).toEqual(["", "Top"]);
  });

  test("a document with no top-level heading still nests", async () => {
    // Common: the `#` is the filename, so the document starts at `##`. Depth is
    // normalized to 0 for those, but they're still parents of the `###`s beneath them.
    const trails = await trailsOf("## A\n\n### Under A\n");

    expect(trails).toEqual(["", "A"]);
  });

  test("a later shallower heading is nobody's descendant", async () => {
    // The case that breaks a naive stack keyed on depth: `##` appears first, then `#`.
    const trails = await trailsOf("## Second\n\n# First\n");

    expect(trails).toEqual(["", ""]);
  });

  test("returns one trail per entry, in order", async () => {
    // The palette pairs these with entries by index, so a length mismatch would
    // silently attach the wrong trail to every row after the discrepancy.
    const entries = await outlineOf("# A\n\n## B\n\n### C\n\n# D\n");

    expect(ancestorTrails(entries)).toHaveLength(entries.length);
  });

  test("is empty for an empty outline", () => {
    expect(ancestorTrails([])).toEqual([]);
  });
});
