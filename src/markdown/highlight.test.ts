/**
 * The highlighting pass.
 *
 * Two things here are worth testing and one of them is a boundary:
 *
 *   - **`highlightArticle` inserts markup without re-sanitizing it.** That's justified by
 *     highlight.js escaping its own output and emitting nothing but `<span class>`, which is
 *     a claim about a dependency rather than about our code — exactly the kind that should
 *     fail loudly when a version bump breaks it. `escapes` and `emits only spans` below are
 *     that guard.
 *   - **The performance guarantees are structural.** The size cap and the plugin skip are
 *     the difference between "never hitches" and "usually doesn't", so they're asserted
 *     rather than assumed.
 *
 * jsdom is used as a *library* here, the same way `marked-renderer.test.ts` uses it: the
 * suite runs in node, and this module needs an article to walk. jsdom has no layout engine,
 * but nothing here depends on layout — only on tree structure.
 */

import { JSDOM } from "jsdom";
import { afterEach, beforeEach, describe, expect, test } from "vitest";

import { MAX_HIGHLIGHT_CHARS, highlightArticle } from "./highlight.ts";

/**
 * Point the module's globals at a jsdom window.
 *
 * `highlight.ts` uses `document.createElement` and `performance.now`, which is the minimum
 * a DOM pass can depend on. Assigned per test and torn down after, so no test leaks a
 * document into another.
 */
let dom: JSDOM;

beforeEach(() => {
  // A `url` is required, not cosmetic: jsdom gives an origin-less document an opaque origin,
  // and highlight.js touches `localStorage` on some paths — which throws a `SecurityError`
  // for an opaque origin and surfaces as a confusing failure unrelated to the assertion.
  dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost" });
  (globalThis as { document?: Document }).document =
    dom.window.document as unknown as Document;
});

afterEach(() => {
  delete (globalThis as { document?: Document }).document;
});

/** Build an article containing one fenced block, as `marked` would emit it. */
function article(language: string, source: string): HTMLElement {
  const root = dom.window.document.createElement("div");
  root.className = "mk-article";
  const pre = dom.window.document.createElement("pre");
  const code = dom.window.document.createElement("code");
  code.className = `language-${language}`;
  // `textContent`, so the source arrives decoded exactly as it does from `marked`.
  code.textContent = source;
  pre.appendChild(code);
  root.appendChild(pre);
  return root as unknown as HTMLElement;
}

/** The `<code>` element of an article built by `article`. */
function codeOf(root: HTMLElement): Element {
  const code = root.querySelector("code");
  if (!code) throw new Error("no code element");
  return code;
}

describe("highlightArticle", () => {
  test("highlights a known language", async () => {
    const root = article("typescript", "const x = 42;");
    await highlightArticle(root);

    const code = codeOf(root);
    expect(code.querySelector(".hljs-keyword")).not.toBeNull();
    expect(code.querySelector(".hljs-number")).not.toBeNull();
    // The source must survive verbatim — colouring may not alter what the code says.
    expect(code.textContent).toBe("const x = 42;");
  });

  test("resolves an alias", async () => {
    const root = article("rs", "fn main() {}");
    await highlightArticle(root);
    expect(codeOf(root).querySelector(".hljs-keyword")).not.toBeNull();
  });

  test("leaves an unknown language alone", async () => {
    const root = article("brainfuck", "++++.");
    await highlightArticle(root);

    const code = codeOf(root);
    expect(code.querySelector("span")).toBeNull();
    expect(code.textContent).toBe("++++.");
    // Not marked done: nothing was decided about it, and a future language table could
    // legitimately claim it on a later render.
    expect(code.hasAttribute("data-mk-highlighted")).toBe(false);
  });

  test("escapes HTML in the source", async () => {
    // The security claim. highlight.js escapes its own output, which is what lets us insert
    // it without a second sanitizer pass — so a version that stopped doing this must fail
    // here rather than in production.
    const root = article("javascript", 'const s = "<img src=x onerror=alert(1)>";');
    await highlightArticle(root);

    const code = codeOf(root);
    expect(code.querySelector("img")).toBeNull();
    // Present as *text*, not markup.
    expect(code.textContent).toContain("<img src=x onerror=alert(1)>");
  });

  test("emits only spans carrying hljs classes", async () => {
    // The other half of the same claim: if highlight.js ever emitted an element we don't
    // expect, inserting its output unsanitized would stop being safe.
    const root = article(
      "javascript",
      'const s = `t ${x}`; /* c */ function f(a) { return /re/.test(a); }',
    );
    await highlightArticle(root);

    const produced = codeOf(root).querySelectorAll("*");
    expect(produced.length).toBeGreaterThan(0);
    for (const element of produced) {
      expect(element.tagName).toBe("SPAN");
      // Exactly one attribute, and it's `class`. No `style`, which `SANITIZE_CONFIG`
      // forbids for the article, and no event handlers.
      expect(element.getAttributeNames()).toEqual(["class"]);
      expect(element.className).toMatch(/hljs-/);
    }
  });

  test("marks processed blocks and is idempotent", async () => {
    const root = article("json", '{"a": 1}');
    await highlightArticle(root);

    const code = codeOf(root);
    expect(code.getAttribute("data-mk-highlighted")).toBe("json");
    const once = code.innerHTML;

    // `enhance` must be idempotent — a hot reload re-runs it over the same content.
    await highlightArticle(root);
    expect(codeOf(root).innerHTML).toBe(once);
  });

  test("skips a block larger than the cap", async () => {
    // The hitch guarantee. A tokenizer pass can't be interrupted once started, so a block
    // above the cap must never be attempted — measured at 88ms for a 181KB blob.
    const root = article("json", `{"a": "${"x".repeat(MAX_HIGHLIGHT_CHARS)}"}`);
    await highlightArticle(root);

    const code = codeOf(root);
    expect(code.querySelector("span")).toBeNull();
    expect(code.getAttribute("data-mk-highlight-skipped")).toBe("size");
    // Marked done, so a re-render doesn't re-measure it.
    expect(code.getAttribute("data-mk-highlighted")).toBe("");
  });

  test("highlights a block just under the cap", async () => {
    // The boundary from the other side, so the cap can't drift into rejecting normal code.
    const line = "const value = 1;\n";
    const source = line.repeat(Math.floor((MAX_HIGHLIGHT_CHARS - 100) / line.length));
    const root = article("javascript", source);
    await highlightArticle(root);

    expect(codeOf(root).querySelector(".hljs-keyword")).not.toBeNull();
  });

  test("leaves a plugin's fence to the plugin", async () => {
    // Both passes run concurrently over the same article, so this is what keeps them from
    // fighting over one element — a claimed fence highlighted as source would be replaced
    // by the plugin's output a moment later, or worse, half-replaced.
    //
    // Deliberately a language we *do* highlight. Using `mermaid` here would pass whether or
    // not `isClaimed` were consulted at all, since it isn't in the language table — the test
    // would assert nothing. A plugin claiming a language we know is also the case that can
    // actually collide.
    const root = article("json", '{"a": 1}');
    await highlightArticle(root, { isClaimed: (language) => language === "json" });

    const code = codeOf(root);
    expect(code.querySelector("span")).toBeNull();
    expect(code.hasAttribute("data-mk-highlighted")).toBe(false);
  });

  test("checks the claim against the fence as written, not the resolved name", async () => {
    // A plugin claims a fence *string* — `registry.forFence` is keyed on what's in the
    // document. So a plugin claiming `yml` must win even though we'd resolve that to `yaml`;
    // resolving first and checking second would silently highlight it.
    const root = article("yml", "a: 1");
    await highlightArticle(root, { isClaimed: (language) => language === "yml" });

    expect(codeOf(root).querySelector("span")).toBeNull();
  });

  test("skips content already mounted by a plugin", async () => {
    const root = article("javascript", "const x = 1;");
    codeOf(root).closest("pre")?.setAttribute("data-mk-plugin", "someplugin");

    await highlightArticle(root);
    expect(codeOf(root).querySelector("span")).toBeNull();
  });

  test("does nothing once aborted", async () => {
    // Navigating away mid-pass must not keep working on a document nobody is looking at.
    const controller = new AbortController();
    controller.abort();

    const root = article("typescript", "const x = 42;");
    await highlightArticle(root, { signal: controller.signal });

    expect(codeOf(root).querySelector("span")).toBeNull();
  });

  test("highlights every block in a document", async () => {
    const root = dom.window.document.createElement("div");
    for (const [language, source] of [
      ["javascript", "const a = 1;"],
      ["python", "x = 1"],
      ["json", '{"b": 2}'],
    ] as const) {
      root.appendChild(
        article(language, source).firstElementChild as Node,
      );
    }

    await highlightArticle(root as unknown as HTMLElement);

    const blocks = root.querySelectorAll("code");
    expect(blocks.length).toBe(3);
    for (const block of blocks) {
      expect(block.querySelector("span"), block.className).not.toBeNull();
    }
  });

  test("survives a block with invalid syntax", async () => {
    // A fence is prose, not compiler input: snippets are routinely elided or malformed, and
    // `ignoreIllegals` is what keeps them highlighted instead of throwing.
    const root = article("json", '{"a": ');
    await highlightArticle(root);

    expect(codeOf(root).textContent).toBe('{"a": ');
  });

  test("ignores an empty block", async () => {
    const root = article("javascript", "");
    await highlightArticle(root);
    expect(codeOf(root).hasAttribute("data-mk-highlighted")).toBe(false);
  });

  test("does not touch inline code", async () => {
    // Only `pre > code` is a fenced block. Inline `code` has no language and colouring it
    // would be wrong.
    const root = dom.window.document.createElement("div");
    root.innerHTML = '<p>see <code class="language-js">const</code></p>';

    await highlightArticle(root as unknown as HTMLElement);
    expect(root.querySelector("code")?.querySelector("span")).toBeNull();
  });

  test("keeps a document of small fences to a single task", async () => {
    // The other half of the hitch guarantee, and the reason the yield is budgeted rather
    // than per block. 40 typical fences total ~3 ms of work, so yielding after each one
    // would trade one short task for 40 frame gaps — content that finishes in a frame
    // would instead trickle in over most of a second.
    //
    // Asserted by counting yields rather than by timing, which would be flaky on a loaded
    // machine: `setTimeout` is what `yieldToMain` falls back to with no `scheduler.yield`,
    // and node has none.
    const root = dom.window.document.createElement("div");
    for (let i = 0; i < 40; i++) {
      root.appendChild(article("javascript", "const x = 1;").firstElementChild as Node);
    }

    const realSetTimeout = globalThis.setTimeout;
    let yields = 0;
    // @ts-expect-error minimal stand-in; only the callback form is used.
    globalThis.setTimeout = (fn: () => void, ms?: number) => {
      yields += 1;
      return realSetTimeout(fn, ms);
    };

    try {
      await highlightArticle(root as unknown as HTMLElement);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }

    expect(root.querySelectorAll("[data-mk-highlighted]").length).toBe(40);
    // A handful at most. The exact count depends on machine speed, so this asserts the
    // *shape* — nothing like one yield per block.
    expect(yields).toBeLessThan(10);
  });
});
