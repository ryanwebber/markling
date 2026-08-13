/**
 * Heading slugs, for in-document anchor links.
 *
 * `marked` stopped emitting heading ids in v5 (they moved to a separate
 * `marked-gfm-heading-id` plugin), so `# A Section` renders as a bare `<h2>` and
 * `[jump](#a-section)` has nothing to land on. We generate them ourselves rather
 * than take the dependency: the rules are short, and owning them means link
 * behaviour is predictable rather than tracking an upstream slug algorithm.
 *
 * Follows GitHub's conventions closely enough that links copied from a README
 * behave as expected: lowercase, spaces to dashes, punctuation dropped.
 */

/**
 * Prefix DOMPurify's `SANITIZE_NAMED_PROPS` adds to every `id`.
 *
 * That flag prevents `<a name="body">` from clobbering `document.body`, which is
 * worth keeping for untrusted markdown. The cost is that ids in the DOM don't
 * match the hrefs pointing at them, so link resolution has to apply the same
 * prefix. Exported so both sides read from one definition.
 */
export const ID_PREFIX = "user-content-";

/**
 * Convert heading text into a URL fragment.
 *
 * Deliberately operates on rendered *text*, not markdown source — a heading like
 * `## The \`render\` method` should slug from "The render method", not from the
 * backticks.
 */
export function slugify(text: string): string {
  return (
    decodeEntities(text)
      .trim()
      .toLowerCase()
      // Strip anything that isn't a word character, space, or dash. Unicode-aware
      // so non-Latin headings produce usable slugs instead of empty strings.
      .replace(/[^\p{L}\p{N}\s-]/gu, "")
      .replace(/\s+/g, "-")
      // Collapse runs introduced by dropped punctuation ("a -- b" -> "a-b").
      .replace(/-{2,}/g, "-")
      .replace(/^-+|-+$/g, "")
  );
}

/**
 * Decode the HTML entities `marked` emits.
 *
 * Load-bearing: `marked` escapes `'` to `&#39;`, and slugging that literally
 * leaves the digits behind — "What's new" would slug to `what39s-new`. Only the
 * handful of entities markdown rendering produces need handling.
 */
function decodeEntities(text: string): string {
  return text
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    // Ampersand last, so a double-escaped entity isn't decoded twice.
    .replace(/&amp;/g, "&");
}

/**
 * Assigns unique slugs across one document.
 *
 * Duplicate headings are common ("## Notes" in several sections), and duplicate
 * ids would make every link jump to the first one. Suffixes collisions the way
 * GitHub does: `notes`, `notes-1`, `notes-2`.
 */
export function createSlugger(): (text: string) => string {
  const seen = new Map<string, number>();

  return (text: string): string => {
    // A heading of only punctuation or emoji slugs to nothing; fall back so it
    // still gets a stable, linkable id.
    const base = slugify(text) || "section";

    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);

    return count === 0 ? base : `${base}-${count}`;
  };
}

/**
 * Resolve an href fragment to the id actually present in the DOM.
 *
 * Applies `ID_PREFIX`, and tolerates an href that already carries it (a document
 * author may have written the prefixed form by hand).
 */
export function elementIdForFragment(fragment: string): string {
  const decoded = safeDecode(fragment);
  return decoded.startsWith(ID_PREFIX) ? decoded : `${ID_PREFIX}${decoded}`;
}

/**
 * Percent-decode without throwing.
 *
 * `decodeURIComponent` throws on a malformed sequence, and a stray `%` in a
 * heading shouldn't break navigation.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Scroll a heading into view by its element id.
 *
 * Takes an id rather than an href fragment, because its two callers have ids: link
 * clicks resolve theirs through `elementIdForFragment`, and the outline reads them
 * straight off the DOM. Shared so "how a jump behaves" is defined once — otherwise
 * clicking a heading in the jump list and clicking a link to it would animate
 * differently.
 */
export function scrollToElementId(id: string): void {
  if (id === "") return;

  const target = document.getElementById(id);
  if (!target) return;

  target.scrollIntoView({ behavior: "smooth", block: "start" });
}
