/**
 * Relative timestamp formatting.
 *
 * @vitest-environment jsdom
 *
 * jsdom because importing the module defines a custom element, which needs
 * `HTMLElement` — the formatting under test is otherwise pure.
 */
import { describe, expect, test } from "vitest";

import { formatRelative } from "./mk-timestamp.ts";

/** A fixed "now", so nothing here depends on the clock when it runs. */
const NOW = new Date("2026-08-12T14:00:00Z").getTime();

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** `n` units before NOW. */
const ago = (amount: number): number => NOW - amount;

describe("formatRelative", () => {
  test("reports a very recent edit as just now", () => {
    expect(formatRelative(ago(5 * SECOND), NOW)).toBe("just now");
  });

  test("uses minutes under an hour", () => {
    expect(formatRelative(ago(5 * MINUTE), NOW)).toBe("5 min ago");
    expect(formatRelative(ago(59 * MINUTE), NOW)).toBe("59 min ago");
  });

  test("uses hours under a day", () => {
    expect(formatRelative(ago(3 * HOUR), NOW)).toBe("3 hours ago");
  });

  test("singularizes one hour", () => {
    // "1 hours ago" is the kind of detail that makes an app feel unfinished.
    expect(formatRelative(ago(HOUR), NOW)).toBe("1 hour ago");
  });

  test("says yesterday rather than 1 days ago", () => {
    expect(formatRelative(ago(DAY), NOW)).toBe("yesterday");
  });

  test("uses days up to a week", () => {
    expect(formatRelative(ago(3 * DAY), NOW)).toBe("3 days ago");
    expect(formatRelative(ago(6 * DAY), NOW)).toBe("6 days ago");
  });

  test("switches to a date past a week", () => {
    // "37 days ago" is harder to place than a date, which is the whole reason for
    // the cutoff.
    const formatted = formatRelative(ago(40 * DAY), NOW);

    expect(formatted).not.toMatch(/ago/);
    // Locale-dependent, so this asserts the shape rather than exact wording: a day
    // number must be present, since a bare month name would be useless.
    expect(formatted).toMatch(/\d/);
  });

  test("omits the year for a date in the current year", () => {
    // Keeping it short is what lets this sit in a corner without crowding.
    expect(formatRelative(ago(40 * DAY), NOW)).not.toContain("2026");
  });

  test("includes the year for a date in a previous year", () => {
    // Without this, "8 Jul" is ambiguous across years — and an old document is
    // exactly when the year matters most.
    expect(formatRelative(ago(400 * DAY), NOW)).toContain("2025");
  });

  test("treats a future mtime as just now", () => {
    // Clock skew and files copied from another machine both produce one. "in 3
    // hours" would read as a bug in the app rather than in the timestamp.
    expect(formatRelative(NOW + 3 * HOUR, NOW)).toBe("just now");
  });

  test("crosses the minute boundary exactly once", () => {
    // A boundary written with the wrong comparison shows "0 min ago" for a whole
    // second, which looks like a rounding bug.
    expect(formatRelative(ago(MINUTE - 1), NOW)).toBe("just now");
    expect(formatRelative(ago(MINUTE), NOW)).toBe("1 min ago");
  });

  test("crosses the hour boundary exactly once", () => {
    expect(formatRelative(ago(HOUR - 1), NOW)).toBe("59 min ago");
    expect(formatRelative(ago(HOUR), NOW)).toBe("1 hour ago");
  });

  test("crosses the day boundary exactly once", () => {
    expect(formatRelative(ago(DAY - 1), NOW)).toBe("23 hours ago");
    expect(formatRelative(ago(DAY), NOW)).toBe("yesterday");
  });

  test("crosses the week boundary exactly once", () => {
    expect(formatRelative(ago(6 * DAY), NOW)).toBe("6 days ago");
    expect(formatRelative(ago(7 * DAY), NOW)).not.toMatch(/ago/);
  });
});

describe("mk-timestamp", () => {
  /** A mounted element, so the render path is exercised rather than assumed. */
  function mount(modified: number | null): HTMLElement {
    const element = document.createElement("mk-timestamp") as HTMLElement & {
      modified: number | null;
      now: () => number;
      updateComplete: Promise<unknown>;
    };
    element.modified = modified;
    element.now = () => NOW;
    document.body.replaceChildren(element);
    return element;
  }

  /**
   * The rendered date text, or "" when nothing was rendered.
   *
   * Reads the `.stamp` element rather than the whole shadow root: jsdom has no
   * `adoptedStyleSheets`, so Lit falls back to injecting a `<style>` tag and the
   * root's `textContent` is mostly CSS.
   *
   * The leading separator is excluded — it's punctuation joining this to the
   * filename, not part of the date. `separatorOf` covers it separately.
   */
  async function textOf(modified: number | null): Promise<string> {
    const element = mount(modified) as HTMLElement & {
      updateComplete: Promise<unknown>;
    };
    await element.updateComplete;
    const stamp = element.shadowRoot?.querySelector(".stamp");
    if (!stamp) return "";

    // Cloned and stripped rather than walked child by child: Lit's expression
    // markers are comment nodes, and reading them individually would splice
    // "?lit$…" into the middle of the text. `textContent` ignores comments.
    const copy = stamp.cloneNode(true) as Element;
    copy.querySelector(".separator")?.remove();

    // Collapsed: the template's indentation is not part of what's displayed.
    return copy.textContent?.replace(/\s+/g, " ").trim() ?? "";
  }

  /** The separator element, or null when it wasn't rendered. */
  async function separatorOf(modified: number | null): Promise<Element | null> {
    const element = mount(modified) as HTMLElement & {
      updateComplete: Promise<unknown>;
    };
    await element.updateComplete;
    return element.shadowRoot?.querySelector(".separator") ?? null;
  }

  test("renders the relative time with a label", async () => {
    expect(await textOf(ago(3 * HOUR))).toBe("Modified 3 hours ago");
  });

  test("renders nothing at all without a timestamp", async () => {
    // "Modified: unknown" is worse than silence — a filesystem that doesn't report
    // mtime is a real case, not an error to announce.
    expect(await textOf(null)).toBe("");
  });

  test("renders nothing for a non-finite timestamp", async () => {
    // NaN would otherwise format as "Invalid Date", which reads as corruption.
    expect(await textOf(Number.NaN)).toBe("");
  });

  test("carries the exact date as an accessible name", async () => {
    // The relative form is short by design, so the precise value has to remain
    // reachable somewhere.
    const element = mount(ago(3 * HOUR)) as HTMLElement & {
      updateComplete: Promise<unknown>;
    };
    await element.updateComplete;

    const title = element.shadowRoot?.querySelector(".stamp")?.getAttribute("title");
    expect(title).toBeTruthy();
    expect(title).toContain("2026");
  });

  test("separates itself from the filename it follows", async () => {
    // It renders into the titlebar directly after the document name, so without
    // punctuation the two run together as "SAMPLE.mdModified 3 hours ago".
    const separator = await separatorOf(ago(3 * HOUR));
    expect(separator?.textContent).toBe("·");
    // Punctuation, not content — a screen reader announcing "middle dot" between
    // the name and the date adds nothing.
    expect(separator?.getAttribute("aria-hidden")).toBe("true");
  });

  test("drops the separator along with the date", async () => {
    // The separator lives inside `.stamp` precisely so it can't outlive the date:
    // a "·" trailing the filename with nothing after it reads as a truncated title.
    expect(await separatorOf(null)).toBeNull();
    expect(await separatorOf(Number.NaN)).toBeNull();
  });
});
