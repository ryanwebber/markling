/**
 * One row in the sidebar tree.
 *
 * Takes **primitives**, not a `Row` object. That's the load-bearing detail: an
 * object property is a new reference on every parent render, so Lit's dirty check
 * always fails and every row re-renders. With primitives, only rows whose values
 * actually changed update — which is what makes selecting a file in a large tree
 * cost one render instead of N.
 *
 * Recursion happens in `visibleRows`, so this component is flat and depth is just
 * padding.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";

import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";

@customElement("mk-tree-item")
export class MkTreeItem extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    truncate,
    css`
      :host {
        display: block;
      }

      button {
        display: flex;
        align-items: center;
        gap: 0.3rem;
        width: 100%;
        padding-block: 0.2rem;
        padding-right: 0.5rem;
        border-radius: 5px;
        font-size: 0.8125rem;
        line-height: 1.5;
        color: var(--mk-color-muted);
        /* The system hand, as for any clickable target. Overrides the
           cursor:default in resetButton, which suits chrome buttons but reads as
           inert for list rows. */
        cursor: pointer;
        /* No hover transition, deliberately: a fade on a list you are scanning
           quickly reads as lag rather than polish. */
      }

      button:hover {
        background: var(--mk-color-surface);
        color: var(--mk-color-text);
      }

      :host([active]) button {
        background: var(--mk-color-selection);
        color: var(--mk-color-text);
        font-weight: 500;
      }

      :host([kind="dir"]) button {
        color: var(--mk-color-text);
        font-weight: 500;
      }

      :host([root]) button {
        font-size: 0.6875rem;
        font-weight: 600;
        letter-spacing: 0.06em;
        text-transform: uppercase;
        color: var(--mk-color-faint);
      }

      /* A lone file opened alongside a folder is a root too, but styling it like
         a folder header made it read as junk at the bottom of the tree. Keep it
         looking like the file it is, just marked as top-level. */
      :host([root][kind="file"]) button {
        font-size: 0.8125rem;
        font-weight: 500;
        letter-spacing: normal;
        text-transform: none;
        color: var(--mk-color-muted);
      }

      :host([root]) {
        margin-top: 0.35rem;
      }

      :host([root]:first-child) {
        margin-top: 0;
      }

      .close {
        flex: none;
        display: none;
        place-items: center;
        width: 16px;
        height: 16px;
        margin-right: -2px;
        border-radius: 3px;
        color: var(--mk-color-faint);
        font-size: 11px;
        line-height: 1;
        cursor: pointer;
      }

      /* Only root rows can be closed, and only on hover — a permanently visible
         control on every row would be noise. */
      :host([root]:hover) .close,
      :host([root]) .close:focus-visible {
        display: grid;
      }

      .close:hover {
        background: var(--mk-color-border);
        color: var(--mk-color-text);
      }

      .chevron {
        flex: none;
        width: 12px;
        height: 12px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
        transition: transform var(--mk-transition);
      }

      :host([expanded]) .chevron {
        transform: rotate(90deg);
      }

      .icon {
        flex: none;
        width: 13px;
        height: 13px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.4;
        stroke-linecap: round;
        stroke-linejoin: round;
        opacity: 0.7;
      }

      /* Files align with their siblings' labels, past the chevron column. */
      .spacer {
        flex: none;
        width: 12px;
      }

      .label {
        flex: 1;
        min-width: 0;
      }
    `,
  ];

  @property({ type: String })
  accessor path = "";

  @property({ type: String })
  accessor name = "";

  @property({ type: Number })
  accessor depth = 0;

  /** Which root this row belongs to — `toggleExpanded` needs both. */
  @property({ type: String, attribute: "root-path" })
  accessor rootPath = "";

  @property({ type: String, reflect: true })
  accessor kind: "file" | "dir" = "file";

  @property({ type: Boolean, reflect: true })
  accessor active = false;

  @property({ type: Boolean, reflect: true })
  accessor expanded = false;

  @property({ type: Boolean, reflect: true })
  accessor root = false;

  protected override render(): TemplateResult {
    const isDir = this.kind === "dir";

    return html`
      <button
        style="padding-left:${0.4 + this.depth * 0.7}rem"
        role="treeitem"
        aria-expanded=${isDir ? String(this.expanded) : nothing}
        aria-selected=${this.active ? "true" : "false"}
        title=${this.#tooltip()}
        @click=${this.#onClick}
        @contextmenu=${this.#onContextMenu}
      >
        ${isDir
          ? html`
              <svg class="chevron" viewBox="0 0 12 12" aria-hidden="true">
                <path d="M4.5 2.5l3.5 3.5-3.5 3.5" />
              </svg>
            `
          : html`<span class="spacer"></span>`}
        ${this.#icon()} <span class="label truncate">${this.name}</span>
        ${this.root
          ? html`<span
              class="close"
              role="button"
              tabindex="0"
              title="Close"
              aria-label="Close ${this.name}"
              @click=${this.#onClose}
              @keydown=${this.#onCloseKey}
              >✕</span
            >`
          : nothing}
      </button>
    `;
  }

  /**
   * Hover text: the full name, then the path it lives at.
   *
   * The name comes first and on its own line because that's the thing being
   * hovered *for* — labels ellipsize at this column's width, so the tooltip is
   * the only place a long filename can be read in full. The path stays as the
   * second line: it's still the useful disambiguator between two files with the
   * same name, and it was the whole tooltip before this.
   *
   * Not conditional on the label actually overflowing. Knowing that requires
   * comparing `scrollWidth` against `clientWidth` after layout, per row, on every
   * resize of the sidebar — a forced reflow in the one component tuned to render
   * cheaply at scale. A tooltip that sometimes repeats the visible name costs
   * nothing by comparison.
   */
  #tooltip(): string {
    return this.name === this.path ? this.path : `${this.name}\n${this.path}`;
  }

  #icon(): TemplateResult {
    if (this.kind === "dir") {
      return this.expanded
        ? html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.5 5.5h13l-1.5 8h-10z" />
            <path d="M1.5 5.5v-2h4l1.5 2" />
          </svg>`
        : html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
            <path d="M1.5 4.5a1 1 0 0 1 1-1h3l1.5 2h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1h-10a1 1 0 0 1-1-1z" />
          </svg>`;
    }

    return html`<svg class="icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 2.5h6l3 3v8h-9z" />
      <path d="M9.5 2.5v3h3" />
    </svg>`;
  }

  /**
   * Rows report *what* was activated; the shell decides what that means.
   *
   * Keeps this component free of any knowledge of actions or the store — it can
   * be rendered in isolation with nothing but properties.
   */
  #onClick(): void {
    this.dispatchEvent(
      new CustomEvent("mk-activate", {
        detail: { path: this.path, kind: this.kind, rootPath: this.rootPath },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #onContextMenu(event: MouseEvent): void {
    event.preventDefault();
    this.dispatchEvent(
      new CustomEvent("mk-context-menu", {
        detail: {
          path: this.path,
          kind: this.kind,
          rootPath: this.rootPath,
          x: event.clientX,
          y: event.clientY,
        },
        bubbles: true,
        composed: true,
      }),
    );
  }

  /** Close the root this row represents, without also activating it. */
  #onClose(event: Event): void {
    // The close control sits inside the row button, so without this the click
    // would also navigate to the row being closed.
    event.stopPropagation();
    this.dispatchEvent(
      new CustomEvent("mk-close-root", {
        detail: { path: this.path },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #onCloseKey(event: KeyboardEvent): void {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    this.#onClose(event);
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-tree-item": MkTreeItem;
  }
}
