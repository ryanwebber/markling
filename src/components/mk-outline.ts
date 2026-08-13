/**
 * The document outline: a jump list of headings.
 *
 * Deliberately built like `mk-theme-picker` — same panel chrome supplied by the shell,
 * same "takes entries as a property, emits a choice, owns no state" shape. The two are
 * the only popups the app renders itself, and they should not diverge.
 *
 * Depth is shown by **indentation alone**, no per-level icons. Six heading levels would
 * need six glyphs distinguishable at 11px, which is a design problem with no good
 * answer; indentation is what depth already means to a reader.
 */

import { LitElement, css, html, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";

import type { OutlineEntry } from "../state/outline.ts";
import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";

/**
 * How many level markers to draw, regardless of how deep the document goes.
 *
 * Five, because markers now start at one: a document using all six heading levels would
 * otherwise spend the panel's width on squares and squeeze the label out. Past this the
 * trail stops growing; the true level is still in the accessible name, so nothing is
 * lost but the visual count.
 */
const MAX_MARKERS = 5;

@customElement("mk-outline")
export class MkOutline extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    truncate,
    css`
      :host {
        display: block;
        /* Caps the panel and scrolls, rather than growing past the window. A long
           document has dozens of headings; the shell's flip logic can reposition a
           panel but cannot shrink one. */
        max-height: 60vh;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 0.25rem;
      }

      ul {
        margin: 0;
        padding: 0;
        list-style: none;
      }

      li {
        border-radius: 5px;
        /* Positioning ancestor for the active-row rail below. */
        position: relative;
      }

      button {
        /* A row of marker slots plus the label. Flex so the slots are fixed-width and
           the text takes the rest — which is what makes the markers line up into
           columns from one row to the next. */
        display: flex;
        align-items: center;
        width: 100%;
        padding: 0.3rem 0.5rem;
        border-radius: 5px;
        /* Same size and face as the palette's rows and the titlebar, so the app has
           one voice for lists of things you can jump to. */
        font-size: 0.8125rem;
        color: var(--mk-color-text);
        cursor: pointer;
        transition:
          background var(--mk-transition),
          color var(--mk-transition);
      }

      /* An accent rail on the active row, growing from nothing.
         The background tint alone is quiet enough to miss while scanning quickly; a
         hard vertical edge is the cheapest way to say "here" without adding colour to
         the text or moving anything. Scaled rather than shown/hidden so it wipes in
         from the row's centre, which reads as a response to the pointer rather than a
         second element appearing. */
      li::before {
        content: "";
        position: absolute;
        left: 0;
        top: 3px;
        bottom: 3px;
        width: 2px;
        border-radius: 1px;
        background: var(--mk-color-accent);
        transform: scaleY(0);
        transition: transform var(--mk-transition);
      }

      li:hover::before,
      li[aria-selected="true"]::before {
        transform: scaleY(1);
      }

      /* Hover and the keyboard cursor share one treatment, matching the palette:
         there is only ever one candidate row, however you arrived at it.

         The colour is restated as well as the background, so a nested row — muted at
         rest so it recedes — comes back to full strength when active. The row you're
         about to jump to shouldn't be the dimmest thing on screen. */
      button:hover,
      li[aria-selected="true"] > button {
        background: var(--mk-color-selection);
        color: var(--mk-color-text);
      }

      /* Depth markers: one per heading level, standing in for the hash characters that
         produced it — a single square for a top-level heading, two for the level below,
         and so on. So the count reads as the level directly, with no arithmetic.

         They do the indenting *and* show the level, which plain padding could not: the
         level is countable at a glance rather than estimated from a margin. And because
         every slot is the same width, markers at the same depth align vertically down
         the panel — consecutive rows form a column of squares that reads as a guide
         line, which is the nesting cue a bare indent was missing. */
      .markers {
        display: flex;
        flex: none;
        /* Separates the trail from the text it labels. Without it the last square reads
           as punctuation attached to the first word. */
        margin-right: 0.3rem;
      }

      .marker {
        display: grid;
        place-items: center;
        width: 0.4375rem;
      }

      /* Uniform: every square the same size and weight, so the row reads as a count
         rather than as a hierarchy of emphases competing with the text. */
      .marker::before {
        content: "";
        width: 3px;
        height: 3px;
        border-radius: 1px;
        background: var(--mk-color-border);
        transition: background var(--mk-transition);
      }

      /* A zero min-width is what lets the label truncate inside a flex row — without it
         the text refuses to shrink and overflows the panel instead of ellipsizing. */
      .text {
        min-width: 0;
      }

      /* A header, sticky so it survives scrolling a long outline.
         The panel is otherwise an unlabelled list of text that could be anything —
         files, commands, themes. Naming it costs one line and a count, and the count is
         genuinely useful: "34 sections" tells you to expect scrolling before you start. */
      .header {
        position: sticky;
        top: -0.25rem;
        z-index: 1;
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        gap: 0.5rem;
        margin: -0.25rem -0.25rem 0.25rem;
        padding: 0.4rem 0.6rem 0.35rem;
        border-bottom: 1px solid var(--mk-color-border);
        /* Opaque, or rows would show through as they scroll under it. */
        background: var(--mk-color-surface);
      }

      .header-title {
        color: var(--mk-color-muted);
        font-size: 0.6875rem;
        font-weight: 600;
        text-transform: uppercase;
        letter-spacing: 0.05em;
      }

      .header-count {
        color: var(--mk-color-faint);
        font-size: 0.6875rem;
        font-variant-numeric: tabular-nums;
      }

      /* Honour a reduced-motion preference. The rail and the tint still change — they
         carry the information — they just arrive instantly. */
      @media (prefers-reduced-motion: reduce) {
        button,
        li::before,
        .marker::before {
          transition: none;
        }
      }

      /* Hover and the keyboard cursor share one treatment, matching the palette:
         there is only ever one candidate row, however you arrived at it. */
      button:hover,
      li[aria-selected="true"] > button {
        background: var(--mk-color-selection);
      }

      /* The markers lift with the row. Left at their resting colour they'd look
         disabled against a highlighted background — the row would read as active while
         its own level indicator did not. */
      button:hover .marker::before,
      li[aria-selected="true"] > button .marker::before {
        background: var(--mk-color-accent);
      }

      /* The top-level headings carry slightly more weight — they're the document's
         skeleton, and the eye should find them first when scanning. */
      .depth-0 {
        font-weight: 500;
      }

      /* Deeper headings recede. Reinforces indentation for anyone scanning quickly,
         and costs nothing when the panel is read top to bottom. */
      .nested {
        color: var(--mk-color-muted);
      }

      .empty {
        padding: 0.75rem 0.5rem;
        color: var(--mk-color-faint);
        font-size: 0.8125rem;
        text-align: center;
      }
    `,
  ];

  @property({ attribute: false })
  accessor entries: readonly OutlineEntry[] = [];

  /**
   * Keyboard cursor, or -1 for "nothing selected".
   *
   * Starts at -1 rather than 0 so opening the panel doesn't pre-select the first
   * heading — this is a jump list, not a search, and there is no "best match" to
   * default to. Matches `mk-palette`'s handling of the same state.
   */
  @state()
  private accessor cursor = -1;

  protected override render(): TemplateResult {
    if (this.entries.length === 0) {
      // Shouldn't be reachable — the shell disables the button with no headings — but
      // an empty panel with no explanation would read as a failure.
      return html`<p class="empty">No headings</p>`;
    }

    return html`
      <div class="header">
        <span class="header-title">Sections</span>
        <!-- The count sets expectations before you start reading: "34" says to expect
             scrolling. Singular/plural because "1 sections" is the kind of detail that
             makes an app feel unfinished. -->
        <span class="header-count"
          >${this.entries.length} ${this.entries.length === 1 ? "heading" : "headings"}</span
        >
      </div>
      <ul role="menu" aria-label="Document outline">
        ${this.entries.map((entry, index) => this.#renderRow(entry, index))}
      </ul>
    `;
  }

  #renderRow(entry: OutlineEntry, index: number): TemplateResult {
    // One marker per level, so a top-level heading gets a single square rather than
    // none — the count *is* the level, which is only true if it starts at one.
    const markers = Math.min(entry.depth + 1, MAX_MARKERS);
    // Roving tabindex: exactly one row is in the tab order, and it's the one the
    // cursor is on. Hardcoding row 0 as the only focusable row made every other row
    // unfocusable, so arrow keys moved the highlight while focus stayed put — and
    // `focus()` on a `tabindex="-1"` element inside a shadow root is a no-op.
    const focusable = index === (this.cursor === -1 ? 0 : this.cursor);

    return html`
      <li role="none" aria-selected=${index === this.cursor ? "true" : "false"}>
        <button
          role="menuitem"
          class=${entry.depth === 0 ? "depth-0" : "nested"}
          title=${entry.text}
          aria-label="Heading level ${entry.level}: ${entry.text}"
          tabindex=${focusable ? "0" : "-1"}
          @click=${() => this.#choose(entry)}
          @mouseenter=${() => (this.cursor = index)}
          @keydown=${this.#onKeydown}
        >
          <!-- Decorative: the level is already stated in the row's aria-label, so
               announcing three squares would be noise. -->
          <span class="markers" aria-hidden="true">
            ${Array.from({ length: markers }, () => html`<span class="marker"></span>`)}
          </span>
          <span class="text truncate">${entry.text}</span>
        </button>
      </li>
    `;
  }

  /** Focus the first row, so the panel is usable from the keyboard on open. */
  focusFirst(): void {
    this.renderRoot.querySelector<HTMLElement>("button")?.focus();
  }

  /**
   * Arrow-key navigation.
   *
   * An arrow *property* rather than a method: Lit binds an event listener to the host,
   * but a `#private` method referenced as `this.#onKeydown` is passed unbound, and
   * invoking it then fails the brand check on the private field it touches. The other
   * components in this app use the same shape for the same reason.
   */
  #onKeydown = (event: KeyboardEvent): void => {
    const last = this.entries.length - 1;
    // Where the cursor effectively is. With nothing selected the focused row is the
    // first one (see the roving tabindex), so treating -1 as "before row 0" would make
    // the first ArrowDown a no-op: it would move the cursor onto the row already
    // focused, and the user would have to press twice to get anywhere.
    const current = this.cursor === -1 ? 0 : this.cursor;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        // Stops at the end rather than wrapping, as the palette does: wrapping in a
        // list you're scanning loses your place.
        this.#moveTo(Math.min(current + 1, last));
        return;

      case "ArrowUp":
        event.preventDefault();
        this.#moveTo(Math.max(current - 1, 0));
        return;

      case "Home":
        event.preventDefault();
        this.#moveTo(0);
        return;

      case "End":
        event.preventDefault();
        this.#moveTo(last);
        return;

      case "Enter":
      case " ": {
        event.preventDefault();
        const entry = this.entries[current];
        if (entry) this.#choose(entry);
        return;
      }

      // Escape is handled by the shell, which owns dismissal for both panels.
      default:
        return;
    }
  };

  /**
   * Move the cursor and the DOM focus together.
   *
   * Focus has to follow, or arrow keys would move a highlight while the real focus
   * stayed on row one — and the next keystroke would be delivered somewhere the user
   * isn't looking.
   *
   * Awaits `updateComplete` before focusing. Setting `cursor` re-renders the rows (it
   * drives `aria-selected` and `tabindex`), so querying immediately would focus an
   * element Lit is about to replace — the focus would land and then be thrown away.
   */
  #moveTo(index: number): void {
    this.cursor = index;

    void this.updateComplete.then(() => {
      const rows = this.renderRoot.querySelectorAll<HTMLElement>("button");
      const row = rows[index];
      if (!row) return;

      // Focus first, since it's the part that matters — it's what makes the next
      // keystroke land on the right row.
      row.focus();

      // Then keep the cursor visible in a panel that scrolls.
      //
      // Guarded because `scrollIntoView` is a real-layout API that jsdom doesn't
      // implement, and this runs inside a `.then()` — so a bare call throws an
      // *unhandled rejection* rather than a visible failure. The tests still passed;
      // vitest just reported 17 stray errors and warned they could mask real ones.
      //
      // Feature-detected rather than stubbed in the test setup: scrolling a focused
      // element into view is a progressive enhancement, and an environment without
      // layout has nothing to scroll.
      row.scrollIntoView?.({ block: "nearest" });
    });
  }

  #choose(entry: OutlineEntry): void {
    this.dispatchEvent(
      new CustomEvent("mk-outline-choose", {
        detail: { id: entry.id },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-outline": MkOutline;
  }
}
