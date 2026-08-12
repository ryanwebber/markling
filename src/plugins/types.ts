/**
 * The content plugin interface.
 *
 * A plugin turns a piece of source text into DOM. Mermaid and LaTeX are the first two, but
 * the point of the seam is that neither is special: both go through the same public
 * interface a dropped-in third-party plugin would, so the interface gets exercised by real
 * consumers rather than designed in the abstract.
 *
 * Four constraints, from the requirements, and each shapes something here:
 *
 *   - **Produces content in the document.** `render` returns an element (or a promise of
 *     one), which the host mounts. Returning DOM rather than an HTML string means a plugin
 *     that builds element trees — which is what KaTeX and mermaid both do — needn't
 *     serialize and have us re-parse.
 *   - **Doesn't block initial rendering.** Plugins run in `enhance`, after the article is
 *     mounted and painted. `render` is allowed to be async and is expected to be: the host
 *     shows a placeholder until it resolves.
 *   - **Can't ruin the document.** The host mounts every result inside a shadow root that
 *     the plugin never sees the outside of. Style leakage and id collisions become
 *     structurally impossible rather than matters of plugin good behaviour.
 *   - **Uses the current theme.** `PluginContext.theme` carries resolved token values.
 *     Resolved rather than raw `var(--mk-*)` references, because a plugin like mermaid
 *     needs actual colour values to compute a diagram's palette — it can't hand a CSS
 *     variable to a layout algorithm.
 *
 * Deliberately *not* here: any access to the store, the IPC bridge, actions, or the file
 * system. A plugin receives text and returns DOM. That keeps the eventual "load a user's
 * .js" step a decision about script loading alone, rather than one that also has to
 * reason about what an untrusted plugin might reach.
 */

/** Resolved theme values, for plugins that must compute their own colours. */
export interface PluginTheme {
  /** True when the active theme is dark, for libraries with light/dark presets. */
  dark: boolean;
  /**
   * Resolved `--mk-*` custom properties, keyed without the prefix.
   *
   * e.g. `tokens.accent` is `--mk-color-accent`, already computed to something like
   * `#3b6ea5` rather than left as a `var()` reference.
   */
  tokens: Readonly<Record<string, string>>;
}

export interface PluginContext {
  /** Absolute path of the document being rendered, for error messages. */
  path: string;
  theme: PluginTheme;
  /**
   * Abandon work for a document the user has navigated away from.
   *
   * Diagram layout is the slowest thing in the app; without this, clicking through five
   * documents would leave five sets of diagrams laying out for content nobody is viewing.
   */
  signal: AbortSignal;
}

/**
 * A claimed piece of source text, awaiting rendering.
 *
 * `display` distinguishes block content from inline: a LaTeX `$x$` mid-sentence must not
 * become a block element, which would break the line it sits in.
 */
export interface PluginMatch {
  source: string;
  display: "block" | "inline";
}

/** What a plugin claims. At least one of `fences` or `delimiters` must be present. */
export interface PluginClaim {
  /**
   * Fenced code block languages, e.g. `["mermaid"]`.
   *
   * Matched against the `language-*` class `marked` emits, so ```` ```mermaid ```` is
   * claimed by `"mermaid"`.
   */
  fences?: readonly string[];
  /**
   * Inline text delimiters, e.g. `$$…$$`.
   *
   * Needed because LaTeX isn't written as fenced blocks. Matching runs over text nodes
   * only — never inside `<code>` or `<pre>`, so a documented `$$` in a code sample isn't
   * silently eaten.
   */
  delimiters?: readonly PluginDelimiter[];
}

export interface PluginDelimiter {
  open: string;
  close: string;
  display: "block" | "inline";
}

export interface ContentPlugin {
  /** Stable identifier, used in error messages and to dedupe registrations. */
  readonly id: string;
  readonly claim: PluginClaim;
  /**
   * Build DOM for one match.
   *
   * Throwing is a supported outcome: the host catches it and leaves the original source
   * visible, so a malformed diagram shows its text rather than disappearing. That's why
   * this can't be `void` — the host needs the element to know the plugin succeeded.
   */
  render(match: PluginMatch, context: PluginContext): Element | Promise<Element>;
  /**
   * Optional CSS, adopted into the shadow root alongside the rendered element.
   *
   * KaTeX needs its stylesheet; mermaid inlines its own `<style>`. Adopted per-root rather
   * than added to the document so a plugin's CSS can't reach the article.
   */
  readonly styles?: string;
}
