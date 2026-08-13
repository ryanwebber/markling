/**
 * Native menu enablement sync.
 *
 * The map is the contract with Rust, so these assert on the map rather than on the call
 * — a test that only checked "did we push" would pass while pushing the wrong thing.
 */
import { describe, expect, test } from "vitest";

import { createCommandRegistry, type CommandRegistry } from "./commands.ts";
import { createMenuSync, menuEnablement } from "./menu-sync.ts";
import { initialSession, type Session } from "./session.ts";

/** A registry over the given commands, with mutable state behind it. */
function setup(
  commands: Parameters<CommandRegistry["register"]>,
  state: Partial<Session> = {},
): { registry: CommandRegistry; setState(next: Partial<Session>): void } {
  let current: Session = { ...initialSession(), ...state };
  const registry = createCommandRegistry({ state: () => current });
  registry.register(...commands);
  return {
    registry,
    setState: (next) => {
      current = { ...current, ...next };
    },
  };
}

const noop = (): void => {};

describe("menuEnablement", () => {
  test("covers every command on the menu surface", () => {
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
      { id: "a.two", label: "Two", surfaces: ["menu", "palette"], run: noop },
    ] as never);

    expect(menuEnablement(registry)).toEqual({ "a.one": true, "a.two": true });
  });

  test("ignores commands that aren't in the menu", () => {
    // Pushing an id Rust doesn't know is harmless but pointless, and it makes the diff
    // noisier than the menu actually is.
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
      { id: "a.hidden", label: "Hidden", surfaces: ["palette"], run: noop },
      { id: "a.none", label: "None", run: noop },
    ] as never);

    expect(Object.keys(menuEnablement(registry))).toEqual(["a.one"]);
  });

  test("reports a disabled command as false rather than omitting it", () => {
    // The bug this pins: `forSurface` filters *by* enablement, so building the map from it
    // would drop disabled items entirely — and an id missing from the map is an id Rust
    // never updates, leaving the item enabled forever. That reads as correct until tested.
    const { registry } = setup([
      { id: "a.on", label: "On", surfaces: ["menu"], run: noop },
      {
        id: "a.off",
        label: "Off",
        surfaces: ["menu"],
        enabled: () => false,
        run: noop,
      },
    ] as never);

    expect(menuEnablement(registry)).toEqual({ "a.on": true, "a.off": false });
  });

  test("reads enablement from current state, not from registration time", () => {
    const { registry, setState } = setup([
      {
        id: "a.doc",
        label: "Doc",
        surfaces: ["menu"],
        enabled: ({ state }: { state: Session }) => state.activePath !== null,
        run: noop,
      },
    ] as never);

    expect(menuEnablement(registry)["a.doc"]).toBe(false);

    setState({ activePath: "/w/a.md" });

    expect(menuEnablement(registry)["a.doc"]).toBe(true);
  });

  test("is empty when nothing is on the menu", () => {
    const { registry } = setup([]);
    expect(menuEnablement(registry)).toEqual({});
  });
});

describe("createMenuSync", () => {
  test("pushes on the first sync", () => {
    // Rust builds every item enabled, so the initial state has to be pushed even if it
    // happens to be all-true — a document action must grey out before it can be reached.
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
    ] as never);
    const pushed: Record<string, boolean>[] = [];

    const sync = createMenuSync({
      commands: registry,
      apply: (enabled) => void pushed.push(enabled),
    });

    expect(sync.sync()).toBe(true);
    expect(pushed).toEqual([{ "a.one": true }]);
  });

  test("does not push again when nothing changed", () => {
    // The store notifies on every mutation — text arriving, a scroll recorded, a notice
    // dismissed. Without diffing this would be an IPC round-trip per keystroke in the find
    // bar, for a menu that changed on none of them.
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
    ] as never);
    const pushed: Record<string, boolean>[] = [];

    const sync = createMenuSync({
      commands: registry,
      apply: (enabled) => void pushed.push(enabled),
    });

    sync.sync();
    expect(sync.sync()).toBe(false);
    expect(sync.sync()).toBe(false);
    expect(pushed).toHaveLength(1);
  });

  test("pushes when a command's enablement flips", () => {
    const { registry, setState } = setup([
      {
        id: "a.doc",
        label: "Doc",
        surfaces: ["menu"],
        enabled: ({ state }: { state: Session }) => state.activePath !== null,
        run: noop,
      },
    ] as never);
    const pushed: Record<string, boolean>[] = [];

    const sync = createMenuSync({
      commands: registry,
      apply: (enabled) => void pushed.push(enabled),
    });

    sync.sync();
    setState({ activePath: "/w/a.md" });

    expect(sync.sync()).toBe(true);
    expect(pushed).toEqual([{ "a.doc": false }, { "a.doc": true }]);
  });

  test("pushes again when it flips back", () => {
    const { registry, setState } = setup([
      {
        id: "a.doc",
        label: "Doc",
        surfaces: ["menu"],
        enabled: ({ state }: { state: Session }) => state.activePath !== null,
        run: noop,
      },
    ] as never);
    const pushed: Record<string, boolean>[] = [];

    const sync = createMenuSync({
      commands: registry,
      apply: (enabled) => void pushed.push(enabled),
    });

    sync.sync();
    setState({ activePath: "/w/a.md" });
    sync.sync();
    setState({ activePath: null });

    expect(sync.sync()).toBe(true);
    expect(pushed).toHaveLength(3);
  });

  test("a failed push does not throw", () => {
    // This runs from a store subscription, so throwing would break every subsequent
    // notification — the app would stop re-rendering because a menu update failed.
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
    ] as never);

    const sync = createMenuSync({
      commands: registry,
      apply: () => Promise.reject(new Error("no menu")),
    });

    expect(() => sync.sync()).not.toThrow();
  });

  test("a synchronous throw in apply does not escape", () => {
    // `Promise.resolve(fn())` only catches a rejection — a synchronous throw happens
    // before the promise exists. Same trap the command registry documents.
    const { registry } = setup([
      { id: "a.one", label: "One", surfaces: ["menu"], run: noop },
    ] as never);

    const sync = createMenuSync({
      commands: registry,
      apply: () => {
        throw new Error("boom");
      },
    });

    expect(() => sync.sync()).not.toThrow();
  });
});
