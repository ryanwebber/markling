/**
 * Syntax highlighting, as a post-render pass over the mounted article.
 *
 * ## Why this is not a `ContentPlugin`
 *
 * It looks like one: it claims fenced blocks, it wants theme colours, it should run after
 * paint. But `plugins/host.ts` mounts every plugin result inside a **shadow root**, and two
 * things in this app don't cross that boundary:
 *
 *   - **Find would break.** `collectTextNodes` in `state/find.ts` walks with a `TreeWalker`,
 *     which does not descend into shadow roots. Every highlighted block would become
 *     invisible to ⌘F, silently dropping matches and under-reporting the count.
 *   - **`markdown.css` would not reach it.** `.mk-article pre` styling — padding, radius,
 *     the horizontal scroller — stops at the boundary, so it would all need reimplementing
 *     per root, and `custom.css` could no longer restyle code blocks.
 *
 * That containment is right for a diagram, which is a picture. Code is text people search,
 * select, and copy, so it stays in the light DOM. Hence a separate pass, composed alongside
 * the plugin host in `main.ts`.
 *
 * ## What makes it safe to mutate the article directly
 *
 * highlight.js escapes HTML itself (`&`, `<`, `>`, `"`, `'`) and emits nothing but
 * `<span class="hljs-*">`. Verified by test. So the markup it produces is strictly narrower
 * than what `SANITIZE_CONFIG` already permits — `class` is allowed, `style` is forbidden and
 * never emitted — and this runs on markup that was *already* sanitized. Re-sanitizing would
 * cost a second full pass over every code block to remove nothing.
 *
 * The input is the block's `textContent`, which is the decoded source text, so entities
 * can't round-trip into live markup.
 *
 * ## Performance
 *
 * The document is already on screen before any of this runs, so nothing here delays a
 * paint. What it must not do is *hitch* — one long task after the fact is just as visible
 * as one during load. Measured with highlight.js 11.12:
 *
 *   | fence            | source   | highlight | output DOM |
 *   |------------------|----------|-----------|------------|
 *   | 10 lines         |  0.3 KB  |   0.4 ms  |    1 KB    |
 *   | 100 lines        |  2.7 KB  |   1.7 ms  |   12 KB    |
 *   | 1000 lines       | 27 KB    |  10.9 ms  |  123 KB    |
 *   | 5000 lines       | 136 KB   |  45.7 ms  |  615 KB    |
 *   | minified JSON    | 181 KB   |  87.6 ms  |  2.9 MB    |
 *
 * Three consequences, each implemented below:
 *
 *   1. **A size cap.** highlight.js has no tokenizer timeout, so a single pathological
 *      block is an unbreakable task — no amount of yielding helps once it has started.
 *      Skipping it is the only way to keep the guarantee, and a 100 KB minified blob is
 *      unreadable whether or not it has colours.
 *   2. **A time budget between blocks.** 40 typical fences total ~3 ms, so yielding after
 *      every one would add dozens of pointless frame gaps. Yielding only once the current
 *      task has run long enough keeps the common case a single short task and a
 *      code-heavy document responsive.
 *   3. **Replace, don't reparse.** Only the `<code>` element's contents are swapped, via a
 *      template. The surrounding `<pre>` is untouched, so the article's layout doesn't
 *      shift and nothing above the block reflows.
 */

import { LANGUAGES, resolveLanguage, type LanguageModule } from "./syntax-languages.ts";
import { yieldToMain } from "../scheduling.ts";

/** The slice of highlight.js we use. Structural, like `MermaidApi` and `Sanitizer`. */
interface HighlightApi {
  highlight(
    code: string,
    options: { language: string; ignoreIllegals?: boolean },
  ): { value: string };
  registerLanguage(name: string, definition: unknown): void;
  getLanguage(name: string): unknown;
}

/**
 * Longest source we will highlight, in characters.
 *
 * 32 KB is ~1000 lines of ordinary code, which measured at ~11 ms — comfortably inside a
 * frame. The next step up (136 KB) measured 46 ms, and a minified 181 KB blob 88 ms while
 * expanding to 2.9 MB of DOM. Since a tokenizer pass can't be interrupted once started,
 * the cap is the guarantee: above it we leave the block as plain monospace, which is what
 * it would have been anyway before this feature existed.
 */
export const MAX_HIGHLIGHT_CHARS = 32 * 1024;

/**
 * How long to work before yielding, in milliseconds.
 *
 * Under a 16 ms frame with room to spare for the style and layout the swap triggers.
 * Deliberately a *budget* rather than a yield per block: typical fences are well under a
 * millisecond each, so per-block yielding would spend more time waiting for frames than
 * highlighting — 40 fences totalling 3 ms would become 40 frame gaps.
 */
const BUDGET_MS = 8;

/**
 * The loaded core, or null.
 *
 * The promise is cached rather than the resolved value, so a document with twenty fences
 * triggers one load rather than twenty. Same reasoning as `plugins/mermaid.ts`.
 */
let core: Promise<HighlightApi> | null = null;

/** Languages already registered, so a second document doesn't re-import them. */
const registered = new Map<string, Promise<void>>();

function loadCore(): Promise<HighlightApi> {
  // `lib/core` rather than the package root: the root registers all 193 languages, which is
  // the whole payload we're avoiding by loading grammars on demand.
  core ??= import("highlight.js/lib/core").then(
    (module) => module.default as unknown as HighlightApi,
  );
  return core;
}

/**
 * Ensure a canonical language is registered, once per session.
 *
 * Keyed by name and cached as the in-flight promise, so twenty ```ts fences in one document
 * share a single import.
 */
function ensureLanguage(hljs: HighlightApi, name: string): Promise<void> {
  let pending = registered.get(name);
  if (pending) return pending;

  const loader = LANGUAGES[name];
  // Unreachable via `resolveLanguage`, which only returns names present in the table. Kept
  // as a real branch rather than an assertion so a future caller can't turn it into a crash.
  if (!loader) return Promise.resolve();

  pending = loader()
    .then((module: LanguageModule) => {
      // Guarded because registering twice would discard the first registration's aliases,
      // and two documents can race on the same language.
      if (!hljs.getLanguage(name)) hljs.registerLanguage(name, module.default);
    })
    .catch((err) => {
      // A grammar that won't load must not take down the pass: the block stays plain and
      // the rest of the document still highlights. Cached as a resolved failure so we don't
      // retry a broken import on every document.
      console.error(`[markling] syntax: language "${name}" failed to load:`, err);
    });

  registered.set(name, pending);
  return pending;
}

/** Marks a block as processed, so `enhance` running twice doesn't redo the work. */
const DONE_ATTR = "data-mk-highlighted";

/** A block we intend to highlight, with its language already resolved. */
interface Target {
  code: Element;
  language: string;
  source: string;
}

export interface HighlightOptions {
  /**
   * Fence languages claimed by a plugin, which must be left alone.
   *
   * Without this, a ```mermaid fence would be highlighted as source while the plugin host
   * is concurrently replacing it with a diagram — two passes fighting over one element.
   * Passed in rather than read from the registry so this module needs no plugin imports.
   */
  isClaimed?(language: string): boolean;
  /** Abandons work for a document the user has navigated away from. */
  signal?: AbortSignal;
}

/**
 * Highlight every fenced code block in a mounted article.
 *
 * Idempotent, as `enhance` requires: processed blocks carry `data-mk-highlighted` and are
 * skipped, so a hot reload re-running this is cheap rather than duplicative.
 *
 * Never throws. A failure to highlight is cosmetic — the block is already readable — so an
 * error is logged and the remaining blocks proceed.
 */
export async function highlightArticle(
  root: HTMLElement,
  options: HighlightOptions = {},
): Promise<void> {
  const { isClaimed, signal } = options;

  // Collected before any await, for the same reason `plugins/host.ts` collects targets up
  // front: this mutates the tree as it goes, and a live query over a tree being modified is
  // how you get skipped nodes.
  const targets = collect(root, isClaimed);
  if (targets.length === 0) return;

  // Nothing is imported until a document actually contains a highlightable fence, so a
  // prose-only document never pays for highlight.js at all.
  const hljs = await loadCore();
  if (signal?.aborted) return;

  // Every distinct language at once rather than per block: a document mixing ts/json/bash
  // fetches three chunks concurrently instead of serially.
  await Promise.all(
    [...new Set(targets.map((t) => t.language))].map((name) => ensureLanguage(hljs, name)),
  );
  if (signal?.aborted) return;

  let sliceStart = performance.now();

  for (const target of targets) {
    if (signal?.aborted) return;

    apply(hljs, target);

    // Yield only once the budget is spent, so a document of small fences stays one short
    // task while a code-heavy one is broken into frame-sized pieces.
    if (performance.now() - sliceStart >= BUDGET_MS) {
      await yieldToMain();
      sliceStart = performance.now();
    }
  }
}

/**
 * Find the blocks worth highlighting.
 *
 * `marked` emits `<pre><code class="language-x">`, so the language is a class on the inner
 * element — the same shape `plugins/host.ts` matches.
 */
function collect(root: HTMLElement, isClaimed?: (language: string) => boolean): Target[] {
  const targets: Target[] = [];

  for (const code of root.querySelectorAll("pre > code[class*='language-']")) {
    if (code.hasAttribute(DONE_ATTR)) continue;

    // A plugin already owns this element, or is about to.
    if (code.closest("[data-mk-plugin]")) continue;

    const fence = /language-([\w+#.-]+)/.exec(code.className)?.[1];
    if (!fence) continue;

    // Claimed fences belong to a plugin. Checked before resolving, since a plugin may
    // legitimately claim a language we also know how to highlight.
    if (isClaimed?.(fence)) continue;

    const language = resolveLanguage(fence);
    if (!language) continue;

    // `textContent` rather than `innerHTML`: highlight.js wants decoded source, and it
    // re-escapes on output. Passing markup in would double-escape it.
    const source = code.textContent ?? "";
    if (source === "") continue;

    if (source.length > MAX_HIGHLIGHT_CHARS) {
      // Marked done so a re-render doesn't re-measure it, and flagged so a theme or a
      // future affordance can say why this one block is plain.
      code.setAttribute(DONE_ATTR, "");
      code.setAttribute("data-mk-highlight-skipped", "size");
      continue;
    }

    targets.push({ code, language, source });
  }

  return targets;
}

/** Tokenize one block and swap in the result. */
function apply(hljs: HighlightApi, target: Target): void {
  const { code, language, source } = target;

  // Claimed before the work, so a concurrent re-entry can't process it twice.
  code.setAttribute(DONE_ATTR, language);

  try {
    // `ignoreIllegals` because a fence is prose, not a compiler input: a snippet with an
    // elided `…` or a deliberate syntax error must still highlight rather than throw and
    // fall back to plain text.
    const { value } = hljs.highlight(source, { language, ignoreIllegals: true });

    // A template parses without executing and without touching the rest of the article, so
    // only this block's subtree is replaced.
    const parsed = document.createElement("template");
    parsed.innerHTML = value;
    code.replaceChildren(parsed.content);
  } catch (err) {
    // The block keeps its original text: highlighting is an enhancement, and losing the
    // source would be far worse than losing the colours.
    console.error(`[markling] syntax: "${language}" block failed to highlight:`, err);
  }
}
