/**
 * A controllable `EventBridge`.
 *
 * The real bridge waits on the OS. Tests need to *cause* a file-change event at a
 * chosen moment, so this captures the handlers and exposes them as `emit`.
 *
 * `unsubscribed` is tracked because listener leaks are a real failure mode here:
 * `mk-app` subscribes per connect, and a leak only shows up as duplicated work
 * much later.
 */

import type { EventBridge, NativeEventHandlers } from "../bridge/events.ts";

export interface FakeEvents extends EventBridge {
  /** Trigger a native event. Throws if nothing has subscribed yet. */
  emit: NativeEventHandlers;
  readonly subscribeCount: number;
  readonly unsubscribed: boolean;
}

export function createFakeEvents(): FakeEvents {
  let handlers: NativeEventHandlers | null = null;
  let subscribeCount = 0;
  let unsubscribed = false;

  function require(): NativeEventHandlers {
    if (handlers === null) {
      throw new Error("emitted a native event before anything subscribed");
    }
    return handlers;
  }

  return {
    async subscribe(next) {
      handlers = next;
      subscribeCount += 1;
      unsubscribed = false;
      return () => {
        unsubscribed = true;
        handlers = null;
      };
    },

    get subscribeCount() {
      return subscribeCount;
    },

    get unsubscribed() {
      return unsubscribed;
    },

    emit: {
      onDocumentChanged: (path) => require().onDocumentChanged(path),
      onDocumentRemoved: (path) => require().onDocumentRemoved(path),
      onFolderChanged: (path) => require().onFolderChanged(path),
      onStylesheetChanged: () => require().onStylesheetChanged(),
      onOpenRequested: (paths) => require().onOpenRequested(paths),
      onMenuCommand: (id) => require().onMenuCommand(id),
    },
  };
}
