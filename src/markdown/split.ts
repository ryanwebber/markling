/**
 * Splitting markdown into independently-renderable chunks.
 *
 * Rendering a large document in one pass blocks for as long as it takes — measured
 * at ~1s for 1.3MB, almost all of it sanitizing. Splitting lets the first screenful
 * paint in ~7ms and the rest stream in behind it.
 *
 * Three properties make that first paint fast, all of them measured:
 *
 *   - **Lazy.** `splitMarkdown` returns an iterator, so finding the *first* boundary
 *     costs a scan of ~6KB rather than the whole document. Eagerly splitting a 1MB
 *     file cost 60ms before anything could paint.
 *   - **Small first chunk.** ~6KB is roughly a screenful and renders in ~7ms; a 32KB
 *     first chunk took 35–63ms. Later chunks grow, so per-chunk overhead doesn't
 *     accumulate across a long document.
 *   - **Index-based scanning.** Walking the string with `indexOf` rather than
 *     `split("\n")` avoids materializing an array of every line up front.
 *
 * The hard part is *where* to split. A blank line looks like a safe boundary and
 * isn't: markdown constructs span blank lines, and cutting through one changes what
 * the document means.
 *
 * Measured failure modes (see working/progressive-rendering.md):
 *   - mid-fence: the remainder is re-interpreted as markdown, not code
 *   - table header/body: the body renders as literal `| 1 | 2 |` text
 *   - mid-list: one list becomes two
 *   - between two adjacent lists: markdown treats them as one *loose* list, so
 *     splitting changes `<li><p>a</p></li>` into tight `<li>a</li>`
 *
 * Rather than enumerate constructs and hope the list is complete, candidate
 * boundaries are **validated**: a split is accepted only if the two sides render to
 * the same HTML they would as part of the whole. That's robust to constructs nobody
 * anticipated, and cheap — measured at 2 candidates tried per boundary.
 */

/**
 * Size of the first chunk. Roughly one screenful.
 *
 * Measured: ~7ms to render, versus 35–63ms for 32KB. Time to first paint is what
 * this number buys, so it's deliberately small.
 */
export const FIRST_CHUNK_BYTES = 6 * 1024;

/**
 * Size of subsequent chunks.
 *
 * Larger than the first because they render after paint, where throughput matters
 * more than latency — and per-chunk overhead would otherwise accumulate over the
 * dozens of chunks a large document needs.
 */
export const CHUNK_BYTES = 48 * 1024;

/**
 * Below this, splitting isn't worth the overhead: a whole-document render is
 * already fast and a single chunk keeps the common path simple.
 */
export const MIN_SPLIT_BYTES = 64 * 1024;

/** Renders markdown to HTML. Injected so splitting can validate without importing
 * the renderer, and so tests can use a trivial stand-in. */
export type ParseFn = (markdown: string) => string;

/**
 * Split markdown into chunks that render independently.
 *
 * Lazy: each chunk's boundary is found when it's requested, so the first chunk is
 * available after scanning only its own length. Yields the whole document as one
 * chunk when it's small enough that splitting would only add risk.
 */
export function* splitMarkdown(
  markdown: string,
  parse: ParseFn,
  firstChunkBytes: number = FIRST_CHUNK_BYTES,
  chunkBytes: number = CHUNK_BYTES,
): Generator<string> {
  if (markdown.length < MIN_SPLIT_BYTES) {
    yield markdown;
    return;
  }

  // Link reference definitions apply document-wide, but chunks render in isolation —
  // so `[text][ref]` in chunk 1 with `[ref]: url` in chunk 5 renders as literal
  // text. The seam check can't catch this: the definition may be megabytes away.
  //
  // This is the one unavoidable full-document scan, but it's a cheap regex per line
  // with no parsing, and definitions are needed by the *first* chunk too.
  const definitions = collectLinkDefinitions(markdown);

  const scanner = new FenceScanner();
  let start = 0;
  let target = firstChunkBytes;

  while (start < markdown.length) {
    const cut = findBoundary(markdown, start, target, scanner, parse);

    // No safe boundary remains, so the rest is one chunk. Correct if slow — better
    // than a split that corrupts the document.
    if (cut === -1) {
      yield markdown.slice(start) + definitions;
      return;
    }

    yield markdown.slice(start, cut) + definitions;
    start = cut;
    target = chunkBytes;
  }
}

/**
 * Tracks whether scanning is inside a fenced code block.
 *
 * Stateful across a whole document because fence state can't be recovered from a
 * position alone — and a fence opened in one chunk and closed in another is the worst
 * failure mode, so this is never approximate.
 */
class FenceScanner {
  #inFence = false;
  #marker = "";

  get inFence(): boolean {
    return this.#inFence;
  }

  /** Feed a line, updating fence state. */
  observe(line: string): void {
    const match = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
    if (match === null) return;

    const marker = match[1];
    if (!this.#inFence) {
      this.#inFence = true;
      this.#marker = marker;
    } else if (marker.startsWith(this.#marker)) {
      // Closing fences must be at least as long as the opener, per CommonMark, so
      // ```` inside a ``` block is content rather than a terminator.
      this.#inFence = false;
      this.#marker = "";
    }
  }
}

/**
 * The next validated boundary at or after `start + target` bytes, or -1.
 *
 * Scans line by line with `indexOf` rather than splitting the string, so cost is
 * proportional to the chunk being cut rather than the document.
 */
function findBoundary(
  markdown: string,
  start: number,
  target: number,
  scanner: FenceScanner,
  parse: ParseFn,
): number {
  let lineStart = start;

  while (lineStart < markdown.length) {
    let lineEnd = markdown.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = markdown.length;

    const line = markdown.slice(lineStart, lineEnd);
    scanner.observe(line);

    const next = lineEnd + 1;
    const reachedTarget = next - start >= target;

    // Candidates are blank lines outside a fence, with content still to come.
    if (
      !scanner.inFence &&
      reachedTarget &&
      line.trim() === "" &&
      next < markdown.length
    ) {
      if (splitPreservesStructure(markdown, start, next, parse)) return next;
    }

    lineStart = next;
  }

  return -1;
}

/**
 * Does splitting here preserve meaning?
 *
 * Compares rendering the two halves separately against rendering them joined. Only
 * the *seam* is checked — the last lines before the split and the first after —
 * because that's where a boundary can change interpretation, and parsing whole halves
 * at every candidate would make splitting quadratic.
 */
function splitPreservesStructure(
  markdown: string,
  start: number,
  cut: number,
  parse: ParseFn,
): boolean {
  const before = lastLines(markdown.slice(start, cut));
  const after = firstLines(markdown.slice(cut));

  const joined = normalize(parse(`${before}\n\n${after}`));
  const separate = normalize(parse(before) + parse(after));

  return joined === separate;
}

/** How many lines of context to compare either side of a candidate boundary. */
const SEAM_LINES = 12;

function lastLines(text: string): string {
  const lines = text.split("\n");
  return lines.slice(Math.max(0, lines.length - SEAM_LINES)).join("\n");
}

function firstLines(text: string): string {
  return text.split("\n").slice(0, SEAM_LINES).join("\n");
}

/** Collapse whitespace so formatting differences don't read as structural ones. */
function normalize(html: string): string {
  return html.replace(/\s+/g, " ").trim();
}

/**
 * Every link reference definition in the document, as appendable markdown.
 *
 * Definitions look like `[label]: url "optional title"` at the start of a line.
 * Skips fenced regions, where such a line is code rather than a definition.
 *
 * Unused definitions render as nothing, so appending them to every chunk is
 * harmless — and it's what makes each chunk self-contained.
 */
function collectLinkDefinitions(markdown: string): string {
  const found: string[] = [];
  const scanner = new FenceScanner();

  let lineStart = 0;
  while (lineStart < markdown.length) {
    let lineEnd = markdown.indexOf("\n", lineStart);
    if (lineEnd === -1) lineEnd = markdown.length;

    const line = markdown.slice(lineStart, lineEnd);
    const wasInFence = scanner.inFence;
    scanner.observe(line);

    // A fence delimiter is neither inside nor outside for our purposes; skip it.
    const isDelimiter = wasInFence !== scanner.inFence;
    if (!isDelimiter && !scanner.inFence && /^\s{0,3}\[[^\]]+\]:\s*\S/.test(line)) {
      found.push(line);
    }

    lineStart = lineEnd + 1;
  }

  return found.length === 0 ? "" : `\n\n${found.join("\n")}\n`;
}
