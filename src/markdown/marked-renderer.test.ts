/**
 * Sanitization tests.
 *
 * This is the security boundary: markdown may contain arbitrary HTML, and files
 * arrive from Finder and drag-drop. `mk-content` passes the output straight to
 * `unsafeHTML`, so "markdown in, safe HTML out" is a contract these tests exist
 * to hold.
 *
 * jsdom is used as a *library* here (DOMPurify needs a window), not as the test
 * environment — everything else in the suite runs with no DOM at all.
 */

import { JSDOM } from "jsdom";
import createDOMPurify from "dompurify";
import { beforeEach, describe, expect, test } from "vitest";

import { createMarkedRenderer, type Sanitizer } from "./marked-renderer.ts";
import { elementIdForFragment } from "./slug.ts";
import type { ChunkInfo, MarkdownRenderer } from "./renderer.ts";

function createJsdomSanitizer(): Sanitizer {
  const { window } = new JSDOM("");
  return createDOMPurify(window as unknown as Window & typeof globalThis) as unknown as Sanitizer;
}

let renderer: MarkdownRenderer;

/** Rendering always happens in the context of a document's location. */
const AT = { path: "/w/guide/index.md" };

/** Render through the current renderer at the default location. */
const render = (markdown: string): Promise<string> => renderer.render(markdown, AT);

/** Render through a specific renderer, for instance-independence tests. */
const renderAt = (r: MarkdownRenderer, markdown: string): Promise<string> =>
  r.render(markdown, AT);

beforeEach(() => {
  // A fresh sanitizer per test: `addHook` mutates the instance, so sharing one
  // would accumulate duplicate hooks across tests.
  renderer = createMarkedRenderer({ sanitizer: createJsdomSanitizer() });
});

describe("markdown rendering", () => {
  test("renders headings", async () => {
    expect(await render("# Title")).toContain(">Title</h1>");
  });

  test("renders emphasis and inline code", async () => {
    const html = await render("**bold** and `code`");
    expect(html).toContain("<strong>bold</strong>");
    expect(html).toContain("<code>code</code>");
  });

  test("renders GFM tables", async () => {
    const html = await render("| a | b |\n| - | - |\n| 1 | 2 |");
    expect(html).toContain("<table>");
  });

  test("renders fenced code blocks", async () => {
    const html = await render("```ts\nconst x = 1;\n```");
    expect(html).toContain("<pre>");
    expect(html).toContain("const x = 1;");
  });

  test("does not convert single newlines to breaks", async () => {
    // `breaks: false` — markdown semantics, not chat semantics.
    expect(await render("one\ntwo")).not.toContain("<br>");
  });
});

describe("sanitization", () => {
  test("strips script tags", async () => {
    const html = await render("<script>alert(1)</script>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("alert(1)");
  });

  test("strips inline event handlers", async () => {
    const html = await render('<img src="x" onerror="alert(1)">');
    expect(html).not.toContain("onerror");
  });

  test("strips javascript: URLs", async () => {
    const html = await render('<a href="javascript:alert(1)">click</a>');
    expect(html).not.toContain("javascript:");
  });

  test("strips style tags, so a document cannot restyle the app", async () => {
    const html = await render("<style>body{display:none}</style>");
    expect(html).not.toContain("<style");
  });

  test("strips style attributes", async () => {
    const html = await render('<p style="color:red">text</p>');
    expect(html).not.toContain("style=");
  });

  test("strips form elements", async () => {
    const html = await render('<form><input name="x"></form>');
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<input");
  });

  test("strips iframes", async () => {
    const html = await render('<iframe src="https://evil.test"></iframe>');
    expect(html).not.toContain("<iframe");
  });

  test("keeps benign inline HTML", async () => {
    // Sanitizing must not mean gutting legitimate markdown-embedded HTML.
    const html = await render("<em>emphasis</em>");
    expect(html).toContain("<em>emphasis</em>");
  });

  test("keeps heading ids, namespaced against DOM clobbering", async () => {
    // `SANITIZE_NAMED_PROPS` rewrites `id` to `user-content-id`, which is what
    // stops `<a name="body">` from clobbering `document.body`. Link resolution
    // applies the same prefix — see `elementIdForFragment`.
    const html = await render('<h2 id="section">Section</h2>');
    expect(html).toContain('id="user-content-section"');
  });

  test("keeps images", async () => {
    const html = await render("![alt](./diagram.png)");
    expect(html).toContain("<img");
    expect(html).toContain('alt="alt"');
  });
});

describe("external link tagging", () => {
  test("tags http links for the shell to intercept", async () => {
    const html = await render("[link](https://tauri.app)");
    expect(html).toContain("data-external");
    expect(html).toContain('rel="noopener noreferrer"');
  });

  test("tags mailto links", async () => {
    const html = await render("[mail](mailto:a@b.test)");
    expect(html).toContain("data-external");
  });

  test("does not tag relative links, which resolve inside the workspace", async () => {
    const html = await render("[other](./other.md)");
    expect(html).not.toContain("data-external");
  });

  test("does not tag in-document anchors", async () => {
    const html = await render("[section](#section)");
    expect(html).not.toContain("data-external");
  });

  test("hooks are not duplicated across renderer instances", async () => {
    // The bug the injected sanitizer prevents: two renderers sharing a global
    // DOMPurify would install the hook twice.
    const sanitizer = createJsdomSanitizer();
    createMarkedRenderer({ sanitizer });
    const second = createMarkedRenderer({ sanitizer });

    const html = await renderAt(second, "[link](https://tauri.app)");
    expect(html.match(/data-external/g)).toHaveLength(1);
  });
});

describe("local asset resolution", () => {
  /** A renderer whose asset resolver is visible in the output. */
  function withResolver(): MarkdownRenderer {
    return createMarkedRenderer({
      sanitizer: createJsdomSanitizer(),
      resolveAsset: (path) => `asset://localhost${path}`,
    });
  }

  test("resolves a relative image against the document's directory", async () => {
    // The live bug this fixes: `![](./diagram.png)` rendered nothing, because a
    // bare relative path means nothing to the webview and file:// is CSP-blocked.
    const html = await withResolver().render("![d](./diagram.png)", AT);
    expect(html).toContain('src="asset://localhost/w/guide/diagram.png"');
  });

  test("resolves a bare relative image", async () => {
    const html = await withResolver().render("![d](diagram.png)", AT);
    expect(html).toContain('src="asset://localhost/w/guide/diagram.png"');
  });

  test("resolves a parent traversal", async () => {
    const html = await withResolver().render("![d](../assets/logo.png)", AT);
    expect(html).toContain('src="asset://localhost/w/assets/logo.png"');
  });

  test("resolves an absolute path unchanged", async () => {
    const html = await withResolver().render("![d](/elsewhere/logo.png)", AT);
    expect(html).toContain('src="asset://localhost/elsewhere/logo.png"');
  });

  test("leaves remote images alone", async () => {
    const html = await withResolver().render("![d](https://example.test/x.png)", AT);
    expect(html).toContain('src="https://example.test/x.png"');
  });

  test("leaves data URIs alone", async () => {
    // Rewriting an inline image into a filesystem path would break it.
    const html = await withResolver().render(
      '<img src="data:image/png;base64,iVBORw0=">',
      AT,
    );
    expect(html).toContain('src="data:image/png;base64,iVBORw0="');
  });

  test("resolves against the current document, not a previous one", async () => {
    // The path is set per-render; a stale value would resolve images against
    // whichever document rendered last.
    const r = withResolver();
    await r.render("![d](x.png)", { path: "/a/one.md" });
    const html = await r.render("![d](x.png)", { path: "/b/two.md" });

    expect(html).toContain('src="asset://localhost/b/x.png"');
  });

  test("without a resolver the path is left absolute", async () => {
    // The plain-browser dev loop has no asset protocol; identity is correct
    // there rather than a broken asset:// URL.
    const html = await render("![d](./diagram.png)");
    expect(html).toContain('src="/w/guide/diagram.png"');
  });

  test("an asset:// URL survives sanitization", async () => {
    // DOMPurify strips `asset:` as an unknown scheme by default, so this would
    // silently remove every local image on macOS even after the path rewriting
    // and the Tauri config are both correct.
    const renderer = createMarkedRenderer({
      sanitizer: createJsdomSanitizer(),
      resolveAsset: (path) => `asset://localhost${path}`,
    });

    const html = await renderer.render("![d](./diagram.png)", AT);

    expect(html).toContain("asset://localhost/w/guide/diagram.png");
  });

  test("an http://asset.localhost URL survives sanitization", async () => {
    // The Windows form of the same thing.
    const renderer = createMarkedRenderer({
      sanitizer: createJsdomSanitizer(),
      resolveAsset: (path) => `http://asset.localhost${path}`,
    });

    const html = await renderer.render("![d](./diagram.png)", AT);

    expect(html).toContain("http://asset.localhost/w/guide/diagram.png");
  });

  test("javascript: URLs are still rejected in image sources", async () => {
    // Widening the URI regexp for `asset:` must not have opened the obvious hole.
    const html = await render('<img src="javascript:alert(1)">');
    expect(html).not.toContain("javascript:");
  });
});

describe("heading ids", () => {
  test("generates an id from heading text", async () => {
    // `marked` v5+ emits no heading ids at all, so without our own slugging
    // `[jump](#a-section)` has nothing to land on.
    const html = await render("## A Section");
    expect(html).toContain('id="user-content-a-section"');
  });

  test("slugs punctuation away", async () => {
    const html = await render("## What's new? (v2)");
    expect(html).toContain('id="user-content-whats-new-v2"');
  });

  test("slugs from text, not markup", async () => {
    // Backticks are markup; the slug should come from the rendered words.
    const html = await render("## The `render` method");
    expect(html).toContain('id="user-content-the-render-method"');
  });

  test("suffixes duplicate headings so links stay distinct", async () => {
    const html = await render("## Notes\n\n## Notes\n");
    expect(html).toContain('id="user-content-notes"');
    expect(html).toContain('id="user-content-notes-1"');
  });

  test("restarts numbering per document", async () => {
    // A shared slugger would suffix every heading on hot reload and break links
    // that previously resolved.
    await render("## Notes");
    const second = await render("## Notes");
    expect(second).toContain('id="user-content-notes"');
    expect(second).not.toContain("notes-1");
  });

  test("an href matches the id its heading generated", async () => {
    // The end-to-end contract: what marked emits for a link and what our slugger
    // emits for the heading must agree after prefixing.
    const html = await render("## A Section\n\n[jump](#a-section)\n");
    const id = /id="([^"]+)"/.exec(html)?.[1];
    const href = /href="#([^"]+)"/.exec(html)?.[1];

    expect(id).toBe(elementIdForFragment(href!));
  });

  test("handles non-Latin headings", async () => {
    // A naive `[^a-z0-9]` filter would slug these to nothing, leaving every such
    // heading sharing one fallback id.
    const html = await render("## 日本語\n\n## Ünïcödé\n");
    expect(html).not.toContain('id="user-content-section"');
  });

  test("falls back for a heading with no sluggable characters", async () => {
    const html = await render("## ***\n");
    expect(html).toContain('id="user-content-section"');
  });
});

describe("renderProgressive", () => {
  /** Collect every chunk a progressive render emits. */
  async function collect(
    markdown: string,
    signal?: AbortSignal,
  ): Promise<{ html: string[]; info: ChunkInfo[] }> {
    const html: string[] = [];
    const info: ChunkInfo[] = [];
    await renderer.renderProgressive!(
      markdown,
      AT,
      (chunk, meta) => {
        html.push(chunk);
        info.push(meta);
      },
      signal,
    );
    return { html, info };
  }

  /** Padding that always splits safely, to exceed the split threshold. */
  const padding = (bytes: number): string =>
    "Filler paragraph with several words.\n\n".repeat(Math.ceil(bytes / 38));

  test("emits a single chunk for a small document", async () => {
    // Short documents have no stall to fix, so chunking them only adds risk.
    const { html, info } = await collect("# Title\n\nProse.\n");
    expect(html).toHaveLength(1);
    expect(info[0]).toEqual({ index: 0, last: true });
  });

  test("emits several chunks for a large document", async () => {
    const { info } = await collect(padding(200 * 1024));
    expect(info.length).toBeGreaterThan(1);
    expect(info.at(-1)!.last).toBe(true);
  });

  test("only the final chunk is marked last", async () => {
    const { info } = await collect(padding(200 * 1024));
    expect(info.filter((i) => i.last)).toHaveLength(1);
  });

  test("chunk indices are sequential", async () => {
    // No `total` is reported: boundaries are found lazily so the first chunk can
    // paint after scanning only its own length, which means the count is unknown
    // until the end.
    const { info } = await collect(padding(200 * 1024));
    expect(info.map((i) => i.index)).toEqual(info.map((_, n) => n));
  });

  test("concatenated chunks match a single-pass render", async () => {
    // The whole correctness claim: progressive output must be indistinguishable
    // from rendering the document in one go.
    const markdown = padding(150 * 1024);
    const { html } = await collect(markdown);
    const single = await renderer.render(markdown, AT);

    const strip = (s: string) => s.replace(/\s+/g, " ").trim();
    expect(strip(html.join(""))).toBe(strip(single));
  });

  test("output is sanitized in every chunk", async () => {
    // A chunk isn't a special case: each one passes through the same sanitizer.
    const markdown = `${padding(100 * 1024)}\n<script>alert(1)</script>\n${padding(100 * 1024)}`;
    const { html } = await collect(markdown);
    expect(html.join("")).not.toContain("<script");
  });

  test("heading ids are not offset by boundary validation", async () => {
    // Splitting parses candidate seams to check they're safe. Running those probe
    // parses through the slugging instance would consume slugs, turning `notes`
    // into `notes-3` and breaking every link that pointed at it.
    const markdown = `# Notes\n\n${padding(150 * 1024)}`;
    const { html } = await collect(markdown);
    expect(html[0]).toContain('id="user-content-notes"');
    expect(html.join("")).not.toContain("notes-1");
  });

  test("an aborted signal stops emitting chunks", async () => {
    // Navigating away mid-render must not keep rendering a document nobody is
    // looking at.
    const controller = new AbortController();
    controller.abort();

    const { html } = await collect(padding(200 * 1024), controller.signal);

    expect(html).toHaveLength(0);
  });

  test("aborting partway stops the remaining chunks", async () => {
    const controller = new AbortController();
    const seen: number[] = [];

    await renderer.renderProgressive!(
      padding(300 * 1024),
      AT,
      (_html, info) => {
        seen.push(info.index);
        if (info.index === 1) controller.abort();
      },
      controller.signal,
    );

    // Chunk 2 begins only after a yield, by which point the abort has landed.
    expect(seen).toEqual([0, 1]);
  });

  test("resolves rather than throwing when aborted", async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      renderer.renderProgressive!(padding(100 * 1024), AT, () => {}, controller.signal),
    ).resolves.toBeUndefined();
  });

  test("yields between chunks", async () => {
    // The point of the exercise: without a yield the total work is unchanged, it
    // just happens in one unbroken block — the stall being removed. Detected by a
    // timer firing mid-render, which can only happen if the loop yielded.
    let firedDuringRender = false;
    const timer = setTimeout(() => (firedDuringRender = true), 0);

    await collect(padding(300 * 1024));
    clearTimeout(timer);

    expect(firedDuringRender).toBe(true);
  });
});

describe("renderer independence", () => {
  test("two renderers do not share marked configuration", async () => {
    const a = createMarkedRenderer({ sanitizer: createJsdomSanitizer() });
    const b = createMarkedRenderer({ sanitizer: createJsdomSanitizer() });

    expect(await renderAt(a, "# A")).toContain(">A</h1>");
    expect(await renderAt(b, "# B")).toContain(">B</h1>");
  });
});
