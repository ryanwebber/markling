/**
 * Theme picker: a grid of live previews.
 *
 * A list of names tells you nothing about what a theme looks like, and themes are
 * *visual* — so each cell renders a miniature of the real thing: page background,
 * a heading, body lines, and accent.
 *
 * Previews are built from the theme's own CSS custom properties rather than a
 * screenshot or a hardcoded palette. Themes are expected to override tokens (the
 * shipped example does), so parsing `:root` gives an accurate preview for free and
 * stays accurate when a theme is edited.
 */

import { LitElement, css, html, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";
import { styleMap } from "lit/directives/style-map.js";

import type { ThemeInfo } from "../bridge/types.ts";
import { chromeBase, resetButton, truncate } from "../styles/chrome.ts";

/** The tokens a preview needs, with fallbacks matching the default theme. */
export interface ThemePreview {
  background: string;
  surface: string;
  text: string;
  muted: string;
  accent: string;
  border: string;
}

/** A theme plus the CSS needed to preview it. */
export interface ThemeEntry {
  /** Null identifies the built-in look, shown as "Default". */
  info: ThemeInfo | null;
  css: string | null;
}

@customElement("mk-theme-picker")
export class MkThemePicker extends LitElement {
  static override styles = [
    chromeBase,
    resetButton,
    truncate,
    css`
      :host {
        display: block;
        padding: 0.5rem;
      }

      .grid {
        display: grid;
        grid-template-columns: repeat(2, 1fr);
        gap: 0.5rem;
      }

      button {
        display: block;
        padding: 0;
        border: 1px solid var(--mk-color-border);
        border-radius: var(--mk-radius);
        overflow: hidden;
        cursor: pointer;
      }

      button:hover {
        border-color: var(--mk-color-faint);
      }

      button[aria-pressed="true"] {
        border-color: var(--mk-color-accent);
        box-shadow: 0 0 0 1px var(--mk-color-accent);
      }

      /* The miniature. Fixed aspect so the grid stays even regardless of label
         length. */
      .preview {
        display: flex;
        flex-direction: column;
        gap: 3px;
        height: 3.25rem;
        padding: 0.4rem 0.45rem;
      }

      .bar {
        border-radius: 1px;
      }

      .heading {
        height: 5px;
        width: 55%;
      }

      .line {
        height: 3px;
      }

      .line.short {
        width: 70%;
      }

      .accent {
        height: 3px;
        width: 35%;
        margin-top: auto;
      }

      .label {
        padding: 0.3rem 0.45rem;
        border-top: 1px solid var(--mk-color-border);
        background: var(--mk-color-surface);
        font-size: 0.6875rem;
        font-weight: 500;
        color: var(--mk-color-text);
      }
    `,
  ];

  @property({ attribute: false })
  accessor entries: readonly ThemeEntry[] = [];

  /** Filename of the active theme, or null for the default look. */
  @property({ type: String })
  accessor active: string | null = null;

  protected override render(): TemplateResult {
    return html`
      <div class="grid" role="group" aria-label="Themes">
        ${this.entries.map((entry) => this.#renderCell(entry))}
      </div>
    `;
  }

  #renderCell(entry: ThemeEntry): TemplateResult {
    const name = entry.info?.name ?? null;
    // The built-in look has no CSS file, so its preview comes from the tokens
    // currently in effect.
    const preview = extractPreview(entry.css);
    const label = entry.info?.label ?? "Default";

    return html`
      <button
        aria-pressed=${name === this.active ? "true" : "false"}
        title=${label}
        @click=${() => this.#choose(name)}
      >
        <div class="preview" style=${styleMap({ background: preview.background })}>
          <div
            class="bar heading"
            style=${styleMap({ background: preview.text })}
          ></div>
          <div class="bar line" style=${styleMap({ background: preview.muted })}></div>
          <div
            class="bar line short"
            style=${styleMap({ background: preview.muted })}
          ></div>
          <div class="bar accent" style=${styleMap({ background: preview.accent })}></div>
        </div>
        <div class="label truncate">${label}</div>
      </button>
    `;
  }

  #choose(name: string | null): void {
    this.dispatchEvent(
      new CustomEvent("mk-theme-choose", {
        detail: { name },
        bubbles: true,
        composed: true,
      }),
    );
  }
}

/**
 * The built-in palette, for the "Default" cell and as the fallback for tokens a
 * theme doesn't override.
 *
 * Hardcoded rather than read from the live document with `getComputedStyle`.
 * That was the original approach and it was wrong: computed styles resolve the
 * *cascaded* value, and the active theme is part of that cascade — so with sepia
 * applied, the "Default" cell previewed sepia, and every theme that omitted a
 * token inherited sepia's value instead of the real default.
 *
 * Must stay in step with `styles/tokens.css`. A test asserts they agree.
 */
const DEFAULT_LIGHT: ThemePreview = {
  background: "#fdfdfc",
  surface: "#f4f4f2",
  text: "#1b1b19",
  muted: "#6d6d68",
  accent: "#3b6ea5",
  border: "#e2e2de",
};

/** The dark counterpart, from the `prefers-color-scheme: dark` block. */
const DEFAULT_DARK: ThemePreview = {
  background: "#1a1a19",
  surface: "#212120",
  text: "#e6e6e1",
  muted: "#9a9a93",
  accent: "#7aa7d9",
  border: "#2e2e2c",
};

/**
 * Whether the system is asking for a dark appearance.
 *
 * Guarded on `matchMedia` existing, since this module is imported in node tests.
 */
function prefersDark(): boolean {
  return (
    typeof matchMedia === "function" &&
    matchMedia("(prefers-color-scheme: dark)").matches
  );
}

/** Which built-in palette is in effect, by system preference. */
export function defaultPalette(): ThemePreview {
  return prefersDark() ? DEFAULT_DARK : DEFAULT_LIGHT;
}

/**
 * Pull preview colours out of a theme's CSS.
 *
 * A deliberately small regex scan rather than real CSS parsing: we only need a
 * handful of custom properties, and anything a theme doesn't declare falls back to
 * the built-in palette — which is what a theme actually inherits, since themes are
 * layered over the defaults rather than replacing them.
 *
 * **Scheme-aware.** A theme may ship light and dark palettes in one file, with the dark
 * one inside `@media (prefers-color-scheme: dark)`. Scanning the whole file would take
 * whichever declaration came first — which for `default.css` meant previewing a
 * near-white swatch while the app rendered near-black. So under a dark system
 * preference the media block is read *first*, and the light block is the fallback for
 * anything it omits, exactly as the cascade would resolve it.
 *
 * Pass `null` for the built-in look itself.
 */
export function extractPreview(css: string | null): ThemePreview {
  const base = defaultPalette();
  if (css === null) return base;

  // Comments stripped first: themes routinely document their tokens in a header
  // comment, and a bare regex scan would happily read the commented example
  // instead of the live declaration.
  const source = css.replace(/\/\*[\s\S]*?\*\//g, "");

  // Split the sheet into "declarations that apply under the active scheme, in priority
  // order". A theme with no dark block yields one usable scope, so nothing changes for
  // the themes that don't have one.
  const scopes = prefersDark() ? [darkScopeOf(source), source] : [source];

  const read = (token: string, fallback: string): string => {
    for (const scope of scopes) {
      const match = new RegExp(`--mk-${token}\\s*:\\s*([^;}]+)`).exec(scope);
      if (match) return match[1].trim();
    }
    return fallback;
  };

  return {
    background: read("color-bg", base.background),
    surface: read("color-surface", base.surface),
    text: read("color-text", base.text),
    muted: read("color-muted", base.muted),
    accent: read("color-accent", base.accent),
    border: read("color-border", base.border),
  };
}

/**
 * The contents of a `prefers-color-scheme: dark` block, or "" when there isn't one.
 *
 * Brace-counted rather than matched with a regex: the block contains nested rules, and
 * `\{[\s\S]*?\}` would stop at the first inner closing brace — capturing only the
 * `:root` declarations and silently dropping any element rules after it.
 */
function darkScopeOf(source: string): string {
  const start = source.search(/@media[^{]*prefers-color-scheme:\s*dark[^{]*\{/);
  if (start === -1) return "";

  const open = source.indexOf("{", start);
  let depth = 0;

  for (let i = open; i < source.length; i++) {
    if (source[i] === "{") depth += 1;
    else if (source[i] === "}") {
      depth -= 1;
      if (depth === 0) return source.slice(open + 1, i);
    }
  }

  // Unbalanced braces — a malformed theme. Returning what we have beats throwing and
  // emptying the picker.
  return source.slice(open + 1);
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-theme-picker": MkThemePicker;
  }
}
