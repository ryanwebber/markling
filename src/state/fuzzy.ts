/**
 * Fuzzy subsequence matching, for the quick-open palette.
 *
 * Hand-written rather than a dependency: the scoring rules *are* the feature, and
 * tuning them against a real file tree matters more than matching some library's
 * notion of relevance. It's also ~80 lines.
 *
 * The model is a subsequence match — every query character must appear in order,
 * not necessarily adjacently — with bonuses that push the matches a human would
 * pick to the top:
 *
 *   - consecutive runs beat scattered hits (`read` in `readme` over `re-a-d`)
 *   - word-boundary hits beat mid-word ones (`gs` matches `getting-started`)
 *   - filename hits beat path hits (typing `notes` shouldn't rank
 *     `notes/deep/other.md` above `notes.md`)
 *   - shorter candidates win ties, since they're more specific
 */

export interface FuzzyMatch<T> {
  item: T;
  score: number;
  /** Indices into the matched text, for highlighting. */
  positions: readonly number[];
}

/** Scoring weights, named so the tuning is legible rather than magic numbers. */
const SCORE = {
  /** Base value of any matched character. */
  match: 8,
  /** Added per character that directly follows the previous match. */
  consecutive: 10,
  /** Added when a match starts a word (after a separator, or a camelCase hump). */
  wordBoundary: 12,
  /** Added when the match starts at position 0. */
  start: 16,
  /** Subtracted per character skipped before the first match. */
  leadingPenalty: 1,
  /** Cap on the leading penalty, so a deep path isn't ruled out entirely. */
  maxLeadingPenalty: 12,
} as const;

const SEPARATORS = new Set(["/", "\\", "-", "_", ".", " "]);

function isWordStart(text: string, index: number): boolean {
  if (index === 0) return true;

  const previous = text[index - 1];
  if (SEPARATORS.has(previous)) return true;

  // A camelCase hump: lowercase (or digit) followed by uppercase.
  //
  // Both halves of that test matter. Checking only "current is uppercase" would
  // treat every letter of an all-caps name as a boundary — so `README` would look
  // like six words, and the boundary search would skip ahead of where the
  // character actually is. That produced a false non-match for any uppercase text.
  const current = text[index];
  const previousIsLower = previous === previous.toLowerCase() && previous !== previous.toUpperCase();
  const currentIsUpper = current !== current.toLowerCase() && current === current.toUpperCase();

  return previousIsLower && currentIsUpper;
}

/**
 * Score one candidate against a query.
 *
 * Returns null when the query isn't a subsequence of the text — callers treat that
 * as "not a result" rather than "score zero", so a non-match can't creep into
 * output through a sorting quirk.
 *
 * Greedy left-to-right rather than optimal: finding the best possible alignment is
 * exponential, and for filename-length strings the greedy pass with a word-boundary
 * preference is indistinguishable in practice.
 */
export function score(
  text: string,
  query: string,
): { score: number; positions: number[] } | null {
  if (query === "") return { score: 0, positions: [] };

  const haystack = text.toLowerCase();
  // Whitespace is dropped so "get start" behaves like "getstart".
  const needle = query.toLowerCase().replace(/\s+/g, "");
  if (needle === "") return { score: 0, positions: [] };

  const positions: number[] = [];
  let total = 0;
  let cursor = 0;
  let previousIndex = -1;

  for (let n = 0; n < needle.length; n++) {
    const char = needle[n];
    const first = haystack.indexOf(char, cursor);
    if (first === -1) return null;

    // Prefer a word-boundary occurrence over the first one found — for `gs`
    // against `getting-started`, the greedy `s` sits inside "getting" while the
    // `s` starting "started" is what the user means.
    //
    // Never taken when `first` continues the previous match: an unbroken run is
    // already the best possible alignment, and jumping away from it produced
    // nonsense — "them" against "theming.md" matched t-h-e then leapt to the `m`
    // in ".md", scoring a scattered match above the obvious contiguous one.
    const index =
      first === previousIndex + 1
        ? first
        : preferBoundary(haystack, text, needle, n, first);

    let charScore = SCORE.match;
    if (index === previousIndex + 1) charScore += SCORE.consecutive;
    if (isWordStart(text, index)) charScore += SCORE.wordBoundary;
    if (index === 0) charScore += SCORE.start;

    total += charScore;
    positions.push(index);
    previousIndex = index;
    cursor = index + 1;
  }

  // Penalise a match that starts deep into the string, but bound it: a genuine
  // hit late in a long path should still beat no hit at all.
  const leading = Math.min(positions[0] ?? 0, SCORE.maxLeadingPenalty);
  total -= leading * SCORE.leadingPenalty;

  return { score: total, positions };
}

/**
 * Upgrade a match position to a nearby word boundary, when the remainder of the
 * query still fits after it.
 *
 * Returns `first` unchanged when it's already a boundary, when nothing better is
 * within `BOUNDARY_LOOKAHEAD`, or when taking the upgrade would strand the rest of
 * the query.
 */
function preferBoundary(
  haystack: string,
  original: string,
  needle: string,
  position: number,
  first: number,
): number {
  if (isWordStart(original, first)) return first;

  const limit = Math.min(haystack.length, first + BOUNDARY_LOOKAHEAD);
  for (let i = first + 1; i < limit; i++) {
    if (haystack[i] !== needle[position]) continue;
    if (!isWordStart(original, i)) continue;
    // Only worth taking if what follows can still be matched.
    if (fits(haystack, needle, position + 1, i + 1)) return i;
  }
  return first;
}

/** Can `needle` from `position` still be found in `haystack` from `cursor`? */
function fits(
  haystack: string,
  needle: string,
  position: number,
  cursor: number,
): boolean {
  let at = cursor;
  for (let n = position; n < needle.length; n++) {
    at = haystack.indexOf(needle[n], at);
    if (at === -1) return false;
    at += 1;
  }
  return true;
}

/**
 * How far ahead to look for a better-aligned match.
 *
 * Long enough to cross a word ("getting" is 7), short enough that it can't leap
 * over the remainder of a filename.
 */
const BOUNDARY_LOOKAHEAD = 12;

export interface RankOptions<T> {
  /** The text a match is highlighted against — the filename, typically. */
  primary(item: T): string;
  /**
   * Secondary text, searched at a discount.
   *
   * Lets `guide/start` find `guide/getting-started.md` while keeping filename
   * matches ranked above path matches.
   */
  secondary?(item: T): string;
  /**
   * Tiebreak weight — lower sorts first among comparable scores.
   *
   * Used for directory depth, so `README.md` at the root beats
   * `a/b/c/README.md`. A *tiebreak* rather than part of the score: folding depth
   * into the score would let a shallow poor match outrank a deep excellent one,
   * which is worse than the problem it solves.
   */
  rankBy?(item: T): number;
  /**
   * Coarse group, sorted before everything else — lower first.
   *
   * Separate from `rankBy` because it must never be traded off: `rankBy` only breaks
   * ties between comparable scores, whereas a group boundary holds regardless of
   * score. The palette uses it to keep files and commands in blocks rather than
   * interleaved, which is what makes a mixed list scannable.
   */
  groupBy?(item: T): number;
  limit?: number;
}

/** Weight applied to a secondary-text match, so primary hits rank higher. */
const SECONDARY_WEIGHT = 0.4;

/**
 * How close two scores must be to count as a tie.
 *
 * Wide enough that the length penalty and a boundary bonus or two don't prevent
 * depth from deciding, narrow enough that a genuinely better match still wins.
 */
const TIE_WINDOW = 12;

/** Rank candidates against a query, best first. */
export function rank<T>(
  items: readonly T[],
  query: string,
  options: RankOptions<T>,
): FuzzyMatch<T>[] {
  const { primary, secondary, rankBy, groupBy, limit } = options;
  const trimmed = query.trim();

  // No query: group first, then order by the tiebreak within each group (shallowest
  // first) so opening the palette shows the most likely candidates rather than raw
  // tree order.
  if (trimmed === "") {
    const all = items.map((item) => ({ item, score: 0, positions: [] }));
    if (rankBy || groupBy) {
      all.sort(
        (a, b) =>
          (groupBy ? groupBy(a.item) - groupBy(b.item) : 0) ||
          (rankBy ? rankBy(a.item) - rankBy(b.item) : 0),
      );
    }
    return limit === undefined ? all : all.slice(0, limit);
  }

  const matches: FuzzyMatch<T>[] = [];

  for (const item of items) {
    const primaryText = primary(item);
    const direct = score(primaryText, trimmed);

    if (direct) {
      // Shorter candidates win ties: they're more specific to the query.
      matches.push({
        item,
        score: direct.score - primaryText.length * 0.1,
        positions: direct.positions,
      });
      continue;
    }

    if (!secondary) continue;

    const fallback = score(secondary(item), trimmed);
    if (fallback) {
      matches.push({
        item,
        score: fallback.score * SECONDARY_WEIGHT,
        // Positions index the secondary text, which isn't what gets highlighted,
        // so they're dropped rather than misapplied to the primary.
        positions: [],
      });
    }
  }

  // Deliberately *not* grouped. Once a query is typed, relevance is what the user is
  // asking about — forcing commands below every file would bury an exact command match
  // under a list of weak filename matches. Grouping applies only to the unfiltered
  // list, where there is no relevance signal to respect.
  matches.sort((a, b) => {
    const byScore = b.score - a.score;
    // Comparable scores defer to the tiebreak; clearly different ones don't.
    if (rankBy && Math.abs(byScore) < TIE_WINDOW) {
      const byRank = rankBy(a.item) - rankBy(b.item);
      if (byRank !== 0) return byRank;
    }
    return byScore;
  });

  return limit === undefined ? matches : matches.slice(0, limit);
}
