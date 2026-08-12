/**
 * Navigation history.
 *
 * Pure data, no store or IPC. Every way of reaching a document — sidebar click,
 * relative link, quick-open, back/forward — goes through one `navigate()` in
 * `session.ts` that uses these functions, so history can't end up inconsistent
 * depending on which entry point was used.
 *
 * Scroll positions are captured **on the way out** rather than on every scroll
 * event. Writing to the store on scroll would be its own performance problem, and
 * the only moment the position matters is when you leave a document.
 */

export interface HistoryEntry {
  path: string;
  scrollTop: number;
}

export interface History {
  entries: readonly HistoryEntry[];
  /** Index of the current entry, or -1 when empty. */
  index: number;
}

/** How many entries to keep. Beyond this, the oldest are dropped. */
const LIMIT = 50;

export function emptyHistory(): History {
  return { entries: [], index: -1 };
}

export function current(history: History): HistoryEntry | null {
  return history.entries[history.index] ?? null;
}

export function canGoBack(history: History): boolean {
  return history.index > 0;
}

export function canGoForward(history: History): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1;
}

/**
 * Push a new entry, truncating anything ahead of the current position.
 *
 * Truncation is standard browser behaviour: navigating somewhere new after going
 * back abandons the forward branch. Without it, "forward" would lead somewhere
 * you never actually visited from here.
 *
 * `scrollTop` is the position to record for the *outgoing* entry, since that's
 * the moment we know it.
 */
export function push(
  history: History,
  path: string,
  outgoingScrollTop = 0,
): History {
  // Re-navigating to the current path is a no-op rather than a duplicate entry —
  // otherwise a watcher reload or a re-click would stack identical entries and
  // back would appear broken.
  if (current(history)?.path === path) return history;

  const kept = history.entries.slice(0, history.index + 1).map((entry, i) =>
    i === history.index ? { ...entry, scrollTop: outgoingScrollTop } : entry,
  );

  const entries = [...kept, { path, scrollTop: 0 }];

  // Drop from the front when over the limit, keeping the index pointing at the
  // same entry.
  const overflow = Math.max(0, entries.length - LIMIT);
  return {
    entries: entries.slice(overflow),
    index: entries.length - overflow - 1,
  };
}

/** Step back one entry, recording where the outgoing document was scrolled to. */
export function back(history: History, outgoingScrollTop = 0): History {
  if (!canGoBack(history)) return history;
  return {
    entries: withScroll(history, outgoingScrollTop),
    index: history.index - 1,
  };
}

export function forward(history: History, outgoingScrollTop = 0): History {
  if (!canGoForward(history)) return history;
  return {
    entries: withScroll(history, outgoingScrollTop),
    index: history.index + 1,
  };
}

/**
 * Drop every entry for paths that are no longer open.
 *
 * Called when a root closes. Without it, back would navigate to a document that
 * has been evicted from the cache and re-read it from disk — or fail if the file
 * is gone.
 */
export function prune(
  history: History,
  isReachable: (path: string) => boolean,
): History {
  const currentPath = current(history)?.path;
  const entries = history.entries.filter((e) => isReachable(e.path));

  if (entries.length === history.entries.length) return history;
  if (entries.length === 0) return emptyHistory();

  // Keep pointing at the same document when it survived; otherwise land on the
  // most recent surviving entry.
  const index =
    currentPath !== undefined
      ? entries.findIndex((e) => e.path === currentPath)
      : -1;

  return { entries, index: index === -1 ? entries.length - 1 : index };
}

function withScroll(history: History, scrollTop: number): HistoryEntry[] {
  return history.entries.map((entry, i) =>
    i === history.index ? { ...entry, scrollTop } : entry,
  );
}
