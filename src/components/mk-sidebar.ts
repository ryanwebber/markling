/**
 * The sidebar: a flat list of rows plus keyboard navigation.
 *
 * Renders `visibleRows` directly — the tree shape is already resolved by the
 * selector, so there's no recursion here and arrow keys move ±1 through the file
 * rows.
 *
 * `activePath` is a separate property rather than a flag inside each row, so
 * moving the selection re-renders two rows (old and new) instead of all of them.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";
import { virtualize } from "@lit-labs/virtualizer/virtualize.js";

import type { Row } from "../state/selectors.ts";
import { chromeBase, resetButton } from "../styles/chrome.ts";
import "./mk-tree-item.ts";

/**
 * Below this, plain rendering is cheaper than the virtualizer's measurement
 * overhead — and it keeps the common case (a handful of notes) simple to debug.
 */
const VIRTUALIZE_THRESHOLD = 200;

@customElement("mk-sidebar")
export class MkSidebar extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    css`
      :host {
        display: flex;
        flex-direction: column;
        width: var(--mk-sidebar-width);
        height: 100%;
        border-right: 1px solid var(--mk-color-border);
        background: var(--mk-color-surface);
        overflow: hidden;
      }

      .scroll {
        flex: 1;
        /* Top padding clears the traffic lights, which float over this column. */
        padding: calc(var(--mk-titlebar-height) + 0.25rem) 0.375rem 0.75rem;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      .scroll::-webkit-scrollbar {
        width: 8px;
      }

      .scroll::-webkit-scrollbar-thumb {
        border: 2px solid transparent;
        border-radius: 4px;
        background: var(--mk-color-border);
        background-clip: content-box;
      }

      .notice {
        padding: 0.5rem 0.625rem;
        margin: 0 0.375rem 0.5rem;
        border-radius: var(--mk-radius);
        background: var(--mk-color-bg);
        color: var(--mk-color-muted);
        font-size: 0.6875rem;
        line-height: 1.4;
      }
    `,
  ];

  @property({ attribute: false })
  accessor rows: readonly Row[] = [];

  @property({ type: String })
  accessor activePath: string | null = null;

  @property({ type: Boolean })
  accessor truncated = false;

  protected override render(): TemplateResult {
    return html`
      <!-- tabindex is required: without it the nav can't take focus and the
           keydown handler below would never fire. -->
      <nav
        class="scroll"
        role="tree"
        tabindex="0"
        aria-label="Open files"
        @keydown=${this.#onKeydown}
      >
        ${this.truncated
          ? html`<p class="notice">
              Some files were omitted — this folder is larger than the scan limit.
            </p>`
          : nothing}
        ${this.rows.length >= VIRTUALIZE_THRESHOLD
          ? virtualize({
              items: [...this.rows],
              keyFunction: (row) => `${row.rootPath}:${row.path}`,
              renderItem: (row) => this.#renderRow(row),
            })
          : this.rows.map((row) => this.#renderRow(row))}
      </nav>
    `;
  }

  #renderRow(row: Row): TemplateResult {
    return html`
      <mk-tree-item
        path=${row.path}
        name=${row.name}
        .depth=${row.depth}
        root-path=${row.rootPath}
        kind=${row.kind}
        ?active=${row.path === this.activePath}
        ?expanded=${row.expanded}
        ?root=${row.depth === 0}
      ></mk-tree-item>
    `;
  }

  /**
   * Arrow keys move between *files* only.
   *
   * Directories are skipped because stepping onto one does nothing visible — the
   * user wants the next readable document, not the next row.
   */
  #onKeydown(event: KeyboardEvent): void {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;

    const files = this.rows.filter((r) => r.kind === "file");
    if (files.length === 0) return;

    const current = files.findIndex((r) => r.path === this.activePath);
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = current === -1 ? 0 : current + delta;
    if (next < 0 || next >= files.length) return;

    event.preventDefault();
    const row = files[next];
    this.dispatchEvent(
      new CustomEvent("mk-activate", {
        detail: { path: row.path, kind: row.kind, rootPath: row.rootPath },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-sidebar": MkSidebar;
  }
}
