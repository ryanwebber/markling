/**
 * A modal shell: backdrop, focus trap, Escape, focus restore.
 *
 * Four features want a dialog (quick-open, find, the outside-link confirm, the
 * theme menu) and none should reimplement focus management — getting it wrong is
 * invisible to sighted mouse users and completely breaks keyboard use.
 *
 * Content arrives through a slot, so this owns behaviour and nothing about
 * appearance beyond the frame. Consumers style their own innards.
 *
 * Not using `<dialog>`: its top-layer rendering escapes the shadow root, which
 * puts it outside the `adoptedStyleSheets` cascade that themes and custom.css
 * rely on. Owning the overlay keeps everything in one styling model.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, property } from "lit/decorators.js";

import { chromeBase } from "../styles/chrome.ts";

/** Focusable descendants, in document order. */
const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

@customElement("mk-modal")
export class MkModal extends LitElement {
  static override styles = [
    chromeBase,
    css`
      :host {
        position: fixed;
        inset: 0;
        z-index: 100;
        display: grid;
        /* Slightly above centre: dialogs read better high, and it leaves room
           for a results list to grow downward without shifting. */
        place-items: start center;
        padding-top: 12vh;
      }

      :host([hidden]) {
        display: none;
      }

      .backdrop {
        position: absolute;
        inset: 0;
        background: rgb(0 0 0 / 28%);
        /* Backdrop-filter would blur the article behind, which reads as sluggish
           on large documents. */
      }

      .panel {
        position: relative;
        width: min(32rem, calc(100vw - 3rem));
        max-height: 70vh;
        display: flex;
        flex-direction: column;
        overflow: hidden;
        border: 1px solid var(--mk-color-border);
        border-radius: calc(var(--mk-radius) * 1.5);
        background: var(--mk-color-surface);
        box-shadow: 0 16px 48px rgb(0 0 0 / 28%);
      }

      .title {
        padding: 0.6rem 0.85rem;
        border-bottom: 1px solid var(--mk-color-border);
        font-size: 0.75rem;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--mk-color-faint);
      }

      .body {
        min-height: 0;
        overflow-y: auto;
      }
    `,
  ];

  /** Announced to assistive tech; omitted from the visual frame when empty. */
  @property({ type: String })
  accessor label = "";

  /** Whether a visible header row is drawn. */
  @property({ type: Boolean })
  accessor showTitle = false;

  #previouslyFocused: Element | null = null;

  override connectedCallback(): void {
    super.connectedCallback();
    // Captured before we move focus, so it can be handed back on close —
    // otherwise dismissing a dialog drops the user at the top of the document.
    this.#previouslyFocused = document.activeElement;
    this.addEventListener("keydown", this.#onKeydown);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.removeEventListener("keydown", this.#onKeydown);
    this.#restoreFocus();
  }

  protected override firstUpdated(): void {
    this.#focusFirst();
  }

  /** Close, notifying the owner. The owner removes us; we don't self-destruct. */
  close(): void {
    this.dispatchEvent(new CustomEvent("mk-modal-close", { bubbles: true, composed: true }));
  }

  protected override render(): TemplateResult {
    return html`
      <div class="backdrop" @click=${this.close}></div>
      <div
        class="panel"
        role="dialog"
        aria-modal="true"
        aria-label=${this.label || nothing}
      >
        ${this.showTitle && this.label
          ? html`<div class="title">${this.label}</div>`
          : nothing}
        <div class="body"><slot></slot></div>
      </div>
    `;
  }

  /**
   * Focus the first focusable slotted element, falling back to the panel.
   *
   * Slotted content lives in the *owner's* DOM, not this shadow root, so the
   * query goes through the slot's assigned elements rather than `renderRoot`.
   */
  #focusFirst(): void {
    const target = this.#focusable()[0] ?? this.#panel;
    target?.focus();
  }

  #restoreFocus(): void {
    const previous = this.#previouslyFocused;
    this.#previouslyFocused = null;
    if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
  }

  get #panel(): HTMLElement | null {
    return this.renderRoot?.querySelector<HTMLElement>(".panel") ?? null;
  }

  /**
   * Focusable elements inside the dialog, in document order.
   *
   * Spans both the slotted light DOM and any focusable chrome we render, since
   * either could hold focus.
   */
  #focusable(): HTMLElement[] {
    const slotted = [...this.children].flatMap((child) => [
      ...(child.matches(FOCUSABLE) ? [child as HTMLElement] : []),
      ...[...child.querySelectorAll<HTMLElement>(FOCUSABLE)],
    ]);
    return slotted.filter((el) => el.offsetParent !== null || el === document.activeElement);
  }

  #onKeydown = (event: KeyboardEvent): void => {
    if (event.key === "Escape") {
      event.preventDefault();
      // Stop propagation: an Escape meant for the dialog must not also reach a
      // global handler and, say, clear a find highlight behind it.
      event.stopPropagation();
      this.close();
      return;
    }

    if (event.key !== "Tab") return;

    // The trap. Without it, Tab walks out of the dialog into the document
    // behind, which is invisible to mouse users and completely breaks keyboard
    // use.
    const focusable = this.#focusable();
    if (focusable.length === 0) {
      event.preventDefault();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const active = this.#activeElement();

    if (event.shiftKey && (active === first || active === null)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && active === last) {
      event.preventDefault();
      first.focus();
    }
  };

  /** The focused element, looking through shadow roots. */
  #activeElement(): Element | null {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) {
      active = active.shadowRoot.activeElement;
    }
    return active;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-modal": MkModal;
  }
}
