/**
 * Yielding to the browser.
 *
 * Two different needs, and using the wrong one is why navigation felt unresponsive:
 *
 *   - `yieldToMain` hands control back so pending input can be processed. Enough for
 *     keeping a long render interruptible.
 *   - `yieldToPaint` waits until the browser has actually *painted*. Necessary when a
 *     UI change must be visible before blocking work begins.
 *
 * The distinction matters because microtasks — `queueMicrotask`, promise
 * continuations, and therefore Lit's update cycle — all drain *before* the browser
 * paints. So committing a state change and then immediately doing 50ms of blocking
 * work means the DOM updated but the user never saw it: the sidebar highlight and the
 * loading skeleton both appeared only after the work they were meant to precede.
 */

/**
 * Hand control back to the event loop.
 *
 * `scheduler.yield()` is the purpose-built API and lets the browser prioritise
 * pending input; `setTimeout(0)` is the portable fallback. Neither guarantees a
 * paint — use `yieldToPaint` when that's what's needed.
 */
export async function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } })
    .scheduler;
  if (typeof scheduler?.yield === "function") return scheduler.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/**
 * Wait until the browser has painted.
 *
 * `requestAnimationFrame` fires *before* paint, so a single frame isn't enough — the
 * callback runs, then the browser paints. Waiting for a second frame means the first
 * one's paint has completed. A `setTimeout` inside the frame achieves the same thing
 * and is what most "after paint" helpers do; two frames is more predictable.
 *
 * Falls back to a macrotask where `requestAnimationFrame` doesn't exist (tests in a
 * node environment), which is enough to break the microtask chain even though nothing
 * paints there.
 */
export async function yieldToPaint(): Promise<void> {
  if (typeof requestAnimationFrame !== "function") {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  return new Promise((resolve) => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => resolve());
    });
  });
}
