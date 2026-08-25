import { describe, expect, test } from "vitest";

import {
  clampZoom,
  DEFAULT_ZOOM,
  ZOOM_LEVELS,
  ZOOM_MAX,
  ZOOM_MIN,
  zoomIn,
  zoomOut,
} from "./zoom.ts";

describe("the ladder", () => {
  test("is ascending and free of duplicates", () => {
    // Stepping searches for the first level past the current one, so an out-of-order or
    // repeated entry would make a step go backwards or stall.
    const sorted = [...ZOOM_LEVELS].sort((a, b) => a - b);
    expect(ZOOM_LEVELS).toEqual(sorted);
    expect(new Set(ZOOM_LEVELS).size).toBe(ZOOM_LEVELS.length);
  });

  test("contains the unzoomed level", () => {
    // Otherwise stepping would jump straight over 100% — the one level a reader is most
    // likely to want to land on.
    expect(ZOOM_LEVELS).toContain(DEFAULT_ZOOM);
  });

  test("is whole percentages", () => {
    // The values reach CSS and settings.json; `112.5%` in either is a smell.
    for (const level of ZOOM_LEVELS) expect(Number.isInteger(level)).toBe(true);
  });
});

describe("clampZoom", () => {
  test("leaves a level in range alone", () => {
    expect(clampZoom(125)).toBe(125);
  });

  test("clamps both ends", () => {
    expect(clampZoom(5000)).toBe(ZOOM_MAX);
    expect(clampZoom(1)).toBe(ZOOM_MIN);
    expect(clampZoom(-100)).toBe(ZOOM_MIN);
  });

  test("rounds to a whole percentage", () => {
    expect(clampZoom(112.5)).toBe(113);
  });

  test("a non-finite value resolves to the default", () => {
    // CSS discards `NaN%` silently, which would leave the article at the previous level
    // while state claimed otherwise.
    expect(clampZoom(Number.NaN)).toBe(DEFAULT_ZOOM);
    expect(clampZoom(Number.POSITIVE_INFINITY)).toBe(DEFAULT_ZOOM);
  });

  test("accepts an off-ladder value", () => {
    // A hand-edited settings file can contain one, and snapping it to the nearest step
    // would silently rewrite what the user typed. Stepping copes with it instead.
    expect(clampZoom(105)).toBe(105);
  });
});

describe("zoomIn", () => {
  test("moves to the next level up", () => {
    expect(zoomIn(100)).toBe(110);
    expect(zoomIn(110)).toBe(125);
  });

  test("passes through the unzoomed level on the way up", () => {
    expect(zoomIn(90)).toBe(DEFAULT_ZOOM);
  });

  test("stops at the maximum", () => {
    // Holding the key repeats the keystroke; each repeat must be a no-op rather than
    // an error or a wrap around to the minimum.
    expect(zoomIn(ZOOM_MAX)).toBe(ZOOM_MAX);
  });

  test("steps past an off-ladder value rather than snapping to it", () => {
    // `105` sits between 100 and 110. Snapping would make the first press appear to do
    // nothing (or, worse, zoom *out* to 100).
    expect(zoomIn(105)).toBe(110);
  });

  test("clamps an out-of-range input before stepping", () => {
    expect(zoomIn(10_000)).toBe(ZOOM_MAX);
  });
});

describe("zoomOut", () => {
  test("moves to the next level down", () => {
    expect(zoomOut(100)).toBe(90);
    expect(zoomOut(125)).toBe(110);
  });

  test("passes through the unzoomed level on the way down", () => {
    expect(zoomOut(110)).toBe(DEFAULT_ZOOM);
  });

  test("stops at the minimum", () => {
    expect(zoomOut(ZOOM_MIN)).toBe(ZOOM_MIN);
  });

  test("steps past an off-ladder value rather than snapping to it", () => {
    expect(zoomOut(105)).toBe(100);
  });
});

describe("stepping round trips", () => {
  test("in then out returns to the starting level", () => {
    // True only because both directions read the ladder the same way. An off-by-one in
    // either search would show up here as drift rather than as an obvious failure.
    for (const level of ZOOM_LEVELS) {
      if (level === ZOOM_MAX) continue;
      expect(zoomOut(zoomIn(level))).toBe(level);
    }
  });

  test("out then in returns to the starting level", () => {
    for (const level of ZOOM_LEVELS) {
      if (level === ZOOM_MIN) continue;
      expect(zoomIn(zoomOut(level))).toBe(level);
    }
  });

  test("repeated stepping reaches the bounds and settles", () => {
    let level = DEFAULT_ZOOM;
    for (let i = 0; i < ZOOM_LEVELS.length * 2; i++) level = zoomIn(level);
    expect(level).toBe(ZOOM_MAX);

    for (let i = 0; i < ZOOM_LEVELS.length * 2; i++) level = zoomOut(level);
    expect(level).toBe(ZOOM_MIN);
  });
});
