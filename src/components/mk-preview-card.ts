/**
 * The hover preview card.
 *
 * A miniature of the linked document: real rendered markdown at `transform: scale()`,
 * scrollable, and clickable to open at whatever position you scrolled to.
 *
 * Scaling rather than smaller fonts is what makes the last part work. The miniature is
 * a *proportional* copy, so a scroll offset inside it maps to the real document by
 * dividing by the scale factor — no per-element measurement, and headings, code blocks,
 * and tables all shrink together instead of unevenly.
 *
 * ## Why the content is in a shadow root
 *
 * `mk-content` renders the *active* document into the light DOM deliberately, so
 * `custom.css` can reach it with plain selectors. A preview is the opposite case: it
 * shows a document the user hasn't opened, so it should be as close to inert as a piece
 * of the page can be. Three layers achieve that, in order of how much they contain:
 *
 *   1. **Sanitizing** (`marked-renderer.ts`) — no scripts, no `<style>`, no event
 *      handlers, no `javascript:` URLs. Shared with the main article.
 *   2. **This shadow root** — scopes ids and selectors structurally, and retargets
 *      events to the host, so the document-level link interceptor sees the card rather
 *      than a link inside it. That covers pointer interaction and id collisions on its
 *      own; see `markdown/preview-dom.ts` for what it doesn't cover.
 *   3. **`inert` plus sterilizing** (`markdown/preview-dom.ts`) — the miniature is still
 *      keyboard-reachable through a shadow boundary, and `pointer-events: none` does
 *      nothing about that. `inert` makes it unfocusable; stripping `href` means an
 *      activation that somehow happened anyway has nowhere to go.
 *
 * The cost of layer 2 is that `styles/markdown.css` no longer reaches the content, since
 * document stylesheets stop at a shadow boundary. So this component *adopts* that same
 * sheet inside its root. That's the trade being made deliberately: one import to keep
 * the sheet reachable, in exchange for the preview being unable to touch the real
 * document at all.
 *
 * An `<iframe>` would isolate more strongly still, but not for free: a separate document
 * means no inherited theme tokens, a second CSP context, `postMessage` for every scroll
 * event, and a load/paint cycle on every hover — which is precisely the latency this
 * feature is built to avoid. A shadow root plus a sterilizing pass gets the isolation
 * that matters here, synchronously.
 */

import { LitElement, css, html, nothing, unsafeCSS, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";

import { sterilizePreview } from "../markdown/preview-dom.ts";
import type { PreviewAnchor, PreviewState } from "../state/preview.ts";
import { chromeBase } from "../styles/chrome.ts";

// The article stylesheet as a string, so it can be adopted *inside* this shadow root.
//
// Imported with `?inline` rather than for its side effect: a bare import would inject it
// into the document (where it already is, via main.ts) and still not cross the shadow
// boundary. This is the one place the sheet is needed as text.
import articleCss from "../styles/markdown.css?inline";

/**
 * How much to shrink the document.
 *
 * 0.55 shows roughly twice the content of the real view at a size that's still
 * readable enough to recognise what you're looking at — the point is orientation, not
 * reading.
 */
export const PREVIEW_SCALE = 0.55;

/** Card dimensions, in CSS pixels. */
const CARD_WIDTH = 380;
const CARD_HEIGHT = 300;

/** Gap between the card and the link it describes. */
const OFFSET = 10;

/** Height of the card's header, kept in one place so the viewport can subtract it. */
const HEADER_HEIGHT = 24;

@customElement("mk-preview-card")
export class MkPreviewCard extends LitElement {
  static override styles = [
    chromeBase,

    // The same rules the real article uses, adopted into this root so the miniature
    // looks like the document it previews. Everything below overrides from here.
    unsafeCSS(articleCss),

    css`
      :host {
        position: fixed;
        z-index: 60;
        display: block;
        /* Dimensions come from the constants above, applied as inline custom
           properties, so the layout and the positioning maths can't disagree. */
        width: var(--mk-preview-width);
        height: var(--mk-preview-height);
        border: 1px solid var(--mk-color-border);
        border-radius: var(--mk-radius);
        background: var(--mk-color-bg);
        box-shadow: 0 8px 28px rgb(0 0 0 / 22%);
        overflow: hidden;
        cursor: pointer;
      }

      .header {
        display: flex;
        align-items: center;
        gap: 0.3rem;
        height: var(--mk-preview-header);
        padding: 0 0.5rem;
        border-bottom: 1px solid var(--mk-color-border);
        background: var(--mk-color-surface);
        font-size: 0.6875rem;
        color: var(--mk-color-muted);
      }

      .name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
      }

      .hint {
        flex: none;
        color: var(--mk-color-faint);
      }

      .viewport {
        height: calc(100% - var(--mk-preview-header));
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .viewport::-webkit-scrollbar {
        width: 6px;
      }

      .viewport::-webkit-scrollbar-thumb {
        border-radius: 3px;
        background: var(--mk-color-border);
      }

      /* The miniature.
       *
       * A transform doesn't affect layout, so the scaled content would still reserve
       * its unscaled width and height: too wide (a horizontal scrollbar) and far too
       * tall (a long run of empty space below the content, since the box keeps its
       * full height while only the top 55% is painted).
       *
       * The width rule fixes the first. The second cannot be fixed with a percentage
       * margin: percentage margins — vertical ones included — resolve against the
       * containing block's *width*, not its height, so the correction would be wrong by
       * whatever the aspect ratio happened to be. Instead the stage is given the scaled
       * height explicitly (measured in #trackHeight) and clips the overflow, which
       * states the intent directly and stays correct as images load. */
      .stage {
        overflow: hidden;
      }

      .scaled {
        transform: scale(var(--mk-preview-scale));
        transform-origin: top left;
        width: calc(100% / var(--mk-preview-scale));

        /* Inert, and deliberately so: the miniature contains real anchors, which would
           otherwise be picked up by the document-level link and hover-preview handlers
           and resolved against the *active* document rather than the previewed one —
           a click inside the card would navigate somewhere unrelated. Every pointer
           event belongs to the card as a whole. Scrolling still works, because the
           wheel then targets the scrollable viewport. */
        pointer-events: none;
      }

      /* Article overrides -------------------------------------------------------
       *
       * The adopted sheet is written for a full-width pane. Three things need to
       * change at preview size, and only these three. */

      /* 1. Padding and width. The article centres itself in a 44rem column with 3rem
       *    of padding; in a 380px card that computes to almost no content at all. The
       *    scale factor is already applied by the transform, so this padding is in
       *    pre-scale pixels and lands at roughly 9px on screen. */
      .mk-article {
        max-width: none;
        margin: 0;
        padding: 1rem;
      }

      /* 2. Images. Unscaled they overflow the card entirely — a 1200px screenshot is
       *    three times the miniature's width. The adopted sheet's max-width of 100% is
       *    relative to the *unscaled* article box, so it's honoured but still far
       *    too large relative to the shrunken text; capping the height keeps a tall
       *    image from filling the whole preview on its own. */
      .mk-article img {
        max-width: 100%;
        max-height: 12rem;
        object-fit: contain;
      }

      /* 3. Overflow. A wide table or a long code line must not widen the card or
       *    introduce a second scroll axis — vertical scrolling is the card's only
       *    interaction. */
      .mk-article pre {
        overflow-x: hidden;
      }

      .mk-article pre code {
        white-space: pre-wrap;
        word-break: break-word;
      }

      .mk-article table {
        table-layout: fixed;
      }

      .mk-article td,
      .mk-article th {
        overflow: hidden;
        text-overflow: ellipsis;
        word-break: break-word;
      }

      /* Placeholder bars, matching the article skeleton's look at preview scale. */
      .skeleton {
        padding: 1rem;
      }

      .bar {
        height: 0.6rem;
        margin-bottom: 0.5rem;
        border-radius: 3px;
        background: var(--mk-color-border);
        opacity: 0.5;
      }

      .bar.heading {
        height: 0.9rem;
        width: 50%;
        margin-bottom: 0.75rem;
        opacity: 0.65;
      }

      @media (prefers-reduced-motion: no-preference) {
        .bar {
          animation: mk-preview-pulse 1.6s ease-in-out infinite;
        }
      }

      @keyframes mk-preview-pulse {
        0%,
        100% {
          opacity: 0.35;
        }
        50% {
          opacity: 0.65;
        }
      }
    `,
  ];

  @property({ attribute: false })
  accessor preview!: Exclude<PreviewState, { status: "none" }>;

  /**
   * Scroll offset within the miniature, in scaled pixels.
   *
   * Not named `scrollTop`: that shadows `HTMLElement.scrollTop`, which breaks the
   * element type itself — same collision as `title` on the titlebar.
   */
  @state()
  private accessor offset = 0;

  /** Which content is currently in the DOM, so it isn't re-inserted. */
  #insertedPath: string | null = null;

  /** Observes the miniature's height, so the stage can track it as images load. */
  #resize?: ResizeObserver;

  override connectedCallback(): void {
    super.connectedCallback();
    // Moving the pointer into the card must not dismiss it — that's what makes it
    // scrollable at all.
    this.addEventListener("pointerenter", this.#onPointerEnter);
    this.addEventListener("pointerleave", this.#onPointerLeave);
    this.addEventListener("click", this.#onClick);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.removeEventListener("pointerenter", this.#onPointerEnter);
    this.removeEventListener("pointerleave", this.#onPointerLeave);
    this.removeEventListener("click", this.#onClick);
    this.#resize?.disconnect();
    this.#resize = undefined;
  }

  protected override updated(): void {
    this.#position();
    this.#syncContent();
  }

  protected override render(): TemplateResult {
    const name =
      this.preview.status === "ready" ? this.preview.content.name : this.preview.name;

    return html`
      <div class="header">
        <span class="name">${name}</span>
        <span class="hint">click to open</span>
      </div>
      <div class="viewport" @scroll=${this.#onScroll}>
        ${this.preview.status === "loading"
          ? html`
              <div class="skeleton" aria-hidden="true">
                <div class="bar heading"></div>
                <div class="bar" style="width: 94%"></div>
                <div class="bar" style="width: 88%"></div>
                <div class="bar" style="width: 72%"></div>
                <div class="bar heading" style="width: 34%"></div>
                <div class="bar" style="width: 91%"></div>
                <div class="bar" style="width: 96%"></div>
              </div>
            `
          : nothing}
        <div class="stage">
          <div class="scaled mk-article" inert aria-hidden="true"></div>
        </div>
      </div>
    `;
  }

  /**
   * Insert the rendered HTML.
   *
   * Imperative for the same reason as `mk-content`: the HTML is already sanitized, and
   * templating it would re-parse the whole string on every unrelated re-render — of
   * which there are many here, since scrolling updates state.
   */
  #syncContent(): void {
    if (this.preview.status !== "ready") {
      this.#insertedPath = null;
      return;
    }

    const { content } = this.preview;
    if (content.path === this.#insertedPath) return;

    const body = this.renderRoot.querySelector<HTMLElement>(".scaled");
    if (!body) return;

    const template = document.createElement("template");
    template.innerHTML = content.html;
    // Second pass, after sanitizing: drops ids and hrefs so a preview can't be
    // confused with the real document. See markdown/preview-dom.ts.
    sterilizePreview(template.content);
    body.replaceChildren(template.content);

    this.#insertedPath = content.path;

    // A new document starts at the top rather than inheriting the previous scroll.
    const viewport = this.renderRoot.querySelector<HTMLElement>(".viewport");
    if (viewport) viewport.scrollTop = 0;
    this.offset = 0;

    this.#trackHeight(body);
  }

  /**
   * Keep the stage exactly as tall as the scaled content.
   *
   * The transform doesn't shrink the layout box, so without this the scroller would
   * offer the *unscaled* height — for a 55% scale, nearly half the scroll range would
   * be empty space below the content.
   *
   * Observed rather than measured once: images have no height until they decode, and a
   * fixed measurement taken at insertion would leave the stage too short (content
   * clipped) or too tall (empty space back again) as soon as one arrived.
   */
  #trackHeight(body: HTMLElement): void {
    const stage = body.parentElement;
    if (!stage) return;

    const apply = (): void => {
      stage.style.height = `${Math.ceil(body.offsetHeight * PREVIEW_SCALE)}px`;
    };

    this.#resize?.disconnect();
    // Guarded because ResizeObserver is a layout API: absent in the node test
    // environment, where this component isn't exercised anyway.
    if (typeof ResizeObserver === "function") {
      this.#resize = new ResizeObserver(apply);
      this.#resize.observe(body);
    }
    apply();
  }

  /**
   * Place the card near the link without covering it or leaving the viewport.
   *
   * Below the link by preference, flipped above when there isn't room — the same
   * reasoning as the theme panel: a card clipped by the window edge reads as a
   * rendering bug.
   */
  #position(): void {
    const anchor: PreviewAnchor = this.preview.anchor;
    const margin = 8;

    let left = anchor.left;
    if (left + CARD_WIDTH > window.innerWidth - margin) {
      left = Math.max(margin, window.innerWidth - margin - CARD_WIDTH);
    }

    const below = anchor.bottom + OFFSET;
    const fitsBelow = below + CARD_HEIGHT <= window.innerHeight - margin;
    const top = fitsBelow
      ? below
      : Math.max(margin, anchor.top - OFFSET - CARD_HEIGHT);

    this.style.left = `${Math.round(left)}px`;
    this.style.top = `${Math.round(top)}px`;
    // Set alongside the position so the CSS dimensions and this maths always agree.
    this.style.setProperty("--mk-preview-width", `${CARD_WIDTH}px`);
    this.style.setProperty("--mk-preview-height", `${CARD_HEIGHT}px`);
    this.style.setProperty("--mk-preview-header", `${HEADER_HEIGHT}px`);
    this.style.setProperty("--mk-preview-scale", `${PREVIEW_SCALE}`);
  }

  #onScroll(event: Event): void {
    this.offset = (event.target as HTMLElement).scrollTop;
  }

  #onPointerEnter = (): void => {
    this.dispatchEvent(
      new CustomEvent("mk-preview-keep", { bubbles: true, composed: true }),
    );
  };

  #onPointerLeave = (): void => {
    this.dispatchEvent(
      new CustomEvent("mk-preview-leave", { bubbles: true, composed: true }),
    );
  };

  #onClick = (): void => {
    if (this.preview.status !== "ready") return;

    // Convert the miniature's offset into the real document's coordinate space.
    // Because the copy is proportional, dividing by the scale is exact — no
    // per-element measurement needed.
    this.dispatchEvent(
      new CustomEvent("mk-preview-open", {
        detail: {
          path: this.preview.content.path,
          scrollTop: Math.round(this.offset / PREVIEW_SCALE),
        },
        bubbles: true,
        composed: true,
      }),
    );
  };
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-preview-card": MkPreviewCard;
  }
}
