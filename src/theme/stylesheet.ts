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
