/**
 * Plugin mounting and containment.
 *
 * @vitest-environment jsdom
 *
 * jsdom has no layout engine, but nothing here measures anything: this covers which
 * elements get claimed, what survives sanitizing, and what happens when a plugin fails.
 */
import { beforeEach, describe, expect, test, vi } from "vitest";
import createDOMPurify from "dompurify";
import { JSDOM } from "jsdom";

import { createPluginHost, sanitizePluginOutput } from "./host.ts";
import { createPluginRegistry } from "./registry.ts";
import type { ContentPlugin } from "./types.ts";
import type { Sanitizer } from "../markdown/marked-renderer.ts";

/** A fresh sanitizer per test: `addHook` mutates the instance. */
function createSanitizer(): Sanitizer {
  const { window } = new JSDOM("");
  return createDOMPurify(
    window as unknown as Window & typeof globalThis,
  ) as unknown as Sanitizer;
}

const THEME = { dark: false, tokens: { accent: "#3b6ea5" } };

/** Build a host over one plugin, with an article containing `html`. */
function setup(plugin: ContentPlugin, html: string) {
  const registry = createPluginRegistry();
  registry.register(plugin);

  const host = createPluginHost({
    registry,
    sanitizer: createSanitizer(),
    readTheme: () => THEME,
  });

  const article = document.createElement("div");
  article.className = "mk-article";
  article.innerHTML = html;
  document.body.replaceChildren(article);

  const run = (): Promise<void> =>
    host.enhance(article, { path: "/w/a.md", signal: new AbortController().signal });

  return { article, run };
}

/** A plugin claiming ```test fences, rendering whatever HTML it's told to. */
function fencePlugin(produce: (source: string) => string): ContentPlugin {
  return {
    id: "test",
    claim: { fences: ["test"] },
    render: (match) => {
      const el = document.createElement("div");
      el.innerHTML = produce(match.source);
      return el;
    },
  };
}

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  return () => vi.restoreAllMocks();
});

describe("claiming content", () => {
  test("replaces a claimed fence block", async () => {
    const { article, run } = setup(
      fencePlugin((s) => `<p>rendered:${s}</p>`),
      '<pre><code class="language-test">hello</code></pre>',
    );

    await run();

    expect(article.querySelector("pre")).toBeNull();
    expect(article.querySelector("[data-mk-plugin='test']")).not.toBeNull();
  });

  test("leaves unclaimed fences alone", async () => {
    // The common case. An ordinary code block must survive untouched.
    const { article, run } = setup(
      fencePlugin(() => "<p>x</p>"),
      '<pre><code class="language-ts">const x = 1;</code></pre>',
    );

    await run();

    expect(article.querySelector("pre > code")?.textContent).toBe("const x = 1;");
  });

  test("passes decoded source text to the plugin", async () => {
    // A mermaid arrow is `-->`, which marked escapes to `--&gt;`. The plugin must receive
    // the decoded form or every arrow fails to parse.
    let seen = "";
    const { run } = setup(
      {
        id: "test",
        claim: { fences: ["test"] },
        render: (match) => {
          seen = match.source;
          return document.createElement("div");
        },
      },
      '<pre><code class="language-test">A --&gt; B</code></pre>',
    );

    await run();

    expect(seen).toBe("A --> B");
  });

  test("renders every claimed block in a document", async () => {
    const { article, run } = setup(
      fencePlugin(() => "<p>x</p>"),
      '<pre><code class="language-test">a</code></pre>' +
        '<pre><code class="language-test">b</code></pre>',
    );

    await run();

    expect(article.querySelectorAll("[data-mk-plugin='test']")).toHaveLength(2);
  });

  test("is idempotent across repeated enhance calls", async () => {
    // A hot reload re-enhances the same content; rendering twice would duplicate output.
    const { article, run } = setup(
      fencePlugin(() => "<p>x</p>"),
      '<pre><code class="language-test">a</code></pre>',
    );

    await run();
    await run();

    expect(article.querySelectorAll("[data-mk-plugin='test']")).toHaveLength(1);
  });
});

describe("containment", () => {
  test("mounts output in a shadow root", async () => {
    // The core containment guarantee: output is not in the document tree.
    const { article, run } = setup(
      fencePlugin(() => "<p>inside</p>"),
      '<pre><code class="language-test">a</code></pre>',
    );

    await run();

    const wrapper = article.querySelector("[data-mk-plugin='test']");
    expect(wrapper?.shadowRoot).not.toBeNull();
    expect(wrapper?.shadowRoot?.textContent).toContain("inside");
    // Not reachable from the document side.
    expect(article.querySelector("p")).toBeNull();
  });

  test("keeps a style element, scoped to the root", async () => {
    // Mermaid inlines its palette as <style>. The article sanitizer strips it outright;
    // here it must survive, because the shadow root stops it reaching the document.
    const { article, run } = setup(
      fencePlugin(() => "<style>.n{fill:red}</style><svg></svg>"),
      '<pre><code class="language-test">a</code></pre>',
    );

    await run();

    const shadow = article.querySelector("[data-mk-plugin='test']")?.shadowRoot;
    expect(shadow?.querySelector("style")).not.toBeNull();
  });

  test("preserves ids and their references", async () => {
    // Arrowheads are `<marker id="arrow">` + `url(#arrow)`. The article config rewrites
    // the id to `user-content-arrow` and leaves the reference dangling, so arrows vanish.
    const { article, run } = setup(
      fencePlugin(
        () =>
          '<svg><defs><marker id="arrow"></marker></defs>' +
          '<path marker-end="url(#arrow)"></path></svg>',
      ),
      '<pre><code class="language-test">a</code></pre>',
    );

    await run();

    const shadow = article.querySelector("[data-mk-plugin='test']")?.shadowRoot;
    expect(shadow?.querySelector("marker")?.getAttribute("id")).toBe("arrow");
    expect(shadow?.querySelector("path")?.getAttribute("marker-end")).toBe("url(#arrow)");
  });

  test("adopts plugin styles into the root", async () => {
    const { article, run } = setup(
      { ...fencePlugin(() => "<p>x</p>"), styles: ".katex { color: red }" },
      '<pre><code class="language-test">a</code></pre>',
    );

    await run();

    const shadow = article.querySelector("[data-mk-plugin='test']")?.shadowRoot;
    expect(shadow?.adoptedStyleSheets).toHaveLength(1);
  });
});

describe("sanitizing", () => {
  const cases: [string, string, (result: string) => void][] = [
    [
      "script tags",
      "<div><script>alert(1)</script>ok</div>",
      (r) => expect(r).not.toContain("<script"),
    ],
    [
      "event handlers",
      '<div onclick="alert(1)">ok</div>',
      (r) => expect(r).not.toContain("onclick"),
    ],
    [
      "javascript URLs",
      '<div><a href="javascript:alert(1)">x</a></div>',
      (r) => expect(r).not.toContain("javascript:"),
    ],
    [
      "svg event handlers",
      '<div><svg><rect onload="alert(1)"></rect></svg></div>',
      (r) => expect(r).not.toContain("onload"),
    ],
    [
      "iframes",
      '<div><iframe src="x"></iframe></div>',
      (r) => expect(r).not.toContain("<iframe"),
    ],
  ];

  for (const [name, input, check] of cases) {
    test(`strips ${name}`, () => {
      // A plugin's *input* is untrusted — it comes from a markdown file — and a plugin may
      // interpolate it into what it builds. The shadow root is not a security boundary.
      const holder = document.createElement("div");
      holder.innerHTML = input;

      const fragment = sanitizePluginOutput(
        holder.firstElementChild as Element,
        createSanitizer(),
      );
      const out = document.createElement("div");
      out.append(fragment);

      check(out.innerHTML);
    });
  }
});

describe("failure handling", () => {
  test("a throwing plugin leaves the source visible", async () => {
    // The whole point: a malformed diagram shows its text rather than vanishing.
    const { article, run } = setup(
      {
        id: "test",
        claim: { fences: ["test"] },
        render: () => {
          throw new Error("bad syntax");
        },
      },
      '<pre><code class="language-test">broken</code></pre>',
    );

    await run();

    expect(article.querySelector("pre")?.textContent).toBe("broken");
    expect(article.querySelector("[data-mk-plugin-failed]")).not.toBeNull();
  });

  test("one failure does not stop other blocks rendering", async () => {
    let calls = 0;
    const { article, run } = setup(
      {
        id: "test",
        claim: { fences: ["test"] },
        render: (match) => {
          calls += 1;
          if (match.source === "bad") throw new Error("nope");
          const el = document.createElement("div");
          el.textContent = "ok";
          return el;
        },
      },
      '<pre><code class="language-test">bad</code></pre>' +
        '<pre><code class="language-test">good</code></pre>',
    );

    await run();

    expect(calls).toBe(2);
    expect(article.querySelectorAll("[data-mk-plugin-failed]")).toHaveLength(1);
    expect(article.querySelector("div[data-mk-plugin='test']")).not.toBeNull();
  });

  test("an aborted render is discarded", async () => {
    // Navigating away mid-render must not insert into a document nobody is viewing.
    const registry = createPluginRegistry();
    registry.register({
      id: "test",
      claim: { fences: ["test"] },
      render: async () => {
        await Promise.resolve();
        return document.createElement("div");
      },
    });

    const host = createPluginHost({
      registry,
      sanitizer: createSanitizer(),
      readTheme: () => THEME,
    });

    const article = document.createElement("div");
    article.innerHTML = '<pre><code class="language-test">a</code></pre>';

    const controller = new AbortController();
    const pending = host.enhance(article, { path: "/w/a.md", signal: controller.signal });
    controller.abort();
    await pending;

    // The <pre> is claimed but never replaced.
    expect(article.querySelector("pre")).not.toBeNull();
  });
});

describe("inline delimiters", () => {
  const latex: ContentPlugin = {
    id: "latex",
    claim: {
      delimiters: [
        { open: "$$", close: "$$", display: "block" },
        { open: "$", close: "$", display: "inline" },
      ],
    },
    render: (match) => {
      const el = document.createElement(match.display === "block" ? "div" : "span");
      el.textContent = `[${match.source}]`;
      return el;
    },
  };

  test("replaces an inline match in a paragraph", async () => {
    const { article, run } = setup(latex, "<p>the value $x$ here</p>");

    await run();

    const wrapper = article.querySelector("span[data-mk-plugin='latex']");
    expect(wrapper).not.toBeNull();
    expect(wrapper?.shadowRoot?.textContent).toBe("[x]");
  });

  test("keeps the surrounding text intact", async () => {
    // Splitting text nodes is where this goes wrong: dropping or duplicating the
    // surrounding prose is the classic failure.
    const { article, run } = setup(latex, "<p>before $x$ after</p>");

    await run();

    const paragraph = article.querySelector("p");
    expect(paragraph?.textContent).toContain("before ");
    expect(paragraph?.textContent).toContain(" after");
  });

  test("handles several matches in one text node", async () => {
    const { article, run } = setup(latex, "<p>$a$ and $b$</p>");

    await run();

    expect(article.querySelectorAll("[data-mk-plugin='latex']")).toHaveLength(2);
  });

  test("does not touch delimiters inside code", async () => {
    // A documented `$x$` in a code sample must stay literal.
    const { article, run } = setup(latex, "<p><code>$x$</code></p>");

    await run();

    expect(article.querySelector("[data-mk-plugin='latex']")).toBeNull();
    expect(article.querySelector("code")?.textContent).toBe("$x$");
  });

  test("does not touch delimiters inside a pre block", async () => {
    const { article, run } = setup(latex, "<pre><code>cost is $5 or $6</code></pre>");

    await run();

    expect(article.querySelector("[data-mk-plugin='latex']")).toBeNull();
  });

  test("leaves prose with a lone dollar alone", async () => {
    const { article, run } = setup(latex, "<p>costs $5 to make</p>");

    await run();

    expect(article.querySelector("[data-mk-plugin='latex']")).toBeNull();
    expect(article.querySelector("p")?.textContent).toBe("costs $5 to make");
  });

  test("skips the text walk when no plugin claims delimiters", async () => {
    // `hasDelimiters` exists so a mermaid-only setup doesn't walk every text node.
    const { article, run } = setup(fencePlugin(() => "<p>x</p>"), "<p>$x$ stays</p>");

    await run();

    expect(article.querySelector("p")?.textContent).toBe("$x$ stays");
  });
});

describe("scan cost", () => {
  const latex: ContentPlugin = {
    id: "latex",
    claim: {
      delimiters: [
        { open: "$$", close: "$$", display: "block" },
        { open: "$", close: "$", display: "inline" },
      ],
    },
    render: (match) => {
      const el = document.createElement("span");
      el.textContent = match.source;
      return el;
    },
  };

  /** A large article of ordinary prose, with no delimiters anywhere. */
  function prose(paragraphs: number): string {
    let html = "";
    for (let i = 0; i < paragraphs; i += 1) {
      html +=
        `<p>Paragraph ${i} with a fair amount of ordinary prose text in it, ` +
        "containing <em>emphasis</em>, <code>inline code</code>, and a " +
        '<a href="./x.md">link</a> to somewhere else entirely.</p>';
    }
    return html;
  }

  test("a delimiter plugin costs no more than a fence-only one on plain prose", async () => {
    // The case that has to stay free: almost no document contains maths, and installing a
    // LaTeX plugin must not tax every other document.
    //
    // The original implementation called `closest()` on all 14000 text nodes, costing 73ms
    // here against 6ms for a fence-only plugin. Two guards fixed it — a whole-article scan
    // for any opener, and an `indexOf` check before touching the DOM — bringing it to ~8ms.
    //
    // Asserted as a *ratio* rather than an absolute duration: absolute timings are machine-
    // and load-dependent, and would make this flaky in CI. The ratio is what the guards
    // actually control.
    const html = prose(2000);

    const fenceOnly = setup(fencePlugin(() => "<p>x</p>"), html);
    const fenceStart = performance.now();
    await fenceOnly.run();
    const fenceMs = performance.now() - fenceStart;

    const withLatex = setup(latex, html);
    const latexStart = performance.now();
    await withLatex.run();
    const latexMs = performance.now() - latexStart;

    // Generous bound: the point is to catch a return to per-node `closest()`, which was
    // more than 10x. A small constant factor from the string scans is expected and fine.
    expect(latexMs).toBeLessThan(Math.max(fenceMs * 4, 60));
  });

  test("an article with no opener anywhere is rejected in one scan", async () => {
    // Guard 1: no `$` in the whole article means the walk never starts. Verified by
    // behaviour rather than timing — nothing is claimed, and nothing is modified.
    const html = prose(200);
    const { article, run } = setup(latex, html);
    const before = article.innerHTML;

    await run();

    expect(article.innerHTML).toBe(before);
  });
});
