/**
 * Boot.
 *
 * Order matters, and two orderings are load-bearing:
 *
 *   - Listeners are registered *before* the launch queue is drained. Draining
 *     flips Rust from "queue paths" to "emit paths", so a fast `open-requested`
 *     arriving right after would land on nothing if we hadn't subscribed yet.
 *   - The shell is mounted *before* any disk I/O, so the window paints
 *     immediately instead of showing white while the stylesheet is read.
 *
 * This is also the only file that wires dependencies. Every module above takes
 * what it needs as a parameter, which is what makes actions testable and makes a
 * second window a matter of calling this twice.
 */

import createDOMPurify from "dompurify";

import type { MkApp } from "./components/mk-app.ts";
import { create } from "./components/configurable.ts";
import "./components/mk-app.ts";
import "./components/mk-content.ts";

import { createTauriEvents } from "./bridge/events.ts";
import { createTauriIpc, isTauri, resolveAssetUrl } from "./bridge/ipc.ts";
import { createMockEvents, createMockIpc } from "./bridge/mock.ts";
import { createRustWorkspace } from "./bridge/workspace.ts";
import {
  createMarkedRenderer,
  type Sanitizer,
} from "./markdown/marked-renderer.ts";
import { highlightArticle } from "./markdown/highlight.ts";
import { elementIdForFragment, scrollToElementId } from "./markdown/slug.ts";
import { createPluginHost } from "./plugins/host.ts";
import { loadUserPlugins } from "./plugins/loader.ts";
import { createMermaidPlugin } from "./plugins/mermaid.ts";
import { createPluginRegistry } from "./plugins/registry.ts";
import { createCommands } from "./state/app-commands.ts";
import { createCommandRegistry, type CommandRegistry } from "./state/commands.ts";
import { createMenuSync } from "./state/menu-sync.ts";
import {
  createSessionActions,
  initialSession,
  type ScrollPort,
  type Session,
  type SessionActions,
} from "./state/session.ts";
import { createStore } from "./state/store.ts";
import { readPluginTheme } from "./theme/plugin-theme.ts";
import {
  applyContentWidth,
  applyTheme,
  applyUserStylesheet,
  applyZoom,
} from "./theme/stylesheet.ts";

import "./styles/tokens.css";
import "./styles/reset.css";
import "./styles/markdown.css";

async function boot(): Promise<void> {
  // 1. State.
  const store = createStore<Session>(initialSession());

  // 2. Native layer, or fakes when running in a plain browser.
  const tauri = isTauri();
  const ipc = tauri ? createTauriIpc() : createMockIpc();
  const events = tauri ? createTauriEvents() : createMockEvents();

  // The shell owns the scroll container, but actions need to read and write its
  // position — and actions must exist before the shell can be configured. An
  // indirection breaks that cycle without making either side aware of the other's
  // construction order.
  let shell: MkApp | null = null;
  // Assigned just below, once the registry exists. `actions` is constructed first because
  // the commands are defined in terms of it, so the menu handler has to be late-bound —
  // the same cycle the scroll port breaks the same way.
  let runCommand: ((id: string) => void) | null = null;
  const scroll: ScrollPort = {
    get: () => shell?.scrollPort.get() ?? 0,
    set: (value) => shell?.scrollPort.set(value),
    reserve: (value) => shell?.scrollPort.reserve(value),
  };

  // 3. Actions — the only mutators of the store.
  //
  // Plugins are wired in here as an `enhance` pass. They run after the article is mounted
  // and painted, so a heavy diagram can't delay the document appearing — and each renders
  // into its own shadow root, so a failing one can't disturb the page.
  //
  // Built-ins register *before* user plugins load, so a dropped-in file can't silently take
  // over a language the app already handles: the registry keeps the first claim on a fence.
  const plugins = createPluginRegistry();
  plugins.register(createMermaidPlugin());

  const pluginHost = createPluginHost({
    registry: plugins,
    // A dedicated instance: `addHook` mutates, and the article's renderer installs hooks of
    // its own that must not apply to plugin output.
    sanitizer: createDOMPurify(window) as unknown as Sanitizer,
    readTheme: readPluginTheme,
  });

  // One controller per document, aborted when another render starts. Diagram layout is the
  // slowest thing in the app, so clicking through five documents must not leave five sets of
  // diagrams laying out for content nobody is looking at.
  let enhancing: AbortController | null = null;

  const renderer = createMarkedRenderer({
    // Under a strict CSP a bare file:// URL is blocked, so local images render
    // as nothing without this conversion.
    resolveAsset: tauri ? resolveAssetUrl : undefined,
    enhance: async (root, context) => {
      enhancing?.abort();
      enhancing = new AbortController();
      const { signal } = enhancing;

      // Two independent passes over the mounted article, started together.
      //
      // Syntax highlighting is deliberately *not* a plugin: the host mounts plugin output
      // in a shadow root, and neither `find`'s TreeWalker nor `markdown.css` crosses that
      // boundary — so highlighted code would become unfindable and unstyled. See the header
      // of `markdown/highlight.ts`.
      //
      // Concurrent rather than sequential, and safe because they can't touch the same
      // element: the highlighter skips any fence a plugin has claimed, and skips anything
      // already inside `[data-mk-plugin]`. Awaiting the host first would leave code plain
      // until every diagram had finished laying out, which is the slowest thing in the app.
      //
      // `allSettled`: a failure in one pass must not abandon the other. Each already
      // handles its own errors, so this is the backstop rather than the mechanism.
      await Promise.allSettled([
        pluginHost.enhance(root, { path: context.path, signal }),
        highlightArticle(root, {
          isClaimed: (language) => plugins.forFence(language) !== null,
          signal,
        }),
      ]);
    },
  });

  const actions = createSessionActions({
    store,
    ipc,
    workspace: createRustWorkspace(ipc),
    renderer,
    applyStylesheet: applyUserStylesheet,
    applyTheme,
    applyContentWidth,
    // Wrapped so the reader keeps their place across a zoom step: the article re-lays-out
    // at the new scale, so the same `scrollTop` would point at different content. The
    // shell owns the scroller, and it needs to measure either side of the property write
    // — hence a wrapper here rather than the action calling two things in order.
    //
    // Falls back to applying directly before the shell mounts, which is when
    // `loadPreferences` restores a persisted level. There is nothing on screen to hold in
    // place at that point, so there is nothing to anchor.
    applyZoom: (percent) =>
      shell ? shell.anchorZoom(() => applyZoom(percent)) : applyZoom(percent),
    scroll,
    openExternal: async (href) => {
      if (tauri) {
        const { openUrl } = await import("@tauri-apps/plugin-opener");
        await openUrl(href);
      } else {
        window.open(href, "_blank", "noopener");
      }
    },
    runMenuCommand: (id) => runCommand?.(id),
    // `openWindow` is deliberately omitted until the Rust state is window-scoped:
    // a second window today would clobber the first's watch set and both would
    // react to each other's file events. The action reports unavailability.
  });

  // Commands are the single definition of every verb: shortcuts, toolbar, and
  // context menu all dispatch through here.
  const commands = createCommandRegistry({ state: () => store.state });
  commands.register(
    ...createCommands({
      actions,
      copyText: (text) => navigator.clipboard.writeText(text),
      // Routed through the same `shell` indirection as the scroll port: commands
      // must exist before the shell can be configured, and the shell owns the
      // overlay.
      openPalette: () => shell?.openPalette(),
      openFind: () => shell?.openFind(),
      openOutline: () => shell?.openOutline(),
    }),
  );

  runCommand = (id) => {
    commands.invoke(id);
  };

  // Keep the native menu bar's greyed-out states in step with the app.
  //
  // Subscribed to the store rather than pushed from each action: enablement depends on
  // state (`canGoBack`, whether a document is open), and one subscription covers every way
  // that state can change. The sync diffs internally, so this is cheap on notifications
  // that don't affect the menu — which is most of them.
  //
  // Only in Tauri: there's no menu bar in the browser dev loop, and calling the command
  // would reject.
  if (tauri) {
    const menu = createMenuSync({
      commands,
      apply: (enabled) => ipc.setMenuEnabled(enabled),
    });
    store.subscribe(() => menu.sync());
    // Once up front: Rust builds every item enabled, so a document action has to be
    // greyed out before the first paint rather than after the first state change.
    menu.sync();
  }

  // 4. Listeners BEFORE draining the launch queue.
  await actions.listen(events);

  // 5. Mount and paint before touching the disk.
  //
  // `create` supplies dependencies as part of construction, so an element can't
  // reach the DOM unconfigured — which used to render as a silent blank pane.
  const app = create("mk-app", { store, actions, commands, ipc, renderer });
  shell = app;

  // mk-content must be a light-DOM child of mk-app rather than rendered inside
  // its shadow root — see the comment in mk-content.ts. mk-app slots it.
  app.appendChild(create("mk-content", { store, renderer }));

  document.body.appendChild(app);

  // Input handling before any I/O, so a failure below can't leave the app inert.
  wireInput(app, actions, commands);

  // 6. Stylesheet — creates custom.css from the template on first launch.
  await actions.reloadStylesheet();

  // Preferences and themes. After the stylesheet so the theme layer is already
  // ordered beneath the user layer when a theme is applied.
  await actions.loadPreferences();

  // 6b. User plugins.
  //
  // After the shell is mounted, so evaluating them can't delay first paint — and after
  // `loadPreferences`, so a plugin reading theme tokens during a later render sees the
  // active theme rather than the default one.
  //
  // Before opening a document, though: a plugin registered *after* the first `enhance` pass
  // wouldn't run until the next navigation, which reads as the plugin not working.
  //
  // Never throws. A plugins folder is exactly where half-finished files live, so failures
  // are surfaced as a notice and the app carries on.
  const pluginResult = await loadUserPlugins({ ipc, registry: plugins });
  if (pluginResult.failed.length > 0) {
    for (const failure of pluginResult.failed) {
      console.error(`[markling] plugin "${failure.name}": ${failure.reason}`);
    }
    // Surfaced in the UI as well as the console: a plugin silently not loading is the single
    // most confusing failure this feature can have.
    const names = pluginResult.failed.map((f) => f.name).join(", ");
    actions.notify(
      pluginResult.failed.length === 1
        ? `Plugin ${names} failed to load — see the console for details`
        : `${pluginResult.failed.length} plugins failed to load: ${names}`,
    );
  }

  // 7. Open whatever this window is for.
  //
  // A document window carries its file in the URL rather than receiving an event,
  // because it isn't listening yet when it's created — the same race
  // `LaunchQueue` solves for the main window. The main window drains the queue;
  // a document window reads its parameter and never takes launch paths, so a
  // Finder open can't be absorbed by the wrong window.
  const requested = new URLSearchParams(window.location.search).get("path");
  const launchPaths = requested ? [requested] : await ipc.takeLaunchPaths();
  await actions.openPaths(launchPaths);
}

/**
 * Route keystrokes through the command registry.
 *
 * The registry owns which binding maps to which verb, so this is the whole of the
 * key handling: it only decides whether to swallow the event.
 */
function wireShortcuts(commands: CommandRegistry): void {
  window.addEventListener("keydown", (event) => {
    // A disabled or unbound key returns false and falls through to the browser
    // rather than being silently swallowed.
    if (commands.handleKey(event)) event.preventDefault();
  });
}

/**
 * Hover previews for in-document links.
 *
 * Delegated at the document level rather than bound per link: links come and go with
 * every render, so per-element listeners would need re-attaching on each one.
 *
 * Uses `pointerover`/`pointerout` rather than `mouseenter`/`mouseleave` because only
 * the former bubble — which delegation requires.
 */
function wireLinkPreviews(app: MkApp): void {
  document.addEventListener("pointerover", (event) => {
    const anchor = (event.target as HTMLElement | null)?.closest("a");

    // Only links inside a rendered article: sidebar rows and chrome are not documents.
    if (!anchor || !anchor.closest(".mk-article")) return;

    const href = anchor.getAttribute("href");
    // Fragments and external links have nothing local to preview. The controller
    // rejects them too, but skipping here avoids a pointless resolution round-trip on
    // every hover.
    if (!href || href.startsWith("#") || anchor.hasAttribute("data-external")) return;

    app.previewLink(href, anchor.getBoundingClientRect());
  });

  document.addEventListener("pointerout", (event) => {
    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor || !anchor.closest(".mk-article")) return;
    app.dismissPreviewSoon();
  });

  // A click navigates, so the card has served its purpose; leaving it up would hover
  // over the newly-loaded document.
  document.addEventListener("click", () => app.dismissPreview());

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") app.dismissPreview();
  });
}

/**
 * Intercept clicks on rendered links.
 *
 * Navigating the webview away from the app is unrecoverable — there's no back button —
 * so every link goes through `followLink`, which resolves it against the open roots and
 * decides: navigate in place, prompt, or hand to the OS.
 */
function wireLinks(actions: SessionActions): void {
  document.addEventListener("click", (event) => {
    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;

    const href = anchor.getAttribute("href");
    if (!href) return;

    // In-document anchors scroll rather than navigate.
    //
    // Handled explicitly rather than left to the browser: the ids in the DOM are
    // prefixed by DOMPurify's clobbering guard, so `#a-section` doesn't match the
    // rendered `id="user-content-a-section"` and native anchor scrolling finds
    // nothing.
    if (href.startsWith("#")) {
      event.preventDefault();
      scrollToFragment(href.slice(1));
      return;
    }

    event.preventDefault();
    void actions.followLink(href);
  });
}

/** Scroll a heading into view by its href fragment. */
function scrollToFragment(fragment: string): void {
  if (fragment === "") return;
  scrollToElementId(elementIdForFragment(fragment));
}

/**
 * Drag affordance only.
 *
 * The dragged *paths* come from Tauri's `onDragDropEvent` (see bridge/events.ts),
 * because the DOM's DataTransfer doesn't expose real filesystem paths. These
 * handlers exist purely so the drop target is visible.
 */
function wireDragAffordance(app: MkApp): void {
  let depth = 0;

  window.addEventListener("dragenter", (event) => {
    event.preventDefault();
    depth += 1;
    app.setDragging(true);
  });

  window.addEventListener("dragover", (event) => event.preventDefault());

  window.addEventListener("dragleave", (event) => {
    event.preventDefault();
    // dragenter/leave fire per element crossed, so a counter is needed to avoid
    // flickering the hint as the cursor moves over children.
    depth = Math.max(0, depth - 1);
    if (depth === 0) app.setDragging(false);
  });

  window.addEventListener("drop", (event) => {
    event.preventDefault();
    depth = 0;
    app.setDragging(false);
  });
}

/**
 * Wire input handling before any I/O.
 *
 * These used to sit at the end of `boot`, after four awaits — so a single
 * rejection anywhere earlier left the app running but inert: no link clicks, no
 * shortcuts, no drop target, and no indication why. Registering first means input
 * works even if loading a stylesheet or a launch path fails.
 */
function wireInput(
  app: MkApp,
  actions: SessionActions,
  commands: CommandRegistry,
): void {
  wireLinks(actions);
  wireLinkPreviews(app);
  wireDragAffordance(app);
  wireShortcuts(commands);
}

/**
 * Report a boot failure in the window rather than the console.
 *
 * A blank window with an error only in devtools is the worst possible outcome:
 * the app looks broken with no clue why. This is deliberately plain DOM — it must
 * work even if the component layer is what failed.
 */
function reportBootFailure(error: unknown): void {
  console.error("[markling] boot failed:", error);

  const message = error instanceof Error ? error.message : String(error);
  const banner = document.createElement("div");
  banner.setAttribute("role", "alert");
  banner.style.cssText = `
    position: fixed; inset: auto 1rem 1rem 1rem; z-index: 999;
    padding: 0.75rem 1rem; border-radius: 8px;
    background: #a33a2f; color: white;
    font: 13px/1.5 -apple-system, system-ui, sans-serif;
  `;
  banner.textContent = `markling failed to start: ${message}`;
  document.body.appendChild(banner);
}

void boot().catch(reportBootFailure);

