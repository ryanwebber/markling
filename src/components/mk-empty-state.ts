/**
 * Shown when nothing is open. The app's first impression, so it doubles as the
 * hint for how to get a file in.
 */

import { LitElement, css, html, type TemplateResult } from "lit";
import { customElement } from "lit/decorators.js";

import { chromeBase, resetButton } from "../styles/chrome.ts";

@customElement("mk-empty-state")
export class MkEmptyState extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    css`
      :host {
        display: grid;
        place-items: center;
        height: 100%;
        padding: 2rem;
        text-align: center;
      }

      h1 {
        margin: 0 0 0.375rem;
        font-size: 1.0625rem;
        font-weight: 600;
        letter-spacing: -0.01em;
      }

      p {
        margin: 0 0 1.25rem;
        color: var(--mk-color-muted);
        font-size: 0.8125rem;
      }

      .actions {
        display: flex;
        justify-content: center;
        gap: 0.5rem;
      }

      button {
        padding: 0.3rem 0.75rem;
        border: 1px solid var(--mk-color-border);
        border-radius: var(--mk-radius);
        background: var(--mk-color-surface);
        font-size: 0.8125rem;
        transition:
          background var(--mk-transition),
          border-color var(--mk-transition);
      }

      button:hover {
        border-color: var(--mk-color-faint);
      }

      kbd {
        padding: 0.1em 0.3em;
        border: 1px solid var(--mk-color-border);
        border-radius: 3px;
        background: var(--mk-color-surface);
        font-family: var(--mk-font-mono);
        font-size: 0.9em;
      }
    `,
  ];

  #emit(type: string): void {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true }));
  }

  protected override render(): TemplateResult {
    return html`
      <div>
        <h1>Nothing open</h1>
        <p>Drop a markdown file or folder here, or press <kbd>⌘O</kbd>.</p>
        <div class="actions">
          <button @click=${() => this.#emit("mk-open-dialog")}>Open File…</button>
          <button @click=${() => this.#emit("mk-open-folder")}>Open Folder…</button>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-empty-state": MkEmptyState;
  }
}
