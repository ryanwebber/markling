/**
 * Session state and the actions that mutate it.
 *
 * The one invariant: **this is the truth.** Rust never remembers what's open.
 * Every input — CLI, Finder, drop, dialog, watcher event — funnels through
 * `openPaths`, and `syncWatches` re-derives the entire watch set from state
 * rather than patching it, so desync is structurally impossible.
 *
 * Components never call `store.update`. They call actions, or emit DOM events
 * the shell translates into actions.
 */

import type { EventBridge } from "../bridge/events.ts";
import type { Ipc } from "../bridge/ipc.ts";
import { SHALLOW_DEPTH, type WorkspaceProvider } from "../bridge/workspace.ts";
import {
  asIpcError,
  clampContentWidth,
  DEFAULT_SETTINGS,
  DEFAULT_THEME,
  type FolderTree,
  type IpcError,
  type Settings,
  type Stylesheet,
  type ThemeInfo,
  type TreeNode,
} from "../bridge/types.ts";
import type { MarkdownRenderer } from "../markdown/renderer.ts";
import * as history from "./history.ts";
import { yieldToPaint } from "../scheduling.ts";
import { clampZoom } from "./zoom.ts";
import type { History } from "./history.ts";
import type { Store } from "./store.ts";
import { ancestorsOf, collectFiles, defaultDocumentFor, findNode } from "./tree.ts";

/** A top-level entry in the sidebar: a lone file, or a folder with a tree. */
export type Root =
  | { kind: "file"; path: string; name: string }
  | {
      kind: "folder";
      path: string;
      name: string;
      tree: TreeNode[];
      expanded: ReadonlySet<string>;
      truncated: boolean;
    };

/**
 * A discriminated union so loading and error states are representable from day
 * one, rather than bolted on after the first slow network-volume read.
 */
export type DocumentState =
  | { status: "loading" }
  | {
      status: "loaded";
      text: string;
      html: string;
      /** Bumped on reload; `mk-content` keys its render on it. */
      revision: number;
      /**
       * Last-modified time in epoch millis, or null when unavailable.
       *
       * Carried on the document rather than derived on demand: it comes back with the
       * read that produced this content, so it describes *this* revision. Fetching it
       * separately would let the two drift — showing a timestamp newer than the text
       * on screen.
       */
      modified: number | null;
      /**
       * False while later chunks are still rendering.
       *
       * A large document paints its first screenful in ~50ms and fills in behind
       * that, so `html` is *usable but incomplete* for a moment. Consumers that care
       * about the whole document — find, outline — must wait for this.
       */
      complete: boolean;
    }
  | { status: "error"; error: IpcError };

export interface Session {
  /** Ordered, user-visible top level. */
  roots: Root[];
  activePath: string | null;
  /** Content cache keyed by path, separate from tree structure. */
  documents: ReadonlyMap<string, DocumentState>;
  /** Visited documents, with the scroll position each was left at. */
  history: History;
  stylesheet: Stylesheet | null;
  /** Persisted preferences. */
  settings: Settings;
  /**
   * Whether a named external editor is configured.
   *
   * Not part of `Settings` because it isn't persisted or user-editable: it's a fact
   * about the environment, resolved by Rust from `editorCommand` *and* `$EDITOR`.
   * Read once on boot, since neither leg changes while the app runs.
   *
   * Starts false so the edit affordance is absent until we know it would work —
   * appearing once resolved is better than a button that flickers away.
   */
  editorAvailable: boolean;
  /** Available themes, loaded once on boot. */
  themes: readonly ThemeInfo[];
  /** Transient message for things the UI should mention but not dwell on. */
  notice: string | null;
  /**
   * A link that resolved outside every open root, awaiting confirmation.
   *
   * Held in state rather than shown from a handler so the prompt survives
   * re-renders and is testable without a DOM.
   */
  pendingExternalOpen: { path: string; name: string } | null;
  ui: { sidebarCollapsed: boolean };
}

export function initialSession(): Session {
  return {
    roots: [],
    activePath: null,
    documents: new Map(),
    history: history.emptyHistory(),
    stylesheet: null,
    settings: { ...DEFAULT_SETTINGS },
    editorAvailable: false,
    themes: [],
    notice: null,
    pendingExternalOpen: null,
    ui: { sidebarCollapsed: false },
  };
}

/**
 * The host's scroll container, injected so actions stay DOM-free.
 *
 * Navigation needs to read the outgoing scroll position and set the incoming one,
 * but `session.ts` must remain testable in node — so the two operations are an
 * interface rather than a `querySelector`.
 */
export interface ScrollPort {
  get(): number;
  set(scrollTop: number): void;
  /**
   * Apply a position as soon as the content is tall enough to hold it.
   *
   * `set` cannot do this job. A browser clamps `scrollTop` to the range that exists at
   * the moment of the write, so setting an offset before the article is laid out yields
   * 0 — but waiting for layout and *then* setting means a frame has already been painted
   * at the wrong position, which is a visible blink of content sliding into place.
   *
   * Reserving the target instead lets the host apply it in the same frame the content
   * first occupies, so the document's first painted frame is already at the right
   * position. Superseded by any later `set` or `reserve`, so a fast second navigation
   * can't be dragged to a stale offset.
   */
  reserve(scrollTop: number): void;
}

/** A no-op port, for tests and for before the shell has mounted. */
export const nullScrollPort: ScrollPort = {
  get: () => 0,
  set: () => {},
  reserve: () => {},
};

export interface SessionDeps {
  store: Store<Session>;
  ipc: Ipc;
  workspace: WorkspaceProvider;
  renderer: MarkdownRenderer;
  /** Applies user CSS to the document. Injected so actions stay DOM-free. */
  applyStylesheet(css: string): void;
  /** Applies theme CSS, in a layer *below* the user stylesheet. */
  applyTheme?(css: string): void;
  /**
   * Applies the article width, or clears the override for null.
   *
   * Injected for the same reason as the stylesheet appliers: this sets a custom
   * property on the document root, and `session.ts` must stay runnable in node.
   */
  applyContentWidth?(rem: number | null): void;
  /**
   * Applies the article zoom, or clears the override for null.
   *
   * Injected for the same reason as the other appliers: it writes a custom property on
   * the document root, and `session.ts` must stay runnable in node.
   */
  applyZoom?(percent: number | null): void;
  /** Defaults to a no-op; the shell installs a real one on mount. */
  scroll?: ScrollPort;
  /**
   * Hand an external link to the OS. Injected because the platform mechanism
   * differs between Tauri and a plain browser, and neither belongs here.
   */
  openExternal?(href: string): Promise<void>;
  /**
   * Run a command chosen from the native menu bar.
   *
   * Injected rather than handled here: menu items map to *commands*, and the command
   * registry lives with the shell alongside the overlays some of them open. Routing them
   * through the session would make it depend on the registry, which it otherwise doesn't.
   */
  runMenuCommand?(id: string): void;
}

/** Extra navigation instructions that aren't implied by the reason. */
export interface NavigateOptions {
  /**
   * Where to scroll once the content exists.
   *
   * Set when clicking a hover preview, so the document opens at the position you had
   * scrolled to inside the miniature rather than at the top.
   */
  scrollTop?: number;
}

/** Why a document is being shown — decides whether history records it. */
export type NavigateReason =
  /** User asked for this document: push an entry. */
  | "user"
  /** Moving within existing history: don't push, restore scroll. */
  | "history"
  /** Same document, new content (watcher reload): don't push, keep scroll. */
  | "reload";

export interface SessionActions {
  openPaths(paths: string[]): Promise<void>;
  openViaDialog(directory: boolean): Promise<void>;
  closeRoot(path: string): Promise<void>;
  /**
   * The single entry point for showing a document.
   *
   * Everything that navigates — sidebar, links, quick-open, back/forward — goes
   * through here, so history and scroll behaviour can't diverge by entry point.
   */
  navigate(
    path: string,
    reason?: NavigateReason,
    options?: NavigateOptions,
  ): Promise<void>;
  /** Alias for `navigate(path, "user")`, kept for call-site readability. */
  setActive(path: string): Promise<void>;
  goBack(): Promise<void>;
  goForward(): Promise<void>;
  /**
   * Follow a link found in the active document.
   *
   * Inside an open root: navigate in place. Outside: record a pending prompt
   * rather than opening silently. External: hand back to the caller, which owns
   * the platform-open decision.
   */
  followLink(href: string): Promise<void>;
  /** Accept the pending outside-root open, in a new single-file window. */
  confirmExternalOpen(): Promise<void>;
  dismissExternalOpen(): void;
  toggleExpanded(rootPath: string, dirPath: string): void;
  setSidebarCollapsed(collapsed: boolean): void;
  reloadDocument(path: string): Promise<void>;
  handleDocumentRemoved(path: string): void;
  reloadFolder(path: string): Promise<void>;
  reloadStylesheet(): Promise<void>;
  editStylesheet(): Promise<void>;
  /** Open the active document in an external editor. */
  editActiveDocument(): Promise<void>;
  /** Show a path in the OS file manager (Finder, Explorer, …). */
  revealInFileManager(path: string): Promise<void>;
  /** Reveal the plugins folder, seeding it if absent. */
  revealPluginsDir(): Promise<void>;
  /** Load persisted preferences and available themes, then apply the theme. */
  loadPreferences(): Promise<void>;
  /** Switch theme (or clear it with null) and persist the choice. */
  setTheme(name: string | null): Promise<void>;
  /**
   * Set the article width in `rem`, or clear the override with null.
   *
   * Applied immediately and persisted afterwards, because this is driven by a drag:
   * the width must track the pointer, and waiting on a disk write per frame would
   * make it lag. `persist: false` is how a drag-in-progress avoids writing settings
   * on every pointer move — the caller writes once on release.
   */
  setContentWidth(rem: number | null, options?: { persist?: boolean }): Promise<void>;
  /**
   * Set the article zoom to a whole percentage, or clear the override with null.
   *
   * Clamped to the ladder's range and rounded — see `state/zoom.ts`. Stepping is the
   * caller's job (`zoomIn`/`zoomOut`), so this stays a setter and the ladder stays in one
   * testable place rather than being spread across an action and a command.
   */
  setZoom(percent: number | null): Promise<void>;
  /**
   * Show a transient message.
   *
   * Exists for boot-time reporting (a plugin that failed to load), where there is no action
   * of its own to own the message. Actions set `notice` directly instead.
   */
  notify(message: string): void;
  dismissNotice(): void;
  /** Wires native events to the actions above. */
  listen(events: EventBridge): Promise<() => void>;
}

/** Helpers for updating one root / one document without touching the rest. */
function replaceRoot(roots: Root[], path: string, next: Root): Root[] {
  return roots.map((r) => (r.path === path ? next : r));
}

function withDocument(
  documents: ReadonlyMap<string, DocumentState>,
  path: string,
  state: DocumentState,
): Map<string, DocumentState> {
  const next = new Map(documents);
  next.set(path, state);
  return next;
}

export function createSessionActions(deps: SessionDeps): SessionActions {
  const {
    store,
    ipc,
    workspace,
    renderer,
    applyStylesheet,
    applyTheme,
    applyContentWidth,
    applyZoom,
    scroll = nullScrollPort,
    openExternal,
    runMenuCommand,
  } = deps;

  /**
   * Push the watch set to Rust.
   *
   * Derived wholesale from state — never patched. Called after every mutation
   * that changes `roots`, which is what makes the JS-owns-state invariant hold.
   */
  async function syncWatches(): Promise<void> {
    const { roots, documents, settings, themes } = store.state;
    const folders = roots.filter((r) => r.kind === "folder").map((r) => r.path);

    // Watch open documents plus file roots. A file inside a watched folder is
    // covered by the recursive watch, but watching it directly is harmless and
    // keeps this a simple union rather than a subtraction.
    const files = new Set<string>(
      roots.filter((r) => r.kind === "file").map((r) => r.path),
    );
    for (const path of documents.keys()) files.add(path);

    // The active theme file, so editing a theme hot-reloads like custom.css does.
    const activeTheme = themes.find((t) => t.name === settings.theme);
    if (activeTheme) files.add(activeTheme.path);

    try {
      await ipc.watch({ files: [...files], folders });
    } catch {
      // A failed watch degrades to "no live reload", which shouldn't break the
      // session or surface as a modal error.
    }
  }

  /** Next revision for a path: one past its current one, or 0 if unloaded. */
  function nextRevision(path: string): number {
    const existing = store.state.documents.get(path);
    return existing?.status === "loaded" ? existing.revision + 1 : 0;
  }

  /**
   * In-flight renders, keyed by path.
   *
   * Progressive rendering spans many turns of the event loop, so a second render of
   * the same path can start before the first finishes. Without cancellation both
   * would append chunks into the same cache entry and interleave two documents.
   */
  const renders = new Map<string, AbortController>();

  /**
   * Read a document and render it into the cache.
   *
   * `revision` is threaded in rather than read from state: the caller may already
   * have marked the path `loading` (so the highlight paints immediately), and that
   * discards the previous `loaded` entry we would otherwise read the revision
   * from. Recomputing here would reset a hot reload's revision to 0 and stop
   * `mk-content` replacing the article.
   */
  async function loadDocument(path: string, revision = nextRevision(path)): Promise<void> {
    // Abandon any render still running for this path. Without this, switching
    // documents twice in quick succession leaves two renders appending chunks into
    // the same cache entry, interleaving two documents' content.
    renders.get(path)?.abort();
    const controller = new AbortController();
    renders.set(path, controller);

    store.update((s) =>
      s.documents.get(path)?.status === "loading"
        ? s
        : { ...s, documents: withDocument(s.documents, path, { status: "loading" }) },
    );

    try {
      const doc = await ipc.readDocument(path);
      if (controller.signal.aborted) return;

      // Progressive rendering when the renderer supports it: a large document paints
      // its first screenful in ~50ms rather than blocking for the whole render.
      // `render` remains the fallback so a renderer needn't implement both.
      if (renderer.renderProgressive) {
        let html = "";

        await renderer.renderProgressive(
          doc.text,
          { path },
          (chunk, info) => {
            html += chunk;
            commit(path, doc.text, html, revision, info.last, doc.modified);
          },
          controller.signal,
        );
      } else {
        const html = await renderer.render(doc.text, { path });
        commit(path, doc.text, html, revision, true, doc.modified);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      store.update((s) =>
        s.documents.has(path)
          ? {
              ...s,
              documents: withDocument(s.documents, path, {
                status: "error",
                error: asIpcError(err),
              }),
            }
          : s,
      );
    } finally {
      // Only clear if we're still the current render for this path; a newer one may
      // have replaced us.
      if (renders.get(path) === controller) renders.delete(path);
    }
  }

  /**
   * Write rendered content into the cache.
   *
   * Only commits if the path is still of interest — it may have been closed while we
   * were reading or rendering.
   */
  function commit(
    path: string,
    text: string,
    html: string,
    revision: number,
    complete: boolean,
    modified: number | null,
  ): void {
    store.update((s) =>
      s.documents.has(path)
        ? {
            ...s,
            documents: withDocument(s.documents, path, {
              status: "loaded",
              text,
              html,
              revision,
              modified,
              complete,
            }),
          }
        : s,
    );
  }

  /** Expand the ancestors of a path so a newly-active file is visible. */
  function revealPath(path: string): void {
    store.update((s) => ({
      ...s,
      roots: s.roots.map((root) => {
        if (root.kind !== "folder") return root;
        const trail = ancestorsOf(root.tree, path);
        if (!trail || trail.length === 0) return root;
        const expanded = new Set(root.expanded);
        for (const dir of trail) expanded.add(dir);
        return { ...root, expanded };
      }),
    }));
  }

  /**
   * Load and apply a theme's CSS, or clear the layer for null.
   *
   * A missing or unreadable theme file clears the layer rather than leaving the
   * previous theme applied — otherwise the UI would show one theme while settings
   * claimed another.
   */
  async function applyThemeByName(name: string | null): Promise<void> {
    if (!applyTheme) return;

    if (name === null) {
      applyTheme("");
      return;
    }

    try {
      const sheet = await ipc.readTheme(name);
      applyTheme(sheet.css);
    } catch (err) {
      applyTheme("");
      store.update((s) => ({ ...s, notice: asIpcError(err).message }));
    }
  }

  /**
   * Insert or replace a folder root from a scan result.
   *
   * One place, because three callers need it now — the shallow pass, the deep pass,
   * and `reloadFolder` — and expansion state must survive all three. A folder whose
   * tree is replaced while the user has directories open must not collapse them.
   */
  function putFolderRoot(tree: FolderTree): void {
    store.update((s) => {
      const existing = s.roots.find((r) => r.path === tree.path);

      // A folder root starts expanded — opening one you then have to click open is a
      // pointless step. Its own path is in the set, so collapsing it uses the same
      // mechanism as any other directory.
      const expanded =
        existing?.kind === "folder"
          ? existing.expanded
          : new Set<string>([tree.path]);

      const root: Root = {
        kind: "folder",
        path: tree.path,
        name: tree.name,
        tree: tree.children,
        expanded,
        truncated: tree.truncated,
      };

      return {
        ...s,
        roots: existing ? replaceRoot(s.roots, tree.path, root) : [...s.roots, root],
      };
    });
  }

  /**
   * In-flight deep scans, keyed by root path.
   *
   * Opening the same folder twice in quick succession — a drop landing on an already
   * open root, say — would otherwise run two deep walks and let the slower one
   * overwrite the newer result.
   */
  const deepScans = new Map<string, AbortController>();

  /**
   * Replace a shallow tree with a full one, in the background.
   *
   * Never rejects and never awaited by a caller: this runs after the UI is already
   * usable, so a failure means "the tree stays shallow", not "the open failed". The
   * shallow tree is a correct, if partial, view — every folder it shows is real and
   * navigable.
   */
  async function deepenFolder(path: string): Promise<void> {
    deepScans.get(path)?.abort();
    const controller = new AbortController();
    deepScans.set(path, controller);

    try {
      const full = await workspace.scan(path);

      // Discarded if the root was closed or re-scanned while we walked. Checked after
      // the await rather than before, since that's the window where it can change.
      if (controller.signal.aborted) return;
      if (!store.state.roots.some((r) => r.path === path)) return;

      putFolderRoot(full);

      // The watch set is derived from `roots`, and a deeper tree means more documents
      // are reachable — so it has to be re-derived once the real tree lands.
      await syncWatches();
    } catch {
      // Leave the shallow tree in place. Reporting this would be noise: the user has a
      // working sidebar and the first pass already succeeded, so a notice would
      // describe a failure they cannot act on and did not cause.
    } finally {
      if (deepScans.get(path) === controller) deepScans.delete(path);
    }
  }

  const actions: SessionActions = {
    async openPaths(paths) {
      if (paths.length === 0) return;

      // Classification touches the filesystem and can fail (a revoked permission,
      // an unmounted volume). Letting it throw would abort whatever sequence
      // called us — during boot, that meant the app silently stopped wiring
      // itself and links went dead.
      let kinds;
      try {
        kinds = await ipc.classifyPaths(paths);
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
        return;
      }

      const skipped: string[] = [];
      let firstDocument: string | null = null;

      for (const entry of kinds) {
        if (entry.kind === "missing" || entry.kind === "unsupported") {
          skipped.push(entry.path);
          continue;
        }

        if (entry.kind === "file") {
          const already = store.state.roots.some((r) => r.path === entry.path);
          if (!already) {
            store.update((s) => ({
              ...s,
              roots: [...s.roots, { kind: "file", path: entry.path, name: entry.name }],
            }));
          }
          firstDocument ??= entry.path;
          continue;
        }

        // Folder. Re-scanning an already-open folder is a refresh, not a
        // duplicate — so replace in place and keep its expansion state.
        //
        // Two passes, and this is the whole reason the app boots fast on a large
        // folder. The first is depth-1: it resolves the root's own rows and the
        // entry-point document in under a millisecond, so the sidebar and the
        // document appear immediately. The deep scan then runs *without being
        // awaited* and replaces the tree when it lands.
        //
        // Awaiting the deep scan here was the bug: nothing appeared — no root, no
        // document, no sidebar — until the entire recursive walk finished. On a 24k-file
        // tree that was 114ms of blank window, and no amount of scanner optimization
        // fixes it, because the cost is the waiting rather than the work.
        try {
          const shallow = await workspace.scan(entry.path, { maxDepth: SHALLOW_DEPTH });
          putFolderRoot(shallow);
          firstDocument ??= defaultDocumentFor(shallow.children);

          // Deliberately not awaited. Failures are handled inside.
          void deepenFolder(entry.path);
        } catch (err) {
          skipped.push(entry.path);
          const { message } = asIpcError(err);
          store.update((s) => ({ ...s, notice: message }));
        }
      }

      if (skipped.length > 0) {
        // Report rather than silently dropping — otherwise a dragged PDF looks
        // like a bug in the drop handler.
        store.update((s) => ({
          ...s,
          notice:
            s.notice ??
            `Skipped ${skipped.length} item${skipped.length === 1 ? "" : "s"} (not markdown)`,
        }));
      }

      // Only move focus if nothing is showing yet; opening a second file
      // shouldn't yank the user off what they're reading.
      if (firstDocument && store.state.activePath === null) {
        await actions.navigate(firstDocument);
      } else {
        await syncWatches();
      }
    },

    async openViaDialog(directory) {
      const picked = await ipc.pickPaths({ directory });
      await actions.openPaths(picked);
    },

    async closeRoot(path) {
      store.update((s) => {
        const roots = s.roots.filter((r) => r.path !== path);

        // Evict only documents no surviving root can reach — a file present in
        // two open folders stays cached.
        const reachable = new Set<string>();
        for (const root of roots) {
          if (root.kind === "file") reachable.add(root.path);
          else for (const file of collectFiles(root.tree)) reachable.add(file);
        }

        const documents = new Map(
          [...s.documents].filter(([p]) => reachable.has(p)),
        );

        const activeStillOpen =
          s.activePath !== null && reachable.has(s.activePath);

        return {
          ...s,
          roots,
          documents,
          activePath: activeStillOpen ? s.activePath : null,
          // Without pruning, back would navigate to an evicted document and
          // silently re-read it from disk — or fail if the file is gone.
          history: history.prune(s.history, (p) => reachable.has(p)),
        };
      });

      // Fall back to something visible rather than an empty pane.
      if (store.state.activePath === null) {
        const next = firstAvailableDocument(store.state.roots);
        if (next) {
          await actions.navigate(next);
          return;
        }
      }
      await syncWatches();
    },

    async navigate(path, reason = "user", options) {
      const previous = store.state.activePath;

      // Read the outgoing position *before* the DOM changes — this is the only
      // moment it's knowable, which is why it isn't tracked on scroll.
      const outgoing = previous === null ? 0 : scroll.get();

      const cached = store.state.documents.get(path);
      // A reload deliberately ignores the cache: the cached entry *is* the stale
      // content the watcher is telling us to replace, so restoring it would show the
      // old document and never re-read the file.
      const isCached = reason !== "reload" && cached?.status === "loaded";
      // Captured before the `loading` update below discards the current entry.
      const revision = nextRevision(path);

      // Commit the selection *and* a loading state, always — even when the document
      // is already in the cache.
      //
      // Skipping the loading state for a cached document was the bug: with no state
      // transition, `mk-content` went straight from the old content to the new in one
      // synchronous step, so the sidebar highlight and the content insertion landed in
      // the same paint. Nothing appeared until parsing and inserting the HTML had
      // finished — which is itself 13–180ms of work, independent of any file read.
      //
      // The cached HTML is kept in a local rather than left in the store, so this
      // update genuinely replaces the entry and the placeholder renders.
      const cachedHtml = isCached ? cached.html : null;
      const cachedText = isCached ? cached.text : null;
      // Carried across with the content it belongs to. Dropping it would blank the
      // timestamp on every revisit, which reads as the metadata being unavailable
      // rather than merely un-refetched.
      const cachedModified = isCached ? cached.modified : null;

      store.update((s) => ({
        ...s,
        activePath: path,
        documents: withDocument(s.documents, path, { status: "loading" }),
        history:
          reason === "user" ? history.push(s.history, path, outgoing) : s.history,
      }));

      revealPath(path);

      // Where the incoming document should sit once it exists.
      //
      // `scrollTop` comes from a hover preview: clicking one opens the document where
      // you'd scrolled to inside the miniature, so reading continues rather than
      // restarting. History supplies its own recorded position.
      //
      // A **reload** supplies the position the document is already at. It has to be
      // *reserved* rather than simply left alone: the loading state swaps in a skeleton
      // that is shorter than most documents, and the browser clamps `scrollTop` to that
      // collapsed range — so doing nothing loses the offset before the new content
      // arrives. `outgoing` was read at the top, before any of that.
      const target =
        reason === "history"
          ? (history.current(store.state.history)?.scrollTop ?? 0)
          : reason === "reload"
            ? outgoing
            : options?.scrollTop;

      // Reserved *before* the content is requested, not applied after it arrives.
      //
      // A browser clamps `scrollTop` to the range that exists at the moment of the
      // write, so setting a target before layout silently becomes 0. The obvious repair
      // — wait for a paint, then set — trades one bug for a worse-looking one: the frame
      // it waits for is painted at the old position, so the document visibly appears at
      // the top and then jumps. Reserving lets the host apply the offset in the same
      // frame the content first occupies, so the first frame the user sees is already
      // correct.
      if (target !== undefined && target > 0) {
        scroll.reserve(target);
      } else if (reason === "user" && previous !== path) {
        // Scroll to the top before the content lands. Correct because the outgoing
        // document is replaced by a skeleton the moment navigation starts, so there's
        // nothing the user is still reading to yank.
        scroll.set(0);
      }

      // Let the browser paint the selection and skeleton before doing any work.
      //
      // Unconditional, because a cached document still costs a parse and a DOM
      // insertion. Microtasks — including Lit's update cycle — all drain before a
      // paint, so without this the placeholder is written to the DOM and immediately
      // overwritten, never visible.
      await yieldToPaint();

      if (cachedHtml !== null && cachedText !== null) {
        // Restore from cache rather than re-reading and re-rendering.
        commit(path, cachedText, cachedHtml, revision, true, cachedModified);
      } else {
        await loadDocument(path, revision);
      }

      // No scroll call here: the target was reserved before the content was requested,
      // so the host applies it in the same frame the content first fills. Writing it
      // again now would be a second write one frame later — the blink this avoids.

      await syncWatches();
    },

    setActive(path) {
      return actions.navigate(path, "user");
    },

    async goBack() {
      const outgoing = scroll.get();
      if (!history.canGoBack(store.state.history)) return;

      store.update((s) => ({ ...s, history: history.back(s.history, outgoing) }));

      const entry = history.current(store.state.history);
      if (entry) await actions.navigate(entry.path, "history");
    },

    async goForward() {
      const outgoing = scroll.get();
      if (!history.canGoForward(store.state.history)) return;

      store.update((s) => ({
        ...s,
        history: history.forward(s.history, outgoing),
      }));

      const entry = history.current(store.state.history);
      if (entry) await actions.navigate(entry.path, "history");
    },

    async followLink(href) {
      const from = store.state.activePath;
      if (from === null) return;

      const roots = store.state.roots.map((r) => r.path);
      const resolved = await ipc.resolveRelative(from, href, roots);

      switch (resolved.kind) {
        case "inside":
          await actions.navigate(resolved.path);
          return;

        case "outside":
          // Recorded, not opened: the user decides whether a link can pull a
          // file in from outside the folder they opened.
          store.update((s) => ({
            ...s,
            pendingExternalOpen: {
              path: resolved.path,
              name: resolved.path.split("/").filter(Boolean).pop() ?? resolved.path,
            },
          }));
          return;

        case "missing":
          store.update((s) => ({
            ...s,
            notice: `${resolved.path} doesn't exist`,
          }));
          return;

        case "unsupported":
          store.update((s) => ({
            ...s,
            notice: `Can't open ${resolved.path}`,
          }));
          return;

        case "external":
          await openExternal?.(resolved.href);
          return;
      }
    },

    async confirmExternalOpen() {
      const pending = store.state.pendingExternalOpen;
      if (pending === null) return;

      store.update((s) => ({ ...s, pendingExternalOpen: null }));

      try {
        // A new single-file window, deliberately: the file isn't part of this
        // window's folder, so adding it as a root here would blur the scope the
        // user opened.
        await ipc.openInNewWindow(pending.path);
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    dismissExternalOpen() {
      store.update((s) =>
        s.pendingExternalOpen === null ? s : { ...s, pendingExternalOpen: null },
      );
    },

    toggleExpanded(rootPath, dirPath) {
      store.update((s) => ({
        ...s,
        roots: s.roots.map((root) => {
          if (root.path !== rootPath || root.kind !== "folder") return root;
          const expanded = new Set(root.expanded);
          if (expanded.has(dirPath)) expanded.delete(dirPath);
          else expanded.add(dirPath);
          return { ...root, expanded };
        }),
      }));
    },

    setSidebarCollapsed(collapsed) {
      store.update((s) => ({ ...s, ui: { ...s.ui, sidebarCollapsed: collapsed } }));
    },

    async reloadDocument(path) {
      // A theme file lives in the watch set too; a change there means reload the
      // theme, not look for a document we never opened.
      const activeTheme = store.state.themes.find(
        (t) => t.name === store.state.settings.theme,
      );
      if (activeTheme?.path === path) {
        await applyThemeByName(store.state.settings.theme);
        return;
      }

      // Ignore churn for files we aren't holding — the watcher is coarser than
      // the document cache, by design.
      if (!store.state.documents.has(path)) return;

      // The active document goes through `navigate`, which is what keeps your place.
      //
      // Calling `loadDocument` directly was the bug: it marks the path `loading`, which
      // swaps in a skeleton shorter than the document, and the browser clamps the
      // scroll offset to that collapsed range. The position was gone before the new
      // content arrived, so saving in an editor sent you back to the top. `navigate`
      // reserves the outgoing offset first — see the `reload` reason.
      //
      // A background document has no scroll position to keep and must not become
      // active, so it still loads directly.
      if (store.state.activePath === path) {
        await actions.navigate(path, "reload");
        return;
      }

      await loadDocument(path);
    },

    handleDocumentRemoved(path) {
      if (!store.state.documents.has(path)) return;
      store.update((s) => ({
        ...s,
        documents: withDocument(s.documents, path, {
          status: "error",
          error: { kind: "notFound", message: `${path} was moved or deleted` },
        }),
      }));
    },

    async reloadFolder(path) {
      const existing = store.state.roots.find((r) => r.path === path);
      if (!existing || existing.kind !== "folder") return;

      try {
        putFolderRoot(await workspace.scan(path));
        await syncWatches();
      } catch {
        // The folder may have been deleted; leave the last good tree in place
        // rather than blanking the sidebar.
      }
    },

    async reloadStylesheet() {
      try {
        const sheet = await ipc.userStylesheet();
        applyStylesheet(sheet.css);
        store.update((s) => ({ ...s, stylesheet: sheet }));
        await syncWatches();
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async editStylesheet() {
      try {
        await ipc.editUserStylesheet();
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async editActiveDocument() {
      const path = store.state.activePath;
      if (path === null) return;

      try {
        await ipc.editDocument(path);
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async revealInFileManager(path) {
      try {
        await ipc.revealInFileManager(path);
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async revealPluginsDir() {
      try {
        // Rust seeds the folder and returns its path; revealing is the same mechanism as
        // any other path, so this composes rather than adding a second reveal command.
        const dir = await ipc.revealPluginsDir();
        await ipc.revealInFileManager(dir);
      } catch (err) {
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async loadPreferences() {
      // Themes and settings load together: the stored theme name is meaningless
      // without the list to validate it against. Editor availability joins them
      // because it's read from the same settings file, plus `$EDITOR`.
      const [settings, themes, editorAvailable] = await Promise.all([
        ipc.readSettings().catch(() => ({ ...DEFAULT_SETTINGS })),
        ipc.listThemes().catch(() => [] as ThemeInfo[]),
        // A failure here means we can't confirm an editor, so assume none: hiding a
        // button that might have worked beats showing one that silently doesn't.
        ipc.editorAvailable().catch(() => false),
      ]);

      // A theme the user deleted by hand shouldn't leave the app pointing at
      // something that no longer exists.
      //
      // An unset theme resolves to `default.css` rather than to "no theme". That file is
      // the app's identity — the accent, heading markers, and emphasis colours — and it
      // ships selected. `tokens.css` inside the app still defines a complete palette, so
      // deleting `default.css` degrades to a plain but working look rather than to
      // nothing; that's the fallback, not the default.
      const stored =
        settings.theme !== null && themes.some((t) => t.name === settings.theme)
          ? settings.theme
          : null;
      const valid =
        stored ?? (themes.some((t) => t.name === DEFAULT_THEME) ? DEFAULT_THEME : null);

      // Clamped here as well as in Rust. Rust owns the file, but the settings object
      // also arrives from `mock.ts` in the browser dev loop, and a width that only
      // some builds sanitize is a difference that would surface as a bug report.
      const width =
        settings.contentWidth === null || settings.contentWidth === undefined
          ? null
          : clampContentWidth(settings.contentWidth);

      // Same treatment for the same reason. A hand-edited `"zoom": 5000` would render the
      // article unreadably large with no UI left to fix it from, since the chrome the
      // menu hangs off is unaffected by zoom but the document would be all anyone sees.
      const zoom =
        settings.zoom === null || settings.zoom === undefined
          ? null
          : clampZoom(settings.zoom);

      store.update((s) => ({
        ...s,
        settings: { ...settings, theme: valid, contentWidth: width, zoom },
        editorAvailable,
        themes,
      }));

      // Before the theme, deliberately. Both can set the width, and applying the
      // user's explicit choice last means a theme's `--mk-content-width` doesn't
      // override the value they dragged to.
      if (width !== null) applyContentWidth?.(width);
      // Same ordering argument: a theme may carry its own `--mk-zoom`, and the level the
      // user chose has to win.
      if (zoom !== null) applyZoom?.(zoom);

      if (valid !== null) await applyThemeByName(valid);
    },

    async setContentWidth(rem, options) {
      const width = rem === null ? null : clampContentWidth(rem);

      // Applied first, always. This runs per pointer-move during a drag, so the
      // visible width must not wait on a store notification or a disk write.
      applyContentWidth?.(width);

      store.update((s) =>
        s.settings.contentWidth === width
          ? s
          : { ...s, settings: { ...s.settings, contentWidth: width } },
      );

      // Skipped mid-drag: a write per frame would hammer the disk for values the
      // user is passing through rather than choosing.
      if (options?.persist === false) return;

      try {
        await ipc.writeSettings(store.state.settings);
      } catch (err) {
        // The width is already applied; failing to persist is worth reporting but
        // shouldn't snap the article back to a width the user just left.
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async setZoom(percent) {
      const zoom = percent === null ? null : clampZoom(percent);

      // Applied first, like the width — and unlike the width, this is *always* worth
      // persisting: zoom is set by discrete steps rather than dragged, so there are no
      // intermediate values the user is merely passing through.
      applyZoom?.(zoom);

      const changed = store.state.settings.zoom !== zoom;
      store.update((s) =>
        s.settings.zoom === zoom ? s : { ...s, settings: { ...s.settings, zoom } },
      );

      // Holding ⌘+ at the maximum repeats the keystroke, and each repeat clamps to the
      // same level. Writing settings on every one of those would be a disk write per
      // keyboard repeat for a value that didn't change.
      if (!changed) return;

      try {
        await ipc.writeSettings(store.state.settings);
      } catch (err) {
        // Same trade as the width and the theme: the user has already seen the result,
        // so reverting because a write failed is the worse surprise.
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }
    },

    async setTheme(name) {
      const exists = name === null || store.state.themes.some((t) => t.name === name);
      if (!exists) return;

      store.update((s) => ({ ...s, settings: { ...s.settings, theme: name } }));

      await applyThemeByName(name);

      try {
        await ipc.writeSettings(store.state.settings);
      } catch (err) {
        // The theme is already applied; failing to persist is worth reporting but
        // shouldn't revert what the user just chose.
        store.update((s) => ({ ...s, notice: asIpcError(err).message }));
      }

      await syncWatches();
    },

    notify(message) {
      store.update((s) => ({ ...s, notice: message }));
    },

    dismissNotice() {
      store.update((s) => (s.notice === null ? s : { ...s, notice: null }));
    },

    listen(events) {
      return events.subscribe({
        onDocumentChanged: (path) => void actions.reloadDocument(path),
        onDocumentRemoved: (path) => actions.handleDocumentRemoved(path),
        onFolderChanged: (path) => void actions.reloadFolder(path),
        onStylesheetChanged: () => void actions.reloadStylesheet(),
        onOpenRequested: (paths) => void actions.openPaths(paths),
        onMenuCommand: (id) => runMenuCommand?.(id),
      });
    },
  };

  return actions;
}

/** Falls back to something visible when the active document goes away. */
function firstAvailableDocument(roots: readonly Root[]): string | null {
  for (const root of roots) {
    if (root.kind === "file") return root.path;
    const candidate = defaultDocumentFor(root.tree);
    if (candidate) return candidate;
  }
  return null;
}

/** Re-exported so components can locate a node without importing tree.ts. */
export { findNode };
