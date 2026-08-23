/**
 * The document outline: headings, for the jump list.
 *
 * Read from the **rendered DOM** rather than re-parsed from the markdown source, and
 * that's the load-bearing decision. The ids the outline has to link to are produced
 * by the renderer's slugger and then rewritten by DOMPurify:
 *
 *   <h2 id="user-content-sub-a">Sub A</h2>
 *   <h2 id="user-content-sub-a-1">Sub A</h2>   <- collision suffix
 *
 * Both the `user-content-` prefix (DOMPurify's `SANITIZE_NAMED_PROPS` guard) and the
 * `-1` suffix (the slugger's duplicate counter) are essential to the id existing in
 * the page. Re-deriving them here would mean reimplementing collision counting and
 * hoping the two implementations never diverge — a second slugger, silently drifting.
 * Reading the DOM gets the exact ids that exist, and picks up headings from raw inline
 * HTML for free.
 *
 * Pure over a node, so it needs no store and tests under jsdom.
 */

/** One heading, as the jump list shows it. */
export interface OutlineEntry {
  /** The element id, ready to scroll to. Carries whatever prefix the DOM has. */
  id: string;
  /** Visible heading text, whitespace collapsed. */
  text: string;
  /** Tag level: 1 for `h1` … 6 for `h6`. */
  level: number;
  /**
   * Indentation level, 0 for the shallowest heading in *this* document.
   *
   * Normalized rather than `level - 1`, because a document whose top heading is `##`
   * is common — the `#` is often the filename or omitted entirely. Indenting by tag
   * name would push every row in such a document one step right, wasting the margin
   * and reading as a rendering fault.
   */
  depth: number;
}

const HEADINGS = "h1, h2, h3, h4, h5, h6";

/**
 * Extract the outline from a rendered article.
 *
 * Headings without an id are skipped: there is nothing to navigate to, and a row that
 * does nothing when clicked is worse than an absent one. In practice the renderer ids
 * every heading it emits, so this only excludes hand-written HTML like
 * `<h2>Bare</h2>` in the markdown source.
 */
export function extractOutline(root: Element | null): OutlineEntry[] {
  if (!root) return [];

  const found: { id: string; text: string; level: number }[] = [];

  for (const heading of root.querySelectorAll(HEADINGS)) {
    const id = heading.getAttribute("id");
    if (!id) continue;

    // `textContent` rather than `innerHTML`: a heading may contain `<code>` or
    // `<em>`, and the jump list wants the words. Collapsed because the renderer's
    // output is indented, so a multi-line heading would otherwise carry newlines
    // into the label.
    const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text === "") continue;

    // `tagName` is uppercase in HTML documents; the digit is what matters.
    const level = Number(heading.tagName.slice(1));
    if (!Number.isFinite(level)) continue;

    found.push({ id, text, level });
  }

  if (found.length === 0) return [];

  // The shallowest heading present defines depth 0 — see `OutlineEntry.depth`.
  const shallowest = Math.min(...found.map((h) => h.level));

  return found.map((h) => ({
    ...h,
    // Clamped at 0 only as a guard; `shallowest` is a minimum so it can't go negative.
    depth: Math.max(0, h.level - shallowest),
  }));
}

/**
 * How ancestor headings are joined into a trail.
 *
 * A chevron rather than a slash, which would read as a file path — the two hints share
 * a column in the palette and must not be mistaken for one another. Exported so the
 * side that splits a trail back apart for display uses the same definition as the side
 * that built it.
 */
export const TRAIL_SEPARATOR = " › ";

/**
 * The ancestor heading trail of each entry, in the same order.
 *
 * This is what lets a flat, *ranked* list of sections still show hierarchy. The outline
 * panel can indent, because it renders headings in document order; a search result list
 * cannot — the parent of a match generally isn't in the list at all, so an indent would
 * be a measurement with nothing to measure against. Naming the ancestors carries the
 * same information and survives filtering.
 *
 * Empty for a top-level heading, which has no ancestors.
 *
 * Nesting is decided by `level` (the tag) rather than `depth` (the normalized indent),
 * so a document that skips from `#` to `###` still nests the `###` under the `#` —
 * they're two steps apart, but one is unambiguously inside the other.
 */
export function ancestorTrails(entries: readonly OutlineEntry[]): string[] {
  const trails: string[] = [];
  /** Headings currently open above the cursor, shallowest first. */
  const open: OutlineEntry[] = [];

  for (const entry of entries) {
    // Anything at or below this heading's level is closed by it: a sibling or a deeper
    // heading is not an ancestor. `>=` rather than `>` is what makes a run of same-level
    // headings siblings rather than a chain.
    while (open.length > 0 && open[open.length - 1].level >= entry.level) open.pop();

    trails.push(open.map((ancestor) => ancestor.text).join(TRAIL_SEPARATOR));
    open.push(entry);
  }

  return trails;
}
