/**
 * The last-modified timestamp.
 *
 * Sits in the bottom-right corner, muted and small — metadata about the document
 * rather than part of it. Deliberately *not* in the titlebar: the titlebar names
 * what you're reading, and a date competing with the filename there would make the
 * most useful label harder to find.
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
        /* Fixed, for the same reason as the back-to-top button: the .main element
           is the scroll container, so an absolute child would anchor to the
           scrolling content and end up below the fold. */
        position: fixed;
        right: 1.25rem;
        bottom: 0.6rem;
        z-index: 5;
        color: var(--mk-color-faint);
        font-size: 0.6875rem;
        font-variant-numeric: tabular-nums;
        /* Must not block clicks on the document underneath — it overlaps the
           article's bottom padding. */
        pointer-events: none;
        user-select: none;
      }

      /* Out of the way, and further out of the way once it's been read. The
         relative time is the useful part; the exact date is available on hover. */
      .stamp {
        opacity: 0.75;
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
      <!-- The exact date is the title, so the muted relative form can stay short
           without losing the precise value. -->
      <span class="stamp" title=${formatAbsolute(this.modified)}>
        Modified ${relative}
      </span>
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
