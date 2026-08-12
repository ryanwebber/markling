import { describe, expect, test, vi } from "vitest";

import { createStore } from "./store.ts";

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe("Store", () => {
  test("exposes the initial state", () => {
    expect(createStore({ n: 1 }).state).toEqual({ n: 1 });
  });

  test("update replaces state and returns the new value", () => {
    const store = createStore({ n: 1 });
    expect(store.update((s) => ({ n: s.n + 1 }))).toEqual({ n: 2 });
    expect(store.state).toEqual({ n: 2 });
  });

  test("state is available synchronously, before notification", () => {
    // Actions read `store.state` immediately after updating, so this must hold
    // even though *subscribers* are deferred.
    const store = createStore({ n: 1 });
    store.update(() => ({ n: 5 }));
    expect(store.state.n).toBe(5);
  });

  test("notifies subscribers after a microtask", async () => {
    const store = createStore({ n: 1 });
    const listener = vi.fn();
    store.subscribe(listener);

    store.update(() => ({ n: 2 }));
    expect(listener).not.toHaveBeenCalled();

    await flush();
    expect(listener).toHaveBeenCalledExactlyOnceWith({ n: 2 });
  });

  test("coalesces a burst into one notification with the final state", async () => {
    // The reason batching exists: opening 20 files must produce one render pass,
    // not twenty.
    const store = createStore({ n: 0 });
    const listener = vi.fn();
    store.subscribe(listener);

    for (let i = 1; i <= 20; i++) store.update(() => ({ n: i }));

    await flush();
    expect(listener).toHaveBeenCalledExactlyOnceWith({ n: 20 });
  });

  test("skips notification when the updater returns the same reference", async () => {
    // Identity-returning updaters are a real pattern (`dismissNotice` when there
    // is no notice), and they must not cost a render.
    const store = createStore({ n: 1 });
    const listener = vi.fn();
    store.subscribe(listener);

    store.update((s) => s);

    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  test("unsubscribe stops delivery", async () => {
    const store = createStore({ n: 1 });
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    unsubscribe();
    store.update(() => ({ n: 2 }));

    await flush();
    expect(listener).not.toHaveBeenCalled();
  });

  test("a listener unsubscribing mid-notification does not break the others", async () => {
    // Lit components disconnect during a render pass, so this happens for real.
    // Store iterates a copy of the listener set to survive it.
    const store = createStore({ n: 1 });
    const calls: string[] = [];

    const unsubscribeB = store.subscribe(() => {
      calls.push("a");
      unsubscribeB();
    });
    store.subscribe(() => calls.push("c"));

    store.update(() => ({ n: 2 }));
    await flush();

    expect(calls).toEqual(["a", "c"]);
  });

  test("a listener subscribing mid-notification does not receive the current pass", async () => {
    const store = createStore({ n: 1 });
    const late = vi.fn();

    store.subscribe(() => store.subscribe(late));

    store.update(() => ({ n: 2 }));
    await flush();

    expect(late).not.toHaveBeenCalled();
  });

  test("supports multiple independent stores", () => {
    // Store is constructed, not a module singleton — this is what makes a second
    // window just a second store rather than a refactor.
    const a = createStore({ n: 1 });
    const b = createStore({ n: 1 });

    a.update(() => ({ n: 99 }));

    expect(a.state.n).toBe(99);
    expect(b.state.n).toBe(1);
  });
});
