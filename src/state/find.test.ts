/**
 * In-document find.
 *
 * @vitest-environment jsdom
 */
import { describe, expect, test } from "vitest";

import { collectTextNodes, findMatches, FindController } from "./find.ts";

/** Build a detached element from HTML, for walking. */
function fragment(html: string): HTMLElement {
  const host = document.createElement("div");
  host.innerHTML = html;
  return host;
}

/** Text nodes of an HTML string, in document order. */
function textNodes(html: string) {
  return collectTextNodes(fragment(html));
}

describe("collectTextNodes", () => {
  test("collects text in document order", () => {
    const nodes = textNodes("<p>one</p><p>two</p>");
    expect(nodes.map((n) => n.data)).toEqual(["one", "two"]);
  });

  test("descends into nested elements", () => {
    const nodes = textNodes("<p>a <strong>b</strong> c</p>");
    expect(nodes.map((n) => n.data)).toEqual(["a ", "b", " c"]);
  });

  test("skips whitespace-only nodes", () => {
    // Formatting whitespace between elements can't hold a match and would pad the
    // node list on every keystroke.
    const nodes = textNodes("<p>a</p>\n  \n<p>b</p>");
    expect(nodes.map((n) => n.data)).toEqual(["a", "b"]);
  });

  test("returns nothing for an empty root", () => {
    expect(textNodes("")).toHaveLength(0);
  });
});

describe("findMatches", () => {
  test("finds a single occurrence", () => {
    const nodes = textNodes("<p>hello world</p>");
    const matches = findMatches(nodes, "world");
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ start: 6, end: 11 });
  });

  test("finds several occurrences in one node", () => {
    const matches = findMatches(textNodes("<p>aa bb aa</p>"), "aa");
    expect(matches.map((m) => m.start)).toEqual([0, 6]);
  });

  test("finds occurrences across nodes", () => {
    const matches = findMatches(textNodes("<p>cat</p><p>cat</p>"), "cat");
    expect(matches).toHaveLength(2);
  });

  test("is case-insensitive", () => {
    expect(findMatches(textNodes("<p>Hello</p>"), "hello")).toHaveLength(1);
    expect(findMatches(textNodes("<p>hello</p>"), "HELLO")).toHaveLength(1);
  });

  test("treats the query literally, not as a regex", () => {
    // A user typing `(` means a parenthesis. Regex interpretation would either
        // throw on unbalanced input or match the wrong thing.
    expect(findMatches(textNodes("<p>a(b)c</p>"), "(b)")).toHaveLength(1);
    expect(findMatches(textNodes("<p>aaa</p>"), "a.a")).toHaveLength(0);
  });

  test("does not double-count overlapping occurrences", () => {
    // "aa" in "aaa" is one match at 0 and nothing after, not two overlapping.
    const matches = findMatches(textNodes("<p>aaa</p>"), "aa");
    expect(matches).toHaveLength(1);
    expect(matches[0].start).toBe(0);
  });

  test("an empty query matches nothing", () => {
    // Rather than matching at every position, which would report a nonsense count.
    expect(findMatches(textNodes("<p>anything</p>"), "")).toHaveLength(0);
  });

  test("does not match across node boundaries", () => {
    // A documented limitation: `the **bold** word` is three text nodes, so a
    // phrase spanning the bold run isn't found. Pinned so the behaviour is
    // explicit rather than a surprise.
    const nodes = textNodes("<p>hel<strong>lo</strong></p>");
    expect(findMatches(nodes, "hello")).toHaveLength(0);
  });

  test("reports the node each match belongs to", () => {
    const nodes = textNodes("<p>one</p><p>two</p>");
    const matches = findMatches(nodes, "two");
    expect(matches[0].node).toBe(nodes[1]);
  });
});

describe("FindController", () => {
  test("reports a count and starts at the first match", () => {
    const root = fragment("<p>cat cat cat</p>");
    const controller = new FindController();

    expect(controller.search(root, "cat")).toEqual({ count: 3, index: 0 });
  });

  test("reports no matches for a query that misses", () => {
    const controller = new FindController();
    expect(controller.search(fragment("<p>cat</p>"), "dog")).toEqual({
      count: 0,
      index: -1,
    });
  });

  test("an empty query clears rather than matching everything", () => {
    const controller = new FindController();
    expect(controller.search(fragment("<p>cat</p>"), "")).toEqual({
      count: 0,
      index: -1,
    });
  });

  test("a null root is handled", () => {
    // The article may not be mounted yet when find opens.
    const controller = new FindController();
    expect(controller.search(null, "cat")).toEqual({ count: 0, index: -1 });
  });

  test("next advances through matches", () => {
    const controller = new FindController();
    controller.search(fragment("<p>a a a</p>"), "a");

    expect(controller.next().index).toBe(1);
    expect(controller.next().index).toBe(2);
  });

  test("next wraps at the end", () => {
    // Expected in a find box: cycling is how you confirm you've seen them all.
    const controller = new FindController();
    controller.search(fragment("<p>a a</p>"), "a");

    controller.next();
    expect(controller.next().index).toBe(0);
  });

  test("previous wraps at the start", () => {
    const controller = new FindController();
    controller.search(fragment("<p>a a</p>"), "a");

    expect(controller.previous().index).toBe(1);
  });

  test("next with no matches is a no-op", () => {
    const controller = new FindController();
    controller.search(fragment("<p>cat</p>"), "dog");

    expect(controller.next()).toEqual({ count: 0, index: -1 });
  });

  test("a new query resets to the first match", () => {
    // The previous position means nothing against a different result set.
    const controller = new FindController();
    const root = fragment("<p>cat cat</p><p>dog</p>");

    controller.search(root, "cat");
    controller.next();

    expect(controller.search(root, "dog").index).toBe(0);
  });

  test("clear resets state", () => {
    const controller = new FindController();
    controller.search(fragment("<p>cat</p>"), "cat");

    controller.clear();

    expect(controller.state).toEqual({ count: 0, index: -1 });
  });

  test("clear is safe to call repeatedly", () => {
    const controller = new FindController();
    expect(() => {
      controller.clear();
      controller.clear();
    }).not.toThrow();
  });

  test("refresh re-finds against the same root", () => {
    // Ranges point at text nodes that no longer exist once Lit replaces the
    // article on hot reload, so they must be rebuilt rather than reused.
    const controller = new FindController();
    const root = fragment("<p>cat cat</p>");
    controller.search(root, "cat");

    root.innerHTML = "<p>cat cat cat</p>";

    expect(controller.refresh("cat").count).toBe(3);
  });

  test("refresh holds position when it still exists", () => {
    const controller = new FindController();
    const root = fragment("<p>a a a</p>");
    controller.search(root, "a");
    controller.next();
    controller.next();

    expect(controller.refresh("a").index).toBe(2);
  });

  test("refresh falls back to the first match when the position is gone", () => {
    const controller = new FindController();
    const root = fragment("<p>a a a</p>");
    controller.search(root, "a");
    controller.next();
    controller.next();

    root.innerHTML = "<p>a</p>";

    expect(controller.refresh("a").index).toBe(0);
  });
});
