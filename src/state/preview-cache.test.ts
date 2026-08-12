import { describe, expect, test, vi } from "vitest";

import { createPreviewCache } from "./preview-cache.ts";

/** A fetch that resolves when told, for testing in-flight behaviour. */
function deferredFetch() {
  const resolvers = new Map<string, (value: string) => void>();
  const fetch = vi.fn(
    (path: string) =>
      new Promise<string>((resolve) => {
        resolvers.set(path, resolve);
      }),
  );
  return {
    fetch,
    resolve(path: string, value: string) {
      resolvers.get(path)?.(value);
      resolvers.delete(path);
    },
  };
}

describe("get", () => {
  test("fetches on a miss and caches the result", async () => {
    const fetch = vi.fn(async (path: string) => `content of ${path}`);
    const cache = createPreviewCache({ fetch });

    expect(await cache.get("/a.md")).toBe("content of /a.md");
    expect(await cache.get("/a.md")).toBe("content of /a.md");
    expect(fetch).toHaveBeenCalledOnce();
  });

  test("deduplicates concurrent fetches for one path", async () => {
    // The reason this matters: a jittery pointer over one sidebar row would
    // otherwise fire a read per mousemove.
    const deferred = deferredFetch();
    const cache = createPreviewCache({ fetch: deferred.fetch });

    const first = cache.get("/a.md");
    const second = cache.get("/a.md");
    deferred.resolve("/a.md", "content");

    expect(await first).toBe("content");
    expect(await second).toBe("content");
    expect(deferred.fetch).toHaveBeenCalledOnce();
  });

  test("fetches different paths independently", async () => {
    const fetch = vi.fn(async (path: string) => path);
    const cache = createPreviewCache({ fetch });

    await Promise.all([cache.get("/a.md"), cache.get("/b.md")]);

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("a rejected fetch is not cached", async () => {
    // A transient failure must not poison the entry forever.
    let attempt = 0;
    const cache = createPreviewCache({
      fetch: async () => {
        attempt += 1;
        if (attempt === 1) throw new Error("boom");
        return "ok";
      },
    });

    await expect(cache.get("/a.md")).rejects.toThrow("boom");
    expect(await cache.get("/a.md")).toBe("ok");
  });

  test("a rejected fetch clears its in-flight entry", async () => {
    const cache = createPreviewCache({
      fetch: async () => {
        throw new Error("boom");
      },
    });

    await expect(cache.get("/a.md")).rejects.toThrow();
    expect(cache.size).toBe(0);
  });
});

describe("peek", () => {
  test("returns undefined without fetching", () => {
    const fetch = vi.fn(async () => "x");
    const cache = createPreviewCache({ fetch });

    expect(cache.peek("/a.md")).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("returns a cached value", async () => {
    const cache = createPreviewCache({ fetch: async () => "content" });
    await cache.get("/a.md");

    expect(cache.peek("/a.md")).toBe("content");
  });
});

describe("eviction", () => {
  test("drops the least recently used entry past capacity", async () => {
    const cache = createPreviewCache({
      fetch: async (path: string) => path,
      capacity: 2,
    });

    await cache.get("/a.md");
    await cache.get("/b.md");
    await cache.get("/c.md");

    expect(cache.peek("/a.md")).toBeUndefined();
    expect(cache.peek("/b.md")).toBe("/b.md");
    expect(cache.peek("/c.md")).toBe("/c.md");
  });

  test("reading an entry makes it recently used", async () => {
    const cache = createPreviewCache({
      fetch: async (path: string) => path,
      capacity: 2,
    });

    await cache.get("/a.md");
    await cache.get("/b.md");
    await cache.get("/a.md"); // refreshes /a.md
    await cache.get("/c.md"); // should evict /b.md

    expect(cache.peek("/a.md")).toBe("/a.md");
    expect(cache.peek("/b.md")).toBeUndefined();
  });

  test("peek also counts as a use", async () => {
    const cache = createPreviewCache({
      fetch: async (path: string) => path,
      capacity: 2,
    });

    await cache.get("/a.md");
    await cache.get("/b.md");
    cache.peek("/a.md");
    await cache.get("/c.md");

    expect(cache.peek("/a.md")).toBe("/a.md");
    expect(cache.peek("/b.md")).toBeUndefined();
  });

  test("size never exceeds capacity", async () => {
    const cache = createPreviewCache({
      fetch: async (path: string) => path,
      capacity: 3,
    });

    for (let i = 0; i < 20; i++) await cache.get(`/f${i}.md`);

    expect(cache.size).toBe(3);
  });
});

describe("invalidate", () => {
  test("forces a refetch", async () => {
    const fetch = vi.fn(async (path: string) => path);
    const cache = createPreviewCache({ fetch });

    await cache.get("/a.md");
    cache.invalidate("/a.md");
    await cache.get("/a.md");

    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test("an in-flight fetch invalidated mid-flight is not cached", async () => {
    // The watcher fired while we were reading, so the value in hand is already
    // stale — caching it would show old content after an edit.
    const deferred = deferredFetch();
    const cache = createPreviewCache({ fetch: deferred.fetch });

    const pending = cache.get("/a.md");
    cache.invalidate("/a.md");
    deferred.resolve("/a.md", "stale");
    await pending;

    expect(cache.peek("/a.md")).toBeUndefined();
  });

  test("invalidating an absent path is harmless", () => {
    const cache = createPreviewCache({ fetch: async () => "x" });
    expect(() => cache.invalidate("/nope.md")).not.toThrow();
  });

  test("does not affect other entries", async () => {
    const cache = createPreviewCache({ fetch: async (path: string) => path });
    await cache.get("/a.md");
    await cache.get("/b.md");

    cache.invalidate("/a.md");

    expect(cache.peek("/b.md")).toBe("/b.md");
  });
});

describe("clear", () => {
  test("empties the cache", async () => {
    const cache = createPreviewCache({ fetch: async (path: string) => path });
    await cache.get("/a.md");

    cache.clear();

    expect(cache.size).toBe(0);
    expect(cache.peek("/a.md")).toBeUndefined();
  });
});
