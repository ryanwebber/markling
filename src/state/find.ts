/**
 * In-document find.
 *
 * Uses the **CSS Custom Highlight API** (`CSS.highlights`) rather than wrapping
 * matches in `<mark>` elements. That choice is load-bearing:
 *
 *   - No DOM mutation. Wrapping matches would rewrite the article Lit renders,
 *     so the next hot reload would either wipe the highlights or fight them.
 *   - Nothing to clean up. Clearing a highlight is dropping a registry entry, not
 *     unwrapping elements and rejoining split text nodes — the classic source of
 *     "find corrupted my document" bugs.
 *   - Ranges survive re-render invalidation cheaply: we rebuild from scratch.
 *
 * The trade is that a highlight can't be scrolled to directly, so the current
 * match's containing element is what we scroll into view.
 *
 * Pure logic where it can be: `findMatches` walks text and returns offsets, with
 * no DOM knowledge beyond a node list, so the matching rules are testable in node.
 */

/** Registry names. Two highlights so the current match can be styled distinctly. */
const ALL = "mk-find";
const CURRENT = "mk-find-current";

/** A match, as an offset span within a single text node. */
export interface TextMatch {
  node: Text;
  start: number;
  end: number;
}

export interface FindState {
  /** Total matches in the document. */
  count: number;
  /** Zero-based index of the current match, or -1 when there are none. */
  index: number;
}

export const EMPTY_FIND: FindState = { count: 0, index: -1 };

/**
 * Locate every occurrence of `query` across a list of text nodes.
 *
 * Case-insensitive, and deliberately literal rather than regex — a user typing
 * `(` into a find box means a parenthesis, not a capture group.
 *
 * Matches never span node boundaries. A phrase split across an inline element
 * (`the **bold** word`) won't be found as one match. That's a real limitation, but
 * spanning nodes requires reconstructing a document-wide text buffer with an
 * offset map, which is a lot of machinery for a case users rarely hit.
 */
export function findMatches(nodes: readonly Text[], query: string): TextMatch[] {
  if (query === "") return [];

  const needle = query.toLowerCase();
  const matches: TextMatch[] = [];

  for (const node of nodes) {
    const haystack = node.data.toLowerCase();
    let from = 0;

    for (;;) {
      const at = haystack.indexOf(needle, from);
      if (at === -1) break;
      matches.push({ node, start: at, end: at + needle.length });
      // Advance past this match so overlapping occurrences aren't double-counted
      // ("aa" in "aaa" is one match from index 0, then one from index 2 — not
      // three overlapping ones).
      from = at + needle.length;
    }
  }

  return matches;
}

/**
 * Collect the text nodes inside a root, skipping those that aren't visible text.
 *
 * `TreeWalker` rather than a recursive query: it's the built-in for exactly this,
 * and the filter runs during traversal instead of over a materialized list.
 */
export function collectTextNodes(root: Node): Text[] {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const text = node as Text;
      // Whitespace-only nodes between elements can't contain a match and would
      // otherwise pad the node list on every keystroke.
      if (text.data.trim() === "") return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });

  const nodes: Text[] = [];
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  return nodes;
}

/** True when the browser supports the Custom Highlight API. */
export function highlightsSupported(): boolean {
  return typeof CSS !== "undefined" && "highlights" in CSS;
}

/**
 * Owns the highlight registry entries and the current-match cursor.
 *
 * Stateful because find *is* stateful — a query plus a position within its
 * results — but the state is confined here rather than spread through the shell.
 */
export class FindController {
  #matches: TextMatch[] = [];
  #index = -1;
  #root: Element | null = null;

  /** Re-run the search. Returns the resulting count and position. */
  search(root: Element | null, query: string): FindState {
    this.#root = root;

    if (root === null || query === "") {
      this.clear();
      return EMPTY_FIND;
    }

    this.#matches = findMatches(collectTextNodes(root), query);
    // Reset to the first match: after a query change the previous position is
    // meaningless.
    this.#index = this.#matches.length > 0 ? 0 : -1;

    this.#paint();
    return this.state;
  }

  /** Move to the next match, wrapping. Wrapping is expected in a find box. */
  next(): FindState {
    if (this.#matches.length === 0) return EMPTY_FIND;
    this.#index = (this.#index + 1) % this.#matches.length;
    this.#paint();
    return this.state;
  }

  previous(): FindState {
    if (this.#matches.length === 0) return EMPTY_FIND;
    this.#index =
      (this.#index - 1 + this.#matches.length) % this.#matches.length;
    this.#paint();
    return this.state;
  }

  get state(): FindState {
    return { count: this.#matches.length, index: this.#index };
  }

  /** Drop all highlights. Safe to call repeatedly. */
  clear(): void {
    this.#matches = [];
    this.#index = -1;
    if (!highlightsSupported()) return;
    CSS.highlights.delete(ALL);
    CSS.highlights.delete(CURRENT);
  }

  /**
   * Re-run against the same query after the document re-renders.
   *
   * The stored ranges point at text nodes that no longer exist once Lit replaces
   * the article, so they must be rebuilt rather than reused.
   */
  refresh(query: string): FindState {
    const previousIndex = this.#index;
    const result = this.search(this.#root, query);

    // Try to hold position across a reload rather than jumping to the top.
    if (previousIndex > 0 && previousIndex < this.#matches.length) {
      this.#index = previousIndex;
      this.#paint();
      return this.state;
    }
    return result;
  }

  #paint(): void {
    if (!highlightsSupported()) return;

    const all = new Highlight();
    const current = new Highlight();

    this.#matches.forEach((match, i) => {
      const range = document.createRange();
      range.setStart(match.node, match.start);
      range.setEnd(match.node, match.end);
      // The current match goes only in its own highlight, so the two styles don't
      // both apply and blend.
      if (i === this.#index) current.add(range);
      else all.add(range);
    });

    CSS.highlights.set(ALL, all);
    CSS.highlights.set(CURRENT, current);

    this.#scrollToCurrent();
  }

  /**
   * Bring the current match into view.
   *
   * A highlight isn't an element, so there's nothing to call `scrollIntoView` on.
   * The match's parent element is the closest thing — imprecise for a long
   * paragraph, but correct for the overwhelmingly common case of a match inside a
   * normal-length block.
   */
  #scrollToCurrent(): void {
    const match = this.#matches[this.#index];
    if (!match) return;

    const element = match.node.parentElement;
    if (!element) return;

    element.scrollIntoView({ block: "center", behavior: "smooth" });
  }
}
