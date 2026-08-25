/**
 * The app shell.
 *
 * The only component that knows about actions: children emit semantic DOM events
 * (`mk-activate`, `mk-open-dialog`) and the shell translates them into action
 * calls. That keeps every other component a pure function of its properties, and
 * testable without a store.
 *
 * Each `StoreController` selects a *slice*, so document text arriving doesn't
 * re-render the sidebar.
 *
 * Layout: a column of [titlebar, scroller]. The titlebar is deliberately NOT
 * inside the scroller — being positioned inside a scroll container anchors an
 * element to scrolling content, which is what made it slide away.
 */

import { LitElement, css, html, nothing, type TemplateResult } from "lit";
import { customElement, state } from "lit/decorators.js";

import { showContextMenu, type Ipc } from "../bridge/ipc.ts";
import type { MarkdownRenderer } from "../markdown/renderer.ts";
import { arrayEquals, StoreController } from "../state/controller.ts";
import type { PathTarget } from "../state/app-commands.ts";
import type { CommandRegistry } from "../state/commands.ts";
import { EMPTY_FIND, FindController, type FindState } from "../state/find.ts";
import {
  createPreviewController,
  type PreviewController,
  type PreviewState,
} from "../state/preview.ts";
import type { Row } from "../state/selectors.ts";
import {
  activeName,
  activeModified,
  activeDocumentComplete,
  fileCandidates,
  anyTruncated,
  canGoBack,
  canGoForward,
  canEditActive,
  isEmpty,
  sidebarVisible,
  visibleRows,
} from "../state/selectors.ts";
import type { ScrollPort, SessionActions, Session } from "../state/session.ts";
import type { Store } from "../state/store.ts";
import { DEFAULT_ZOOM } from "../state/zoom.ts";
import { chromeBase } from "../styles/chrome.ts";
import type { Configurable } from "./configurable.ts";
import { gripPosition } from "./handle-position.ts";
import { scrollToElementId } from "../markdown/slug.ts";
import { extractOutline, ancestorTrails, type OutlineEntry } from "../state/outline.ts";

import "./mk-content.ts";
import "./mk-empty-state.ts";
import "./mk-find-bar.ts";
import "./mk-theme-picker.ts";
import type { ThemeEntry } from "./mk-theme-picker.ts";
import "./mk-palette.ts";
import "./mk-preview-card.ts";
import type { PaletteItem } from "./mk-palette.ts";
import "./mk-modal.ts";
import "./mk-outline.ts";
import "./mk-sidebar.ts";
import "./mk-timestamp.ts";
import "./mk-titlebar.ts";
import "./mk-width-handle.ts";

export interface AppDeps {
  store: Store<Session>;
  actions: SessionActions;
  commands: CommandRegistry;
  ipc: Ipc;
  renderer: MarkdownRenderer;
}

/**
 * How much taller than the viewport a document must be before "back to top"
 * appears. Roughly "a couple of screens" — deliberately approximate.
 */
const TO_TOP_HEIGHT_RATIO = 2;

/**
 * Fallback article width in `rem`, matching `--mk-content-width` in tokens.css.
 *
 * Only reached when the token can't be read as `rem` — a `px` override, or a
 * stylesheet that hasn't loaded. Duplicating the number is the lesser evil: the
 * alternative is a drag that starts from 0 and collapses the article on the first
 * pointer move.
 */
const DEFAULT_CONTENT_WIDTH_REM = 44;

@customElement("mk-app")
export class MkApp extends LitElement implements Configurable<AppDeps> {
  static override styles = [
    chromeBase,
    css`
      /* Owns its own display. A document-level type rule for this tag would beat
         this (:host has single-pseudo-class specificity), so layout for this
         element lives here and nowhere else. */
      :host {
        position: relative;
        display: flex;
        height: 100%;
        overflow: hidden;
        background: var(--mk-color-bg);
      }

      .frame {
        display: flex;
        flex-direction: column;
        flex: 1;
        min-width: 0;
        height: 100%;
      }

      .main {
        position: relative;
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
      }

      /* Article zoom.
       *
       * On the *slot wrapper*, not .main: .main is the scroll container, and zoom on a
       * scroller scales its own scrollbar and — worse — its scroll offsets, so every
       * zoom step would move the reader's position. Scaling the content inside it
       * instead leaves the scroller unscaled and lets it recompute a scroll range from
       * the content's new height, which is what a browser's page zoom does.
       *
       * The zoom property rather than transform: scale(), and this is the whole reason
       * the feature is one declaration. A transform doesn't affect layout, so a scaled
       * article would keep its unscaled box: too narrow to fill the pane at 150% and
       * reserving empty space below it at 50% — the same trap mk-preview-card has to
       * correct for with a measured stage height. Zoom participates in layout, so the
       * article re-wraps at its new size and the scroller's range follows for free.
       *
       * Also deliberately not --mk-font-size: that would grow the type inside a measure
       * still specified in unscaled rem, so each step would re-wrap the text into a
       * narrower-looking column rather than magnifying the page. Zoom scales the
       * measure, the padding, and the images along with the type.
       *
       * Chrome is outside this element and stays at native size, which is the point —
       * the titlebar and sidebar are not part of the document. */
      .slotted {
        zoom: var(--mk-zoom, 100%);
      }

      /* The article is a slotted light-DOM child, not rendered in this shadow
         root — that's what keeps document-level CSS able to reach it. */
      ::slotted(mk-content) {
        display: block;
      }

      .slotted[hidden] {
        display: none;
      }

      .notice {
        position: absolute;
        bottom: 1rem;
        left: 50%;
        transform: translateX(-50%);
        z-index: 20;
        display: flex;
        align-items: center;
        gap: 0.5rem;
        max-width: 80%;
        padding: 0.4rem 0.75rem;
        border: 1px solid var(--mk-color-border);
        border-radius: 999px;
        background: var(--mk-color-surface);
        box-shadow: 0 4px 16px rgb(0 0 0 / 12%);
        color: var(--mk-color-muted);
        font-size: 0.75rem;
      }

      .notice button {
        margin: 0;
        padding: 0;
        border: 0;
        background: none;
        color: var(--mk-color-faint);
        font: inherit;
        cursor: default;
      }

      .drop-hint {
        position: absolute;
        inset: 0.5rem;
        z-index: 30;
        display: grid;
        place-items: center;
        border: 2px dashed var(--mk-color-accent);
        border-radius: calc(var(--mk-radius) * 2);
        background: color-mix(in srgb, var(--mk-color-bg) 80%, transparent);
        color: var(--mk-color-accent);
        font-size: 0.8125rem;
        font-weight: 500;
        pointer-events: none;
      }

      .panel {
        position: fixed;
        z-index: 40;
        width: 15rem;
        border: 1px solid var(--mk-color-border);
        border-radius: var(--mk-radius);
        background: var(--mk-color-surface);
        box-shadow: 0 8px 24px rgb(0 0 0 / 18%);
        overflow: hidden;
      }

      .confirm {
        padding: 0.85rem;
      }

      .confirm p {
        margin: 0 0 0.85rem;
        font-size: 0.8125rem;
        line-height: 1.5;
        color: var(--mk-color-muted);
      }

      .confirm-actions {
        display: flex;
        justify-content: flex-end;
        gap: 0.5rem;
      }

      .confirm-actions button {
        padding: 0.3rem 0.75rem;
        border: 1px solid var(--mk-color-border);
        border-radius: var(--mk-radius);
        background: var(--mk-color-bg);
        color: inherit;
        font: inherit;
        font-size: 0.8125rem;
        cursor: default;
      }

      .confirm-actions button.primary {
        border-color: var(--mk-color-accent);
        background: var(--mk-color-accent);
        color: white;
      }

      .to-top {
        /* Fixed, NOT absolute inside the scroller. That element is the scroll
           container, so an absolutely-positioned child anchors to the scrolling
           content and ends up at the bottom of the whole document, well below the
           viewport — the same trap that once hid the titlebar.

           Sits in the bottom corner with nothing to clear. It used to be raised to
           2.5rem to avoid the modified date, which overlaid the same strip; the date
           now annotates the titlebar, so the corner is free. */
        position: fixed;
        right: 1.25rem;
        bottom: 1rem;
        z-index: 15;
        display: grid;
        place-items: center;
        width: 32px;
        height: 32px;
        border: 1px solid var(--mk-color-border);
        border-radius: 50%;
        background: var(--mk-color-surface);
        box-shadow: 0 2px 10px rgb(0 0 0 / 12%);
        color: var(--mk-color-muted);
        cursor: pointer;
        /* Fades in rather than appearing abruptly — this one *is* worth animating,
           since the button's arrival is the change being communicated. */
        opacity: 0.55;
        transition: opacity var(--mk-transition);
      }

      .to-top:hover {
        opacity: 1;
        color: var(--mk-color-text);
      }

      .to-top svg {
        width: 15px;
        height: 15px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
      }
    `,
  ];

  #store!: Store<Session>;
  #actions!: SessionActions;
  #commands!: CommandRegistry;

  #rows!: StoreController<Session, Row[]>;
  #sidebar!: StoreController<Session, boolean>;
  #title!: StoreController<Session, string | null>;
  #empty!: StoreController<Session, boolean>;
  #notice!: StoreController<Session, string | null>;
  #truncated!: StoreController<Session, boolean>;
  #hasRoots!: StoreController<Session, boolean>;
  #collapsed!: StoreController<Session, boolean>;
  #activePath!: StoreController<Session, string | null>;
  #canBack!: StoreController<Session, boolean>;
  #canForward!: StoreController<Session, boolean>;
  #canEdit!: StoreController<Session, boolean>;
  #modified!: StoreController<Session, number | null>;
  #documentReady!: StoreController<Session, boolean>;
  #contentWidth!: StoreController<Session, number | null>;
  /** Drives the width handle's pixels-per-rem, which zoom scales. See `mk-width-handle`. */
  #zoom!: StoreController<Session, number | null>;
  #pendingOpen!: StoreController<Session, Session["pendingExternalOpen"]>;

  @state()
  private accessor scrolled = false;

  @state()
  private accessor dragging = false;

  /** Whether the back-to-top button is showing. */
  @state()
  private accessor showToTop = false;

  /** Whether the quick-open palette is showing. */
  @state()
  private accessor paletteOpen = false;

  /** Whether the find bar is showing. */
  @state()
  private accessor findOpen = false;

  /** Current hover preview, or null when nothing is shown. */
  @state()
  private accessor preview: Exclude<PreviewState, { status: "none" }> | null = null;

  /**
   * Owns hover timing, resolution, and the preview cache.
   *
   * Created in `configure` because it needs the store and the renderer.
   */
  #previews?: PreviewController;

  /** Last-seen revision per document, for invalidating stale previews. */
  #previewRevisions = new Map<string, number>();

  /**
   * A scroll position waiting for content tall enough to hold it, or null.
   *
   * Held rather than applied because a browser clamps `scrollTop` to the range that
   * exists at the time of the write — see `ScrollPort.reserve`.
   */
  #reserved: number | null = null;

  /** Watches the article for the layout pass that makes `#reserved` reachable. */
  #reservationObserver?: ResizeObserver;

  /**
   * Where the width grip sits, in viewport coordinates, or null before measuring.
   *
   * Held as state so a re-render repositions it, and measured rather than derived:
   * the article's edge depends on its own width, the sidebar, and scrollbar gutter,
   * none of which this element can compute without asking layout.
   */
  @state()
  private accessor handlePosition: { x: number; y: number } | null = null;

  /** Watches the article and scroller so the grip follows both. */
  #handleObserver?: ResizeObserver;

  @state()
  private accessor findState: FindState = EMPTY_FIND;

  /**
   * Owns match ranges and the current-match cursor.
   *
   * Not in the store: highlight ranges reference live DOM nodes, which have no
   * business in serializable session state, and find is scoped to one view of one
   * document rather than being part of the session.
   */
  #find = new FindController();

  /** The query, held here so it survives the bar re-rendering. */
  #findQuery = "";

  /**
   * The open dropdown, or null when none is.
   *
   * One slot rather than one flag per panel: they share the chrome, the
   * keep-inside-the-viewport logic, and the click-outside dismissal, and only one can
   * be open at a time. Two independent flags would allow both at once and would need
   * that logic written twice.
   *
   * The sidebar context menu is native (see `showContextMenu`), so these are the only
   * popups we still render ourselves — justified for themes because they show live
   * previews, and for the outline because it needs indentation and scrolling that a
   * native menu can't express.
   */
  @state()
  private accessor panel: { kind: "theme" | "outline"; x: number; y: number } | null =
    null;

  /**
   * Headings of the active document, captured when the outline panel or the palette
   * opens.
   *
   * Read on open rather than kept in sync. Measured at 0.3ms for SAMPLE.md and 1.1ms
   * for an 800-heading document, against the cost of caching it: invalidation on
   * document change, revision bump, *and* plugin enhancement — three chances to show a
   * stale list, to save a millisecond nobody can perceive.
   *
   * Shared by both surfaces rather than held twice: they show the same headings of the
   * same document, and only one of them can be open at a time.
   */
  #outline: readonly OutlineEntry[] = [];

  /**
   * Injected rather than imported.
   *
   * The store is created in `main.ts`, not a module singleton, so a second window
   * would just be a second `mk-app` with its own store — no refactor.
   */
  configure({ store, actions, commands, ipc, renderer }: AppDeps): void {
    this.#store = store;
    this.#actions = actions;
    this.#commands = commands;

    this.#previews = createPreviewController({
      ipc,
      renderer,
      currentPath: () => store.state.activePath,
      roots: () => store.state.roots.map((r) => r.path),
      onChange: (state) => {
        this.preview = state.status === "none" ? null : state;
      },
    });

    // Drop a cached preview when the document behind it is re-read.
    //
    // The watcher drives `reloadDocument`, which bumps `revision` — so tracking
    // revisions catches an external edit without the preview controller needing to know
    // about file events, and without the session needing to know previews exist.
    store.subscribe((s) => {
      for (const [path, doc] of s.documents) {
        if (doc.status !== "loaded") continue;
        if (this.#previewRevisions.get(path) === doc.revision) continue;
        this.#previewRevisions.set(path, doc.revision);
        this.#previews?.invalidate(path);
      }
    });

    // Arm and retry a pending scroll reservation whenever content changes.
    //
    // `mk-content` is a separate reactive host, so this element's `updated()` does *not*
    // run when only the article changes — which is exactly when a reservation becomes
    // applicable. A store subscription is the one place that sees every commit.
    //
    // The `ResizeObserver` remains the mechanism that matters: it fires on the layout pass
    // that creates the scroll range, before paint, which is what makes the position land
    // without a visible jump. This subscription exists to *install* it once an article is
    // mounted, and to cover the one case a resize can't signal — a document that happens
    // to render at exactly the previous height, where the retry is deferred a frame
    // because the DOM hasn't been written yet at subscription time.
    store.subscribe(() => {
      if (this.#reserved === null) return;
      if (!this.#reservationObserver) this.#watchForReservation();
      requestAnimationFrame(() => this.#applyReservation());
    });


    this.#rows = new StoreController(this, store, visibleRows, arrayEquals);
    this.#sidebar = new StoreController(this, store, sidebarVisible);
    this.#title = new StoreController(this, store, activeName);
    this.#empty = new StoreController(this, store, isEmpty);
    this.#notice = new StoreController(this, store, (s) => s.notice);
    this.#truncated = new StoreController(this, store, anyTruncated);
    this.#hasRoots = new StoreController(this, store, (s) => s.roots.length > 0);
    this.#collapsed = new StoreController(this, store, (s) => s.ui.sidebarCollapsed);
    this.#activePath = new StoreController(this, store, (s) => s.activePath);
    this.#canBack = new StoreController(this, store, canGoBack);
    this.#canForward = new StoreController(this, store, canGoForward);
    this.#canEdit = new StoreController(this, store, canEditActive);
    this.#modified = new StoreController(this, store, activeModified);
    this.#documentReady = new StoreController(this, store, activeDocumentComplete);
    this.#contentWidth = new StoreController(
      this,
      store,
      (s) => s.settings.contentWidth,
    );
    this.#zoom = new StoreController(this, store, (s) => s.settings.zoom);
    this.#pendingOpen = new StoreController(
      this,
      store,
      (s) => s.pendingExternalOpen,
    );
  }

  /**
   * The scroll container, exposed as a port so `session.ts` can read and write
   * the position without importing anything DOM-shaped.
   */
  get scrollPort(): ScrollPort {
    return {
      get: () => this.#scroller?.scrollTop ?? 0,
      set: (value) => {
        // An explicit write wins over any reservation still waiting for content.
        this.#reserved = null;
        this.#stopReservation();
        const scroller = this.#scroller;
        if (scroller) scroller.scrollTop = value;
      },
      reserve: (value) => {
        this.#reserved = value;
        this.#watchForReservation();
      },
    };
  }

  get #scroller(): HTMLElement | null {
    return this.renderRoot?.querySelector<HTMLElement>(".main") ?? null;
  }

  /**
   * Run a zoom change without losing the reader's place.
   *
   * Zoom re-lays-out the article, so its height changes while `scrollTop` does not —
   * meaning the same offset now points at different content. Halfway through a long
   * document, one ⌘+ would jump the reader backwards by a screenful or more, and enough
   * steps out would land them at the end of the document.
   *
   * The fix is proportional: because zoom scales the whole article uniformly, the content
   * at the top of the viewport sits at the same *fraction* of the total height before and
   * after. Scaling `scrollTop` by the height ratio therefore keeps that content exactly
   * where it was, without measuring a single element.
   *
   * Takes the change as a callback rather than a level so the measurement can't be
   * separated from the thing it measures — reading the height and applying the zoom have
   * to be adjacent, and the write in between must be synchronous. `zoom` affects layout,
   * so reading `scrollHeight` immediately after forces the reflow this depends on. That's
   * a deliberate synchronous layout: it happens once per keystroke, not per frame.
   */
  anchorZoom(apply: () => void): void {
    const scroller = this.#scroller;
    if (!scroller) {
      apply();
      return;
    }

    const before = scroller.scrollHeight;
    const offset = scroller.scrollTop;

    apply();

    // An empty pane has nothing to anchor, and dividing by it would yield NaN — which
    // assigning to `scrollTop` silently turns into 0.
    if (before <= 0 || offset <= 0) return;

    // Reading `scrollHeight` here is what forces the reflow the ratio needs.
    const after = scroller.scrollHeight;
    scroller.scrollTop = Math.round(offset * (after / before));

    // The grip tracks the article's measured edge, which zoom has just moved.
    this.#measureHandle();
  }

  /**
   * Apply a reserved position the moment the content can hold it.
   *
   * There is no event for "the article has been laid out", and a `ResizeObserver` on the
   * article is the closest thing: it fires on the layout pass that gives the element its
   * height, which is the same pass that creates the scroll range — early enough to set
   * `scrollTop` before that pass is painted, so the content's first visible frame is
   * already at the right offset. Waiting a frame and then setting paints the top of the
   * document first, which is the jump this exists to avoid.
   *
   * Three things make this subtler than it looks, and getting any of them wrong puts the
   * document back at the top:
   *
   *   - **The article element is not replaced between documents.** `mk-content` reuses it
   *     and swaps its children, so when a reservation is made it is still the *outgoing*
   *     document at full height.
   *   - **`observe()` fires an immediate callback.** That lands a whole frame before the
   *     content is committed, while the skeleton is on screen. Applied then, the write
   *     could succeed against the old range, look satisfied, and be torn down before the
   *     real content ever arrived.
   *   - **A shrink is also a resize.** The skeleton is shorter than most documents, so
   *     the observer fires on the way down too.
   *
   * All three are handled by refusing to apply until the active document is actually
   * `loaded`, and by treating a clamped write — one that lands short of the target — as
   * "not yet" rather than as success.
   */
  #applyReservation(): void {
    const target = this.#reserved;
    if (target === null) return;

    // Still showing a skeleton or an error: whatever height the article has now says
    // nothing about the document being navigated to.
    const path = this.#store.state.activePath;
    const doc = path === null ? null : this.#store.state.documents.get(path);
    if (doc?.status !== "loaded") return;

    const scroller = this.#scroller;
    if (!scroller) return;

    scroller.scrollTop = target;

    // Satisfied only once the scroller actually *reached* the target. The browser clamps
    // the write, so falling short means the content isn't tall enough yet — more of it is
    // still arriving under progressive rendering, and a later chunk will get us there.
    if (Math.abs(scroller.scrollTop - target) < 1) {
      this.#reserved = null;
      this.#stopReservation();
    }
  }

  #watchForReservation(): void {
    const article = this.#article;
    // No article mounted yet: the reservation stays pending, and the store subscription
    // in `configure` re-arms it once content exists.
    if (!article || typeof ResizeObserver !== "function") return;

    this.#stopReservation();
    this.#reservationObserver = new ResizeObserver(() => this.#applyReservation());
    this.#reservationObserver.observe(article);
  }

  #stopReservation(): void {
    this.#reservationObserver?.disconnect();
    this.#reservationObserver = undefined;
  }

  override connectedCallback(): void {
    super.connectedCallback();
    this.addEventListener("mk-activate", this.#onActivate as EventListener);
    this.addEventListener("mk-context-menu", this.#onContextMenu as EventListener);
    this.addEventListener("mk-theme-menu", this.#onThemeMenu as EventListener);
    this.addEventListener("mk-outline-menu", this.#onOutlineMenu as EventListener);
    this.addEventListener("mk-open-dialog", this.#onOpenFile);
    this.addEventListener("mk-open-folder", this.#onOpenFolder);
    this.addEventListener("mk-edit-stylesheet", this.#onEditStylesheet);
    this.addEventListener("mk-edit-document", this.#onEditDocument);
    this.addEventListener("mk-close-root", this.#onCloseRoot as EventListener);
    this.addEventListener("mk-toggle-sidebar", this.#onToggleSidebar);
    this.addEventListener("mk-go-back", this.#onGoBack);
    this.addEventListener("mk-go-forward", this.#onGoForward);
    this.addEventListener("mk-content-enhanced", this.#onContentEnhanced);
    // Any click outside the menu dismisses it, which is what users expect and
    // what keeps the menu from outliving its context.
    window.addEventListener("pointerdown", this.#onWindowPointerDown, true);
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    this.removeEventListener("mk-activate", this.#onActivate as EventListener);
    this.removeEventListener("mk-context-menu", this.#onContextMenu as EventListener);
    this.removeEventListener("mk-theme-menu", this.#onThemeMenu as EventListener);
    this.removeEventListener("mk-outline-menu", this.#onOutlineMenu as EventListener);
    this.removeEventListener("mk-open-dialog", this.#onOpenFile);
    this.removeEventListener("mk-open-folder", this.#onOpenFolder);
    this.removeEventListener("mk-edit-stylesheet", this.#onEditStylesheet);
    this.removeEventListener("mk-edit-document", this.#onEditDocument);
    this.removeEventListener("mk-close-root", this.#onCloseRoot as EventListener);
    this.removeEventListener("mk-toggle-sidebar", this.#onToggleSidebar);
    this.removeEventListener("mk-go-back", this.#onGoBack);
    this.removeEventListener("mk-go-forward", this.#onGoForward);
    this.removeEventListener("mk-content-enhanced", this.#onContentEnhanced);
    window.removeEventListener("pointerdown", this.#onWindowPointerDown, true);
    this.#stopReservation();
    this.#handleObserver?.disconnect();
    this.#handleObserver = undefined;
  }

  /** Show a drop affordance. Tauri delivers the actual paths via its own event. */
  setDragging(dragging: boolean): void {
    this.dragging = dragging;
  }

  /**
   * Open the quick-open palette. Called by the command of the same name.
   *
   * Captures the outline here, for the same reason `openOutline` does — the palette
   * offers the open document's sections, and they're read from the mounted article
   * rather than kept in sync. Doing it on open rather than inside `#paletteItems` also
   * matters for a second reason: that method runs on every render while the palette is
   * showing, so extracting there would re-walk the article on every keystroke.
   */
  openPalette(): void {
    this.#outline = this.#canShowOutline() ? extractOutline(this.#article) : [];
    this.paletteOpen = true;
  }

  /** Open the find bar, or refocus it if already open. */
  openFind(): void {
    if (this.findOpen) {
      this.renderRoot.querySelector("mk-find-bar")?.focusInput();
      return;
    }
    this.findOpen = true;
  }

  /**
   * Open the jump list, for the keyboard shortcut and the menu bar.
   *
   * Anchored to the titlebar's outline button so it appears where clicking would have put
   * it, rather than at a corner — the panel is a dropdown, and a dropdown with no visible
   * origin reads as a dialog that has lost its parent.
   *
   * Falls back to the top-left of the content area if the button isn't rendered, which
   * happens when the document isn't complete. The command's own `enabled` predicate makes
   * that unreachable in practice; the fallback exists so this can't position off-screen.
   */
  openOutline(): void {
    this.#outline = extractOutline(this.#article);

    const button = this.renderRoot
      .querySelector("mk-titlebar")
      ?.shadowRoot?.querySelector(".outline");

    const rect = button?.getBoundingClientRect();
    this.panel = {
      kind: "outline",
      x: rect?.left ?? 12,
      y: rect ? rect.bottom + 4 : 44,
    };
  }

  /** Pointer rested on a link. Starts the hover-intent timer. */
  previewLink(href: string, rect: DOMRect): void {
    this.#previews?.enter(href, {
      left: rect.left,
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
    });
  }

  /** Pointer left a link. Dismisses after a grace period, so the card is reachable. */
  dismissPreviewSoon(): void {
    this.#previews?.leave();
  }

  dismissPreview(): void {
    this.#previews?.dismiss();
  }

  closeFind(): void {
    this.findOpen = false;
    this.#findQuery = "";
    this.#find.clear();
    this.findState = EMPTY_FIND;
  }

  protected override updated(): void {
    this.#repositionPanel();
    this.#refreshFindAfterRender();
    this.#measureHandle();
    this.#watchHandleAnchors();
  }

  /**
   * Place the width grip beside the article's right edge.
   *
   * The rule itself lives in `handle-position.ts`, where it's testable — this only
   * gathers the two measurements it needs and avoids redundant state writes.
   *
   * Measured rather than computed from the width setting: the article's edge also
   * depends on the sidebar, the scrollbar gutter, and any `max-width` a theme set,
   * so arithmetic here would be a second, divergent layout engine.
   */
  #measureHandle(): void {
    // Nothing open: the element isn't rendered, so there's nothing to place.
    if (this.#empty.value) {
      if (this.handlePosition !== null) this.handlePosition = null;
      return;
    }

    const scroller = this.#scroller;
    const article = this.#article;
    if (!scroller || !article) return;

    const next = gripPosition(
      article.getBoundingClientRect(),
      scroller.getBoundingClientRect(),
    );

    // Compared before assigning: this runs on every render and every resize, and a
    // new object each time would re-render the shell in a loop.
    if (this.handlePosition?.x === next.x && this.handlePosition?.y === next.y) return;
    this.handlePosition = next;
  }

  /**
   * Re-measure when either anchor changes size.
   *
   * Both are needed and for different reasons: the **article** changes width as the
   * user drags (which is what keeps the grip under the cursor) and height as content
   * arrives, while the **scroller** changes when the window resizes or the sidebar
   * appears. A window `resize` listener alone would miss both.
   */
  #watchHandleAnchors(): void {
    if (typeof ResizeObserver !== "function") return;

    const scroller = this.#scroller;
    const article = this.#article;
    if (!scroller || !article) return;

    // Rebuilt rather than diffed: `mk-content` reuses its article element, so the
    // targets are stable in practice, and re-observing an already-observed element is
    // a no-op. Cheaper than tracking which ones changed.
    this.#handleObserver?.disconnect();
    this.#handleObserver = new ResizeObserver(() => this.#measureHandle());
    this.#handleObserver.observe(article);
    this.#handleObserver.observe(scroller);
  }

  /**
   * Rebuild find highlights after the article changes.
   *
   * Highlight ranges reference text nodes, so navigating to another document or a
   * hot reload leaves them pointing at nodes that no longer exist — the highlights
   * silently vanish and the count goes stale. Keyed on path+revision so this only
   * runs when the content actually changed.
   */
  #refreshFindAfterRender(): void {
    if (!this.findOpen || this.#findQuery === "") return;

    const doc = this.#store.state.documents.get(this.#store.state.activePath ?? "");

    // Wait for the whole document. Searching partial content would report a count
    // that climbs as chunks arrive, and highlight only what happened to be rendered.
    if (doc?.status === "loaded" && !doc.complete) return;

    const key = `${this.#store.state.activePath}:${
      doc?.status === "loaded" ? doc.revision : "none"
    }`;
    if (key === this.#findRenderKey) return;
    this.#findRenderKey = key;

    this.findState = this.#find.search(this.#article, this.#findQuery);
  }

  #findRenderKey: string | null = null;

  /**
   * Whether the jump list has anything to offer.
   *
   * Gated on the document being **completely** rendered, not merely loaded. Under
   * progressive rendering the article grows after first paint, so an outline built
   * mid-render would be missing its later headings — and since it's extracted on open,
   * the list would silently differ depending on when you clicked. Waiting is honest;
   * a short-lived disabled button is not a cost worth avoiding with a wrong answer.
   *
   * Deliberately does *not* check for headings. That would mean extracting the outline
   * on every render just to decide whether a button is enabled, and a document with no
   * headings is rare enough that an empty panel ("No headings") is the better trade.
   */
  #canShowOutline(): boolean {
    return this.#documentReady.value;
  }

  /** Keep an open panel inside the viewport. */
  #repositionPanel(): void {
    const anchor = this.panel;
    if (anchor === null) return;

    const element = this.renderRoot.querySelector<HTMLElement>(".panel");
    if (!element) return;

    const rect = element.getBoundingClientRect();
    const margin = 8;

    // Flip rather than clamp: a panel flush against the edge looks like a
    // rendering error, whereas opening leftward/upward reads as intentional.
    if (rect.right > window.innerWidth - margin) {
      element.style.left = `${Math.max(margin, anchor.x - rect.width)}px`;
    }

    if (rect.bottom > window.innerHeight - margin) {
      element.style.top = `${Math.max(margin, anchor.y - rect.height - 4)}px`;
    }
  }

  protected override render(): TemplateResult {
    const sidebarShown = this.#sidebar.value;

    return html`
      ${sidebarShown
        ? html`
            <mk-sidebar
              .rows=${this.#rows.value}
              .activePath=${this.#activePath.value}
              ?truncated=${this.#truncated.value}
            ></mk-sidebar>
          `
        : nothing}

      <div class="frame">
        <mk-titlebar
          label=${this.#title.value ?? "markling"}
          ?scrolled=${this.scrolled}
          .canToggleSidebar=${this.#hasRoots.value}
          .sidebarCollapsed=${this.#collapsed.value}
          .lightsCleared=${sidebarShown}
          .canGoBack=${this.#canBack.value}
          .canGoForward=${this.#canForward.value}
          .canShowOutline=${this.#canShowOutline()}
          .canEdit=${this.#canEdit.value}
        >
          <!-- Annotates the filename in the titlebar's label row. Suppressed with
               nothing open, where there is no document to date. -->
          ${this.#empty.value
            ? nothing
            : html`
                <mk-timestamp
                  slot="annotation"
                  .modified=${this.#modified.value}
                ></mk-timestamp>
              `}
        </mk-titlebar>

        ${this.findOpen
          ? html`
              <mk-find-bar
                .state=${this.findState}
                @mk-find-query=${this.#onFindQuery}
                @mk-find-next=${() => (this.findState = this.#find.next())}
                @mk-find-previous=${() => (this.findState = this.#find.previous())}
                @mk-find-close=${() => this.closeFind()}
              ></mk-find-bar>
            `
          : nothing}

        <div class="main" @scroll=${this.#onScroll}>
          ${this.#empty.value ? html`<mk-empty-state></mk-empty-state>` : nothing}

          <!-- mk-content is a light-DOM child appended by main.ts.
               A hidden attribute on the slot would NOT hide it: the attribute
               applies to the slot element, while assigned nodes render at their
               flattened-tree position and ignore it. The wrapper is what hides. -->
          <div class="slotted" ?hidden=${this.#empty.value}>
            <slot></slot>
          </div>
        </div>

        ${this.showToTop
          ? html`
              <button
                class="to-top"
                title="Back to top"
                aria-label="Back to top"
                @click=${this.#scrollToTop}
              >
                <svg viewBox="0 0 16 16" aria-hidden="true">
                  <path d="M8 12.5V4M4 7.5L8 3.5l4 4" />
                </svg>
              </button>
            `
          : nothing}

        <!-- Suppressed with nothing open: there is nothing to resize. An overlay
             rather than a row, because it has to track the article's edge. -->
        ${this.#empty.value
          ? nothing
          : html`
              <mk-width-handle
                .width=${this.#contentWidth.value}
                .defaultWidth=${this.#defaultContentWidth()}
                .scale=${(this.#zoom.value ?? DEFAULT_ZOOM) / 100}
                style=${this.handlePosition
                  ? `--mk-handle-x:${this.handlePosition.x}px; --mk-handle-y:${this.handlePosition.y}px`
                  : ""}
                @mk-content-width=${this.#onContentWidth}
              ></mk-width-handle>
            `}
      </div>

      ${this.dragging
        ? html`<div class="drop-hint">Drop markdown files or a folder</div>`
        : nothing}

      ${this.preview
        ? html`
            <mk-preview-card
              .preview=${this.preview}
              @mk-preview-keep=${() => this.#previews?.keep()}
              @mk-preview-leave=${() => this.#previews?.leave()}
              @mk-preview-open=${this.#onPreviewOpen}
            ></mk-preview-card>
          `
        : nothing}

      ${this.panel
        ? html`
            <div
              class="panel"
              role="dialog"
              aria-label=${this.panel.kind === "theme" ? "Themes" : "Document outline"}
              style="left:${this.panel.x}px; top:${this.panel.y}px"
            >
              ${this.panel.kind === "theme"
                ? html`
                    <mk-theme-picker
                      .entries=${this.#themeEntries()}
                      .active=${this.#store.state.settings.theme}
                      @mk-theme-choose=${this.#onThemeChoose}
                    ></mk-theme-picker>
                  `
                : html`
                    <mk-outline
                      .entries=${this.#outline}
                      @mk-outline-choose=${this.#onOutlineChoose}
                    ></mk-outline>
                  `}
            </div>
          `
        : nothing}

      ${this.paletteOpen
        ? html`
            <mk-palette
              .items=${this.#paletteItems()}
              @mk-palette-choose=${this.#onPaletteChoose}
              @mk-palette-close=${() => (this.paletteOpen = false)}
            ></mk-palette>
          `
        : nothing}

      ${this.#pendingOpen.value
        ? html`
            <mk-modal
              label="Open outside this folder?"
              showTitle
              @mk-modal-close=${() => this.#actions.dismissExternalOpen()}
            >
              <div class="confirm">
                <p>
                  <strong>${this.#pendingOpen.value.name}</strong> is outside the
                  folder you opened. It will open in a new window.
                </p>
                <div class="confirm-actions">
                  <button @click=${() => this.#actions.dismissExternalOpen()}>
                    Cancel
                  </button>
                  <button
                    class="primary"
                    @click=${() => void this.#actions.confirmExternalOpen()}
                  >
                    Open
                  </button>
                </div>
              </div>
            </mk-modal>
          `
        : nothing}

      ${this.#notice.value
        ? html`
            <div class="notice" role="status">
              <span>${this.#notice.value}</span>
              <button
                aria-label="Dismiss"
                @click=${() => this.#actions.dismissNotice()}
              >
                ✕
              </button>
            </div>
          `
        : nothing}
    `;
  }

  #onScroll = (event: Event): void => {
    const target = event.target as HTMLElement;

    // Drives the titlebar's hairline divider — only appears once content is
    // actually underneath it.
    const scrolled = target.scrollTop > 4;
    if (scrolled !== this.scrolled) this.scrolled = scrolled;

    // Show "back to top" only for documents long enough that scrolling back is a
    // chore, and only once the user has actually left the top.
    //
    // `scrollHeight`/`clientHeight` are read here rather than measured precisely:
    // this fires on every scroll event, so the check has to be two property reads
    // and a comparison. Both are cheap (no forced layout — the scroll already
    // happened).
    const long = target.scrollHeight > target.clientHeight * TO_TOP_HEIGHT_RATIO;
    const show = long && target.scrollTop > target.clientHeight;
    if (show !== this.showToTop) this.showToTop = show;

    // The grip is centred on the article's *visible* extent, which scrolling changes
    // whenever the document is shorter than the viewport — the top of a short article
    // scrolls away before its bottom does.
    this.#measureHandle();
  };

  #scrollToTop = (): void => {
    this.renderRoot
      .querySelector<HTMLElement>(".main")
      ?.scrollTo({ top: 0, behavior: "smooth" });
  };

  #onActivate = (
    event: CustomEvent<{ path: string; kind: "file" | "dir"; rootPath: string }>,
  ): void => {
    const { path, kind, rootPath } = event.detail;
    if (kind === "dir") {
      this.#actions.toggleExpanded(rootPath, path);
    } else {
      void this.#actions.navigate(path);
    }
  };

  #onOpenFile = (): void => {
    void this.#actions.openViaDialog(false);
  };

  #onOpenFolder = (): void => {
    void this.#actions.openViaDialog(true);
  };

  #onEditStylesheet = (): void => {
    void this.#actions.editStylesheet();
  };

  #onEditDocument = (): void => {
    void this.#actions.editActiveDocument();
  };

  #onCloseRoot = (event: CustomEvent<{ path: string }>): void => {
    void this.#actions.closeRoot(event.detail.path);
  };

  /**
   * Open a previewed document at the position reached inside the miniature.
   *
   * The card converts its own scroll offset out of preview scale, so this receives a
   * position in the real document's coordinate space.
   */
  #onPreviewOpen = (
    event: CustomEvent<{ path: string; scrollTop: number }>,
  ): void => {
    this.#previews?.dismiss();
    void this.#actions.navigate(event.detail.path, "user", {
      scrollTop: event.detail.scrollTop,
    });
  };

  #onToggleSidebar = (): void => {
    this.#actions.setSidebarCollapsed(!this.#store.state.ui.sidebarCollapsed);
  };

  #onGoBack = (): void => {
    void this.#actions.goBack();
  };

  #onGoForward = (): void => {
    void this.#actions.goForward();
  };

  /**
   * Resolve the article width the stylesheet is currently asking for, in `rem`.
   *
   * The handle needs a number to start a drag from, and until the user has ever set
   * one there is none in state — the width comes from `--mk-content-width`, which a
   * theme may have changed. Reading the token is what makes the first drag continue
   * from the width on screen rather than jumping to a hardcoded default.
   *
   * `rem` values are the documented form for this token, so a `px` or `ch` override
   * falls back rather than being mis-converted: guessing would make the handle drift
   * away from the pointer, which is worse than starting from the stock width.
   */
  #defaultContentWidth(): number {
    const raw = getComputedStyle(document.documentElement)
      .getPropertyValue("--mk-content-width")
      .trim();

    if (raw.endsWith("rem")) {
      const value = parseFloat(raw);
      if (Number.isFinite(value) && value > 0) return value;
    }

    return DEFAULT_CONTENT_WIDTH_REM;
  }

  #onContentWidth = (
    event: CustomEvent<{ width: number | null; persist: boolean }>,
  ): void => {
    void this.#actions.setContentWidth(event.detail.width, {
      persist: event.detail.persist,
    });
  };

  #onContextMenu = (
    event: CustomEvent<PathTarget & { x: number; y: number }>,
  ): void => {
    const { x: _x, y: _y, ...target } = event.detail;
    const commands = this.#commands.forSurface("sidebarContext", target);
    if (commands.length === 0) return;

    // Native menu, not an HTML popup: a right-click menu is an OS affordance, and
    // a custom one can't extend past the window or match system appearance.
    void showContextMenu(
      commands.map((command) => ({
        id: command.id,
        label: command.label,
        run: () => this.#commands.invoke(command.id, target),
      })),
    );
  };

  #onThemeMenu = (event: CustomEvent<{ x: number; y: number }>): void => {
    // A panel rather than a menu: themes are visual, so each cell previews the
    // real thing. Positioned like a menu, hence the shared flip logic.
    this.panel = { kind: "theme", x: event.detail.x, y: event.detail.y };
  };

  /**
   * Open the jump list.
   *
   * The outline is extracted here, at open time, from the mounted article — see
   * `#outline` for why it isn't cached.
   */
  #onOutlineMenu = (event: CustomEvent<{ x: number; y: number }>): void => {
    this.#outline = extractOutline(this.#article);
    this.panel = { kind: "outline", x: event.detail.x, y: event.detail.y };
  };

  #onOutlineChoose = (event: CustomEvent<{ id: string }>): void => {
    this.panel = null;
    // Scrolls without navigating, exactly as clicking an in-document anchor does — so
    // jumping within a document doesn't fill the back stack with positions in one file.
    scrollToElementId(event.detail.id);
  };

  /**
   * The themes the picker shows.
   *
   * No synthetic "Default" cell: `default.css` is a real theme file that ships selected,
   * so it appears in this list like any other and a null entry would duplicate it.
   *
   * The picker still handles `info: null` — that's the built-in fallback for a user who
   * deleted `default.css` — but nothing constructs one here.
   */
  #themeEntries(): ThemeEntry[] {
    return this.#store.state.themes.map((info) => ({ info, css: info.previewCss }));
  }

  #onThemeChoose = (event: CustomEvent<{ name: string | null }>): void => {
    this.panel = null;
    void this.#actions.setTheme(event.detail.name);
  };

  #onWindowPointerDown = (event: Event): void => {
    if (this.panel === null) return;
    // `composedPath` rather than `contains`: the panel lives in this shadow root,
    // so a plain target check would dismiss on its own clicks.
    const inside = event
      .composedPath()
      .some((node) => node instanceof HTMLElement && node.classList.contains("panel"));
    if (!inside) this.panel = null;
  };

  #onFindQuery = (event: CustomEvent<{ query: string }>): void => {
    this.#findQuery = event.detail.query;
    this.findState = this.#find.search(this.#article, this.#findQuery);
  };

  /**
   * Rebuild find highlights after enhancement rewrote parts of the article.
   *
   * Syntax highlighting replaces a code block's text node with token spans, and a plugin
   * replaces its whole element — so ranges built before enhancement point at detached
   * nodes afterwards. The highlights silently disappear while the count keeps claiming
   * they're there.
   *
   * `#refreshFindAfterRender` can't cover this: it's keyed on path+revision, and neither
   * changes when enhancement mutates the DOM. So the key is cleared first, which is what
   * makes the refresh actually run rather than dedupe itself away.
   *
   * `refresh` rather than `search`, so the user keeps their position in the result list
   * instead of being thrown back to the first match a moment after navigating.
   */
  #onContentEnhanced = (): void => {
    if (!this.findOpen || this.#findQuery === "") return;
    this.#findRenderKey = null;
    this.findState = this.#find.refresh(this.#findQuery);
  };

  /** The rendered article, which lives in mk-content's light DOM. */
  get #article(): Element | null {
    return this.querySelector(".mk-article");
  }

  /**
   * Files, sections, and commands as one candidate list.
   *
   * Built on open rather than held in state: the palette is transient, and
   * recomputing per open is cheaper than keeping a derived list in sync. The outline it
   * reads from was captured by `openPalette` — see `#outline`.
   */
  #paletteItems(): PaletteItem[] {
    const state = this.#store.state;

    const files: PaletteItem[] = fileCandidates(state).map((candidate) => ({
      kind: "file",
      id: candidate.path,
      label: candidate.name,
      detail: candidate.detail,
      // Depth as a tiebreak, so a root-level README beats a nested one.
      rank: candidate.depth,
    }));

    // Ancestor names rather than an indent: a ranked list can't indent meaningfully,
    // because a match's parent generally isn't in the list to indent against.
    const trails = ancestorTrails(this.#outline);
    const sections: PaletteItem[] = this.#outline.map((entry, index) => ({
      kind: "section",
      // The DOM id verbatim, prefix and all — it's what `getElementById` gets handed.
      id: entry.id,
      label: entry.text,
      detail: trails[index] ?? "",
      // Heading depth as the tiebreak, mirroring directory depth for files: among
      // comparable matches, the shallower heading is the more likely target.
      rank: entry.depth,
    }));

    const commands: PaletteItem[] = this.#commands
      .forSurface("palette")
      .map((command) => ({
        kind: "command",
        id: command.id,
        label: command.label,
        detail: command.binding ? formatBinding(command.binding) : "",
      }));

    // Files first: in a folder-based viewer this is primary navigation. Sections next,
    // then commands — the palette's own grouping relies on this order only for the
    // unfiltered list, but keeping it here means the two agree.
    return [...files, ...sections, ...commands];
  }

  #onPaletteChoose = (event: CustomEvent<{ item: PaletteItem }>): void => {
    const { item } = event.detail;
    this.paletteOpen = false;

    switch (item.kind) {
      case "file":
        void this.#actions.navigate(item.id);
        return;

      case "section":
        // Scrolls without navigating, exactly as the outline panel and an in-document
        // anchor click do — so jumping within a document doesn't fill the back stack
        // with positions in one file.
        scrollToElementId(item.id);
        return;

      default:
        this.#commands.invoke(item.id);
    }
  };
}

/** `mod+shift+o` becomes `⌘⇧O` on macOS, `Ctrl+Shift+O` elsewhere. */
function formatBinding(binding: string): string {
  const mac = navigator.platform.toLowerCase().includes("mac");
  const parts = binding.split("+");
  const key = parts.pop() ?? "";

  const symbols = parts.map((part) => {
    if (part === "mod") return mac ? "⌘" : "Ctrl";
    if (part === "shift") return mac ? "⇧" : "Shift";
    if (part === "alt") return mac ? "⌥" : "Alt";
    return part;
  });

  const rendered = [...symbols, key.toUpperCase()];
  return mac ? rendered.join("") : rendered.join("+");
}

declare global {
  interface HTMLElementTagNameMap {
    "mk-app": MkApp;
  }
}
