/**
 * Stylesheet adoption, in a fixed cascade order.
 *
 * Order is the whole point:
 *
 *   [app defaults (via <link>)] → theme → custom.css
 *
 * `custom.css` is last, so a user's own rules always beat their chosen theme.
 * Getting this backwards would make custom.css silently ineffective whenever a
 * theme touched the same property — the sort of bug that looks like the feature
 * simply not working.
 *
 * Both layers are `CSSStyleSheet` objects held for the lifetime of the app.
 * Reloading replaces their *contents* rather than the objects, so a hot reload
 * can't detach them from the document and can't accumulate `<style>` tags.
 */

/** A named layer, ordered by declaration. Later layers win. */
const LAYERS = ["theme", "user"] as const;
export type Layer = (typeof LAYERS)[number];

const sheets = new Map<Layer, CSSStyleSheet>();
let adopted = false;

function sheetFor(layer: Layer): CSSStyleSheet {
  let sheet = sheets.get(layer);
  if (!sheet) {
    sheet = new CSSStyleSheet();
    sheets.set(layer, sheet);
  }
  return sheet;
}

/**
 * Append our layers to whatever the document already adopted, once.
 *
 * Appending rather than replacing preserves the app's own sheets, and doing it
 * once in declaration order means later `setLayer` calls never have to reason
 * about position.
 */
function ensureAdopted(): void {
  if (adopted) return;
  document.adoptedStyleSheets = [
    ...document.adoptedStyleSheets,
    ...LAYERS.map(sheetFor),
  ];
  adopted = true;
}

/**
 * Replace a layer's contents.
 *
 * `replaceSync` throws on CSS it can't parse in some engines and drops offending
 * rules in others. Either way a broken stylesheet mustn't take down the app: the
 * previous rules stay live and the error is reported, so the user can see what
 * they typed wrong and fix it.
 */
export function setLayer(layer: Layer, css: string): void {
  ensureAdopted();
  try {
    sheetFor(layer).replaceSync(css);
  } catch (err) {
    console.error(`[markling] ${layer} stylesheet could not be applied:`, err);
  }
}

/** Clear a layer without removing it from the cascade. */
export function clearLayer(layer: Layer): void {
  setLayer(layer, "");
}

/** Convenience for the user stylesheet, which is the common case. */
export function applyUserStylesheet(css: string): void {
  setLayer("user", css);
}

export function applyTheme(css: string): void {
  setLayer("theme", css);
}

/**
 * Set the article width, or clear the override with null.
 *
 * An inline custom property on `<html>` rather than a rule in one of the layers
 * above, for two reasons:
 *
 *   - An inline style beats any `:root` rule regardless of layer order, so this
 *     can't be silently lost to a theme that also sets `--mk-content-width`. The
 *     user dragged a handle; that must win.
 *   - It's a single property write, so a drag updating it per pointer-move doesn't
 *     re-parse a stylesheet each frame.
 *
 * Clearing removes the property entirely rather than writing the default value,
 * which is what lets a theme's width take effect again.
 */
export function applyContentWidth(rem: number | null): void {
  const root = document.documentElement;
  if (rem === null) {
    root.style.removeProperty("--mk-content-width");
    return;
  }
  root.style.setProperty("--mk-content-width", `${rem}rem`);
}

/**
 * Set the article zoom, or clear it with null.
 *
 * An inline custom property on `<html>` for both reasons `applyContentWidth` gives: it
 * beats any `:root` rule a theme might carry regardless of layer order, and it's a single
 * property write rather than a stylesheet re-parse.
 *
 * Read by `mk-app`'s scroller wrapper as `zoom: var(--mk-zoom)`. Written here rather than
 * as an inline style on that element so the value sits beside `--mk-content-width` — one
 * place to look for "what has the user scaled" — and so `custom.css` can see the level
 * the user chose and respond to it.
 *
 * The property is *removed* rather than set to `100%` when cleared, which is what lets a
 * theme define its own `--mk-zoom` and have it take effect again.
 */
export function applyZoom(percent: number | null): void {
  const root = document.documentElement;
  if (percent === null) {
    root.style.removeProperty("--mk-zoom");
    return;
  }
  root.style.setProperty("--mk-zoom", `${percent}%`);
}
