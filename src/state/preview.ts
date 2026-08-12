/**
 * Hover previews for in-document links.
 *
 * Hovering a relative markdown link shows a miniature of the target: a real rendered
 * document, scaled down, scrollable, and clickable to open at wherever you scrolled to.
 *
 * Three constraints shape this file, all of them about not doing work you don't need:
 *
 *   - **Intent delay.** A pointer crossing a paragraph of links must not trigger a
 *     read per link. Nothing happens until the pointer has rested.
 *   - **Cancellation.** Leaving before the read completes abandons it, so a fast sweep
 *     costs nothing even if it crossed the delay.
 *   - **Caching.** Re-hovering a link already previewed is instant, and the cache is
 *     invalidated by the watcher so a preview is never stale.
 *
 * DOM-free: positioning and rendering live in `mk-preview-card`, and this owns only
 * *what* to preview and *when*. That's what makes the timing logic testable in node.
 */

import type { Ipc } from "../bridge/ipc.ts";
import type { MarkdownRenderer } from "../markdown/renderer.ts";
import { createPreviewCache, type PreviewCache } from "./preview-cache.ts";

/** How long the pointer must rest on a link before anything is read. */
export const HOVER_INTENT_MS = 350;

/**
 * How long the preview survives after the pointer leaves.
 *
 * Long enough to move the pointer from the link *into* the card — without this the
 * preview can't be scrolled, because leaving the link dismisses it. Also smooths over
 * the gap between a link and a card positioned below it.
 */
export const HOVER_EXIT_MS = 220;

/** Rendered preview content, ready for the card to display. */
export interface PreviewContent {
  path: string;
  name: string;
  html: string;
}

export type PreviewState =
  /** Pointer has rested on a previewable link; content not ready yet. */
  | { status: "loading"; path: string; name: string; anchor: PreviewAnchor }
  | { status: "ready"; content: PreviewContent; anchor: PreviewAnchor }
  /** The link resolved to something we can't preview; nothing is shown. */
  | { status: "none" };

/** Where the card should sit, in viewport coordinates. */
export interface PreviewAnchor {
  /** Bounding box of the hovered link, so the card can avoid covering it. */
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PreviewDeps {
  ipc: Ipc;
  renderer: MarkdownRenderer;
  /** Absolute path of the document the link appears in, for resolution. */
  currentPath(): string | null;
  /** Open roots, so a link outside them can be rejected. */
  roots(): string[];
  onChange(state: PreviewState): void;
  /** Overridable for tests; production uses the constants above. */
  intentMs?: number;
  exitMs?: number;
}

export interface PreviewController {
  /** Pointer entered a link. Starts the intent timer. */
  enter(href: string, anchor: PreviewAnchor): void;
  /** Pointer left the link or the card. Starts the exit timer. */
  leave(): void;
  /** Pointer entered the card itself — cancels the pending dismissal. */
  keep(): void;
  /** Dismiss immediately, e.g. on click or Escape. */
  dismiss(): void;
  /** Drop a cached preview, so the next hover re-reads. */
  invalidate(path: string): void;
  readonly state: PreviewState;
}

export function createPreviewController(deps: PreviewDeps): PreviewController {
  const {
    ipc,
    renderer,
    currentPath,
    roots,
    onChange,
    intentMs = HOVER_INTENT_MS,
    exitMs = HOVER_EXIT_MS,
  } = deps;

  // Rendered HTML keyed by path. Bounded and LRU, so a long session over a large
  // folder doesn't accumulate every document ever hovered.
  const cache: PreviewCache<PreviewContent> = createPreviewCache({
    capacity: 24,
    fetch: async (path) => {
      const doc = await ipc.readDocument(path);
      const html = await renderer.render(doc.text, { path });
      return { path, name: doc.name, html };
    },
  });

  let state: PreviewState = { status: "none" };
  let intentTimer: ReturnType<typeof setTimeout> | null = null;
  let exitTimer: ReturnType<typeof setTimeout> | null = null;

  /** Token for the in-flight hover, so a stale resolution can be discarded. */
  let generation = 0;

  function set(next: PreviewState): void {
    state = next;
    onChange(next);
  }

  function clearTimers(): void {
    if (intentTimer !== null) clearTimeout(intentTimer);
    if (exitTimer !== null) clearTimeout(exitTimer);
    intentTimer = null;
    exitTimer = null;
  }

  /**
   * Resolve and load, if the link is previewable.
   *
   * v1 previews only links **inside an open root**. An outside-root link opens in a new
   * window and prompts first, so previewing it would imply it's just another document;
   * missing and non-markdown targets have nothing to show.
   */
  async function begin(href: string, anchor: PreviewAnchor): Promise<void> {
    const from = currentPath();
    if (from === null) return;

    const token = ++generation;

    let resolved;
    try {
      resolved = await ipc.resolveRelative(from, href, roots());
    } catch {
      // A failed resolution is not worth surfacing — the user only hovered.
      return;
    }

    if (token !== generation) return;
    if (resolved.kind !== "inside") return;

    const { path } = resolved;
    const name = path.split("/").filter(Boolean).pop() ?? path;

    // A cached preview appears without an intermediate loading state, which is the
    // point of caching it.
    const cached = cache.peek(path);
    if (cached) {
      set({ status: "ready", content: cached, anchor });
      return;
    }

    set({ status: "loading", path, name, anchor });

    try {
      const content = await cache.get(path);
      if (token !== generation) return;
      set({ status: "ready", content, anchor });
    } catch {
      // Vanished or unreadable between resolving and reading. Dismiss rather than
      // showing an error card for something the user merely pointed at.
      if (token === generation) set({ status: "none" });
    }
  }

  return {
    get state() {
      return state;
    },

    enter(href, anchor) {
      clearTimers();
      intentTimer = setTimeout(() => {
        intentTimer = null;
        void begin(href, anchor);
      }, intentMs);
    },

    leave() {
      // Cancel a pending open: the pointer left before resting, so no read happens.
      if (intentTimer !== null) {
        clearTimeout(intentTimer);
        intentTimer = null;
      }

      if (state.status === "none") return;

      if (exitTimer !== null) clearTimeout(exitTimer);
      exitTimer = setTimeout(() => {
        exitTimer = null;
        // Invalidate the generation so an in-flight load doesn't resurrect the card.
        generation++;
        set({ status: "none" });
      }, exitMs);
    },

    keep() {
      if (exitTimer !== null) {
        clearTimeout(exitTimer);
        exitTimer = null;
      }
    },

    dismiss() {
      clearTimers();
      generation++;
      if (state.status !== "none") set({ status: "none" });
    },

    invalidate(path) {
      cache.invalidate(path);
    },
  };
}
