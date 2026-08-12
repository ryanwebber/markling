/**
 * The markdown seam.
 *
 * The contract is **markdown text in, safe HTML out**. Sanitization belongs to
 * the implementation, not the call site — that's what makes `unsafeHTML` in
 * `mk-content` only as unsafe as this interface allows, and means no future
 * renderer can forget to sanitize without violating its own contract.
 */

/** Per-render context. Rendering depends on *where* a document lives. */
export interface RenderContext {
  /**
   * Absolute path of the document being rendered.
   *
   * Needed because relative references — `![](./diagram.png)` — resolve against
   * the containing directory, so the same markdown renders differently depending
   * on its location.
   */
  path: string;
}

/** Where a chunk sits in the sequence, so a consumer can track progress. */
export interface ChunkInfo {
  index: number;
  /**
   * True for the final chunk, so consumers can run completion work once.
   *
   * There is deliberately no `total`: chunk boundaries are found lazily so the first
   * chunk can paint after scanning only its own length, which means the count isn't
   * known until the end. `last` is what consumers actually branch on.
   */
  last: boolean;
}

export interface MarkdownRenderer {
  /** Parse and sanitize. Async so an implementation may load work lazily. */
  render(markdown: string, context: RenderContext): Promise<string>;

  /**
   * Render in pieces, calling `onChunk` with each fragment of HTML.
   *
   * Large documents block for as long as rendering takes — measured at ~1s for
   * 1.3MB, almost all of it sanitizing. Emitting the first chunk after ~25ms and
   * yielding between the rest keeps the app responsive while the tail fills in.
   *
   * Each fragment is complete, sanitized HTML that can be appended directly: chunks
   * split where markdown constructs don't straddle the seam, so there are no
   * half-open tags to reconcile.
   *
   * `signal` abandons the remaining chunks — navigating away mid-render must not
   * keep rendering a document nobody is looking at.
   *
   * Resolves once every chunk has been emitted, or immediately on abort.
   */
  renderProgressive?(
    markdown: string,
    context: RenderContext,
    onChunk: (html: string, info: ChunkInfo) => void,
    signal?: AbortSignal,
  ): Promise<void>;

  /**
   * Optional post-render pass over the live DOM.
   *
   * Some features can't be expressed as string transforms — mermaid measures
   * text to lay out a diagram, KaTeX builds element trees. They need the article
   * mounted, so `mk-content` calls this after insertion.
   *
   * Implementations must be idempotent: a hot reload re-renders and re-enhances
   * the same content.
   */
  enhance?(root: HTMLElement, context: RenderContext): Promise<void>;
}
