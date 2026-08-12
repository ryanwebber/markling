/**
 * The find bar (Cmd+F).
 *
 * A bar rather than a modal, deliberately: find is a *tool applied to* the
 * document, so it must not cover the content you're searching. That's also why it
 * sits below the titlebar rather than floating over the text.
 *
 * Owns only its query and the reported count. Matching, highlighting, and scrolling
 * live in `state/find.ts` — this reports intent and displays results.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, query } from "lit/decorators.js";

import type { FindState } from "../state/find.ts";
import { chromeBase, resetButton } from "../styles/chrome.ts";

@customElement("mk-find-bar")
export class MkFindBar extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    css`
      :host {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        flex: none;
        padding: 0.3rem 0.5rem;
        border-bottom: 1px solid var(--mk-color-border);
        background: var(--mk-color-surface);
      }

      input {
        flex: 1;
        min-width: 0;
        padding: 0.25rem 0.4rem;
        border: 1px solid var(--mk-color-border);
        border-radius: 4px;
        background: var(--mk-color-bg);
        color: var(--mk-color-text);
        font: inherit;
        font-size: 0.8125rem;
      }

      input:focus {
        outline: none;
        border-color: var(--mk-color-accent);
      }

      /* Zero matches is worth signalling in the field itself — the count alone is
         easy to miss while typing. */
      input[data-empty] {
        border-color: var(--mk-color-danger);
      }

      .count {
        flex: none;
        min-width: 4.5rem;
        color: var(--mk-color-faint);
        font-size: 0.75rem;
        font-variant-numeric: tabular-nums;
        text-align: right;
      }

      button {
        display: grid;
        place-items: center;
        width: 22px;
        height: 22px;
        border-radius: 4px;
        color: var(--mk-color-muted);
        cursor: pointer;
      }

      button:hover:not(:disabled) {
        background: var(--mk-color-border);
        color: var(--mk-color-text);
      }

      button:disabled {
        opacity: 0.35;
      }

      svg {
        width: 13px;
        height: 13px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
    `,
  ];

  @property({ attribute: false })
  accessor state: FindState = { count: 0, index: -1 };

  @query("input")
  private accessor input!: HTMLInputElement;

  /** Current query, held here so the shell doesn't round-trip every keystroke. */
  #query = "";

  /** Focus and select, so Cmd+F over an existing query replaces it. */
  focusInput(): void {
    this.input?.focus();
    this.input?.select();
  }

  protected override firstUpdated(): void {
    this.focusInput();
  }

  protected override render(): TemplateResult {
    const { count, index } = this.state;
    const hasQuery = this.#query !== "";

    return html`
      <input
        type="text"
        placeholder="Find in document"
        aria-label="Find in document"
        ?data-empty=${hasQuery && count === 0}
        @input=${this.#onInput}
        @keydown=${this.#onKeydown}
      />

      <span class="count" aria-live="polite">
        ${hasQuery
          ? count === 0
            ? "No results"
            : `${index + 1} of ${count}`
          : nothing}
      </span>

      <button
        title="Previous match"
        aria-label="Previous match"
        ?disabled=${count === 0}
        @click=${() => this.#emit("mk-find-previous")}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 10l4-4 4 4" />
        </svg>
      </button>
      <button
        title="Next match"
        aria-label="Next match"
        ?disabled=${count === 0}
        @click=${() => this.#emit("mk-find-next")}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 6l4 4 4-4" />
        </svg>
      </button>
      <button
        title="Close find"
        aria-label="Close find"
        @click=${() => this.#emit("mk-find-close")}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M4 4l8 8M12 4l-8 8" />
        </svg>
      </button>
    `;
  }

  #onInput(event: Event): void {
    this.#query = (event.target as HTMLInputElement).value;
    this.dispatchEvent(
      new CustomEvent("mk-find-query", {
        detail: { query: this.#query },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #onKeydown(event: KeyboardEvent): void {
    if (event.key === "Enter") {
      event.preventDefault();
      // Shift+Enter for previous is the convention in every find bar.
      this.#emit(event.shiftKey ? "mk-find-previous" : "mk-find-next");
      return;
    }

    if (event.key === "Escape") {
      event.preventDefault();
      // Stop propagation so a global Escape handler doesn't also fire.
      event.stopPropagation();
      this.#emit("mk-find-close");
    }
  }

  #emit(type: string): void {
    this.dispatchEvent(new CustomEvent(type, { bubbles: true, composed: true }));
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-find-bar": MkFindBar;
  }
}
