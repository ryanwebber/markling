import { describe, expect, test } from "vitest";

import {
  back,
  canGoBack,
  canGoForward,
  current,
  emptyHistory,
  forward,
  prune,
  push,
  type History,
} from "./history.ts";

/** Build a history by pushing paths in order. */
function historyOf(...paths: string[]): History {
  return paths.reduce((h, p) => push(h, p), emptyHistory());
}

describe("empty history", () => {
  test("has no current entry and cannot move", () => {
    const h = emptyHistory();
    expect(current(h)).toBeNull();
    expect(canGoBack(h)).toBe(false);
    expect(canGoForward(h)).toBe(false);
  });
});

describe("push", () => {
  test("adds an entry and makes it current", () => {
    const h = push(emptyHistory(), "/a.md");
    expect(current(h)?.path).toBe("/a.md");
    expect(h.index).toBe(0);
  });

  test("a single entry cannot go back", () => {
    // Back must be disabled for the first document, not silently no-op.
    expect(canGoBack(historyOf("/a.md"))).toBe(false);
  });

  test("two entries can go back but not forward", () => {
    const h = historyOf("/a.md", "/b.md");
    expect(canGoBack(h)).toBe(true);
    expect(canGoForward(h)).toBe(false);
  });

  test("re-pushing the current path is a no-op", () => {
    // A watcher hot-reload or a repeat click must not stack duplicate entries —
    // that would make one press of back appear to do nothing.
    const h = historyOf("/a.md");
    expect(push(h, "/a.md")).toBe(h);
  });

  test("records the outgoing scroll position on the entry being left", () => {
    let h = historyOf("/a.md");
    h = push(h, "/b.md", 250);
    expect(h.entries[0].scrollTop).toBe(250);
  });

  test("a new entry starts at the top", () => {
    const h = push(historyOf("/a.md"), "/b.md", 250);
    expect(current(h)?.scrollTop).toBe(0);
  });

  test("truncates the forward branch", () => {
    // Standard browser behaviour: going somewhere new after back abandons the
    // branch you'd otherwise go forward into.
    let h = historyOf("/a.md", "/b.md", "/c.md");
    h = back(h);
    h = back(h);
    h = push(h, "/d.md");

    expect(h.entries.map((e) => e.path)).toEqual(["/a.md", "/d.md"]);
    expect(canGoForward(h)).toBe(false);
  });

  test("caps the entry list, dropping the oldest", () => {
    let h = emptyHistory();
    for (let i = 0; i < 60; i++) h = push(h, `/f${i}.md`);

    expect(h.entries).toHaveLength(50);
    expect(h.entries[0].path).toBe("/f10.md");
    expect(current(h)?.path).toBe("/f59.md");
  });

  test("the index stays valid after overflow", () => {
    let h = emptyHistory();
    for (let i = 0; i < 60; i++) h = push(h, `/f${i}.md`);

    expect(h.index).toBe(h.entries.length - 1);
    expect(current(h)).not.toBeNull();
  });
});

describe("back and forward", () => {
  test("back moves to the previous entry", () => {
    const h = back(historyOf("/a.md", "/b.md"));
    expect(current(h)?.path).toBe("/a.md");
  });

  test("forward returns to where you were", () => {
    const h = forward(back(historyOf("/a.md", "/b.md")));
    expect(current(h)?.path).toBe("/b.md");
  });

  test("back at the start is a no-op", () => {
    const h = historyOf("/a.md");
    expect(back(h)).toBe(h);
  });

  test("forward at the end is a no-op", () => {
    const h = historyOf("/a.md", "/b.md");
    expect(forward(h)).toBe(h);
  });

  test("back records the outgoing scroll position", () => {
    const h = back(historyOf("/a.md", "/b.md"), 400);
    expect(h.entries[1].scrollTop).toBe(400);
  });

  test("forward restores the position captured on the way out", () => {
    // The end-to-end scroll behaviour: leave b.md at 400, come back to it there.
    let h = historyOf("/a.md", "/b.md");
    h = back(h, 400);
    h = forward(h);
    expect(current(h)?.scrollTop).toBe(400);
  });

  test("walking back through several entries preserves each position", () => {
    let h = historyOf("/a.md");
    h = push(h, "/b.md", 100);
    h = push(h, "/c.md", 200);

    h = back(h, 300);
    expect(current(h)?.scrollTop).toBe(200);

    h = back(h);
    expect(current(h)?.scrollTop).toBe(100);
  });
});

describe("prune", () => {
  test("drops entries for paths that are no longer reachable", () => {
    // Closing a root evicts its documents; history must not point at them.
    const h = historyOf("/a.md", "/b.md", "/c.md");
    const pruned = prune(h, (p) => p !== "/b.md");

    expect(pruned.entries.map((e) => e.path)).toEqual(["/a.md", "/c.md"]);
  });

  test("keeps pointing at the current document when it survives", () => {
    let h = historyOf("/a.md", "/b.md", "/c.md");
    h = back(h); // now on /b.md

    const pruned = prune(h, (p) => p !== "/a.md");

    expect(current(pruned)?.path).toBe("/b.md");
  });

  test("falls back to the most recent survivor when the current entry goes", () => {
    const h = historyOf("/a.md", "/b.md");
    const pruned = prune(h, (p) => p === "/a.md");

    expect(current(pruned)?.path).toBe("/a.md");
  });

  test("returns an empty history when nothing survives", () => {
    const pruned = prune(historyOf("/a.md"), () => false);

    expect(pruned.entries).toHaveLength(0);
    expect(pruned.index).toBe(-1);
    expect(current(pruned)).toBeNull();
  });

  test("is identity when everything survives", () => {
    // Avoids a pointless store update, which would cost a render pass.
    const h = historyOf("/a.md");
    expect(prune(h, () => true)).toBe(h);
  });

  test("preserves scroll positions of surviving entries", () => {
    let h = historyOf("/a.md");
    h = push(h, "/b.md", 150);

    const pruned = prune(h, () => true);

    expect(pruned.entries[0].scrollTop).toBe(150);
  });
});

describe("immutability", () => {
  test("push does not mutate the input", () => {
    const h = historyOf("/a.md");
    const before = h.entries.length;
    push(h, "/b.md");
    expect(h.entries).toHaveLength(before);
  });

  test("back does not mutate the input", () => {
    const h = historyOf("/a.md", "/b.md");
    back(h, 99);
    expect(h.entries[1].scrollTop).toBe(0);
    expect(h.index).toBe(1);
  });
});
