/**
 * The last-modified timestamp.
 *
 * A muted continuation of the titlebar's document name — `Foo.md · Modified 1 hour
 * ago` — rather than chrome of its own. It reads as a subtitle to the filename,
 * which is what it is: both answer "what am I looking at".
 *
 * It used to be a fixed overlay in the bottom-right corner, which sat on top of the
 * article's bottom padding and collided with the last line of a full-height
 * document. A footer row fixed the overlap but bought it with a solid band of chrome
 * across the window for a single short date. Next to the name it costs no layout at
 * all, and there is nothing underneath it to overlap.
 *
 * Owns the separator that joins it to the name. That looks like the titlebar's job,
 * but the separator has to disappear on exactly the same condition as the date, and
 * only this component knows that condition — a `·` trailing the filename with
 * nothing after it would read as a truncated title. Since it lives in `.stamp`,
 * which isn't rendered without a usable mtime, the two can't come apart.
 *
 * Renders nothing at all when there's no timestamp. A filesystem that doesn't report
 * mtime is a real case, and "Modified: unknown" is worse than silence.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";

import { chromeBase } from "../styles/chrome.ts";

@customElement("mk-timestamp")
export class MkTimestamp extends LitElement {
  static override styles = [
    chromeBase,
    css`
      :host {
        /* A flex item in the titlebar's label row, and never the one that gives up
           space: the filename truncates before the date does, since an ellipsis mid
           title is readable and a half-eaten "Modified 1 hou" is not. Aligned on the
           name's baseline by the row, not by this element.

           No position and no background, deliberately. As a fixed overlay this
           covered the document; as a block row it cost a band of chrome. */
        flex: none;
        /* Explicit, per the convention in reset.css: every component owns its own
           display here, and a custom element defaults to inline otherwise. */
        display: block;
        color: var(--mk-color-faint);
        /* Smaller than the name it follows — the filename is the label, this is a
           footnote to it. */
        font-size: 0.75rem;
        font-variant-numeric: tabular-nums;
        /* The titlebar behind this is the window drag region, and a date is not
           text anyone wants to select. Letting pointer events through keeps the
           whole strip draggable. */
        pointer-events: none;
        user-select: none;
      }

      /* Out of the way, and further out of the way once it's been read — the
         relative time is the useful part.

         The title attribute carries the exact date but does NOT surface as a
         tooltip: the host sets pointer-events: none, so there's no hover to
         trigger it. That's deliberate, and the same trade the titlebar makes for the
         filename — the strip is the window drag region, and losing the drag over a
         patch of text is worse than losing a tooltip. The attribute stays because it
         is what carries the precise value to assistive tech. */
      .stamp {
        opacity: 0.75;
      }

      /* Owned here rather than by the titlebar so it can't outlive the date it
         joins — see the note at the top of this file. Hidden from assistive tech,
         because a screen reader announcing "middle dot" adds nothing. */
      .separator {
        margin: 0 0.4rem;
      }
    `,
  ];

  /** Epoch millis, or null when the filesystem didn't report one. */
  @property({ type: Number })
  accessor modified: number | null = null;

  /**
   * "Now", injected for tests.
   *
   * Relative formatting is a pure function of two timestamps, but one of them is
   * ambient — so a test asserting "3 days ago" would otherwise depend on the clock
   * at the moment it ran.
   */
  @property({ attribute: false })
  accessor now: () => number = () => Date.now();

  protected override render(): TemplateResult | typeof nothing {
    if (this.modified === null || !Number.isFinite(this.modified)) return nothing;

    const relative = formatRelative(this.modified, this.now());

    return html`
      <!-- The exact date rides along as the accessible name of the relative form, so
           the short muted text doesn't lose the precise value. Not a hover tooltip —
           see the .stamp rule above. -->
      <span class="stamp" title=${formatAbsolute(this.modified)}
        ><span class="separator" aria-hidden="true">·</span>Modified ${relative}</span
      >
    `;
  }
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * A short relative time: "just now", "5 min ago", "3 days ago", or a date.
 *
 * Relative rather than absolute because the question this answers is almost always
 * "is this current?" rather than "what day was this?" — and "2 hours ago" answers
 * that without arithmetic.
 *
 * Switches to an absolute date past a week, where relative form stops helping: "37
 * days ago" is harder to place than "8 Jul".
 *
 * A future mtime is reported as "just now" rather than "in 3 hours". Clock skew and
 * files copied from another machine both produce one, and it's noise rather than
 * information. This falls out of testing elapsed time against the *first* threshold
 * rather than its magnitude — so don't reach for `Math.abs` here, which would turn a
 * skewed clock into "180 min ago".
 */
export function formatRelative(modified: number, now: number): string {
  const elapsed = now - modified;

  if (elapsed < MINUTE) return "just now";

  if (elapsed < HOUR) {
    const minutes = Math.floor(elapsed / MINUTE);
    return `${minutes} min ago`;
  }

  if (elapsed < DAY) {
    const hours = Math.floor(elapsed / HOUR);
    return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  }

  const days = Math.floor(elapsed / DAY);
  if (days === 1) return "yesterday";
  if (days < 7) return `${days} days ago`;

  return formatDate(modified, now);
}

/**
 * A short date, with the year only when it isn't the current one.
 *
 * Omitting the year is what keeps this short enough to sit in a corner; including it
 * for older files is what stops "8 Jul" being ambiguous across years.
 */
function formatDate(modified: number, now: number): string {
  const date = new Date(modified);
  const sameYear = date.getFullYear() === new Date(now).getFullYear();

  return date.toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
    ...(sameYear ? {} : { year: "numeric" }),
  });
}

/** The full date and time, for the tooltip. */
function formatAbsolute(modified: number): string {
  return new Date(modified).toLocaleString(undefined, {
    dateStyle: "full",
    timeStyle: "short",
  });
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-timestamp": MkTimestamp;
  }
}
