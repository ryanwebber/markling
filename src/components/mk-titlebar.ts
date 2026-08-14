/**
 * The overlay titlebar.
 *
 * With `titleBarStyle: "Overlay"` the traffic lights float over our content, so
 * this reserves the strip they occupy and provides the window drag region.
 *
 * Two bugs shaped this file, both worth knowing before editing:
 *
 *  1. The drag region must NOT be an `inset: 0` overlay. It paints above the
 *     buttons and swallows every click, which looks exactly like unwired
 *     handlers. It's now a flex sibling that fills the leftover space, so it
 *     drags where there's nothing to click and nowhere else.
 *  2. This element must not live inside the scroll container. Being
 *     `position: absolute` inside a scroller anchors it to scrolling content, so
 *     it slides away. `mk-app` now renders it as a sibling of `.main`.
 *
 * The centre is a *label row*, not just a name: an `annotation` slot follows the
 * filename for the modified date. Slotted rather than a property because this
 * component stays a pure function of its properties and takes no store — the shell
 * owns what annotates the title, and this owns where it goes.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";

import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";

@customElement("mk-titlebar")
export class MkTitlebar extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    truncate,
    css`
      :host {
        display: flex;
        align-items: center;
        gap: 0.25rem;
        flex: none;
        height: var(--mk-titlebar-height);
        padding-inline: 0.5rem;
        background: var(--mk-color-bg);
        border-bottom: 1px solid transparent;
        transition: border-color var(--mk-transition);
      }

      /* Only show a divider once content has scrolled under the bar, so the
         chrome is invisible at rest. */
      :host([scrolled]) {
        border-bottom-color: var(--mk-color-border);
      }

      /* Traffic lights occupy the top-left; nothing of ours may sit there. Only
         applied when the sidebar isn't already providing the offset. */
      .lights-inset {
        flex: none;
        width: var(--mk-titlebar-inset, 4.75rem);
      }

      /* The drag region: fills leftover space rather than overlaying the bar, so
         it can't intercept button clicks. */
      .drag {
        flex: 1;
        align-self: stretch;
        min-width: 0;
        display: flex;
        align-items: center;
        justify-content: center;
      }

      /* The name and whatever annotates it (the modified date), as one centred
         group. A row rather than the name alone so the annotation shares the
         centring — appended to .title it would push the filename off centre by
         its own width. Baseline alignment so the smaller date sits on the name's
         baseline instead of floating at its optical middle. */
      .label {
        display: flex;
        align-items: baseline;
        min-width: 0;
        max-width: 100%;
      }

      .title {
        max-width: 100%;
        font-size: 0.8125rem;
        font-weight: 500;
        color: var(--mk-color-muted);
        pointer-events: none;
      }

      .group {
        display: flex;
        flex: none;
        gap: 0.125rem;
      }

      /* The outline button is a different *kind* of action from back/forward — it
         opens a menu rather than moving through history — so it sits apart rather
         than reading as a third navigation arrow. */
      .outline {
        margin-left: 0.375rem;
      }

      button {
        display: grid;
        place-items: center;
        width: 26px;
        height: 26px;
        border-radius: 5px;
        color: var(--mk-color-faint);
        transition:
          background var(--mk-transition),
          color var(--mk-transition);
      }

      button:hover:not(:disabled) {
        background: var(--mk-color-surface);
        color: var(--mk-color-text);
      }

      button:disabled {
        opacity: 0.35;
      }

      svg {
        width: 15px;
        height: 15px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.6;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
    `,
  ];

  /**
   * Not named `title`: that shadows `HTMLElement.title` and would give the whole
   * titlebar a native tooltip.
   */
  @property({ type: String })
  accessor label = "";

  @property({ type: Boolean, reflect: true })
  accessor scrolled = false;

  @property({ type: Boolean })
  accessor canToggleSidebar = false;

  @property({ type: Boolean })
  accessor sidebarCollapsed = false;

  /** True when the sidebar is showing and already clears the traffic lights. */
  @property({ type: Boolean })
  accessor lightsCleared = false;

  @property({ type: Boolean })
  accessor canGoBack = false;

  @property({ type: Boolean })
  accessor canGoForward = false;

  /**
   * False when there's nothing to jump to, which disables the outline button.
   *
   * The shell also gates this on the document being *completely* rendered: under
   * progressive rendering an outline built from partial content would be missing its
   * later headings, and a jump list that silently grows is worse than one that waits.
   */
  @property({ type: Boolean })
  accessor canShowOutline = false;

  /**
   * Whether editing is possible: a document is showing *and* an editor is
   * configured. False removes the button rather than disabling it — see `render`.
   */
  @property({ type: Boolean })
  accessor canEdit = false;

  #emit(type: string): void {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true }));
  }

  protected override render(): TemplateResult {
    return html`
      ${this.lightsCleared ? nothing : html`<span class="lights-inset"></span>`}

      <div class="group">
        ${this.canToggleSidebar
          ? html`
              <button
                title=${this.sidebarCollapsed ? "Show sidebar" : "Hide sidebar"}
                aria-label=${this.sidebarCollapsed
                  ? "Show sidebar"
                  : "Hide sidebar"}
                @click=${() => this.#emit("mk-toggle-sidebar")}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <rect x="1.5" y="2.5" width="13" height="11" rx="2" />
                  <line x1="6" y1="2.5" x2="6" y2="13.5" />
                </svg>
              </button>
            `
          : nothing}

        <button
          title="Back"
          aria-label="Back"
          ?disabled=${!this.canGoBack}
          @click=${() => this.#emit("mk-go-back")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10 3.5L5.5 8l4.5 4.5" />
          </svg>
        </button>
        <button
          title="Forward"
          aria-label="Forward"
          ?disabled=${!this.canGoForward}
          @click=${() => this.#emit("mk-go-forward")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M6 3.5L10.5 8 6 12.5" />
          </svg>
        </button>

        <!-- Jump to a section. Disabled until the whole document is rendered, since a
             partial outline would silently grow as later chunks arrive. -->
        <button
          class="outline"
          title="Jump to section"
          aria-label="Jump to section"
          aria-haspopup="menu"
          ?disabled=${!this.canShowOutline}
          @click=${this.#onOutlineClick}
        >
          <!-- Stacked lines of decreasing width: a document outline. Distinct at 15px
               from the sidebar's rectangle and the theme's circle, which is the whole
               requirement for an icon in a four-button row.

               Widths step 11 → 7 → 3 so every line stays centred on x=8: each start
               moves in by 2 and each width shrinks by 4, which is what keeps the two
               edges symmetrical. Earlier widths (11, 7.5, 4) drifted the centres to
               8, 8.25, 8.5 — a visible rightward lean on the bottom line. -->
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M2.5 4h11" />
            <path d="M4.5 8h7" />
            <path d="M6.5 12h3" />
          </svg>
        </button>
      </div>

      <!-- Tauri interprets this attribute; dragging here moves the window. It
           fills the gap between button groups rather than covering them. -->
      <div class="drag" data-tauri-drag-region>
        <span class="label">
          <span class="title truncate">${this.label}</span>
          <!-- The modified date, passed in by the shell rather than rendered here:
               this component takes no store, and a date is not a title. The slot is
               empty whenever there's nothing to say, and the label row is flex, so
               an empty slot occupies no width and leaves the name centred. -->
          <slot name="annotation"></slot>
        </span>
      </div>

      <div class="group">
        <button
          title="Open…"
          aria-label="Open"
          @click=${() => this.#emit("mk-open-dialog")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M1.5 4.5a1 1 0 0 1 1-1h3l1.5 2h6a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z"
            />
          </svg>
        </button>
        <button
          title="Theme"
          aria-label="Theme"
          @click=${this.#onThemeClick}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="5.5" />
            <path d="M8 2.5v11" />
          </svg>
        </button>
        <!-- Absent, not disabled, when there's no editor to punch out to.
             A disabled control still says "this app can do this, just not now",
             which would be a lie: with no editorCommand setting and no EDITOR in
             the environment there is nothing to enable it, and no affordance here
             to go set one. See canEditActive in selectors.ts. -->
        ${this.canEdit
          ? html`
              <button
                title="Edit document"
                aria-label="Edit document"
                @click=${() => this.#emit("mk-edit-document")}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
                </svg>
              </button>
            `
          : nothing}
      </div>
    `;
  }

  /**
   * Report the button's position so the shell can anchor its menu there.
   *
   * The shell owns menu rendering — one implementation for both this and the
   * sidebar context menu.
   */
  #onThemeClick(event: MouseEvent): void {
    this.#emitMenu("mk-theme-menu", event);
  }

  #onOutlineClick(event: MouseEvent): void {
    this.#emitMenu("mk-outline-menu", event);
  }

  /** Anchor coordinates for a dropdown, taken from the button that opened it. */
  #emitMenu(type: string, event: MouseEvent): void {
    const button = event.currentTarget as HTMLElement;
    const rect = button.getBoundingClientRect();
    this.dispatchEvent(
      new CustomEvent(type, {
        detail: { x: rect.left, y: rect.bottom + 4 },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-titlebar": MkTitlebar;
  }
}
