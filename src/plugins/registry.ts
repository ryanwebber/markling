/**
 * Plugin registry.
 *
 * Owns *which* plugin claims a piece of content, and nothing about the DOM. That split is
 * what makes the interesting part testable in node: fence-language lookup and delimiter
 * scanning are pure string work, and they're where the bugs live.
 *
 * Mounting, shadow roots, and sanitizing are `plugins/host.ts`.
 */

import type { ContentPlugin, PluginDelimiter } from "./types.ts";

/** A delimiter match found in a string, with the offsets needed to split the text node. */
export interface DelimiterHit {
  start: number;
  end: number;
  source: string;
  display: "block" | "inline";
  plugin: ContentPlugin;
}

export interface PluginRegistry {
  register(plugin: ContentPlugin): void;
  /** Every registered plugin, in registration order. */
  readonly plugins: readonly ContentPlugin[];
  /** The plugin claiming a fence language, or null. */
  forFence(language: string): ContentPlugin | null;
  /** True when any plugin claims delimiters, so the text walk can be skipped entirely. */
  readonly hasDelimiters: boolean;
  /**
   * Every distinct opener string, for cheap pre-filtering.
   *
   * Exposed so the host can reject a text node — or a whole article — with a string scan
   * before doing any DOM work. That check is the difference between ~5ms and ~73ms on a
   * large document with no matches, which is the case that has to stay free.
   */
  readonly delimiterOpeners: readonly string[];
  /** Every delimiter match in a string, non-overlapping and left to right. */
  findDelimiters(text: string): DelimiterHit[];
}

export function createPluginRegistry(): PluginRegistry {
  const plugins: ContentPlugin[] = [];
  const byFence = new Map<string, ContentPlugin>();
  const delimiters: { delimiter: PluginDelimiter; plugin: ContentPlugin }[] = [];

  // Deduped and cached rather than derived per call: the host checks these against every
  // text node in a document, so this must not allocate on the hot path.
  //
  // Only the *shortest* distinct openers are needed. `$$` starts with `$`, so a text node
  // containing `$$` is already caught by scanning for `$` — keeping both would double the
  // work of the pre-filter for no extra rejections.
  let openers: string[] = [];

  function recomputeOpeners(): void {
    const all = [...new Set(delimiters.map((d) => d.delimiter.open))];
    openers = all.filter(
      (opener) => !all.some((other) => other !== opener && opener.startsWith(other)),
    );
  }

  return {
    get plugins() {
      return plugins;
    },

    get hasDelimiters() {
      return delimiters.length > 0;
    },

    get delimiterOpeners() {
      return openers;
    },

    register(plugin) {
      // Re-registering the same id replaces nothing and is ignored: a duplicate would
      // otherwise render every match twice.
      if (plugins.some((p) => p.id === plugin.id)) return;
      plugins.push(plugin);

      for (const language of plugin.claim.fences ?? []) {
        // First registration wins, so a built-in can't be silently shadowed by a plugin
        // loaded later.
        if (!byFence.has(language)) byFence.set(language, plugin);
      }

      for (const delimiter of plugin.claim.delimiters ?? []) {
        delimiters.push({ delimiter, plugin });
      }

      // Longest opener first.
      //
      // `$$` and `$` are both LaTeX delimiters, and scanning in registration order would
      // let `$` claim the first character of `$$x$$` — matching `$` … `$` around an empty
      // string and leaving stray dollars in the text. Sorting by length makes the greedy
      // scan below correct without it needing to know about specific plugins.
      delimiters.sort((a, b) => b.delimiter.open.length - a.delimiter.open.length);
      recomputeOpeners();
    },

    forFence(language) {
      return byFence.get(language) ?? null;
    },

    findDelimiters(text) {
      const hits: DelimiterHit[] = [];
      let index = 0;

      while (index < text.length) {
        const hit = nextHit(text, index, delimiters);
        if (!hit) break;
        hits.push(hit);
        // Resume *after* the close, so delimiters can't overlap and a `$` inside a matched
        // span isn't reconsidered.
        index = hit.end;
      }

      return hits;
    },
  };
}

/** The earliest complete delimiter pair at or after `from`. */
function nextHit(
  text: string,
  from: number,
  delimiters: readonly { delimiter: PluginDelimiter; plugin: ContentPlugin }[],
): DelimiterHit | null {
  let best: DelimiterHit | null = null;

  for (const { delimiter, plugin } of delimiters) {
    const start = text.indexOf(delimiter.open, from);
    if (start === -1) continue;

    // An opener with no closer is not a match — it's a literal dollar sign in prose, which
    // must be left alone rather than swallowing the rest of the paragraph.
    const contentStart = start + delimiter.open.length;
    const closeAt = text.indexOf(delimiter.close, contentStart);
    if (closeAt === -1) continue;

    // Empty content (`$$` immediately followed by `$$`) is not worth rendering and would
    // hand an empty string to a parser.
    if (closeAt === contentStart) continue;

    const candidate: DelimiterHit = {
      start,
      end: closeAt + delimiter.close.length,
      source: text.slice(contentStart, closeAt),
      display: delimiter.display,
      plugin,
    };

    // Earliest wins; on a tie the longer opener wins, which the caller's sort guarantees by
    // presenting `$$` before `$`.
    if (!best || candidate.start < best.start) best = candidate;
  }

  return best;
}
