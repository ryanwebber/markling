/**
 * Yield helpers.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, test, vi } from "vitest";

import { yieldToMain, yieldToPaint } from "./scheduling.ts";

describe("yieldToMain", () => {
  test("resolves", async () => {
    await expect(yieldToMain()).resolves.toBeUndefined();
  });

  test("breaks the microtask chain", async () => {
    // The point of yielding: a macrotask queued before it must run first. A
    // microtask-only yield would let the continuation jump the queue.
    const order: string[] = [];
    setTimeout(() => order.push("timer"), 0);

    await yieldToMain();
    order.push("after");

    expect(order).toEqual(["timer", "after"]);
  });

  test("prefers scheduler.yield when available", async () => {
    const original = (globalThis as Record<string, unknown>).scheduler;
    const spy = vi.fn(() => Promise.resolve());
    (globalThis as Record<string, unknown>).scheduler = { yield: spy };

    try {
      await yieldToMain();
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      (globalThis as Record<string, unknown>).scheduler = original;
    }
  });
});

describe("yieldToPaint", () => {
  test("resolves", async () => {
    await expect(yieldToPaint()).resolves.toBeUndefined();
  });

  test("waits for two animation frames", async () => {
    // One frame isn't enough: rAF callbacks run *before* the browser paints, so
    // resolving in the first frame would return before anything appeared. Waiting a
    // second frame means the first frame's paint has completed.
    const frames: number[] = [];
    const original = globalThis.requestAnimationFrame;

    let tick = 0;
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      frames.push(++tick);
      // Synchronous invocation is fine here; only the count is under test.
      queueMicrotask(() => cb(tick));
      return tick;
    }) as typeof globalThis.requestAnimationFrame;

    try {
      await yieldToPaint();
      expect(frames).toHaveLength(2);
    } finally {
      globalThis.requestAnimationFrame = original;
    }
  });

  test("falls back to a macrotask without requestAnimationFrame", async () => {
    // Node test environments have no rAF; breaking the microtask chain is still
    // enough there, since nothing paints anyway.
    const original = globalThis.requestAnimationFrame;
    // @ts-expect-error deliberately removing it
    globalThis.requestAnimationFrame = undefined;

    try {
      const order: string[] = [];
      setTimeout(() => order.push("timer"), 0);

      await yieldToPaint();
      order.push("after");

      expect(order).toEqual(["timer", "after"]);
    } finally {
      globalThis.requestAnimationFrame = original;
    }
  });
});
