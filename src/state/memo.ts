/**
 * Single-slot memoization for selectors.
 *
 * The store replaces state immutably, so a selector that depends only on one
 * slice can be skipped entirely when that slice's *reference* is unchanged. One
 * slot is enough: selectors are called during a render pass with the current
 * state, so there's no alternating-argument pattern to thrash a cache of size 1.
 *
 * This is what makes `visibleRows` cheap. Without it the tree is rebuilt on every
 * notification — including ones that only touched document text — and every
 * consumer sees a new array of new objects, so nothing can skip a re-render.
 */

/** Memoize a single-argument function on the argument's identity. */
export function memoizeOn<A, R>(fn: (arg: A) => R): (arg: A) => R {
  let lastArg: A | typeof EMPTY = EMPTY;
  let lastResult: R;

  return (arg: A): R => {
    if (arg !== lastArg) {
      lastArg = arg;
      lastResult = fn(arg);
    }
    return lastResult;
  };
}

/**
 * Memoize a selector on a derived key, for when the selector reads a slice rather
 * than the whole state.
 *
 * `key` must be cheap and reference-comparable — pulling out one field of state,
 * typically. Anything that allocates would defeat the purpose.
 */
export function memoizeBy<S, K, R>(
  key: (state: S) => K,
  compute: (state: S) => R,
): (state: S) => R {
  let lastKey: K | typeof EMPTY = EMPTY;
  let lastResult: R;

  return (state: S): R => {
    const nextKey = key(state);
    if (nextKey !== lastKey) {
      lastKey = nextKey;
      lastResult = compute(state);
    }
    return lastResult;
  };
}

/** Distinct from every possible argument, including undefined and null. */
const EMPTY = Symbol("empty");
