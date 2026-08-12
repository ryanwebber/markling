/**
 * A bounded preview cache.
 *
 * Hover previews fire on pointer movement, so without a cache the disk gets
 * hammered as the cursor crosses a sidebar. Two guards make that safe:
 *   - a fetch is deduplicated while in flight, so a jittery pointer over one row
 *     produces one read, not a dozen
 *   - entries are evicted least-recently-used, so a long session over a large
 *     folder doesn't grow without bound
 *
 * Invalidated by the watcher's `document-changed`, so a preview never shows stale
 * content after an edit.
 *
 * Deliberately generic over the fetch function: no IPC dependency, so this is
 * testable in node and reusable for anything else keyed by path.
 */

export interface PreviewCacheOptions<T> {
  fetch(path: string): Promise<T>;
  /** Entries retained before the least-recently-used is dropped. */
  capacity?: number;
}

export interface PreviewCache<T> {
  /** Cached value, or undefined if not loaded. Never triggers a fetch. */
  peek(path: string): T | undefined;
  /** Cached value, fetching if absent. Concurrent calls share one fetch. */
  get(path: string): Promise<T>;
  invalidate(path: string): void;
  clear(): void;
  readonly size: number;
}

const DEFAULT_CAPACITY = 50;

export function createPreviewCache<T>(
  options: PreviewCacheOptions<T>,
): PreviewCache<T> {
  const capacity = options.capacity ?? DEFAULT_CAPACITY;
  // Map preserves insertion order, which is all an LRU needs: re-inserting on
  // read moves an entry to the end, so the first entry is always the oldest.
  const entries = new Map<string, T>();
  const inFlight = new Map<string, Promise<T>>();

  function touch(path: string, value: T): void {
    entries.delete(path);
    entries.set(path, value);
    if (entries.size > capacity) {
      const oldest = entries.keys().next();
      if (!oldest.done) entries.delete(oldest.value);
    }
  }

  return {
    peek(path) {
      const value = entries.get(path);
      if (value !== undefined) touch(path, value);
      return value;
    },

    async get(path) {
      const cached = entries.get(path);
      if (cached !== undefined) {
        touch(path, cached);
        return cached;
      }

      const pending = inFlight.get(path);
      if (pending) return pending;

      const promise = options
        .fetch(path)
        .then((value) => {
          // Only cache if still wanted: `invalidate` during the fetch clears the
          // in-flight entry, and caching afterwards would resurrect stale data.
          if (inFlight.get(path) === promise) touch(path, value);
          return value;
        })
        .finally(() => {
          if (inFlight.get(path) === promise) inFlight.delete(path);
        });

      inFlight.set(path, promise);
      return promise;
    },

    invalidate(path) {
      entries.delete(path);
      // Dropping the in-flight entry means a fetch already running won't be
      // cached — correct, since it started before the change.
      inFlight.delete(path);
    },

    clear() {
      entries.clear();
      inFlight.clear();
    },

    get size() {
      return entries.size;
    },
  };
}
