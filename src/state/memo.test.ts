import { describe, expect, test, vi } from "vitest";

import { memoizeBy, memoizeOn } from "./memo.ts";

describe("memoizeOn", () => {
  test("computes once for a repeated argument", () => {
    const compute = vi.fn((n: { v: number }) => n.v * 2);
    const memo = memoizeOn(compute);
    const arg = { v: 2 };

    expect(memo(arg)).toBe(4);
    expect(memo(arg)).toBe(4);
    expect(compute).toHaveBeenCalledOnce();
  });

  test("recomputes for a different argument identity", () => {
    const compute = vi.fn((n: { v: number }) => n.v * 2);
    const memo = memoizeOn(compute);

    memo({ v: 1 });
    memo({ v: 1 });

    // Equal by value but not by reference — the store replaces immutably, so
    // reference comparison is the correct and cheap test.
    expect(compute).toHaveBeenCalledTimes(2);
  });

  test("returns the identical result object across cache hits", () => {
    // What lets consumers skip re-rendering: the array reference is stable.
    const memo = memoizeOn((n: number[]) => n.map((x) => x + 1));
    const arg = [1, 2];

    expect(memo(arg)).toBe(memo(arg));
  });

  test("caches a falsy result rather than recomputing it", () => {
    const compute = vi.fn(() => 0);
    const memo = memoizeOn(compute);

    memo("k");
    memo("k");

    expect(compute).toHaveBeenCalledOnce();
  });

  test("treats undefined as a real argument", () => {
    // The sentinel must be distinct from every possible input, including
    // undefined — otherwise the first call with undefined never caches.
    const compute = vi.fn((_: undefined) => "x");
    const memo = memoizeOn(compute);

    memo(undefined);
    memo(undefined);

    expect(compute).toHaveBeenCalledOnce();
  });

  test("treats null as a real argument", () => {
    const compute = vi.fn((_: null) => "x");
    const memo = memoizeOn(compute);

    memo(null);
    memo(null);

    expect(compute).toHaveBeenCalledOnce();
  });

  test("alternating arguments recompute each time", () => {
    // Documents the single-slot limitation. Acceptable because selectors are
    // called with the current state during a render pass, not alternated.
    const compute = vi.fn((n: number) => n);
    const memo = memoizeOn(compute);

    memo(1);
    memo(2);
    memo(1);

    expect(compute).toHaveBeenCalledTimes(3);
  });

  test("instances are independent", () => {
    const a = memoizeOn(vi.fn((n: number) => n + 1));
    const b = memoizeOn(vi.fn((n: number) => n + 100));

    expect(a(1)).toBe(2);
    expect(b(1)).toBe(101);
  });
});

describe("memoizeBy", () => {
  test("skips recompute while the key is unchanged", () => {
    const compute = vi.fn((s: { roots: number[]; other: number }) => s.roots.length);
    const memo = memoizeBy((s: { roots: number[]; other: number }) => s.roots, compute);
    const roots = [1, 2];

    expect(memo({ roots, other: 1 })).toBe(2);
    // Same key, different state object — the point of keying on a slice.
    expect(memo({ roots, other: 999 })).toBe(2);
    expect(compute).toHaveBeenCalledOnce();
  });

  test("recomputes when the key changes", () => {
    const compute = vi.fn((s: { roots: number[] }) => s.roots.length);
    const memo = memoizeBy((s: { roots: number[] }) => s.roots, compute);

    memo({ roots: [1] });
    memo({ roots: [1, 2] });

    expect(compute).toHaveBeenCalledTimes(2);
  });

  test("computes on first call even when the key is undefined", () => {
    const compute = vi.fn(() => "result");
    const memo = memoizeBy(() => undefined, compute);

    expect(memo({})).toBe("result");
    expect(compute).toHaveBeenCalledOnce();
  });
});
