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

  /** False with no document showing, which disables the edit button. */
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
      </div>

      <!-- Tauri interprets this attribute; dragging here moves the window. It
           fills the gap between button groups rather than covering them. -->
      <div class="drag" data-tauri-drag-region>
        <span class="title truncate">${this.label}</span>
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
        <button
          title="Edit document"
          aria-label="Edit document"
          ?disabled=${!this.canEdit}
          @click=${() => this.#emit("mk-edit-document")}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <path d="M10.5 2.5l3 3-8 8H2.5v-3z" />
          </svg>
        </button>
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
    const button = event.currentTarget as HTMLElement;
    const rect = button.getBoundingClientRect();
    this.dispatchEvent(
      new CustomEvent("mk-theme-menu", {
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
