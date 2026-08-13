/**
 * Typed event listeners — the only module that may import `@tauri-apps/api/event`.
 *
 * Payloads carry identity, not content: an event says *what* changed and the
 * frontend decides whether it still cares and re-fetches. So a stale event about
 * a closed file is a harmless no-op rather than a bug.
 */

import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";

/** Mirrors the `EVENT_*` constants in `src-tauri/src/lib.rs`. */
const EVENTS = {
  documentChanged: "markling://document-changed",
  documentRemoved: "markling://document-removed",
  folderChanged: "markling://folder-changed",
  stylesheetChanged: "markling://stylesheet-changed",
  openRequested: "markling://open-requested",
  menuCommand: "markling://menu-command",
} as const;

export interface NativeEventHandlers {
  onDocumentChanged(path: string): void;
  onDocumentRemoved(path: string): void;
  onFolderChanged(path: string): void;
  onStylesheetChanged(): void;
  onOpenRequested(paths: string[]): void;
  /**
   * A native menu item was chosen, carrying its command id.
   *
   * The menu is a surface onto the command registry rather than a parallel set of
   * actions, so the payload is an id and the frontend runs it — see `menu.rs`.
   */
  onMenuCommand(id: string): void;
}

export interface EventBridge {
  /** Registers all listeners. Resolves once they're live. */
  subscribe(handlers: NativeEventHandlers): Promise<UnlistenFn>;
}

export function createTauriEvents(): EventBridge {
  return {
    async subscribe(handlers) {
      const unlisteners = await Promise.all([
        listen<{ path: string }>(EVENTS.documentChanged, (e) =>
          handlers.onDocumentChanged(e.payload.path),
        ),
        listen<{ path: string }>(EVENTS.documentRemoved, (e) =>
          handlers.onDocumentRemoved(e.payload.path),
        ),
        listen<{ path: string }>(EVENTS.folderChanged, (e) =>
          handlers.onFolderChanged(e.payload.path),
        ),
        listen<null>(EVENTS.stylesheetChanged, () => handlers.onStylesheetChanged()),
        listen<{ paths: string[] }>(EVENTS.openRequested, (e) =>
          handlers.onOpenRequested(e.payload.paths),
        ),
        // The payload is the bare id, not an object: `emit` serializes a `&str` as a
        // JSON string.
        listen<string>(EVENTS.menuCommand, (e) => handlers.onMenuCommand(e.payload)),

        // Tauri's own drag-drop event. Only the `drop` phase interests us;
        // `over`/`enter` drive hover affordances the shell handles itself.
        getCurrentWebview().onDragDropEvent((event) => {
          if (event.payload.type === "drop") {
            handlers.onOpenRequested(event.payload.paths);
          }
        }),
      ]);

      return () => unlisteners.forEach((un) => un());
    },
  };
}
