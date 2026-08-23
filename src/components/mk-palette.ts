/**
 * The quick-open palette (Cmd+J).
 *
 * Files, sections of the open document, and commands in one list, because "what do I
 * want to do next" doesn't naturally split into three questions. But one list only
 * works if the kinds are distinguishable at a glance, which takes three things beyond
 * a label:
 *
 *   - **Grouped, not interleaved.** With no query, files come first as a block —
 *     primary navigation in a folder-based viewer — and commands follow after a rule.
 *     Before this, commands ranked as depth 0 and landed *between* root-level and
 *     nested files.
 *   - **A leading badge**, so the kind is known before the name is read.
 *   - **Different typefaces.** Filenames are mono, command labels are body text in a
 *     medium weight, heading text is body text at normal weight. A filename is a
 *     literal string on disk, a command label is prose we wrote, and a heading is prose
 *     the *document's* author wrote — three provenances, three faces.
 *
 * Grouping applies only to the unfiltered list. Once a query is typed, relevance
 * decides — see `rank`.
 *
 * Sections are the one kind held back from the unfiltered list, and that asymmetry is
 * deliberate. A document's headings are not a starting point for "where do I go next" —
 * you are already there — and a forty-heading document would push every command past
 * `MAX_RESULTS`, so opening the palette would silently cost you the command list. They
 * come in the moment there's something to match against, and `#` scopes to them alone.
 *
 * Owns no state beyond the query and cursor: candidates arrive as a property and
 * selection is reported as an event, so the shell keeps deciding what things mean.
 */

import { LitElement, css, html, nothing, svg, type TemplateResult } from "lit";
import { customElement, property, state } from "lit/decorators.js";
import { repeat } from "lit/directives/repeat.js";

import { rank, type FuzzyMatch } from "../state/fuzzy.ts";
import { TRAIL_SEPARATOR } from "../state/outline.ts";
import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";
import "./mk-modal.ts";

/** A thing the palette can open, jump to, or run. */
export interface PaletteItem {
  kind: "file" | "command" | "section";
  /**
   * Stable identifier: a path for files, a command id for commands, and the DOM element
   * id for a section — carrying whatever prefix the sanitizer put there, so the shell
   * can hand it straight to `getElementById`.
   */
  id: string;
  /** What gets matched and highlighted. */
  label: string;
  /**
   * Supporting text, rendered differently per kind.
   *
   * A containing folder for a file (shown as a right-aligned path hint), a keybinding
   * for a command (a bordered badge), or the ancestor heading trail for a section
   * (`Install › macOS`). One field rather than three because all of them are searched
   * as secondary text — which is what lets `install mac` find a "macOS" heading nested
   * under "Installation" — see `rank`.
   */
  detail?: string;
  /**
   * Tiebreak weight, lower first. Directory depth for files and heading depth for
   * sections, so a root-level `README.md` surfaces before `a/b/c/README.md` and a
   * top-level heading before one buried four levels down.
   */
  rank?: number;
}

/** How many rows to render. Enough to scroll, few enough to stay fast. */
const MAX_RESULTS = 50;

/**
 * Prefix that scopes the search to the open document's sections.
 *
 * `#` because it is markdown's own heading sigil — the character you already type to
 * *make* the thing you're now searching for. It must lead the query, so a filename
 * containing a hash is still findable by typing any other part of it.
 *
 * This is also the escape hatch for the one case where mixed ranking isn't enough: a
 * workspace with more files than `MAX_RESULTS` whose names collide with the heading you
 * want. Scoping is the difference between "sections are in there somewhere" and "I can
 * get to any section".
 */
const SECTION_SIGIL = "#";

/** Coarse group order for the unfiltered list — see `rank`'s `groupBy`. */
const GROUP_ORDER: Record<PaletteItem["kind"], number> = {
  file: 0,
  section: 1,
  command: 2,
};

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

/**
 * A section: a heading rule with text under it.
 *
 * A short bar over two shorter lines — the shape of a heading and its paragraph, which
 * is what a section *is*. Deliberately not a `#`: at 11px the two strokes fill the box
 * and read as a smudge, and the sigil is already doing work in the input field, where
 * the user types it. Reusing it as the badge would suggest every one of these rows was
 * found that way, which isn't true of a mixed result list.
 */
const SECTION_ICON = svg`
  <svg viewBox="0 0 16 16">
    <path d="M3.5 4.5h9" />
    <path d="M3.5 8h6.5" />
    <path d="M3.5 11.5h4.5" />
  </svg>
`;

/**
 * Badge glyph per kind.
 *
 * A table rather than nested ternaries in the template: three kinds is where "is it a
 * command?" stops being a question with a yes/no answer, and every row needs the icon,
 * the accessible name, and two class suffixes chosen consistently.
 */
const KIND_ICON: Record<PaletteItem["kind"], TemplateResult<2>> = {
  file: FILE_ICON,
  section: SECTION_ICON,
  command: COMMAND_ICON,
};

/** What a screen reader hears in place of the decorative badge. */
const KIND_NAME: Record<PaletteItem["kind"], string> = {
  file: "File",
  section: "Section",
  command: "Command",
};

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

      /* Sections sit between the two: a place, like a file, but *inside* the thing
         you're already reading. Quiet like a file badge, tinted enough to say it isn't
         one — choosing it moves the viewport rather than loading a document. */
      .badge-section {
        background: color-mix(in srgb, var(--mk-color-accent) 8%, var(--mk-color-border));
        color: var(--mk-color-muted);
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

      /* Heading text is prose too, but the document author's rather than ours — so it
         takes the body face at normal weight, leaving medium to mean "this is a verb
         the app offers". Given more room than the other kinds: a heading is a sentence
         fragment where a filename is a word, and the trail beside it is a hint rather
         than an identifier, so the text is the better use of the width. */
      .label-section {
        max-width: 72%;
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

      /* An ancestor heading trail, in the same right-hand column as a path hint but in
         the body face — it's prose from the document, not a string on disk, and the
         mono face made "Getting Started › Install" read as a directory. Kept in that
         column rather than under the label so a row stays one line: the palette is
         scanned vertically, and doubling every section's height halves how much of the
         list is visible at once. */
      .trail {
        flex: 1;
        min-width: 0;
        color: var(--mk-color-faint);
        font-size: 0.6875rem;
        text-align: right;
      }

      /* The chevrons recede behind the words they separate — they're punctuation, and at
         full strength a three-level trail reads as a row of arrows with text between
         them rather than the reverse. */
      .trail-separator {
        color: color-mix(in srgb, var(--mk-color-faint) 55%, transparent);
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
    const { scoped, query } = parseQuery(this.query);

    // Candidates, narrowed before ranking rather than after: a `#` query asks about
    // sections, and letting files score and then dropping them would spend the result
    // limit on rows that never render.
    const items = scoped
      ? this.items.filter((item) => item.kind === "section")
      : query === ""
        // Sections are withheld from the resting list — see the module comment. A
        // forty-heading document would otherwise bury every command past the limit.
        ? this.items.filter((item) => item.kind !== "section")
        : this.items;

    return rank(items, query, {
      primary: (item) => item.label,
      secondary: searchableSecondary,
      // Files above sections above commands in the unfiltered list. Without this,
      // commands are interleaved by depth — a command (depth 0) landed between a
      // root-level file and a nested one, which is what made the kinds hard to tell
      // apart.
      groupBy: (item) => GROUP_ORDER[item.kind],
      // Files carry directory depth and sections heading depth; commands have none and
      // sort as depth 0.
      //
      // Withheld from a *browsing* `#`, where it would actively mislead. With no query
      // `rank` has no relevance signal, so it uses this as a full sort rather than a
      // tiebreak — which for sections means every `h1` first, then every `h2`, taking
      // the one list in the app whose order is inherently meaningful and shuffling it.
      // `#` alone is the outline; document order *is* the answer.
      rankBy: scoped && query === "" ? undefined : (item) => item.rank ?? 0,
      limit: MAX_RESULTS,
    });
  }

  /**
   * Whether the query is scoped to sections, for the placeholder and the empty state.
   *
   * A scoped search that finds nothing needs to say *what* it searched — "No matching
   * sections" against "No matches" is the difference between "this document has no such
   * heading" and "your whole workspace has nothing", and the user has no other way to
   * tell which question the palette just answered.
   */
  get #scoped(): boolean {
    return parseQuery(this.query).scoped;
  }

  /**
   * What to say when a scoped search came back empty.
   *
   * Distinguishes "you mistyped" from "there was nothing here to begin with". A document
   * with no headings and a document whose headings don't match are the same empty list
   * but different problems, and only one of them is worth retyping for — a reader who
   * doesn't know the document has no headings will otherwise try three more spellings.
   */
  get #emptyMessage(): string {
    if (!this.#scoped) return "No matches";
    return this.items.some((item) => item.kind === "section")
      ? "No matching sections"
      : "This document has no headings";
  }

  protected override render(): TemplateResult {
    const results = this.#results;
    const scoped = this.#scoped;
    // Clamp to the list, preserving -1 ("nothing selected"). A cursor left past
    // the end of a narrowed list would otherwise select nothing on Enter.
    const cursor =
      this.cursor === -1 ? -1 : Math.min(this.cursor, Math.max(0, results.length - 1));

    return html`
      <mk-modal label="Quick open" @mk-modal-close=${this.#close}>
        <input
          class="search"
          type="text"
          placeholder=${scoped
            ? "Search sections in this document…"
            : "Search files, sections, and commands…"}
          .value=${this.query}
          aria-label="Search files, sections, and commands"
          @input=${this.#onInput}
          @keydown=${this.#onKeydown}
        />

        ${results.length === 0
          ? html`<p class="empty">${this.#emptyMessage}</p>`
          : html`
              <ul class="results" role="listbox">
                ${repeat(
                  results,
                  (match) => `${match.item.kind}:${match.item.id}`,
                  (match, index) => {
                    const kind = match.item.kind;
                    // A hairline where the kind changes, which only happens in the
                    // grouped (unfiltered) list. Marks the boundary without adding a
                    // header row that would occupy a whole line and shift the cursor
                    // arithmetic.
                    const startsGroup =
                      index > 0 && results[index - 1].item.kind !== kind;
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
                          <span class="badge badge-${kind}" aria-hidden="true"
                            >${KIND_ICON[kind]}</span
                          >
                          <!-- The icon is decorative, so the kind is stated for a
                               screen reader, which would otherwise hear a bare
                               filename in a mixed list. -->
                          <span class="sr-only">${KIND_NAME[kind]}</span>
                          <span class="label truncate label-${kind}"
                            >${highlight(match.item.label, match.positions)}</span
                          >
                          ${this.#renderDetail(match.item)}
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

  /**
   * The row's right-hand hint, which is a different thing per kind.
   *
   * Split out of `render` because the three branches have nothing in common beyond the
   * column they occupy — a keybinding is a badge, a path is elided mono, a trail is
   * prose with dimmed separators.
   */
  #renderDetail(item: PaletteItem): TemplateResult | typeof nothing {
    const detail = item.detail ?? "";

    switch (item.kind) {
      case "command":
        // Omitted entirely when unbound: an empty bordered box reads as a missing glyph.
        return detail === "" ? nothing : html`<span class="binding">${detail}</span>`;

      case "section":
        // A top-level heading has no ancestors, and an empty span would still consume
        // the flex column — harmless, but the label may as well have the room.
        return detail === ""
          ? nothing
          : html`<span class="trail truncate" title=${detail}
              >${renderTrail(detail)}</span
            >`;

      default:
        return html`
          <span class="detail truncate" title=${detail}>${pathHint(detail)}</span>
        `;
    }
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
 * The secondary text a candidate is matched against when its label doesn't match.
 *
 * For a **section** this is the trail *plus the heading*, joined — and the trailing
 * heading is the load-bearing part. `rank` tries the primary text and then the
 * secondary, never a combination, so a query spanning both ("installmac" for a "macOS"
 * heading under "Install") matches neither the label nor a trail of just ancestors. What
 * the user remembers about a buried heading is often the path to it plus the name, in
 * that order, which is exactly the string this builds.
 *
 * For everything else it's the detail as-is: a path is already the full context of a
 * filename, and a keybinding has nothing to append.
 */
function searchableSecondary(item: PaletteItem): string {
  const detail = item.detail ?? "";
  if (item.kind !== "section" || detail === "") return detail;
  return `${detail}${TRAIL_SEPARATOR}${item.label}`;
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

/**
 * Split a raw query into a section scope and the text to match.
 *
 * A bare `#` scopes with an empty query, which lists every section in the document —
 * that's the point, and it makes the sigil a way to *browse* the outline as well as
 * search it. So the scope flag can't be inferred from the remaining text being
 * non-empty; it has to be returned separately.
 *
 * Leading whitespace is tolerated before the sigil, since the field may be typed into
 * after a stray space, but the sigil must still come before any other character.
 */
export function parseQuery(raw: string): { scoped: boolean; query: string } {
  const trimmed = raw.trimStart();
  if (!trimmed.startsWith(SECTION_SIGIL)) return { scoped: false, query: raw };

  // Only the *first* sigil is the scope marker. A heading genuinely containing a hash
  // ("## C# notes") is still reachable, because the rest is passed through untouched.
  return { scoped: true, query: trimmed.slice(SECTION_SIGIL.length) };
}

/**
 * Render an ancestor trail with its separators dimmed.
 *
 * Built as a template rather than styled with `::before` or a plain string: the words
 * come from the document and must not be interpretable as markup, and the chevrons need
 * a colour of their own so the trail reads as names rather than arrows.
 */
export function renderTrail(trail: string): TemplateResult {
  const parts = trail.split(TRAIL_SEPARATOR);

  return html`${parts.map((part, index) =>
    index === 0
      ? html`${part}`
      : html`<span class="trail-separator">${TRAIL_SEPARATOR}</span>${part}`,
  )}`;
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
