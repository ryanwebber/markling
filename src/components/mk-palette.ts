/**
 * The quick-open palette (Cmd+J).
 *
 * Files and commands in one list, because "what do I want to do next" doesn't
 * naturally split into two questions. But one list only works if the two kinds are
 * distinguishable at a glance, which takes three things beyond a label:
 *
 *   - **Grouped, not interleaved.** With no query, files come first as a block —
 *     primary navigation in a folder-based viewer — and commands follow after a rule.
 *     Before this, commands ranked as depth 0 and landed *between* root-level and
 *     nested files.
 *   - **A leading badge**, so the kind is known before the name is read.
 *   - **Different typefaces.** Filenames are mono, command labels are body text. A
 *     filename is a literal string on disk; a command label is prose we wrote.
 *
 * Grouping applies only to the unfiltered list. Once a query is typed, relevance
 * decides — see `rank`.
 *
 * Owns no state beyond the query and cursor: candidates arrive as a property and
 * selection is reported as an event, so the shell keeps deciding what things mean.
 */

import { LitElement, css, html, nothing, svg, type TemplateResult } from "lit";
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
  /**
   * Supporting text, rendered differently per kind.
   *
   * A containing folder for a file (shown as a right-aligned path hint), or a
   * keybinding for a command (shown as a bordered badge). One field rather than two
   * because both are searched as secondary text — see `rank`.
   */
  detail?: string;
  /**
   * Tiebreak weight, lower first. Directory depth for files, so a root-level
   * `README.md` surfaces before `a/b/c/README.md`.
   */
  rank?: number;
}

/** How many rows to render. Enough to scroll, few enough to stay fast. */
const MAX_RESULTS = 50;

/**
 * A document: a page with a folded corner.
 *
 * Deliberately not a markdown "M" mark — every file in this list is markdown, so the
 * badge's job is separating files from commands, not naming a format.
 */
const FILE_ICON = svg`
  <svg viewBox="0 0 16 16">
    <path d="M9.5 1.5H4a1 1 0 0 0-1 1v11a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1V5z" />
    <path d="M9.5 1.5V5H13" />
  </svg>
`;

/**
 * A command: a chevron prompt, as in a terminal.
 *
 * Reads as "something runs" to anyone who has used a shell, and is distinguishable
 * from the document outline at 11px — which a gear or a lightning bolt is not.
 */
const COMMAND_ICON = svg`
  <svg viewBox="0 0 16 16">
    <path d="M4 5.5L6.5 8 4 10.5" />
    <path d="M8.5 11h4" />
  </svg>
`;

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

      /* The files/commands boundary. A rule rather than a header row: a header would
         occupy a line, and every row here is an option the cursor steps through. */
      .group-start {
        margin-top: 0.3rem;
        padding-top: 0.3rem;
        border-top: 1px solid var(--mk-color-border);
        /* The rule belongs to the gap between groups, not to the row — so the
           selection highlight mustn't round its top corners away from it. */
        border-radius: 0 0 5px 5px;
      }

      button {
        display: flex;
        /* Centred rather than baseline-aligned: the leading badge is a box, not
           text, so a baseline would hang it below the label. */
        align-items: center;
        gap: 0.5rem;
        width: 100%;
        padding: 0.35rem 0.6rem;
        font-size: 0.8125rem;
        color: var(--mk-color-text);
      }

      li[aria-selected="true"] {
        background: var(--mk-color-selection);
      }

      /* Kind badge, leading.
         Fixed size so every label starts at the same x regardless of kind — a
         ragged left edge is harder to scan than no badge at all. */
      .badge {
        flex: none;
        display: grid;
        place-items: center;
        width: 17px;
        height: 17px;
        border-radius: 4px;
      }

      .badge svg {
        width: 11px;
        height: 11px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.5;
        stroke-linecap: round;
        stroke-linejoin: round;
      }

      /* Files read as objects: quiet, uncoloured, like a row in the sidebar. */
      .badge-file {
        background: var(--mk-color-border);
        color: var(--mk-color-muted);
      }

      /* Commands read as actions: accent-tinted, because choosing one *does*
         something rather than navigating somewhere. */
      .badge-command {
        background: color-mix(in srgb, var(--mk-color-accent) 16%, transparent);
        color: var(--mk-color-accent);
      }

      .label {
        flex: none;
        /* Never shrinks below this, so the name — the thing being matched — stays
           readable however long the path is. */
        max-width: 60%;
      }

      /* Filenames in the mono face, command labels in the body face.
         This is the distinction that survives a glance without being read: a
         filename is a literal string on disk, while a command label is prose we
         wrote. It also matches how the two already differ in practice —
         "getting-started.md" against "Open Folder…". */
      .label-file {
        font-family: var(--mk-font-mono);
        font-size: 0.78125rem;
      }

      .label-command {
        font-weight: 500;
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
        /* Mono too, so a path lines up with the filename it belongs to. */
        font-family: var(--mk-font-mono);
        font-size: 0.6875rem;
        text-align: right;
      }

      /* Keybindings get a badge of their own, so a shortcut can't be misread as a
         path — the two occupy the same right-hand column. Bordered rather than
         filled, which is the established look for "this is a key you press". */
      .binding {
        flex: none;
        margin-left: auto;
        padding: 0.05rem 0.35rem;
        border: 1px solid var(--mk-color-border);
        border-radius: 4px;
        color: var(--mk-color-muted);
        font-size: 0.6875rem;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
      }

      /* Names the row's kind for a screen reader, which otherwise gets an icon and
         a filename with nothing to distinguish the two lists. */
      .sr-only {
        position: absolute;
        width: 1px;
        height: 1px;
        padding: 0;
        margin: -1px;
        overflow: hidden;
        clip-path: inset(50%);
        white-space: nowrap;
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
      // Files above commands in the unfiltered list. Without this, commands are
      // interleaved by depth — a command (depth 0) landed between a root-level file
      // and a nested one, which is what made the two kinds hard to tell apart.
      groupBy: (item) => (item.kind === "command" ? 1 : 0),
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
                  (match, index) => {
                    const isCommand = match.item.kind === "command";
                    // A hairline where the kind changes, which only happens in the
                    // grouped (unfiltered) list. Marks the boundary without adding a
                    // header row that would occupy a whole line and shift the cursor
                    // arithmetic.
                    const startsGroup =
                      index > 0 && results[index - 1].item.kind !== match.item.kind;
                    return html`
                      <li
                        role="option"
                        class=${startsGroup ? "group-start" : ""}
                        aria-selected=${index === cursor ? "true" : "false"}
                      >
                        <button
                          @click=${() => this.#choose(match.item)}
                          @mouseenter=${() => (this.cursor = index)}
                        >
                          <span
                            class="badge ${isCommand ? "badge-command" : "badge-file"}"
                            aria-hidden="true"
                            >${isCommand ? COMMAND_ICON : FILE_ICON}</span
                          >
                          <!-- The icon is decorative, so the kind is stated for a
                               screen reader, which would otherwise hear a bare
                               filename in a mixed list. -->
                          <span class="sr-only">${isCommand ? "Command" : "File"}</span>
                          <span
                            class="label truncate ${isCommand
                              ? "label-command"
                              : "label-file"}"
                            >${highlight(match.item.label, match.positions)}</span
                          >
                          ${isCommand
                            ? match.item.detail
                              ? html`<span class="binding">${match.item.detail}</span>`
                              : nothing
                            : html`
                                <span
                                  class="detail truncate"
                                  title=${match.item.detail ?? ""}
                                  >${pathHint(match.item.detail ?? "")}</span
                                >
                              `}
                        </button>
                      </li>
                    `;
                  },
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
 * A file's path hint, as displayed.
 *
 * Ends with a separator — `guide/` rather than `guide` — which reads as "the folder
 * this lives in" rather than as a name in its own right. Without it a single-segment
 * hint is indistinguishable from a sibling file's name.
 *
 * Empty for a file with no containing directory, where a lone `/` would suggest the
 * filesystem root.
 */
export function pathHint(path: string): string {
  const elided = elidePath(path);
  return elided === "" ? "" : `${elided}/`;
}

/** How many leading path segments to show before eliding the middle. */
const PATH_HEAD_SEGMENTS = 1;

/** How many trailing segments to keep. The immediate parent is the useful one. */
const PATH_TAIL_SEGMENTS = 2;

/**
 * Shorten a deep path hint from the middle.
 *
 * `a/b/c/d/e` becomes `a/…/d/e`. The two ends are what carry information — the root
 * or top folder says *which project*, the immediate parent says *which of the
 * same-named files* — while the middle is the part nobody reads.
 *
 * Done here rather than left to CSS `text-overflow`, which can only ellipsize the
 * end: that drops the immediate parent, which is precisely the segment the hint
 * exists to show. `truncate` still applies on top, for a path so long that even the
 * elided form doesn't fit.
 */
export function elidePath(path: string): string {
  const segments = path.split("/").filter(Boolean);

  // Rejoined rather than returned as-is, so a stray leading, trailing, or doubled
  // separator is normalized on both branches. Returning `path` here would let
  // `pathHint` append a second slash to an input that already ended in one.
  if (segments.length <= PATH_HEAD_SEGMENTS + PATH_TAIL_SEGMENTS + 1) {
    return segments.join("/");
  }

  return [
    ...segments.slice(0, PATH_HEAD_SEGMENTS),
    "…",
    ...segments.slice(-PATH_TAIL_SEGMENTS),
  ].join("/");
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
