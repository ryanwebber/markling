/**
 * Zoom levels, and how to step between them.
 *
 * Zoom scales the **article and nothing else** — chrome stays at its native size, the
 * way a browser's page zoom leaves the toolbar alone. `mk-app` applies it as CSS `zoom`
 * on the wrapper the article is slotted into, so type, padding, images, tables, and the
 * measure all grow together. That's the difference between zooming and merely enlarging
 * text: an `--mk-font-size` bump would grow the type inside a column whose width was
 * still specified in unscaled `rem`, so every step would reflow the document rather than
 * magnify it.
 *
 * ## Why whole percentages
 *
 * The level is an integer percentage end to end — state, `settings.json`, and the CSS
 * value (`zoom: 125%`). A factor (`1.25`) would mean float comparisons in the ladder
 * below, a float in a hand-edited settings file, and `f64` in Rust's `Settings` — which
 * would cost that struct its `Eq`. Percentages are also how every app that has this
 * feature talks about it, so the file reads the way the UI would.
 *
 * ## The ladder
 *
 * Discrete steps rather than a fixed multiplier, because a constant ratio gives either
 * coarse jumps near 100% or a tedious crawl at the extremes. These are roughly the steps
 * browsers use: fine-grained around 100% where reading happens, widening out towards the
 * ends where the user is inspecting rather than reading.
 *
 * Stepping is defined against the *current* value rather than an index into this list, so
 * a hand-edited `"zoom": 105` still steps sensibly (to 110, then 125) instead of having
 * to be snapped onto the ladder first. `ZOOM_MIN`/`ZOOM_MAX` are mirrored in
 * `settings.rs`, which clamps the file the same way — see `Settings::sanitize`.
 */

export const ZOOM_LEVELS: readonly number[] = [
  50, 67, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300,
];

/**
 * The unzoomed size, and what `settings.zoom: null` means.
 *
 * Present in `ZOOM_LEVELS` as well, so stepping passes *through* it rather than skipping
 * from 90 to 110.
 */
export const DEFAULT_ZOOM = 100;

export const ZOOM_MIN = ZOOM_LEVELS[0];
export const ZOOM_MAX = ZOOM_LEVELS[ZOOM_LEVELS.length - 1];

/**
 * Bring a level into range, as a whole percentage.
 *
 * Rounds as well as clamps: the value reaches CSS and `settings.json`, and neither wants
 * `112.5%`. A non-finite value — reachable from a hand-edited file read through the
 * browser mock — resolves to the default rather than to `NaN%`, which CSS would discard
 * and leave the article at whatever the previous level was.
 */
export function clampZoom(percent: number): number {
  if (!Number.isFinite(percent)) return DEFAULT_ZOOM;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(percent)));
}

/** The next level above `percent`, or `ZOOM_MAX` when there is none. */
export function zoomIn(percent: number): number {
  const current = clampZoom(percent);
  return ZOOM_LEVELS.find((level) => level > current) ?? ZOOM_MAX;
}

/** The next level below `percent`, or `ZOOM_MIN` when there is none. */
export function zoomOut(percent: number): number {
  const current = clampZoom(percent);
  // Reversed rather than indexed from the front: the *last* level below the current one
  // is the nearest one, and searching from the end finds it directly.
  return [...ZOOM_LEVELS].reverse().find((level) => level < current) ?? ZOOM_MIN;
}
