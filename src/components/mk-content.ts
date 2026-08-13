/**
 * The rendered article.
 *
 * The one component that renders into the **light DOM** — `createRenderRoot`
 * returns `this` instead of a shadow root. That's what lets custom.css target
 * `h1` and `blockquote` with plain selectors, no `::part` and nothing to learn.
 *
 * Critically, this element must be a **light-DOM child of `mk-app`** (slotted
 * into the content area), not rendered inside `mk-app`'s shadow root. Nesting it
 * in a shadow root would put the article back behind a boundary and
 * document-level CSS still wouldn't reach it — the light render root alone isn't
 * enough. `main.ts` appends it and `mk-app` slots it.
 *
 * Because it's slotted rather than templated by a parent, it reads the store
 * itself instead of receiving properties.
 *
 * The tradeoff: no `static styles` here, since Lit's `css` tag only applies to a
 * shadow root. Article styling lives in `styles/markdown.css`.
 */

import { LitElement, html, nothing, type TemplateResult } from "lit";
import { customElement } from "lit/decorators.js";

import type { MarkdownRenderer } from "../markdown/renderer.ts";
import { StoreController } from "../state/controller.ts";
import { activeDocument } from "../state/selectors.ts";
import type { DocumentState, Session } from "../state/session.ts";
import type { Store } from "../state/store.ts";
import type { Configurable } from "./configurable.ts";

export interface ContentDeps {
  store: Store<Session>;
  renderer: MarkdownRenderer;
}

/**
 * A skeleton stands in for a document being read.
 *
 * Shaped like prose — a heading bar, paragraph blocks of varying width — so the pane
 * reads as "content is coming" rather than "something is broken". Widths are
 * deliberately uneven but *fixed* rather than random: randomness would make the
 * skeleton differ on every navigation, drawing the eye to the loading state instead
 * of past it.
 *
 * Why a skeleton rather than either alternative:
 *   - Blanking to the background flashes on every navigation.
 *   - Holding the previous document makes the click feel ignored — the app looks
 *     unresponsive even though it responded instantly.
 *
 * A skeleton acknowledges the click *and* fills the space.
 */
const SKELETON_ROWS: readonly { width: string; heading?: boolean; gap?: boolean }[] = [
  { width: "45%", heading: true },
  { width: "96%" },
  { width: "92%" },
  { width: "78%", gap: true },
  { width: "30%", heading: true },
  { width: "94%" },
  { width: "89%" },
  { width: "96%" },
  { width: "62%", gap: true },
  { width: "97%" },
  { width: "84%" },
];

@customElement("mk-content")
export class MkContent extends LitElement implements Configurable<ContentDeps> {
  #document?: StoreController<Session, DocumentState | null>;
  #path?: StoreController<Session, string | null>;
  #renderer?: MarkdownRenderer;

  /** Guards against re-running `enhance` for content that has not changed. */
  #enhancedKey: string | null = null;

  /** Which document+revision has been appended into the article so far. */
  #appendedKey: string | null = null;

  /** How much of the accumulated HTML has already been appended. */
  #appendedLength = 0;

  configure({ store, renderer }: ContentDeps): void {
    this.#document = new StoreController(this, store, activeDocument);
    this.#path = new StoreController(this, store, (s) => s.activePath);
    this.#renderer = renderer;
  }

  /** Render into the light DOM so document-level CSS reaches the article. */
  protected override createRenderRoot(): HTMLElement {
    return this;
  }

  protected override updated(): void {
    // Content first, so `enhance` sees the appended chunks.
    this.#syncArticle();
    this.#runEnhance();
  }

  /**
   * Keep the article's DOM in step with the store, without ever blanking it.
   *
   * Two jobs, and the second is why this is imperative rather than templated:
   *
   *   - **Append, don't re-render.** A progressive render calls back many times with
   *     a growing `html` string. Rendering the whole accumulated string each time
   *     would be quadratic — chunk 40 re-parsing everything chunks 1–39 produced.
   *   - **Respond immediately.** Loading swaps in a skeleton rather than holding the
   *     previous document. Holding it made the click feel ignored; blanking to the
   *     background flashed. The skeleton does both jobs — instant feedback, no flash.
   */
  #syncArticle(): void {
    const doc = this.#document?.value ?? null;
    const path = this.#path?.value ?? null;
    const article = this.querySelector<HTMLElement>(".mk-article");
    if (!article) return;

    if (doc === null) return;

    if (doc.status === "loading") {
      // Keyed per path so re-renders while loading don't rebuild the skeleton, which
      // would restart its shimmer.
      const key = `${path}:loading`;
      if (key === this.#appendedKey) return;

      article.classList.remove("mk-error");
      article.replaceChildren(buildSkeleton());
      this.#appendedKey = key;
      this.#appendedLength = 0;
      return;
    }

    if (doc.status === "error") {
      // Replaced in one operation, like any other content change. Keyed so a repeat
      // render doesn't rebuild it.
      const key = `${path}:error:${doc.error.message}`;
      if (key === this.#appendedKey) return;

      article.replaceChildren();
      article.classList.add("mk-error");
      const heading = document.createElement("h1");
      heading.textContent = "Can't open this file";
      const detail = document.createElement("p");
      detail.textContent = doc.error.message;
      article.append(heading, detail);

      this.#appendedKey = key;
      this.#appendedLength = 0;
      return;
    }

    article.classList.remove("mk-error");

    const key = `${path}:${doc.revision}`;

    if (key !== this.#appendedKey) {
      // A different document, the same one reloaded, or the first chunk arriving
      // after a skeleton. Replaced in one operation, so the skeleton never coexists
      // with real content.
      //
      // No deferral here: `navigate` already waited for a paint before committing
      // this state, so by the time it arrives the placeholder has been on screen for
      // a frame. Deferring again would add a second frame and, worse, split the
      // "show placeholder / show content" decision across two files.
      this.#insert(article, key, doc.html);
      return;
    }

    // Same render continuing: append only the new tail.
    if (doc.html.length <= this.#appendedLength) return;

    const delta = doc.html.slice(this.#appendedLength);
    this.#appendedLength = doc.html.length;

    // A template parses the fragment without executing anything and without
    // reflowing the content already in place.
    const template = document.createElement("template");
    template.innerHTML = delta;
    article.appendChild(template.content);
  }

  /** Replace the article's content in one operation. */
  #insert(article: HTMLElement, key: string, html: string): void {
    const fresh = document.createElement("template");
    fresh.innerHTML = html;
    article.replaceChildren(fresh.content);

    this.#appendedKey = key;
    this.#appendedLength = html.length;
  }

  /**
   * Run the renderer's post-DOM pass.
   *
   * Some features can't be string transforms — mermaid measures text, KaTeX builds
   * element trees — so they need the article mounted. Keyed on path+revision so an
   * unrelated re-render doesn't redo the work.
   */
  #runEnhance(): void {
    const enhance = this.#renderer?.enhance;
    const doc = this.#document?.value;
    const path = this.#path?.value;

    if (!enhance || !doc || doc.status !== "loaded" || path == null) return;

    // Wait for the whole document. Enhancing a fragment would run mermaid and KaTeX
    // over partial content and need repeating per chunk, and `enhance` is only
    // required to be idempotent, not incremental.
    if (!doc.complete) return;

    const key = `${path}:${doc.revision}`;
    if (key === this.#enhancedKey) return;
    this.#enhancedKey = key;

    const article = this.querySelector<HTMLElement>(".mk-article");
    if (!article) return;

    void Promise.resolve(enhance.call(this.#renderer, article, { path })).catch(
      (err) => {
        // A failed diagram must leave the rest of the document readable.
        console.error("[markling] enhance failed:", err);
      },
    ).finally(() => {
      // Announce that the article's DOM has settled.
      //
      // Enhancement *replaces* nodes — a diagram swaps out its `<pre>`, and syntax
      // highlighting rebuilds a code block's children as token spans. Anything holding
      // references into the article is pointing at detached nodes once that happens. Find
      // is the live case: its ranges reference text nodes, so a query active across a
      // navigation would keep highlighting code blocks that no longer exist, showing a
      // count higher than what's painted.
      //
      // An event rather than a callback so this stays the same "components emit, `mk-app`
      // translates" direction as every other cross-component signal here, and so a future
      // consumer needn't be threaded through `configure`.
      //
      // In `finally`, because a *partial* enhancement still mutated the DOM — bailing on
      // failure is exactly when stale references would go unnoticed.
      this.dispatchEvent(
        new CustomEvent("mk-content-enhanced", { bubbles: true, composed: true }),
      );
    });
  }

  protected override render(): TemplateResult {
    const doc = this.#document?.value ?? null;

    // The article element is *always* rendered, even with no document.
    //
    // Returning `nothing` when there's no document meant no element existed for
    // `#syncArticle` to populate — so the loading skeleton never appeared, because
    // the state it responds to arrives before any content does. The element is the
    // stable container; its children are what change.
    //
    // Deliberately unkeyed: keying on revision made Lit discard and recreate the
    // article on every change, which is the teardown that caused the flash.
    // `#syncArticle` owns replacement and knows the difference between "new document"
    // and "more chunks of the same one".
    const busy =
      doc?.status === "loading" || (doc?.status === "loaded" && !doc.complete);

    return html`
      <article class="mk-article" aria-busy=${busy ? "true" : nothing}></article>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-content": MkContent;
  }
}

/**
 * Build the placeholder bars.
 *
 * Plain DOM rather than a Lit template because `#syncArticle` manages the article's
 * children imperatively — mixing a templated subtree into an element Lit doesn't
 * own would leave two things claiming the same DOM.
 */
function buildSkeleton(): DocumentFragment {
  const fragment = document.createDocumentFragment();

  for (const row of SKELETON_ROWS) {
    const bar = document.createElement("div");
    bar.className = row.heading ? "mk-skeleton mk-skeleton-heading" : "mk-skeleton";
    if (row.gap) bar.classList.add("mk-skeleton-gap");
    bar.style.width = row.width;
    // Decorative: the article already carries aria-busy, so announcing each bar
    // would be noise for a screen reader.
    bar.setAttribute("aria-hidden", "true");
    fragment.appendChild(bar);
  }

  return fragment;
}
