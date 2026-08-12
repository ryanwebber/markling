/**
 * Width-grip placement.
 *
 * @vitest-environment jsdom
 *
 * The one piece of `mk-app` worth testing in isolation: where the grip goes is a
 * geometric rule with a non-obvious case (a document shorter than the window), and
 * getting it wrong puts the handle somewhere that looks like a bug.
 *
 * Tests the rule as a pure function rather than through a mounted shell. jsdom
 * reports every rect as zero, so a mounted assertion could only ever confirm
 * `0,0` — which would pass against almost any implementation.
 */
import { describe, expect, test } from "vitest";

import { gripPosition, HANDLE_GUTTER_PX } from "./handle-position.ts";

/** A rect, as `getBoundingClientRect` returns one. */
function rect(top: number, bottom: number, right = 800) {
  return { top, bottom, right };
}

describe("gripPosition", () => {
  test("sits just outside the article's right edge", () => {
    // Beside the thing it resizes, not at the window edge — on a wide display those
    // are inches apart, with nothing connecting the two.
    const position = gripPosition(rect(0, 600, 720), rect(0, 600));

    expect(position.x).toBe(720 + HANDLE_GUTTER_PX);
  });

  test("centres vertically in the window for a tall document", () => {
    // The article overflows the scroller in both directions, so the visible extent
    // is the scroller itself.
    const position = gripPosition(rect(-2000, 5000), rect(38, 838));

    expect(position.y).toBe((38 + 838) / 2);
  });

  test("drifts upward for a document shorter than the window", () => {
    // The case that makes this a measurement rather than a constant: centring on the
    // viewport would leave the grip floating well below where the text ends.
    const position = gripPosition(rect(38, 238), rect(38, 838));

    expect(position.y).toBe((38 + 238) / 2);
  });

  test("uses the visible extent, not the scroll height", () => {
    // A long article scrolled halfway: its box extends past both edges of the
    // scroller, so the grip must centre on what's on screen. Centring on the box
    // would put it off-screen entirely.
    const position = gripPosition(rect(-1500, 1500), rect(38, 838));

    expect(position.y).toBe((38 + 838) / 2);
    expect(position.y).toBeGreaterThan(38);
    expect(position.y).toBeLessThan(838);
  });

  test("follows a short document as it scrolls out of view", () => {
    // The top of a short article scrolls away before its bottom does, so the visible
    // middle moves — which is why scrolling re-measures.
    const atRest = gripPosition(rect(38, 238), rect(38, 838));
    const scrolled = gripPosition(rect(-62, 138), rect(38, 838));

    expect(scrolled.y).toBeLessThan(atRest.y);
    // Clipped at the scroller's top edge rather than following the article above it.
    expect(scrolled.y).toBe((38 + 138) / 2);
  });

  test("stays inside the scroller when the article is fully scrolled past", () => {
    // Degenerate but reachable mid-navigation. The grip must not fly off-screen.
    const position = gripPosition(rect(-500, -300), rect(38, 838));

    expect(position.y).toBeGreaterThanOrEqual(38);
    expect(position.y).toBeLessThanOrEqual(838);
  });

  test("rounds to whole pixels", () => {
    // Sub-pixel values would produce a new position object on every measurement and
    // re-render the shell in a loop.
    const position = gripPosition(rect(0, 601, 720.4), rect(0, 601));

    expect(Number.isInteger(position.x)).toBe(true);
    expect(Number.isInteger(position.y)).toBe(true);
  });
});
