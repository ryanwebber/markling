/**
 * Keeping the native menu bar's enabled states in step with the app.
 *
 * The menu lives in Rust (see `menu.rs`) but every `enabled` predicate lives in the
 * command registry, so something has to carry the answer across. This is that something,
 * and it's deliberately tiny: derive a map of `commandId -> enabled` from the registry,
 * and push it when it differs from what was pushed last.
 *
 * ## Why diffing matters
 *
 * The store notifies on every mutation — document text arriving, a scroll position
 * recorded, a notice dismissed. Pushing unconditionally would mean an IPC round-trip per
 * keystroke in the find bar, for a menu whose state changed on none of them. Comparing
 * against the last pushed map turns that into a call only when a menu item genuinely
 * becomes available or unavailable.
 *
 * Kept out of `mk-app` because it needs no DOM: this is a pure function of registry state
 * plus a memo, which is what makes it testable in node.
 */

import type { CommandRegistry } from "./commands.ts";

export interface MenuSyncDeps {
  commands: CommandRegistry;
  /** Push the map to the native layer. Injected so this stays DOM- and IPC-free. */
  apply(enabled: Record<string, boolean>): Promise<void> | void;
}

export interface MenuSync {
  /**
   * Recompute and push if anything changed.
   *
   * Returns true when a push happened, which is what lets a test distinguish "nothing to
   * do" from "pushed the same thing again".
   */
  sync(): boolean;
}

/**
 * Enabled state for every command that appears in the menu.
 *
 * Exported for testing: the map *is* the contract with Rust, so asserting on it directly
 * is more useful than asserting on the call.
 */
export function menuEnablement(commands: CommandRegistry): Record<string, boolean> {
  const enabled: Record<string, boolean> = {};

  // `all()` rather than `forSurface("menu")`, because that filters *by* enablement — it
  // returns only the currently-enabled ones, so a disabled item would silently vanish
  // from the map instead of being reported as false. That distinction is the whole point
  // here, and it's the kind of thing that reads as correct until you test it.
  for (const command of commands.all()) {
    if (!command.surfaces?.includes("menu")) continue;
    enabled[command.id] = commands.isEnabled(command.id);
  }

  return enabled;
}

export function createMenuSync(deps: MenuSyncDeps): MenuSync {
  const { commands, apply } = deps;

  // Null until the first sync, so the initial state is always pushed even if every item
  // happens to be enabled — Rust builds the menu with everything enabled, and a document
  // action must grey out before the user can reach for it.
  let previous: Record<string, boolean> | null = null;

  return {
    sync() {
      const next = menuEnablement(commands);
      if (previous !== null && sameMap(previous, next)) return false;

      previous = next;

      // The try/catch is load-bearing alongside the `.catch()`, and this ran without it
      // at first: `Promise.resolve(apply(next))` only wraps a value once `apply` has
      // *returned*, so a synchronous throw escapes before any rejection handler exists.
      // Since this is called from a store subscription, that would break every subsequent
      // notification — the app would stop re-rendering because a menu update failed.
      // Same trap the command registry documents for `run`.
      try {
        void Promise.resolve(apply(next)).catch((err) => {
          // A failed push leaves the menu showing a stale enabled state — worth
          // reporting, but not worth breaking the subscription that called us.
          console.error("[markling] could not update the menu:", err);
        });
      } catch (err) {
        console.error("[markling] could not update the menu:", err);
      }
      return true;
    },
  };
}

/** Shallow equality over two flat boolean maps. */
function sameMap(
  a: Record<string, boolean>,
  b: Record<string, boolean>,
): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => a[key] === b[key]);
}
