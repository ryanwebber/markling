/**
 * The article-width drag handle.
 *
 * A grip pill sitting just outside the article's right edge, dragged to widen or
 * narrow the measure.
 *
 * Two things about its placement are load-bearing, and both are owned by `mk-app`
 * rather than this file — it can't see the article, which lives in light DOM:
 *
 *   - **It tracks the content edge, not the window edge.** A handle pinned to the
 *     window would sit far from the thing it resizes on a wide display, and the
 *     relationship between the two would be invisible.
 *   - **It follows the pointer 1:1 while dragging.** That falls out of the geometry
 *     rather than being animated: the article is centred, so a centred box whose
 *     measure grows by twice the pointer's travel has an edge that moves by exactly
 *     the travel. `CENTRED_GROWTH` is what makes the grip stay under the cursor.
 *
 * Position arrives as two custom properties (`--mk-handle-x`, `--mk-handle-y`) set
 * by the shell, which measures. Owns no width state either: the current width is a
 * property and each drag frame emits a new one, so the persisted value stays the
 * single source of truth.
 */

import { LitElement, css, html, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";

import {
  CONTENT_WIDTH_MAX,
  CONTENT_WIDTH_MIN,
  clampContentWidth,
} from "../bridge/types.ts";
import { chromeBase } from "../styles/chrome.ts";

/**
 * A centred box grows on both sides, so the measure changes by twice the pointer's
 * horizontal travel — which is also what keeps the grip under the cursor.
 */
const CENTRED_GROWTH = 2;

@customElement("mk-width-handle")
export class MkWidthHandle extends LitElement {
  static override styles = [
    chromeBase,
    css`
      :host {
        /* Fixed rather than absolute: the scroll container is the positioning
           ancestor, and an absolute child of a scroller anchors to the scrolling
           content — the same trap that once hid the titlebar and the back-to-top
           button. The shell supplies viewport coordinates to match. */
        position: fixed;
        left: var(--mk-handle-x, 50%);
        top: var(--mk-handle-y, 50%);
        /* Centred on the anchor point, so the shell can supply the content edge and
           the vertical middle without knowing this element's size. */
        transform: translate(-50%, -50%);
        z-index: 10;
        display: block;
      }

      /* The target. Larger than the pill, because a 10px-wide grip is hard to hit
         and the padding costs nothing — it's the only thing in the gutter. */
      .hit {
        display: grid;
        place-items: center;
        padding: 0.5rem 0.4rem;
        cursor: col-resize;
        touch-action: none;
      }

      .hit:focus-visible {
        outline: none;
      }

      /* The pill. Faint at rest — present enough to be discoverable, quiet enough
         not to compete with the text it sits beside. */
      .pill {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 3px;
        width: 10px;
        height: 34px;
        border-radius: 999px;
        background: var(--mk-color-surface);
        border: 1px solid var(--mk-color-border);
        opacity: 0.5;
        transition:
          opacity var(--mk-transition),
          background var(--mk-transition),
          border-color var(--mk-transition);
      }

      .hit:hover .pill,
      .hit:focus-visible .pill,
      :host([dragging]) .pill {
        opacity: 1;
      }

      :host([dragging]) .pill,
      .hit:focus-visible .pill {
        border-color: var(--mk-color-accent);
      }

      /* Three dots, the conventional grip. */
      .dot {
        width: 2px;
        height: 2px;
        border-radius: 50%;
        background: var(--mk-color-faint);
        transition: background var(--mk-transition);
      }

      .hit:hover .dot,
      :host([dragging]) .dot,
      .hit:focus-visible .dot {
        background: var(--mk-color-muted);
      }

      :host([dragging]) .dot {
        background: var(--mk-color-accent);
      }

      /* A readout, shown only while dragging.
         Without it the handle gives no indication of what it's setting, and the
         article's own reflow is too subtle to read as a number. Placed *above* the
         grip: to the right it sat in the gutter, which is the one part of the window
         whose width the drag itself is changing — so the label drifted with the edge
         and ran out of room at the wide clamp. Above, it moves only with the grip. */
      .readout {
        position: absolute;
        bottom: 100%;
        left: 50%;
        transform: translateX(-50%);
        margin-bottom: 0.35rem;
        padding: 0.15rem 0.4rem;
        border-radius: 4px;
        background: var(--mk-color-surface);
        border: 1px solid var(--mk-color-border);
        color: var(--mk-color-muted);
        font-size: 0.6875rem;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        pointer-events: none;
      }

      @media (prefers-reduced-motion: reduce) {
        .pill,
        .dot {
          transition: none;
        }
      }
    `,
  ];

  /** Current width in `rem`. Null means the stylesheet default is in effect. */
  @property({ type: Number })
  accessor width: number | null = null;

  /**
   * The default width in `rem`, resolved from the stylesheet by the shell.
   *
   * Needed because a drag has to start from a number, and `width` is null until the
   * user has ever set one. Resolving it here would mean reading computed style from
   * inside a component that otherwise needs no layout knowledge.
   */
  @property({ type: Number })
  accessor defaultWidth = 44;

  /**
   * The article's zoom factor — 1 at 100%, 2 at 200%.
   *
   * Needed because the width is set in `rem` but dragged in pointer pixels, and zoom
   * changes the exchange rate between them: a `rem` inside a zoomed article occupies
   * `zoom × root font size` pixels on screen. Without this the grip drifts away from the
   * pointer at any non-default zoom — at 200% the article's edge moves twice as far as the
   * cursor, which is precisely the 1:1 tracking this component exists to preserve.
   *
   * Supplied by the shell rather than read here: zoom lives in settings, and this
   * component takes no store.
   */
  @property({ type: Number })
  accessor scale = 1;

  @property({ type: Boolean, reflect: true })
  accessor dragging = false;

  /** Width at the moment the drag started, in `rem`. */
  #startWidth = 0;

  /** Pointer x at the moment the drag started. */
  #startX = 0;

  /** Pixels per `rem`, sampled once per drag rather than per frame. */
  #pixelsPerRem = 16;

  @state()
  private accessor live: number | null = null;

  protected override render(): TemplateResult {
    const shown = this.live ?? this.width ?? this.defaultWidth;

    return html`
      <div
        class="hit"
        role="separator"
        aria-orientation="vertical"
        aria-label="Article width"
        aria-valuenow=${Math.round(shown)}
        aria-valuemin=${CONTENT_WIDTH_MIN}
        aria-valuemax=${CONTENT_WIDTH_MAX}
        tabindex="0"
        title="Drag to resize · double-click to reset"
        @pointerdown=${this.#onPointerDown}
        @dblclick=${this.#onDoubleClick}
        @keydown=${this.#onKeydown}
      >
        <div class="pill" aria-hidden="true">
          <span class="dot"></span>
          <span class="dot"></span>
          <span class="dot"></span>
        </div>
        ${this.dragging
          ? html`<div class="readout">${Math.round(shown)}rem</div>`
          : html``}
      </div>
    `;
  }

  /**
   * Begin a drag.
   *
   * `setPointerCapture` rather than window listeners: capture routes every
   * subsequent event for this pointer here even when it leaves the grip — which it
   * immediately does, since the grip moves with the content edge and the pointer
   * outruns it at the clamp. It also delivers `pointercancel`, so a system gesture
   * can't leave the handle stuck in a dragging state.
   */
  #onPointerDown(event: PointerEvent): void {
    // Primary button only. A right-click drag would otherwise resize while the
    // context menu is up.
    if (event.button !== 0) return;

    event.preventDefault();

    const hit = event.currentTarget as HTMLElement;
    hit.setPointerCapture(event.pointerId);

    this.#startX = event.clientX;
    this.#startWidth = this.width ?? this.defaultWidth;
    // Sampled from the root font size, so a user who changed `--mk-font-size` gets a
    // handle that still tracks their pointer 1:1 — then scaled by the article's zoom,
    // which multiplies how many screen pixels one `rem` of measure occupies.
    this.#pixelsPerRem = pixelsPerRem() * (this.scale > 0 ? this.scale : 1);
    this.dragging = true;
    this.live = this.#startWidth;

    hit.addEventListener("pointermove", this.#onPointerMove);
    hit.addEventListener("pointerup", this.#onPointerUp);
    // Treated as a commit rather than a revert: the user has seen the width they
    // dragged to, so snapping back would be the surprise.
    hit.addEventListener("pointercancel", this.#onPointerUp);
  }

  #onPointerMove = (event: PointerEvent): void => {
    if (!this.dragging) return;

    // Rightward travel widens. The grip sits at the right edge, so this is the
    // direction that "grab the edge and pull" implies.
    const deltaRem = (event.clientX - this.#startX) / this.#pixelsPerRem;
    const next = clampContentWidth(this.#startWidth + deltaRem * CENTRED_GROWTH);

    this.live = next;
    // Rounded on the wire so the persisted value and the readout agree, and so a
    // drag doesn't emit dozens of distinct sub-pixel widths.
    this.#emit(Math.round(next), false);
  };

  #onPointerUp = (event: PointerEvent): void => {
    const hit = event.currentTarget as HTMLElement;
    hit.removeEventListener("pointermove", this.#onPointerMove);
    hit.removeEventListener("pointerup", this.#onPointerUp);
    hit.removeEventListener("pointercancel", this.#onPointerUp);

    const final = this.live;
    this.dragging = false;
    this.live = null;

    // The commit. Every move emitted `persist: false`, so without this the width
    // would be applied and never written — lost on the next launch.
    if (final !== null) this.#emit(Math.round(final), true);
  };

  /** Double-click resets to the stylesheet default, as a divider conventionally does. */
  #onDoubleClick(event: MouseEvent): void {
    event.preventDefault();
    this.#reset();
  }

  /**
   * Arrow keys nudge the width.
   *
   * The grip is focusable, so it must do something when focused — and a resize
   * affordance reachable only by pointer is one a keyboard user simply doesn't have.
   */
  #onKeydown(event: KeyboardEvent): void {
    const current = this.width ?? this.defaultWidth;

    // Coarse step on shift, matching the convention for nudging anything else.
    const step = event.shiftKey ? 8 : 2;

    switch (event.key) {
      case "ArrowLeft":
        event.preventDefault();
        this.#emit(clampContentWidth(current - step), true);
        return;
      case "ArrowRight":
        event.preventDefault();
        this.#emit(clampContentWidth(current + step), true);
        return;
      // Reset, the keyboard equivalent of the double-click.
      case "Escape":
        event.preventDefault();
        this.#reset();
        return;
      default:
        return;
    }
  }

  /** Clear the override, so the stylesheet (or a theme) decides again. */
  #reset(): void {
    this.dispatchEvent(
      new CustomEvent("mk-content-width", {
        detail: { width: null, persist: true },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #emit(width: number, persist: boolean): void {
    this.dispatchEvent(
      new CustomEvent("mk-content-width", {
        detail: { width, persist },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

/**
 * Resolve `1rem` in pixels.
 *
 * Read from the root font size rather than assumed to be 16: `--mk-font-size` is a
 * documented token users override, and a hardcoded 16 would make the handle drift
 * away from the pointer for anyone who had.
 */
function pixelsPerRem(): number {
  const size = parseFloat(
    getComputedStyle(document.documentElement).fontSize || "16",
  );
  return Number.isFinite(size) && size > 0 ? size : 16;
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-width-handle": MkWidthHandle;
  }
}
