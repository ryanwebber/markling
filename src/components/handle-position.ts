/**
 * Where the article-width grip goes.
 *
 * Extracted from `mk-app` because it's the one part of the placement that's a real
 * rule rather than plumbing — and because jsdom reports every rect as zero, so it
 * can only be tested as a function over measurements rather than through a mounted
 * component.
 */

/** The subset of a DOMRect this needs. */
export interface Edges {
  top: number;
  bottom: number;
  right: number;
}

/**
 * Air between the article's right edge and the centre of the grip, in pixels.
 *
 * Enough to clear the edge without looking detached from it. Fixed pixels rather
 * than `rem` because it positions a fixed-size control, not type.
 */
export const HANDLE_GUTTER_PX = 14;

/**
 * Place the grip beside the article's right edge, centred on its visible extent.
 *
 * Horizontally: just outside the article's own box, so the grip visibly belongs to
 * the thing it resizes.
 *
 * Vertically: the centre of the article's *visible* extent — the intersection of its
 * box with the scroller — rather than of either one alone. The three cases:
 *
 *   - A document taller than the window: the intersection is the window, so the grip
 *     sits in the middle of the screen.
 *   - A document shorter than the window: the intersection is the article, so the
 *     grip drifts up to the middle of the content. Centring on the viewport here
 *     would leave it floating below where the text ends.
 *   - A short document part-scrolled: the intersection shrinks from the top, so the
 *     grip rises as the content leaves. This is why scrolling re-measures.
 *
 * Clamped to the scroller, so an article scrolled entirely out of view — reachable
 * for a frame mid-navigation — can't throw the grip off-screen.
 */
export function gripPosition(
  article: Edges,
  scroller: Edges,
): { x: number; y: number } {
  const top = Math.max(article.top, scroller.top);
  const bottom = Math.min(article.bottom, scroller.bottom);

  // `bottom` can fall below `top` once the article is fully past the viewport, which
  // would put the midpoint outside the scroller. Clamping the result covers both
  // directions without special-casing.
  const middle = (top + bottom) / 2;
  const clamped = Math.min(
    scroller.bottom,
    Math.max(scroller.top, middle),
  );

  return {
    x: Math.round(article.right + HANDLE_GUTTER_PX),
    y: Math.round(clamped),
  };
}
