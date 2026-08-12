/**
 * Shared chrome styles.
 *
 * Chrome components have shadow roots, so `static styles` is the right home and
 * these fragments cover what would otherwise be copy-paste between them. Tokens
 * pierce shadow boundaries as inherited custom properties, so `var(--mk-*)`
 * works here without re-declaration.
 */

import { css } from "lit";

export const chromeBase = css`
  :host {
    font-family: var(--mk-font-body);
    color: var(--mk-color-text);
    -webkit-font-smoothing: antialiased;
  }

  *,
  *::before,
  *::after {
    box-sizing: border-box;
  }

  :focus:not(:focus-visible) {
    outline: none;
  }

  :focus-visible {
    outline: 2px solid var(--mk-color-accent);
    outline-offset: -2px;
  }
`;

/** Unstyled button, for icon and row triggers. */
export const resetButton = css`
  button {
    margin: 0;
    padding: 0;
    border: 0;
    background: none;
    color: inherit;
    font: inherit;
    text-align: left;
    cursor: default;
  }
`;

export const truncate = css`
  .truncate {
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
`;
