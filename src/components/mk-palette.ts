/**
 * The quick-open palette (Cmd+J).
 *
 * Files and commands in one list, because "what do I want to do next" doesn't
 * naturally split into two questions. Files come first — in a folder-based viewer
 * this is the primary navigation, and commands are the secondary use.
 *
 * Owns no state beyond the query and cursor: candidates arrive as a property and
 * selection is reported as an event, so the shell keeps deciding what things mean.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";

import { rank, type FuzzyMatch } from "../state/fuzzy.ts";
import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";
import "./mk-modal.ts";

/** A thing the palette can open or run. */
export interface PaletteItem {
  kind: "file" | "command";
  /** Stable identifier: a path for files, a command id for commands. */
  id: string;
  /** What gets matched and highlighted. */
  label: string;
  /** Dimmer supporting text — a containing folder, or a keybinding. */
  detail?: string;
  /**
   * Tiebreak weight, lower first. Directory depth for files, so a root-level
   * `README.md` surfaces before `a/b/c/README.md`.
   */
  rank?: number;
}

/** How many rows to render. Enough to scroll, few enough to stay fast. */
const MAX_RESULTS = 50;

@customElement("mk-palette")
export class MkPalette extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    truncate,
    css`
      .search {
        display: block;
        width: 100%;
        padding: 0.7rem 0.85rem;
        border: 0;
        border-bottom: 1px solid var(--mk-color-border);
        background: none;
        color: var(--mk-color-text);
        font: inherit;
        font-size: 0.9375rem;
      }

      .search:focus {
        outline: none;
      }

      .search::placeholder {
        color: var(--mk-color-faint);
      }

      .results {
        padding: 0.25rem;
        margin: 0;
        list-style: none;
      }

      li {
        border-radius: 5px;
      }

      button {
        display: flex;
        align-items: baseline;
        gap: 0.5rem;
        width: 100%;
        padding: 0.35rem 0.6rem;
        font-size: 0.8125rem;
        color: var(--mk-color-text);
      }

      li[aria-selected="true"] {
        background: var(--mk-color-selection);
      }

      .label {
        flex: none;
        max-width: 60%;
      }

      /* Matched characters, so it's clear *why* a result is here. */
      .label mark {
        background: none;
        color: var(--mk-color-accent);
        font-weight: 600;
      }

      .detail {
        flex: 1;
        min-width: 0;
        color: var(--mk-color-faint);
        font-size: 0.75rem;
        text-align: right;
      }

      .kind {
        flex: none;
        padding: 0.05rem 0.3rem;
        border-radius: 3px;
        background: var(--mk-color-border);
        color: var(--mk-color-muted);
        font-size: 0.625rem;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }

      .empty {
        padding: 1rem 0.85rem;
        color: var(--mk-color-faint);
        font-size: 0.8125rem;
        text-align: center;
      }
    `,
  ];

  @property({ attribute: false })
  accessor items: readonly PaletteItem[] = [];

  @state()
  private accessor query = "";

  /**
   * Index into the current result list, or -1 for "nothing selected".
   *
   * -1 is a real state rather than a sentinel to avoid: arrowing up past the top
   * lands there, and one press of down returns to the first item. An earlier
   * version let the cursor run negative without bound, so five presses of up took
   * five of down to recover.
   */
  @state()
  private accessor cursor = 0;

  get #results(): FuzzyMatch<PaletteItem>[] {
    return rank(this.items, this.query, {
      primary: (item) => item.label,
      secondary: (item) => item.detail ?? "",
      // Files carry directory depth; commands have none and sort as depth 0.
      rankBy: (item) => item.rank ?? 0,
      limit: MAX_RESULTS,
    });
  }

  protected override render(): TemplateResult {
    const results = this.#results;
    // Clamp to the list, preserving -1 ("nothing selected"). A cursor left past
    // the end of a narrowed list would otherwise select nothing on Enter.
    const cursor =
      this.cursor === -1 ? -1 : Math.min(this.cursor, Math.max(0, results.length - 1));

    return html`
      <mk-modal label="Quick open" @mk-modal-close=${this.#close}>
        <input
          class="search"
          type="text"
          placeholder="Search files and commands…"
          .value=${this.query}
          aria-label="Search files and commands"
          @input=${this.#onInput}
          @keydown=${this.#onKeydown}
        />

        ${results.length === 0
          ? html`<p class="empty">No matches</p>`
          : html`
              <ul class="results" role="listbox">
                ${repeat(
                  results,
                  (match) => `${match.item.kind}:${match.item.id}`,
                  (match, index) => html`
                    <li role="option" aria-selected=${index === cursor ? "true" : "false"}>
                      <button
                        @click=${() => this.#choose(match.item)}
                        @mouseenter=${() => (this.cursor = index)}
                      >
                        <span class="label truncate"
                          >${highlight(match.item.label, match.positions)}</span
                        >
                        ${match.item.kind === "command"
                          ? html`<span class="kind">cmd</span>`
                          : nothing}
                        <span class="detail truncate">${match.item.detail ?? ""}</span>
                      </button>
                    </li>
                  `,
                )}
              </ul>
            `}
      </mk-modal>
    `;
  }

  #onInput(event: Event): void {
    this.query = (event.target as HTMLInputElement).value;
    // Reset to the top on a new query: the previous cursor position means nothing
    // against a different result set.
    this.cursor = 0;
  }

  #onKeydown(event: KeyboardEvent): void {
    const results = this.#results;
    const last = results.length - 1;

    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        // Stops at the end rather than wrapping. Wrapping from bottom to top in a
        // search list is disorienting: you lose track of whether you've seen
        // everything.
        this.cursor = Math.min(this.cursor + 1, last);
        return;

      case "ArrowUp":
        event.preventDefault();
        // Floors at -1, one step above the first item, which reads as "back in the
        // search field". Never below, so recovery is always a single press of down.
        this.cursor = Math.max(this.cursor - 1, -1);
        return;

      case "Enter": {
        event.preventDefault();
        // Nothing selected: fall back to the top result, since typing a query and
        // pressing Enter should open the best match.
        const index = this.cursor === -1 ? 0 : Math.min(this.cursor, last);
        const chosen = results[index];
        if (chosen) this.#choose(chosen.item);
        return;
      }

      // Escape is handled by mk-modal, which owns dismissal.
      default:
        return;
    }
  }

  #choose(item: PaletteItem): void {
    this.dispatchEvent(
      new CustomEvent("mk-palette-choose", {
        detail: { item },
        bubbles: true,
        composed: true,
      }),
    );
  }

  #close(): void {
    this.dispatchEvent(
      new CustomEvent("mk-palette-close", { bubbles: true, composed: true }),
    );
  }
}

/**
 * Wrap matched characters in `<mark>`.
 *
 * Built as a template rather than an HTML string so the label can't be
 * interpreted as markup — filenames are untrusted input.
 */
function highlight(
  label: string,
  positions: readonly number[],
): TemplateResult | string {
  if (positions.length === 0) return label;

  const marked = new Set(positions);
  const parts: TemplateResult[] = [];

  for (let i = 0; i < label.length; i++) {
    const char = label[i];
    parts.push(marked.has(i) ? html`<mark>${char}</mark>` : html`${char}`);
  }

  return html`${parts}`;
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-palette": MkPalette;
  }
}
