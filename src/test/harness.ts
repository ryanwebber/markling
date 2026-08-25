/**
 * Assembles a wired session from fakes.
 *
 * `createSessionActions` already takes every collaborator as a parameter, so this
 * is just a convenience over that — no production code needs changing to be
 * testable, which is the point of the DI shape.
 *
 * Returns the fakes alongside the actions so a test can both drive the subject
 * and inspect what it asked the native layer to do.
 */

import { createRustWorkspace, type WorkspaceProvider } from "../bridge/workspace.ts";
import {
  createSessionActions,
  initialSession,
  type ScrollPort,
  type Session,
  type SessionActions,
} from "../state/session.ts";
import { createStore, type Store } from "../state/store.ts";
import { createFakeEvents, type FakeEvents } from "./fake-events.ts";
import { createFakeIpc, type FakeIpc, type FakeIpcOptions } from "./fake-ipc.ts";
import { createFakeRenderer, type FakeRenderer } from "./fake-renderer.ts";

/**
 * A scroll position with no DOM.
 *
 * Navigation reads the outgoing position and writes the incoming one, so tests
 * need to both set a position (simulating the user having scrolled) and observe
 * what navigation wrote.
 *
 * Can also model **clamping**, which is opt-in. A browser clamps `scrollTop` to the
 * content's current range, so writing 640 to a scroller whose article hasn't been laid
 * out yet yields 0, not 640. A fake that stores whatever it's handed cannot fail when
 * navigation scrolls too early — which is exactly the bug that shipped: the document
 * opened at the top while four tests asserting the offset passed.
 *
 * Unclamped by default, because most tests here are about history bookkeeping rather
 * than layout timing and shouldn't have to describe a viewport. Tests that care call
 * `simulateLayout`, after which writes clamp the way the DOM would.
 */
export interface FakeScroll extends ScrollPort {
  /** Simulate the user scrolling the current document. */
  scrollTo(value: number): void;
  /** Every value navigation *attempted* to write, before clamping. */
  readonly writes: number[];
  /**
   * Set the scrollable range, as a laid-out document would offer.
   *
   * Enables clamping from the first call, and applies any pending `reserve` — which is
   * what the host does, since layout is precisely when a reserved offset becomes
   * reachable. Pass 0 for "nothing laid out yet".
   */
  simulateLayout(scrollableHeight: number): void;
}

export function createFakeScroll(): FakeScroll {
  let position = 0;
  // Infinity means "layout unknown" — no clamping until a test opts in.
  let scrollable = Infinity;
  let reserved: number | null = null;
  const writes: number[] = [];

  const clamp = (value: number): number => Math.max(0, Math.min(value, scrollable));

  /**
   * Apply a pending reservation, mirroring the host's observer callback.
   *
   * Deliberately *not* called from `reserve`. In the app the article element is reused
   * between documents, so at the moment a reservation is made it still holds the outgoing
   * document at full height — applying eagerly would succeed against the old range, look
   * satisfied, and be discarded before the new content arrived. That bug shipped, so the
   * fake reproduces the constraint: a reservation only ever lands on `simulateLayout`.
   */
  const applyReservation = (): void => {
    if (reserved === null) return;
    position = clamp(reserved);
    // Satisfied only once the range could actually hold it, as in mk-app.
    if (position === reserved) reserved = null;
  };

  return {
    writes,
    get: () => position,
    set: (value) => {
      // Recorded before clamping: a test asserting intent wants the requested value,
      // while `get()` reports where a real scroller would actually end up.
      writes.push(value);
      reserved = null;
      position = clamp(value);
    },
    reserve: (value) => {
      writes.push(value);
      reserved = value;
      // With no layout modelled (`Infinity`), there is no later event to apply on, so
      // land it now — those tests are about *what* was scrolled to, not when. Once a test
      // opts into a range, timing is under test and the reservation waits for layout.
      if (scrollable === Infinity) applyReservation();
    },
    scrollTo: (value) => {
      position = clamp(value);
    },
    simulateLayout: (scrollableHeight) => {
      scrollable = scrollableHeight;
      // Content appearing doesn't move the scroller, but content *shrinking* clamps an
      // existing position — same as the DOM.
      position = clamp(position);
      // Layout is exactly when the host applies a reservation.
      applyReservation();
    },
  };
}

export interface Harness {
  store: Store<Session>;
  actions: SessionActions;
  ipc: FakeIpc;
  events: FakeEvents;
  renderer: FakeRenderer;
  workspace: WorkspaceProvider;
  scroll: FakeScroll;
  /** Every css string handed to the user layer, in order. */
  appliedCss: string[];
  /** Every css string handed to the theme layer, in order. */
  appliedTheme: string[];
  /**
   * Every article width applied, in order.
   *
   * Order matters as much as the values: the width and a theme can both set
   * `--mk-content-width`, so which was applied last is the assertion.
   */
  appliedWidth: (number | null)[];
  /**
   * Every zoom level applied, in order.
   *
   * Order matters for the same reason as the width: a theme can carry `--mk-zoom` too,
   * so which was applied last is the assertion.
   */
  appliedZoom: (number | null)[];
  state(): Session;
  /**
   * Let the store's microtask-batched notifications flush.
   *
   * `Store.update` coalesces into a microtask, so a test that asserts
   * synchronously after an action sees stale subscriber state. Awaiting an action
   * usually suffices; this is for the cases where it doesn't.
   */
  flush(): Promise<void>;
}

export interface HarnessOptions extends FakeIpcOptions {
  /** Override the workspace provider, e.g. to test a lazy implementation. */
  workspace?: (ipc: FakeIpc) => WorkspaceProvider;
  openExternal?: (href: string) => Promise<void>;
  /** Handler for native menu selections, if a test drives that path. */
  runMenuCommand?: (id: string) => void;
  /** How many chunks the fake renderer emits. One by default. */
  renderChunks?: number;
  /** Set false to omit `renderProgressive`, exercising the fallback path. */
  progressiveRender?: boolean;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const {
    workspace: makeWorkspace,
    openExternal,
    runMenuCommand,
    renderChunks,
    progressiveRender,
    ...ipcOptions
  } = options;

  const store = createStore<Session>(initialSession());
  const ipc = createFakeIpc(ipcOptions);
  const events = createFakeEvents();
  const renderer = createFakeRenderer({
    chunks: renderChunks,
    progressive: progressiveRender,
  });
  const workspace = makeWorkspace ? makeWorkspace(ipc) : createRustWorkspace(ipc);
  const scroll = createFakeScroll();
  const appliedCss: string[] = [];
  const appliedTheme: string[] = [];
  const appliedWidth: (number | null)[] = [];
  const appliedZoom: (number | null)[] = [];

  const actions = createSessionActions({
    store,
    ipc,
    workspace,
    renderer,
    scroll,
    openExternal,
    runMenuCommand,
    // Injected rather than importing theme/stylesheet.ts, which needs a document.
    // That injection is why session tests can run in node at all.
    applyStylesheet: (css) => appliedCss.push(css),
    applyTheme: (css) => appliedTheme.push(css),
    applyContentWidth: (rem) => appliedWidth.push(rem),
    applyZoom: (percent) => appliedZoom.push(percent),
  });

  return {
    store,
    actions,
    ipc,
    events,
    renderer,
    workspace,
    scroll,
    appliedCss,
    appliedTheme,
    appliedWidth,
    appliedZoom,
    state: () => store.state,
    flush: () => new Promise<void>((resolve) => queueMicrotask(resolve)),
  };
}

/** A small corpus exercising nesting, an index.md, and a non-markdown file. */
export const SAMPLE_FILES: Record<string, string> = {
  "/w/index.md": "# Index",
  "/w/notes.md": "# Notes",
  "/w/guide/getting-started.md": "# Getting started",
  "/w/guide/advanced/theming.md": "# Theming",
  // Present to prove it's excluded from trees and rejected on open.
  "/w/assets/logo.png": "PNG",
};
