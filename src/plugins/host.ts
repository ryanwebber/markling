/**
 * Mounting plugin output into a document.
 *
 * This is the part that touches the DOM, kept separate from `registry.ts` so the matching
 * logic stays testable in node.
 *
 * Every plugin result goes into a shadow root on a wrapper the plugin never sees the
 * outside of. That's the containment the requirements ask for, and it does more work than
 * the sanitizing does:
 *
 *   - **Styles can't leak.** A diagram's inlined `<style>` — which mermaid emits, and which
 *     our article sanitizer strips outright — applies inside the root and nowhere else. So
 *     the plugin gets to keep the CSS it needs *and* the document is safe from it.
 *   - **Ids can't collide.** Mermaid emits `<marker id="arrow">` and references it as
 *     `url(#arrow)`. In the light DOM our sanitizer would rewrite the id to
 *     `user-content-arrow` and leave the reference dangling, so arrowheads vanish; and two
 *     diagrams would collide with each other. Per-root scoping removes both problems
 *     without loosening the article's rules.
 *   - **Layout can't escape.** A plugin that returns something enormous is clipped by the
 *     wrapper rather than pushing the article around.
 *
 * A shadow root is *not* a security boundary, so output is still sanitized — see
 * `sanitizePluginOutput`. Both mechanisms, each doing the job it's actually good at.
 */

import type { Sanitizer } from "../markdown/marked-renderer.ts";
import type { PluginRegistry } from "./registry.ts";
import type { ContentPlugin, PluginContext, PluginMatch } from "./types.ts";

/**
 * Sanitizing rules for plugin output.
 *
 * Deliberately different from the article's `SANITIZE_CONFIG`, and narrower in what it
 * blocks because the shadow root handles containment:
 *
 *   - `<style>` is **allowed** — scoped to the root, and mermaid's diagrams are unstyled
 *     without it.
 *   - Ids are **not rewritten** (`SANITIZE_NAMED_PROPS` off) — scoped to the root, and
 *     `url(#id)` references break if they're renamed.
 *   - SVG and MathML profiles are on, since that's what these plugins produce.
 *
 * What it still blocks is everything that executes: `<script>`, `on*` handlers, and
 * `javascript:` URLs. Verified by test.
 */
export const PLUGIN_SANITIZE_CONFIG: Record<string, unknown> = {
  USE_PROFILES: { svg: true, svgFilters: true, mathMl: true, html: true },
  // Scoped by the shadow root, so allowing it costs nothing and diagrams need it.
  ADD_TAGS: ["style", "foreignObject"],
  // Left intact: mermaid's markers and gradients are referenced by id.
  SANITIZE_NAMED_PROPS: false,
  // No <form>/<input> in a viewer, same reasoning as the article config.
  FORBID_TAGS: ["form", "input", "button", "iframe", "object", "embed"],
};

export interface PluginHostDeps {
  registry: PluginRegistry;
  /** Injected for the same reason the renderer's is: testability without a browser. */
  sanitizer: Sanitizer;
  /** Reads resolved theme tokens. Injected so this file needs no `getComputedStyle`. */
  readTheme(): PluginContext["theme"];
}

/** Marks a wrapper as already processed, so `enhance` is idempotent across re-renders. */
const MOUNTED_ATTR = "data-mk-plugin";

export interface PluginHost {
  /**
   * Find and render every claimed piece of content in an article.
   *
   * Resolves when all plugins have settled. Individual failures don't reject: a broken
   * diagram leaves its source visible and the rest of the document renders.
   */
  enhance(root: HTMLElement, context: Omit<PluginContext, "theme">): Promise<void>;
}

export function createPluginHost(deps: PluginHostDeps): PluginHost {
  const { registry, sanitizer, readTheme } = deps;

  // One stylesheet per plugin, built once and shared by every instance.
  //
  // A plugin's `styles` is a constant string, so constructing a `CSSStyleSheet` per rendered
  // element was pure waste — measured at 25ms for 4000 instances against 5ms shared. Adopted
  // sheets are designed to be shared across roots, so this is also the intended use.
  const sheets = new Map<string, CSSStyleSheet>();

  const sheetFor = (plugin: ContentPlugin): CSSStyleSheet | null => {
    if (!plugin.styles) return null;

    let sheet = sheets.get(plugin.id);
    if (!sheet) {
      sheet = new CSSStyleSheet();
      sheet.replaceSync(plugin.styles);
      sheets.set(plugin.id, sheet);
    }
    return sheet;
  };

  return {
    async enhance(root, partial) {
      if (registry.plugins.length === 0) return;

      const context: PluginContext = { ...partial, theme: readTheme() };
      const jobs: Promise<void>[] = [];

      for (const { element, match, plugin } of collectTargets(root, registry)) {
        jobs.push(mount(element, match, plugin, context, sanitizer, sheetFor(plugin)));
      }

      // `allSettled`, not `all`: one plugin throwing must not abandon the others, and each
      // failure is already handled inside `mount`.
      await Promise.allSettled(jobs);
    },
  };
}

interface Target {
  /** The element to be replaced by the plugin's output. */
  element: Element;
  match: PluginMatch;
  plugin: ContentPlugin;
}

/**
 * Find every piece of claimed content.
 *
 * Collected up front rather than rendered while walking: rendering mutates the tree, and a
 * live `TreeWalker` over a tree being modified is how you get skipped nodes.
 */
function collectTargets(root: HTMLElement, registry: PluginRegistry): Target[] {
  const targets: Target[] = [];

  // Fenced blocks. `marked` emits <pre><code class="language-x">, so the language is a
  // class on the code element and the <pre> is what gets replaced.
  for (const code of root.querySelectorAll("pre > code[class*='language-']")) {
    const pre = code.parentElement;
    if (!pre || pre.hasAttribute(MOUNTED_ATTR)) continue;

    const language = /language-([\w+-]+)/.exec(code.className)?.[1];
    if (!language) continue;

    const plugin = registry.forFence(language);
    if (!plugin) continue;

    targets.push({
      element: pre,
      // `textContent` rather than innerHTML: the source is code, and entities in it
      // (`--&gt;` in a mermaid arrow) must arrive decoded.
      match: { source: code.textContent ?? "", display: "block" },
      plugin,
    });
  }

  if (registry.hasDelimiters) collectDelimiterTargets(root, registry, targets);

  return targets;
}

/**
 * Find delimiter matches in text nodes.
 *
 * Text nodes only, and never inside `<code>` or `<pre>` — a documented `$$` in a code
 * sample must stay literal. Same reasoning as the find feature's walk.
 *
 * ## Performance
 *
 * This runs over every text node of every document, so its cost on a document with *no*
 * matches is what matters — that's the overwhelmingly common case, and it must be
 * indistinguishable from not having the plugin installed. Measured on a 362kB article
 * (2000 paragraphs, 14000 text nodes):
 *
 *   - Naive version, `closest()` filter on every node: **73ms**
 *   - With the two guards below: **~5ms**
 *
 * The two guards, in order:
 *
 *   1. **A whole-article scan first.** One native `textContent.includes()` over the article
 *      costs ~5ms and answers "is there even an opener anywhere?". A document with no `$`
 *      at all — most documents — stops here and never walks anything.
 *   2. **`indexOf` before `closest()`.** `closest()` walks up the ancestor chain, so calling
 *      it per text node was 59ms of the original 73ms. Checking the node's own text for an
 *      opener first rejects ~99% of nodes for the price of a string scan, leaving `closest()`
 *      to run only on the handful that could actually match.
 */
function collectDelimiterTargets(
  root: HTMLElement,
  registry: PluginRegistry,
  targets: Target[],
): void {
  // Guard 1: one native scan of the whole article. A document containing no opener at all
  // skips the walk entirely, which is what keeps an unused delimiter plugin free.
  const openers = registry.delimiterOpeners;
  const allText = root.textContent ?? "";
  if (!openers.some((opener) => allText.includes(opener))) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      const data = (node as Text).data;

      // Guard 2: reject on the node's own text before touching the DOM. `closest()` walks
      // ancestors, so running it per node dominated the whole pass.
      if (!openers.some((opener) => data.includes(opener))) return NodeFilter.FILTER_REJECT;

      const parent = node.parentElement;
      if (!parent) return NodeFilter.FILTER_REJECT;
      if (parent.closest("code, pre, [data-mk-plugin]")) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  // Snapshotted before splitting, for the same reason targets are collected before
  // rendering: splitting a text node while walking it invalidates the walk.
  const texts: Text[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    texts.push(node as Text);
  }

  for (const text of texts) {
    const hits = registry.findDelimiters(text.data);
    if (hits.length === 0) continue;

    // Right to left, so each split's offsets stay valid — splitting from the left would
    // invalidate every offset after the first.
    for (const hit of [...hits].reverse()) {
      // `splitText` leaves `text` as everything before the match and returns the rest;
      // splitting that again isolates the match in its own node.
      const rest = text.splitText(hit.start);
      rest.splitText(hit.end - hit.start);

      const holder = document.createElement(hit.display === "block" ? "div" : "span");
      rest.replaceWith(holder);

      targets.push({
        element: holder,
        match: { source: hit.source, display: hit.display },
        plugin: hit.plugin,
      });
    }
  }
}

/**
 * Render one match and swap it in.
 *
 * The original element stays in place until the plugin resolves, which is what keeps a slow
 * plugin from blanking content — and if the plugin throws, it simply stays. A failed
 * diagram showing its source is far better than a gap where one used to be.
 */
async function mount(
  element: Element,
  match: PluginMatch,
  plugin: ContentPlugin,
  context: PluginContext,
  sanitizer: Sanitizer,
  sheet: CSSStyleSheet | null,
): Promise<void> {
  // Claimed immediately, so a re-entrant `enhance` doesn't render the same match twice.
  element.setAttribute(MOUNTED_ATTR, plugin.id);

  try {
    const produced = await plugin.render(match, context);
    if (context.signal.aborted) return;

    const wrapper = document.createElement(match.display === "block" ? "div" : "span");
    wrapper.setAttribute(MOUNTED_ATTR, plugin.id);
    wrapper.className = `mk-plugin mk-plugin-${match.display}`;

    const shadow = wrapper.attachShadow({ mode: "open" });
    if (sheet) shadow.adoptedStyleSheets = [sheet];

    shadow.append(sanitizePluginOutput(produced, sanitizer));
    element.replaceWith(wrapper);
  } catch (err) {
    // Left as-is on failure: the source stays readable and the document is unharmed.
    element.setAttribute("data-mk-plugin-failed", "");
    console.error(`[markling] plugin "${plugin.id}" failed on ${context.path}:`, err);
  }
}

/**
 * Sanitize a plugin's DOM.
 *
 * Uses DOMPurify's `IN_PLACE` mode, which walks and cleans the existing node tree. The
 * obvious alternative — `sanitize(produced.outerHTML)` and re-parse the result — costs three
 * passes over the same markup (serialize, parse inside DOMPurify, parse again here) and
 * measured at 275ms for 4000 elements against 143ms in place.
 *
 * Still DOMPurify either way, deliberately: hand-rolled attribute filtering is exactly where
 * sanitizers get things wrong. Verified by test that `IN_PLACE` blocks the same vectors as
 * the string path — script tags, event handlers, `javascript:` URLs, iframes — while keeping
 * what diagrams need (`<style>`, `<marker id>`, `url(#id)` references).
 *
 * Plugin *code* is trusted: it's either ours or a file the user chose to install. The
 * plugin's *input* is not — diagram source comes from an untrusted markdown file, and a
 * plugin may interpolate it into what it builds.
 */
export function sanitizePluginOutput(produced: Element, sanitizer: Sanitizer): Node {
  sanitizer.sanitize(produced, { ...PLUGIN_SANITIZE_CONFIG, IN_PLACE: true });
  return produced;
}
