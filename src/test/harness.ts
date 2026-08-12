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
 */
export interface FakeScroll extends ScrollPort {
  /** Simulate the user scrolling the current document. */
  scrollTo(value: number): void;
  /** Every value navigation wrote, in order. */
  readonly writes: number[];
}

export function createFakeScroll(): FakeScroll {
  let position = 0;
  const writes: number[] = [];

  return {
    writes,
    get: () => position,
    set: (value) => {
      position = value;
      writes.push(value);
    },
    scrollTo: (value) => {
      position = value;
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
  /** How many chunks the fake renderer emits. One by default. */
  renderChunks?: number;
  /** Set false to omit `renderProgressive`, exercising the fallback path. */
  progressiveRender?: boolean;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const {
    workspace: makeWorkspace,
    openExternal,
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

  const actions = createSessionActions({
    store,
    ipc,
    workspace,
    renderer,
    scroll,
    openExternal,
    // Injected rather than importing theme/stylesheet.ts, which needs a document.
    // That injection is why session tests can run in node at all.
    applyStylesheet: (css) => appliedCss.push(css),
    applyTheme: (css) => appliedTheme.push(css),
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
